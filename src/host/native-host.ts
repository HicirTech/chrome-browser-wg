/** Native messaging mode: the browser started us; requests arrive on stdin, and responses and status events leave on
 *  stdout, until the browser closes the pipe. */

import { isHostRequest } from "../shared/host-protocol";
import { describeError } from "../shared/timeout";
import { createFileLog, dataDirectory } from "./data-directory";
import { createHostService } from "./host-service";
import { createMessageDecoder, encodeMessage } from "./native-messaging";
import { startProxyServer } from "./proxy/http-proxy";
import { dpapiProtector } from "./storage/dpapi";
import { createProfileStore } from "./storage/profile-store";
import { openTunnel } from "./tunnel/tunnel";

/** The extension broke the framing or the JSON; the stream cannot be resynchronised. */
const EXIT_PROTOCOL_ERROR = 64;

export const runNativeHost = async (): Promise<number> => {
  const directory = dataDirectory();
  const log = createFileLog(directory);
  const send = (message: unknown): void => {
    process.stdout.write(encodeMessage(message));
  };
  const service = createHostService({
    store: createProfileStore(directory, dpapiProtector),
    openTunnel,
    startProxy: (dial, expectedAuthorization) => startProxyServer(dial, expectedAuthorization, log),
    emit: send,
    log,
  });
  const decoder = createMessageDecoder();
  log("host: started");

  try {
    for await (const chunk of Bun.stdin.stream()) {
      for (const message of decoder.push(chunk)) {
        if (isHostRequest(message)) {
          void service.handle(message).then(send);
        } else {
          log("host: ignored a message that is not a request");
        }
      }
    }

    return 0;
  } catch (cause) {
    log(`host: reading requests failed: ${describeError(cause)}`);
    return EXIT_PROTOCOL_ERROR;
  } finally {
    service.shutdown();
    log("host: stopped");
  }
};
