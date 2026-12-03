/** One WireGuard server seen from a client that always initiates (whitepaper section 6). Packets wait in a queue
 *  until a session exists; initiations are retransmitted and given up after REKEY_ATTEMPT_TIME; sessions are renewed
 *  on schedule; keepalives keep NAT mappings and liveness checks going; expired sessions are wiped. Time enters
 *  through `now` (monotonic ms) and `wallClock` (for TAI64N only), and timers run when the owner calls `tick`. */

import { cidrContains, type CidrRange } from "../net/ip-address";
import { sourceAddressOf, trimIpPacket } from "../net/ip-packet";
import {
  COOKIE_LIFETIME_MS,
  COOKIE_REPLY_LENGTH,
  KEEPALIVE_TIMEOUT_MS,
  MessageType,
  REJECT_AFTER_TIME_MS,
  REKEY_AFTER_TIME_MS,
  REKEY_ATTEMPT_TIME_MS,
  REKEY_RECEIVE_AGE_MS,
  REKEY_TIMEOUT_JITTER_MS,
  REKEY_TIMEOUT_MS,
  RESPONSE_LENGTH,
  TRANSPORT_MIN_LENGTH,
} from "./constants";
import { EMPTY } from "./crypto";
import { consumeResponse, createInitiation, openCookieReply, type HandshakeKeys, type PendingHandshake } from "./handshake";
import { messageTypeOf, receiverIndexOf } from "./messages";
import { createSession, type Session } from "./session";

export const TICK_INTERVAL_MS = 250;

/** Packets that arrive while no session exists; beyond this the oldest are dropped. */
export const MAX_QUEUED_PACKETS = 1024;

export type PeerEvent = { readonly type: "handshakeCompleted" } | { readonly type: "handshakeFailed" };

export interface PeerOptions {
  readonly keys: HandshakeKeys;
  readonly mtu: number;
  /** null when persistent keepalive is off. */
  readonly persistentKeepaliveMs: number | null;
  readonly allowedIps: readonly CidrRange[];
  readonly transmit: (datagram: Uint8Array) => void;
  readonly deliver: (packet: Uint8Array) => void;
  readonly onEvent: (event: PeerEvent) => void;
  readonly now: () => number;
  readonly wallClock: () => number;
  /** Uniform in [0, 1); spreads retransmissions. */
  readonly random: () => number;
  readonly randomIndex: () => number;
}

export interface PeerStats {
  readonly receivedBytes: number;
  readonly sentBytes: number;
  /** Wall-clock time of the last completed handshake. */
  readonly lastHandshakeAt: number | null;
  readonly hasSession: boolean;
}

export interface Peer {
  readonly send: (packet: Uint8Array) => void;
  /** Throws only for a response whose ephemeral key is a low-order point. */
  readonly receive: (datagram: Uint8Array) => void;
  readonly tick: () => void;
  /** Starts a handshake now instead of waiting for the first packet. */
  readonly connect: () => void;
  readonly stats: () => PeerStats;
  readonly close: () => void;
}

interface Attempt {
  readonly handshake: PendingHandshake;
  readonly retryAt: number;
}

