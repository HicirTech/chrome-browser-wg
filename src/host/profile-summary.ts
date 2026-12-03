import type { ProfileSummary } from "../shared/host-protocol";
import { formatCidr, formatIpAddress } from "./net/ip-address";
import type { WgConfig } from "./wg-config";
import { publicKeyOf } from "./wireguard/crypto";

const base64 = (bytes: Uint8Array): string => Buffer.from(bytes).toString("base64");

const formatEndpoint = ({ host, port }: WgConfig["endpoint"]): string =>
  host.includes(":") ? `[${host}]:${port}` : `${host}:${port}`;

/** Everything the extension may show about a profile; no private or preshared key. */
export const summarizeProfile = (config: WgConfig): ProfileSummary => ({
  interfacePublicKey: base64(publicKeyOf(config.privateKey)),
  addresses: config.addresses.map(formatCidr),
  dns: config.dnsServers.map(formatIpAddress),
  endpoint: formatEndpoint(config.endpoint),
  peerPublicKey: base64(config.peerPublicKey),
  allowedIps: config.allowedIps.map(formatCidr),
  hasPresharedKey: config.presharedKey !== null,
  mtu: config.mtu,
  persistentKeepaliveSeconds: config.persistentKeepaliveSeconds,
});
