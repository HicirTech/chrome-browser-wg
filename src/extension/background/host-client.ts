/** The extension's half of the native messaging contract: a long-lived port while a tunnel is needed, a one-shot
 *  exchange otherwise. Responses are matched to their requests by id. */

import {
  HOST_NAME,
  isHostMessage,
  type HostRequestBody,
  type HostRequestType,
  type HostResults,
  type TunnelStatus,
} from "../../shared/host-protocol";
import { describeCause, type UiError } from "../shared/messages";

export class HostRequestError extends Error {
  constructor(readonly error: UiError) {
    super(error.detail);
  }
}

/** Chrome reports a host it cannot start only through these lastError messages. */
export const errorFromChrome = (message: string | undefined): UiError => {
  const detail = message ?? "the native messaging host disconnected";

  if (detail.includes("not found")) {
    return { code: "host_missing", detail };
  }

  return detail.includes("forbidden") ? { code: "host_forbidden", detail } : { code: "host_failed", detail };
};

export interface HostConnection {
  readonly request: <T extends HostRequestType>(body: HostRequestBody<T>) => Promise<HostResults[T]>;
  /** Ends the host process, and with it the tunnel. */
  readonly close: () => void;
}

interface PendingRequest {
  readonly resolve: (result: unknown) => void;
  readonly reject: (error: HostRequestError) => void;
}

/** The host is the other half of this repository, so its results are typed by HostResults rather than re-checked. */
export const openHostConnection = (
  onStatus: (status: TunnelStatus) => void,
  onClosed: (error: UiError) => void,
): HostConnection => {
  const port = chrome.runtime.connectNative(HOST_NAME);
  const pending = new Map<number, PendingRequest>();
  let nextId = 1;

  port.onMessage.addListener((message: unknown) => {
    if (!isHostMessage(message)) {
      return;
    }

    if (!("id" in message)) {
      onStatus(message.status);
      return;
    }

    const request = pending.get(message.id);
    pending.delete(message.id);

    if (message.ok) {
      request?.resolve(message.result);
    } else {
      request?.reject(new HostRequestError(message.error));
    }
  });

  port.onDisconnect.addListener(() => {
    const error = errorFromChrome(chrome.runtime.lastError?.message);
    pending.forEach((request) => request.reject(new HostRequestError(error)));
    pending.clear();
    onClosed(error);
  });

  const request = <T extends HostRequestType>(body: HostRequestBody<T>): Promise<HostResults[T]> =>
    new Promise((resolve, reject) => {
      const id = nextId++;
      pending.set(id, { resolve: (result) => resolve(result as HostResults[T]), reject });
      port.postMessage({ ...body, id });
    });

  return { request, close: () => port.disconnect() };
};

export const requestOnce = async <T extends HostRequestType>(body: HostRequestBody<T>): Promise<HostResults[T]> => {
  let response: unknown;

  try {
    response = await chrome.runtime.sendNativeMessage(HOST_NAME, { ...body, id: 1 });
  } catch (cause) {
    throw new HostRequestError(errorFromChrome(describeCause(cause)));
  }

  if (!isHostMessage(response) || !("id" in response)) {
    throw new HostRequestError({ code: "host_failed", detail: "the host sent an unrecognised reply" });
  }

  if (!response.ok) {
    throw new HostRequestError(response.error);
  }

  return response.result as HostResults[T];
};
