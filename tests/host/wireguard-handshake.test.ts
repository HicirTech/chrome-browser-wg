import { describe, expect, test } from "bun:test";

import { generatePrivateKey, publicKeyOf, utf8 } from "../../src/host/wireguard/crypto";
import { consumeResponse, createInitiation, deriveHandshakeKeys, openCookieReply } from "../../src/host/wireguard/handshake";
import { createSession } from "../../src/host/wireguard/session";
import { createFakeResponder } from "../fakes/wireguard-responder";

const WALL_CLOCK_MS = 1_700_000_000_000;
const MTU = 1420;

const setUp = (options: { clientPresharedKey?: Uint8Array; serverPresharedKey?: Uint8Array } = {}) => {
  const responder = createFakeResponder({ presharedKey: options.serverPresharedKey });
  const privateKey = generatePrivateKey();
  const keys = deriveHandshakeKeys(privateKey, responder.publicKey, options.clientPresharedKey ?? null);
  return { responder, privateKey, keys };
};

describe("handshake", () => {
  test("an initiation authenticates the client, and the response yields matching session keys", () => {
    const { responder, privateKey, keys } = setUp();
    const { message, pending } = createInitiation(keys, 7, WALL_CLOCK_MS, null);

    const accepted = responder.accept(message, 0);
    const session = accepted && consumeResponse(keys, pending, accepted.response);

    expect(accepted?.initiatorIndex).toBe(7);
    expect(accepted?.initiatorPublicKey).toEqual(publicKeyOf(privateKey));
    expect(session?.remoteIndex).toBe(1000);
  });

  test("transport messages round-trip in both directions", () => {
    const { responder, keys } = setUp();
    const { message, pending } = createInitiation(keys, 7, WALL_CLOCK_MS, null);
    const accepted = responder.accept(message, 0)!;
    const client = createSession(consumeResponse(keys, pending, accepted.response)!, 7, 0, MTU);

    const toServer = client.seal(utf8("ping"))!;
    const toClient = accepted.session.seal(utf8("pong"))!;

    // Padding rounds the plaintext up to 16 bytes; the IP layer trims it later.
    expect(accepted.session.open(toServer)?.subarray(0, 4)).toEqual(utf8("ping"));
    expect(client.open(toClient)?.subarray(0, 4)).toEqual(utf8("pong"));
  });

  test("a replayed transport message is refused", () => {
    const { responder, keys } = setUp();
    const { message, pending } = createInitiation(keys, 7, WALL_CLOCK_MS, null);
    const accepted = responder.accept(message, 0)!;
    const client = createSession(consumeResponse(keys, pending, accepted.response)!, 7, 0, MTU);
    const toClient = accepted.session.seal(utf8("once"))!;

    expect(client.open(toClient)).not.toBeNull();
    expect(client.open(toClient)).toBeNull();
  });

  test("a response with a changed byte is refused", () => {
    const { responder, keys } = setUp();
    const { message, pending } = createInitiation(keys, 7, WALL_CLOCK_MS, null);
    const response = responder.accept(message, 0)!.response.slice();
    response[20] = (response[20] ?? 0) ^ 1;

    expect(consumeResponse(keys, pending, response)).toBeNull();
  });

  test("different preshared keys on the two sides fail the handshake", () => {
    const { responder, keys } = setUp({
      clientPresharedKey: new Uint8Array(32).fill(1),
      serverPresharedKey: new Uint8Array(32).fill(2),
    });
    const { message, pending } = createInitiation(keys, 7, WALL_CLOCK_MS, null);

    expect(consumeResponse(keys, pending, responder.accept(message, 0)!.response)).toBeNull();
  });

  test("an initiation built with a cookie from a cookie reply carries a valid mac2", () => {
    const { responder, keys } = setUp();
    const first = createInitiation(keys, 7, WALL_CLOCK_MS, null);
    const cookie = new Uint8Array(16).fill(9);

    const received = openCookieReply(keys, first.pending, responder.cookieReply(first.message, cookie));
    const second = createInitiation(keys, 8, WALL_CLOCK_MS + 1000, received);

    expect(received).toEqual(cookie);
    expect(responder.hasValidMac2(first.message, cookie)).toBe(false);
    expect(responder.hasValidMac2(second.message, cookie)).toBe(true);
  });
});
