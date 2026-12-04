/** The contract between the extension and the companion host over Chrome native messaging. Every request carries
 *  an `id`; the host answers each request with exactly one response of the same `id`, ok with a result or an
 *  error, and pushes `tunnelStatus` events on its own while a tunnel is open. */

export const HOST_NAME = "wg_split_host";

export interface ProfileSummary {
  /** This client's public key, as wg-easy lists it. */
  readonly interfacePublicKey: string;
  readonly addresses: readonly string[];
  readonly dns: readonly string[];
  readonly endpoint: string;
  readonly peerPublicKey: string;
  readonly allowedIps: readonly string[];
  readonly hasPresharedKey: boolean;
  readonly mtu: number;
  /** null when the config leaves persistent keepalive off. */
  readonly persistentKeepaliveSeconds: number | null;
}

export type TunnelState = "down" | "connecting" | "up" | "failed";

export type HostErrorCode =
  | "bad_request"
  | "no_profile"
  | "config_invalid"
  | "storage_failed"
  | "endpoint_unresolved"
  | "handshake_timeout"
  | "internal";

export interface HostError {
  readonly code: HostErrorCode;
  /** Technical detail in English; never contains key material. */
  readonly detail: string;
}

export interface TunnelStatus {
  readonly state: TunnelState;
  /** Wall-clock time of the last completed handshake, in ms since the epoch. */
  readonly lastHandshakeAt: number | null;
  readonly receivedBytes: number;
  readonly sentBytes: number;
  readonly error: HostError | null;
}

/** A host no DNS knows. Right after the tunnel opens the extension sends one request for it through the proxy: the
 *  browser meets the proxy's challenge, gets the credentials from the extension and caches them, and from then on
 *  sends them with every request. The proxy answers this request itself, with PROXY_PRIMING_STATUS. */
export const PROXY_PRIMING_HOST = "wg-split.invalid";
export const PROXY_PRIMING_STATUS = 204;

export interface ProxyEndpoint {
  readonly host: string;
  readonly port: number;
  readonly username: string;
  readonly password: string;
}

export interface HostStatus {
  readonly version: string;
  readonly profile: ProfileSummary | null;
  readonly tunnel: TunnelStatus;
}

/** The result of each request type. */
export interface HostResults {
  readonly status: HostStatus;
  readonly importProfile: ProfileSummary;
  readonly deleteProfile: null;
  readonly connect: ProxyEndpoint;
  readonly disconnect: null;
}

export type HostRequestType = keyof HostResults;

/** Fields a request carries besides `id` and `type`. */
export interface HostRequestFields {
  readonly status: Record<never, never>;
  readonly importProfile: { readonly config: string };
  readonly deleteProfile: Record<never, never>;
  readonly connect: Record<never, never>;
  readonly disconnect: Record<never, never>;
}

export type HostRequestBody<T extends HostRequestType = HostRequestType> = {
  [K in T]: { readonly type: K } & HostRequestFields[K];
}[T];

export type HostRequest = HostRequestBody & { readonly id: number };

export type HostResponse =
  | { readonly id: number; readonly ok: true; readonly result: unknown }
  | { readonly id: number; readonly ok: false; readonly error: HostError };

export interface TunnelStatusEvent {
  readonly type: "tunnelStatus";
  readonly status: TunnelStatus;
}

export type HostMessage = HostResponse | TunnelStatusEvent;

const REQUEST_TYPES: readonly string[] = [
  "status",
  "importProfile",
  "deleteProfile",
  "connect",
  "disconnect",
] satisfies readonly HostRequestType[];

const isRecord = (value: unknown): value is Record<string, unknown> =>
  typeof value === "object" && value !== null;

export const isHostRequest = (value: unknown): value is HostRequest => {
  if (!isRecord(value) || typeof value.id !== "number" || typeof value.type !== "string") {
    return false;
  }

  if (!REQUEST_TYPES.includes(value.type)) {
    return false;
  }

  return value.type !== "importProfile" || typeof value.config === "string";
};

export const isHostMessage = (value: unknown): value is HostMessage => {
  if (!isRecord(value)) {
    return false;
  }

  if (value.type === "tunnelStatus") {
    return isRecord(value.status);
  }

  return typeof value.id === "number" && typeof value.ok === "boolean";
};
