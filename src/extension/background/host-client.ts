/** The extension's half of the native messaging contract: a long-lived port while a tunnel is needed, a one-shot
 *  exchange otherwise. Responses are matched to their requests by id. A host that does not answer in time is given up
 *  on, so a hung host cannot hold up the popup and the options page. */

import {
  HOST_NAME,
  isHostMessage,
  type HostRequestBody,
  type HostRequestType,
  type HostResults,
  type TunnelStatus,
} from "../../shared/host-protocol";
import { TimeoutError, withTimeout } from "../../shared/timeout";
import { describeCause, type UiError } from "../shared/messages";

/** The host handles requests concurrently and answers at once, except `connect`, which resolves the endpoint and
 *  waits up to 20 s for the WireGuard handshake. A host that takes longer than this has stopped responding. */
export const ANSWER_WITHIN_MS: Readonly<Record<HostRequestType, number>> = {
  status: 10 * 1000,
  importProfile: 10 * 1000,
  deleteProfile: 10 * 1000,
  connect: 45 * 1000,
  disconnect: 10 * 1000,
};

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

const answerInTime = <T>(answer: Promise<T>, type: HostRequestType): Promise<T> =>
  withTimeout(answer, ANSWER_WITHIN_MS[type], `the host's answer to ${type}`).catch((cause: unknown) => {
    throw cause instanceof TimeoutError ? new HostRequestError({ code: "host_unresponsive", detail: cause.message }) : cause;
  });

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
  let closed = false;

  const failPending = (error: UiError): void => {
    closed = true;
    pending.forEach((request) => request.reject(new HostRequestError(error)));
    pending.clear();
  };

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
    failPending(error);
    onClosed(error);
  });

  const request = <T extends HostRequestType>(body: HostRequestBody<T>): Promise<HostResults[T]> => {
    const answer = new Promise<HostResults[T]>((resolve, reject) => {
      const id = nextId++;
      pending.set(id, { resolve: (result) => resolve(result as HostResults[T]), reject });
      port.postMessage({ ...body, id });
    });

    return answerInTime(answer, body.type).catch((cause: unknown) => {
      // A host that misses a deadline has hung: let go of it, so the next request starts a new one.
      if (!closed && cause instanceof HostRequestError && cause.error.code === "host_unresponsive") {
        port.disconnect();
        failPending(cause.error);
        onClosed(cause.error);
      }

      throw cause;
    });
  };

  const close = (): void => {
    port.disconnect();
    failPending({ code: "host_failed", detail: "the connection to the host was closed" });
  };

  return { request, close };
};

export const requestOnce = async <T extends HostRequestType>(body: HostRequestBody<T>): Promise<HostResults[T]> => {
  let response: unknown;

  try {
    response = await answerInTime(chrome.runtime.sendNativeMessage(HOST_NAME, { ...body, id: 1 }), body.type);
  } catch (cause) {
    throw cause instanceof HostRequestError ? cause : new HostRequestError(errorFromChrome(describeCause(cause)));
  }

  if (!isHostMessage(response) || !("id" in response)) {
    throw new HostRequestError({ code: "host_failed", detail: "the host sent an unrecognised reply" });
  }

  if (!response.ok) {
    throw new HostRequestError(response.error);
  }

  return response.result as HostResults[T];
};
