import { expect, test } from "bun:test";

import { openEndpointSocket } from "../../src/host/tunnel/endpoint-socket";

/** A full-size WireGuard transport message at the usual MTU of 1420: the packet plus 32 bytes of header and tag. */
const DATAGRAM_BYTES = 1452;
/** About 2.8 MiB: far beyond Windows' default 64 KiB receive buffer, within the endpoint socket's. */
const BURST = 2000;
const DELIVERY_TIMEOUT_MS = 2000;

test("hands a datagram over as a plain Uint8Array, which Poly1305 copies quickly", async () => {
  const datagram = Uint8Array.from({ length: DATAGRAM_BYTES }, (_, index) => index % 251);
  const { promise: delivered, resolve } = Promise.withResolvers<Uint8Array>();
  const socket = await openEndpointSocket(4, { onDatagram: resolve, onError: () => undefined });
  const sender = await Bun.udpSocket({ hostname: "127.0.0.1" });

  try {
    sender.send(datagram, socket.port, "127.0.0.1");
    const received = await delivered;

    expect(Object.getPrototypeOf(received)).toBe(Uint8Array.prototype);
    expect(received).toEqual(datagram);
  } finally {
    sender.close();
    socket.close();
  }
});

test("keeps a burst that arrives while the JavaScript thread is busy", async () => {
  let received = 0;
  const socket = await openEndpointSocket(4, {
    onDatagram: () => {
      received += 1;
    },
    onError: () => undefined,
  });
  const sender = await Bun.udpSocket({ hostname: "127.0.0.1" });
  const datagram = new Uint8Array(DATAGRAM_BYTES);
  let sent = 0;

  try {
    // Synchronous sends: nothing reads the endpoint socket until this loop ends, as when a burst meets a garbage
    // collection. With the default buffer about 45 datagrams survive.
    for (let index = 0; index < BURST; index += 1) {
      sent += sender.send(datagram, socket.port, "127.0.0.1") ? 1 : 0;
    }

    const deadline = performance.now() + DELIVERY_TIMEOUT_MS;

    while (received < sent && performance.now() < deadline) {
      await Bun.sleep(10);
    }

    expect(sent).toBe(BURST);
    expect(received).toBe(sent);
  } finally {
    sender.close();
    socket.close();
  }
});
