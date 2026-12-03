/** Wires Chrome's events to the controller. Listeners are registered synchronously at the top level, as an MV3
 *  worker must, so events that wake the worker reach them. */

import { isUiRequest, type UiRequest, type UiResponse } from "../shared/messages";
import { createController } from "./controller";
import { HostRequestError } from "./host-client";

/** Request ids already answered; a second challenge for one means our credentials were refused. */
const MAX_REMEMBERED_REQUESTS = 1000;

const controller = createController();
const answeredRequests = new Set<string>();

const dispatch = (request: UiRequest): Promise<unknown> => {
  switch (request.type) {
    case "popupState":
      return controller.popupState();
    case "setSite":
      return controller.setSite(request.site, request.tabId, request.enabled);
    case "setMode":
      return controller.setMode(request.mode);
    case "reconnect":
      return controller.reconnect();
    case "hostStatus":
      return controller.hostStatus();
    case "importProfile":
      return controller.importProfile(request.config);
    case "deleteProfile":
      return controller.deleteProfile();
  }
};

const respond = async (request: UiRequest): Promise<UiResponse> => {
  try {
    return { ok: true, result: await dispatch(request) } as UiResponse;
  } catch (cause) {
    const error = cause instanceof HostRequestError ? cause.error : { code: "host_failed" as const, detail: String(cause) };
    return { ok: false, error };
  }
};

const answerProxyChallenge = (
  details: chrome.webRequest.OnAuthRequiredDetails,
): chrome.webRequest.BlockingResponse => {
  const credentials = details.isProxy ? controller.proxyCredentials(details.challenger) : null;

  if (credentials === null) {
    return {};
  }

  if (answeredRequests.has(details.requestId)) {
    return { cancel: true };
  }

  if (answeredRequests.size >= MAX_REMEMBERED_REQUESTS) {
    answeredRequests.clear();
  }

  answeredRequests.add(details.requestId);
  return { authCredentials: credentials };
};

chrome.runtime.onMessage.addListener((message: unknown, sender, sendResponse) => {
  if (sender.id !== chrome.runtime.id || !isUiRequest(message)) {
    return false;
  }

  void respond(message).then(sendResponse);
  return true;
});

chrome.tabs.onRemoved.addListener((tabId) => {
  void controller.tabRemoved(tabId);
});

chrome.tabs.onUpdated.addListener((tabId, changeInfo, tab) => {
  if (changeInfo.url !== undefined || changeInfo.status === "complete") {
    void controller.tabNavigated(tabId, tab.url);
  }
});

chrome.webRequest.onAuthRequired.addListener(
  (details, callback) => {
    callback?.(answerProxyChallenge(details));
  },
  { urls: ["<all_urls>"] },
  ["asyncBlocking"],
);
