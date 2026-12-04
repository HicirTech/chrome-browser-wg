/** The extension's host client against a fake native messaging port: a host that stops answering is given up on in
 *  time, so a hung host cannot hold up the popup and the options page. */

import { afterEach, describe, expect, jest, test } from "bun:test";

import { ANSWER_WITHIN_MS, HostRequestError, openHostConnection, requestOnce } from "../../src/extension/background/host-client";
import type { UiError } from "../../src/extension/shared/messages";

interface FakePort {
  readonly posted: unknown[];
  disconnected: boolean;
  /** Delivers a message as if the host had sent it. */
  readonly answer: (message: unknown) => void;
}

const PROXY_ENDPOINT = { host: "127.0.0.1", port: 8080, username: "wg-split", password: "test" };

/** Installs a `chrome.runtime` whose native host never answers by itself. */
const installFakeChrome = (): FakePort => {
  const messageListeners: ((message: unknown) => void)[] = [];
  const fake: FakePort = {
    posted: [],
    disconnected: false,
    answer: (message) => messageListeners.forEach((listener) => listener(message)),
  };
  const port = {
    postMessage: (message: unknown) => fake.posted.push(message),
    disconnect: () => {
      fake.disconnected = true;
    },
    onMessage: { addListener: (listener: (message: unknown) => void) => messageListeners.push(listener) },
    onDisconnect: { addListener: () => undefined },
  };

  (globalThis as unknown as { chrome: unknown }).chrome = {
    runtime: { connectNative: () => port, sendNativeMessage: () => new Promise(() => undefined), lastError: undefined },
  };
  return fake;
};

const failureOf = (operation: Promise<unknown>): Promise<UiError | "answered"> =>
  operation.then(
    () => "answered",
    (cause: unknown) => (cause instanceof HostRequestError ? cause.error : { code: "internal", detail: String(cause) }),
  );

afterEach(() => {
  jest.useRealTimers();
  delete (globalThis as unknown as { chrome?: unknown }).chrome;
});

describe("the host client", () => {
  test("gives up on a host that does not answer, lets go of its port and reports it closed", async () => {
    jest.useFakeTimers();
    const port = installFakeChrome();
    const closedWith: UiError[] = [];
    const connection = openHostConnection(() => undefined, (error) => closedWith.push(error));

    const status = failureOf(connection.request({ type: "status" }));
    const connect = failureOf(connection.request({ type: "connect" }));
    jest.advanceTimersByTime(ANSWER_WITHIN_MS.status);

    expect(await status).toMatchObject({ code: "host_unresponsive" });
    expect(await connect).toMatchObject({ code: "host_unresponsive" });
    expect(port.disconnected).toBe(true);
    expect(closedWith.map((error) => error.code)).toEqual(["host_unresponsive"]);
  });

  test("waits out a connect's handshake longer than other requests", async () => {
    jest.useFakeTimers();
    const port = installFakeChrome();
    const connection = openHostConnection(() => undefined, () => undefined);

    const connect = connection.request({ type: "connect" });
    jest.advanceTimersByTime(ANSWER_WITHIN_MS.status);
    port.answer({ id: 1, ok: true, result: PROXY_ENDPOINT });

    expect(await connect).toEqual(PROXY_ENDPOINT);
    expect(port.disconnected).toBe(false);
  });

  test("gives up on a one-shot exchange the host never answers", async () => {
    jest.useFakeTimers();
    installFakeChrome();

    const status = failureOf(requestOnce({ type: "status" }));
    jest.advanceTimersByTime(ANSWER_WITHIN_MS.status);

    expect(await status).toMatchObject({ code: "host_unresponsive" });
  });
});
