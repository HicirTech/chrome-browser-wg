/** Two tcpip.js stacks whose tun interfaces are joined back to back, with a hook on the packets each way, for tests of
 *  the TCP/IP stack itself. */

import { createStack, type NetworkStack } from "tcpip";

export const CLIENT_ADDRESS = "10.9.0.2";
export const SERVER_ADDRESS = "10.9.0.1";

/** What the link delivers for a packet that enters it: nothing, the packet itself, or other packets. */
export type PacketHook = (packet: Uint8Array) => readonly Uint8Array[];

export interface LinkedStacks {
  readonly client: NetworkStack;
  readonly server: NetworkStack;
}

const deliverUnchanged: PacketHook = (packet) => [packet];

const forward = async (from: ReadableStream<Uint8Array>, to: WritableStream<Uint8Array>, hook: PacketHook): Promise<void> => {
  const reader = from.getReader();
  const writer = to.getWriter();

  for (let result = await reader.read(); !result.done; result = await reader.read()) {
    for (const packet of hook(result.value)) {
      writer.write(packet).catch(() => undefined);
    }
  }
};

export const linkStacks = async (hooks: { readonly toClient?: PacketHook; readonly toServer?: PacketHook } = {}): Promise<LinkedStacks> => {
  const client = await createStack();
  const server = await createStack();
  const clientTun = await client.interfaces.createTun({ ip: `${CLIENT_ADDRESS}/0` });
  const serverTun = await server.interfaces.createTun({ ip: `${SERVER_ADDRESS}/0` });
  void forward(clientTun.readable, serverTun.writable, hooks.toServer ?? deliverUnchanged);
  void forward(serverTun.readable, clientTun.writable, hooks.toClient ?? deliverUnchanged);
  return { client, server };
};
