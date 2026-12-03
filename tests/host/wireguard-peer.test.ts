import { describe, expect, test } from "bun:test";

import { parseCidr, type CidrRange } from "../../src/host/net/ip-address";
import {
  KEEPALIVE_TIMEOUT_MS,
  MessageType,
  REJECT_AFTER_TIME_MS,
  REKEY_AFTER_TIME_MS,
  REKEY_ATTEMPT_TIME_MS,
  REKEY_TIMEOUT_JITTER_MS,
  REKEY_TIMEOUT_MS,
  TRANSPORT_MIN_LENGTH,
} from "../../src/host/wireguard/constants";
import { generatePrivateKey } from "../../src/host/wireguard/crypto";
import { deriveHandshakeKeys } from "../../src/host/wireguard/handshake";
import { createPeer, TICK_INTERVAL_MS, type PeerEvent } from "../../src/host/wireguard/peer";
import type { Session } from "../../src/host/wireguard/session";
import { ipv4Packet } from "../fakes/ip-packets";
import { createFakeResponder } from "../fakes/wireguard-responder";

const cidr = (text: string): CidrRange => parseCidr(text)!;

const createHarness = (allowedIps: readonly CidrRange[] = [cidr("0.0.0.0/0")]) => {
  const responder = createFakeResponder();
  const clock = { now: 0 };
  const sent: Uint8Array[] = [];
  const delivered: Uint8Array[] = [];
  const events: PeerEvent[] = [];
  let nextIndex = 1;
  const peer = createPeer({
    keys: deriveHandshakeKeys(generatePrivateKey(), responder.publicKey, null),
    mtu: 1420,
    persistentKeepaliveMs: null,
    allowedIps,
    transmit: (datagram) => sent.push(datagram),
    deliver: (packet) => delivered.push(packet),
    onEvent: (event) => events.push(event),
    now: () => clock.now,
    wallClock: () => 1_700_000_000_000 + clock.now,
    random: () => 0,
    randomIndex: () => nextIndex++,
  });

  const advance = (durationMs: number): void => {
    for (let elapsed = 0; elapsed < durationMs; elapsed += TICK_INTERVAL_MS) {
      clock.now += TICK_INTERVAL_MS;
      peer.tick();
    }
  };

  const ofType = (type: number): Uint8Array[] => sent.filter((datagram) => datagram[0] === type);

  /** Answers the latest initiation and returns the server's session. */
  const completeHandshake = (): Session => {
    const accepted = responder.accept(ofType(MessageType.initiation).at(-1)!, clock.now)!;
    peer.receive(accepted.response);
    return accepted.session;
  };

  return { peer, sent, delivered, events, advance, ofType, completeHandshake };
};

describe("peer", () => {
  test("queues packets until the handshake completes, then sends them", () => {
    const harness = createHarness();
    const packet = ipv4Packet({ source: [10, 8, 0, 5], destination: [1, 1, 1, 1] });

    harness.peer.send(packet);
    const server = harness.completeHandshake();
    const transport = harness.ofType(MessageType.transportData);

    expect(harness.ofType(MessageType.initiation)).toHaveLength(1);
    expect(transport).toHaveLength(1);
    expect(server.open(transport[0]!)?.subarray(0, packet.byteLength)).toEqual(packet);
    expect(harness.events).toEqual([{ type: "handshakeCompleted" }]);
  });

  test("confirms a new session with a keepalive when nothing is queued", () => {
    const harness = createHarness();

    harness.peer.connect();
    harness.completeHandshake();
    const [keepalive] = harness.ofType(MessageType.transportData);

    expect(keepalive?.byteLength).toBe(TRANSPORT_MIN_LENGTH);
  });

  test("retransmits the initiation after REKEY_TIMEOUT and gives up after REKEY_ATTEMPT_TIME", () => {
    const harness = createHarness();

    harness.peer.send(ipv4Packet());
    harness.advance(REKEY_TIMEOUT_MS + REKEY_TIMEOUT_JITTER_MS);
    const afterOneTimeout = harness.ofType(MessageType.initiation).length;
    harness.advance(REKEY_ATTEMPT_TIME_MS);

    expect(afterOneTimeout).toBe(2);
    expect(harness.events).toEqual([{ type: "handshakeFailed" }]);
  });

  test("answers received data with a keepalive after KEEPALIVE_TIMEOUT", () => {
    const harness = createHarness();
    harness.peer.connect();
    const server = harness.completeHandshake();
    const sentBefore = harness.sent.length;

    harness.peer.receive(server.seal(ipv4Packet())!);
    harness.advance(KEEPALIVE_TIMEOUT_MS - TICK_INTERVAL_MS);
    const beforeTimeout = harness.sent.length;
    harness.advance(TICK_INTERVAL_MS);

    expect(harness.delivered).toHaveLength(1);
    expect(beforeTimeout).toBe(sentBefore);
    expect(harness.sent.at(-1)?.byteLength).toBe(TRANSPORT_MIN_LENGTH);
  });

  test("starts a new handshake when sent data goes unanswered", () => {
    const harness = createHarness();
    harness.peer.connect();
    harness.completeHandshake();

    harness.peer.send(ipv4Packet());
    harness.advance(KEEPALIVE_TIMEOUT_MS + REKEY_TIMEOUT_MS);

    expect(harness.ofType(MessageType.initiation)).toHaveLength(2);
  });

  test("rekeys when sending on a session older than REKEY_AFTER_TIME, still sending on the old one", () => {
    const harness = createHarness();
    harness.peer.connect();
    const server = harness.completeHandshake();
    harness.advance(REKEY_AFTER_TIME_MS);
    harness.peer.receive(server.seal(ipv4Packet())!);
    const transportBefore = harness.ofType(MessageType.transportData).length;

    harness.peer.send(ipv4Packet());

    expect(harness.ofType(MessageType.transportData)).toHaveLength(transportBefore + 1);
    expect(harness.ofType(MessageType.initiation)).toHaveLength(2);
  });

  test("stops using a session after REJECT_AFTER_TIME and queues instead", () => {
    const harness = createHarness();
    harness.peer.connect();
    harness.completeHandshake();
    harness.advance(REJECT_AFTER_TIME_MS);
    const transportBefore = harness.ofType(MessageType.transportData).length;
    const initiationsBefore = harness.ofType(MessageType.initiation).length;

    harness.peer.send(ipv4Packet());

    expect(harness.ofType(MessageType.transportData)).toHaveLength(transportBefore);
    expect(harness.ofType(MessageType.initiation)).toHaveLength(initiationsBefore + 1);
    expect(harness.peer.stats().hasSession).toBe(false);
  });

  test("drops inbound packets whose source is outside AllowedIPs", () => {
    const harness = createHarness([cidr("10.8.0.0/24")]);
    harness.peer.connect();
    const server = harness.completeHandshake();

    harness.peer.receive(server.seal(ipv4Packet({ source: [8, 8, 8, 8] }))!);
    harness.peer.receive(server.seal(ipv4Packet({ source: [10, 8, 0, 1] }))!);

    expect(harness.delivered).toHaveLength(1);
    expect(Array.from(harness.delivered[0]!.subarray(12, 16))).toEqual([10, 8, 0, 1]);
  });
});