export const createPeer = (options: PeerOptions): Peer => {
  const { now } = options;
  let current: Session | null = null;
  let previous: Session | null = null;
  let attempt: Attempt | null = null;
  let attemptsStartedAt = 0;
  let cookie: { readonly value: Uint8Array; readonly receivedAt: number } | null = null;
  let queue: Uint8Array[] = [];
  let lastTraversalAt = now();
  /** First data packet sent since anything was received; the server may be gone. */
  let unansweredSendAt: number | null = null;
  /** First data packet received since anything was sent; the server waits for a keepalive. */
  let unansweredReceiveAt: number | null = null;
  let renewalRequestedFor: Session | null = null;
  let receivedBytes = 0;
  let sentBytes = 0;
  let lastHandshakeAt: number | null = null;

  const isExpired = (session: Session): boolean => now() - session.createdAtMs >= REJECT_AFTER_TIME_MS;

  const isAlive = (session: Session | null): session is Session => session !== null && !isExpired(session);

  const freshCookie = (): Uint8Array | null =>
    cookie !== null && now() - cookie.receivedAt < COOKIE_LIFETIME_MS ? cookie.value : null;

  const unusedIndex = (): number => {
    let index = options.randomIndex();

    while (index === current?.localIndex || index === previous?.localIndex) {
      index = options.randomIndex();
    }

    return index;
  };

  const transmit = (datagram: Uint8Array): void => {
    options.transmit(datagram);
    sentBytes += datagram.byteLength;
    lastTraversalAt = now();
    unansweredReceiveAt = null;
  };

  const sendInitiation = (): void => {
    const { message, pending } = createInitiation(options.keys, unusedIndex(), options.wallClock(), freshCookie());
    attempt = { handshake: pending, retryAt: now() + REKEY_TIMEOUT_MS + options.random() * REKEY_TIMEOUT_JITTER_MS };
    transmit(message);
  };

  /** Starts a series of attempts unless one is running; `tick` retransmits within the series. */
  const requestHandshake = (): void => {
    if (attempt !== null) {
      return;
    }

    attemptsStartedAt = now();
    sendInitiation();
  };

  const sealAndTransmit = (session: Session, plaintext: Uint8Array): boolean => {
    const datagram = session.seal(plaintext);

    if (datagram === null) {
      return false;
    }

    transmit(datagram);

    if (plaintext.byteLength > 0) {
      unansweredSendAt ??= now();
    }

    if (now() - session.createdAtMs >= REKEY_AFTER_TIME_MS) {
      requestHandshake();
    }

    return true;
  };

  const send = (packet: Uint8Array): void => {
    if (isAlive(current) && sealAndTransmit(current, packet)) {
      return;
    }

    queue.push(packet);

    if (queue.length > MAX_QUEUED_PACKETS) {
      queue.shift();
    }

    requestHandshake();
  };

  const sendKeepalive = (): void => {
    if (!isAlive(current) || !sealAndTransmit(current, EMPTY)) {
      requestHandshake();
    }
  };

  /** A new session is unusable to the server until it hears from us on it, so confirm it even with nothing queued. */
  const flushQueue = (): void => {
    const packets = queue;
    queue = [];

    if (packets.length === 0) {
      sendKeepalive();
      return;
    }

    packets.forEach(send);
  };

  const noteAuthenticatedReceive = (datagram: Uint8Array): void => {
    receivedBytes += datagram.byteLength;
    lastTraversalAt = now();
    unansweredSendAt = null;
  };

  const receiveResponse = (datagram: Uint8Array): void => {
    if (attempt === null || receiverIndexOf(datagram) !== attempt.handshake.localIndex) {
      return;
    }

    const sessionKeys = consumeResponse(options.keys, attempt.handshake, datagram);

    if (sessionKeys === null) {
      return;
    }

    previous?.wipe();
    previous = current;
    current = createSession(sessionKeys, attempt.handshake.localIndex, now(), options.mtu);
    attempt = null;
    lastHandshakeAt = options.wallClock();
    noteAuthenticatedReceive(datagram);
    options.onEvent({ type: "handshakeCompleted" });
    flushQueue();
  };

  const receiveCookieReply = (datagram: Uint8Array): void => {
    if (attempt === null || receiverIndexOf(datagram) !== attempt.handshake.localIndex) {
      return;
    }

    const value = openCookieReply(options.keys, attempt.handshake, datagram);
    cookie = value === null ? cookie : { value, receivedAt: now() };
  };

  /** An initiator that only receives would otherwise run into REJECT_AFTER_TIME, so it renews shortly before. */
  const renewBeforeExpiry = (session: Session): void => {
    const isDue = now() - session.createdAtMs >= REKEY_RECEIVE_AGE_MS;

    if (session === current && renewalRequestedFor !== session && isDue) {
      renewalRequestedFor = session;
      requestHandshake();
    }
  };

  const deliverPacket = (plaintext: Uint8Array): void => {
    const packet = trimIpPacket(plaintext);
    const isAllowed = packet !== null && options.allowedIps.some((range) => cidrContains(range, sourceAddressOf(packet)));

    if (packet === null || !isAllowed) {
      return;
    }

    unansweredReceiveAt ??= now();
    options.deliver(packet);
  };

  const receiveTransport = (datagram: Uint8Array): void => {
    const index = receiverIndexOf(datagram);
    const session = [current, previous].find(
      (candidate): candidate is Session => isAlive(candidate) && candidate.localIndex === index,
    );
    const plaintext = session?.open(datagram) ?? null;

    if (session === undefined || plaintext === null) {
      return;
    }

    noteAuthenticatedReceive(datagram);
    renewBeforeExpiry(session);

    if (plaintext.byteLength > 0) {
      deliverPacket(plaintext);
    }
  };

  // Initiations from the server are ignored: this client never answers handshakes.
  const receive = (datagram: Uint8Array): void => {
    const type = messageTypeOf(datagram);

    if (type === MessageType.response && datagram.byteLength === RESPONSE_LENGTH) {
      receiveResponse(datagram);
    } else if (type === MessageType.cookieReply && datagram.byteLength === COOKIE_REPLY_LENGTH) {
      receiveCookieReply(datagram);
    } else if (type === MessageType.transportData && datagram.byteLength >= TRANSPORT_MIN_LENGTH) {
      receiveTransport(datagram);
    }
  };

  const giveUp = (): void => {
    attempt = null;
    queue = [];
    options.onEvent({ type: "handshakeFailed" });
  };

  const retransmitWhenDue = (): void => {
    if (attempt === null || now() < attempt.retryAt) {
      return;
    }

    if (now() - attemptsStartedAt >= REKEY_ATTEMPT_TIME_MS) {
      giveUp();
      return;
    }

    sendInitiation();
  };

  const expireSessions = (): void => {
    if (previous !== null && isExpired(previous)) {
      previous.wipe();
      previous = null;
    }

    if (current !== null && isExpired(current)) {
      current.wipe();
      current = null;
    }
  };

  const tick = (): void => {
    retransmitWhenDue();
    expireSessions();

    if (unansweredSendAt !== null && now() - unansweredSendAt >= KEEPALIVE_TIMEOUT_MS + REKEY_TIMEOUT_MS) {
      unansweredSendAt = null;
      requestHandshake();
    }

    if (unansweredReceiveAt !== null && now() - unansweredReceiveAt >= KEEPALIVE_TIMEOUT_MS) {
      sendKeepalive();
    }

    if (options.persistentKeepaliveMs !== null && now() - lastTraversalAt >= options.persistentKeepaliveMs) {
      sendKeepalive();
    }
  };

  const stats = (): PeerStats => ({ receivedBytes, sentBytes, lastHandshakeAt, hasSession: isAlive(current) });

  const close = (): void => {
    current?.wipe();
    previous?.wipe();
    current = null;
    previous = null;
    attempt = null;
    queue = [];
  };

  return { send, receive, tick, connect: requestHandshake, stats, close };
};
