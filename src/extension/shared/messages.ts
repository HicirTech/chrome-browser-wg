/** Requests the popup and the options page send to the background worker, which owns all routing and host state. */

import type { HostErrorCode, HostStatus, ProfileSummary, TunnelStatus } from "../../shared/host-protocol";
import type { RoutingMode } from "../background/routing-state";

export type UiErrorCode = HostErrorCode | "host_missing" | "host_forbidden" | "host_failed" | "host_unresponsive";

export interface UiError {
  readonly code: UiErrorCode;
  readonly detail: string;
}

export interface PopupState {
  readonly mode: RoutingMode;
  readonly routedSites: readonly string[];
  /** null while no host is connected. */
  readonly tunnel: TunnelStatus | null;
  /** Why the tunnel could not be opened or was lost. */
  readonly hostError: UiError | null;
}

interface UiExchanges {
  readonly popupState: { readonly request: Record<never, never>; readonly result: PopupState };
  readonly setSite: { readonly request: { readonly site: string; readonly tabId: number; readonly enabled: boolean }; readonly result: PopupState };
  readonly setMode: { readonly request: { readonly mode: RoutingMode }; readonly result: PopupState };
  readonly reconnect: { readonly request: Record<never, never>; readonly result: PopupState };
  readonly hostStatus: { readonly request: Record<never, never>; readonly result: HostStatus };
  readonly importProfile: { readonly request: { readonly config: string }; readonly result: ProfileSummary };
  readonly deleteProfile: { readonly request: Record<never, never>; readonly result: null };
}

export type UiRequestType = keyof UiExchanges;

export type UiRequest<T extends UiRequestType = UiRequestType> = {
  [K in T]: { readonly type: K } & UiExchanges[K]["request"];
}[T];

export type UiResult<T extends UiRequestType> = UiExchanges[T]["result"];

export type UiResponse<T extends UiRequestType = UiRequestType> =
  | { readonly ok: true; readonly result: UiResult<T> }
  | { readonly ok: false; readonly error: UiError };

const UI_REQUEST_TYPES: readonly string[] = [
  "popupState",
  "setSite",
  "setMode",
  "reconnect",
  "hostStatus",
  "importProfile",
  "deleteProfile",
] satisfies readonly UiRequestType[];

export const isUiRequest = (value: unknown): value is UiRequest => {
  const type = typeof value === "object" && value !== null ? (value as { type?: unknown }).type : undefined;
  return typeof type === "string" && UI_REQUEST_TYPES.includes(type);
};

export const describeCause = (cause: unknown): string => (cause instanceof Error ? cause.message : String(cause));

/** Asks the background worker; a failure comes back as an error response, never as a throw. */
export const askBackground = async <T extends UiRequestType>(request: UiRequest<T>): Promise<UiResponse<T>> => {
  try {
    return (await chrome.runtime.sendMessage(request)) as UiResponse<T>;
  } catch (cause) {
    return { ok: false, error: { code: "host_failed", detail: describeCause(cause) } };
  }
};
