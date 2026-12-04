/** The tunnel's UDP socket towards the WireGuard server. Datagrams are read on the JavaScript thread, so a burst that
 *  arrives while it is busy (a garbage collection, a batch of TCP work) has to wait in the socket's receive buffer.
 *  Windows gives a UDP socket 64 KiB, about 45 full-size datagrams; whatever does not fit is dropped before the tunnel
 *  sees it, and TCP inside the tunnel retransmits and slows down. */

import { createSocket } from "node:dgram";

/** About 2,900 full-size datagrams, several of the tunnel stack's 512 KiB TCP receive windows. */
export const RECEIVE_BUFFER_BYTES = 4 * 1024 * 1024;

export interface EndpointSocket {
  /** The local port the system chose. */
  readonly port: number;
  readonly send: (datagram: Uint8Array, port: number, address: string) => void;
  readonly close: () => void;
}

export interface EndpointSocketHandlers {
  readonly onDatagram: (datagram: Uint8Array) => void;
  /** A send or receive failed; the socket stays open. */
  readonly onError: (cause: Error) => void;
}

/** node:dgram rather than Bun.udpSocket: only node:dgram can size the receive buffer. */
export const openEndpointSocket = async (family: 4 | 6, handlers: EndpointSocketHandlers): Promise<EndpointSocket> => {
  const socket = createSocket({ type: family === 6 ? "udp6" : "udp4", recvBufferSize: RECEIVE_BUFFER_BYTES });

  await new Promise<void>((resolve, reject) => {
    socket.once("error", reject);
    socket.bind(0, () => {
      socket.off("error", reject);
      resolve();
    });
  });

  socket.on("message", handlers.onDatagram);
  socket.on("error", handlers.onError);

  return {
    port: socket.address().port,
    send: (datagram, port, address) => socket.send(datagram, port, address),
    close: () => socket.close(),
  };
};
