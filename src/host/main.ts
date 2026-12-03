/** Entry point of wg-split-host.exe, and nothing imports it. Chrome and Edge start it as a native messaging host and
 *  pass the calling extension's origin first; started by hand it runs one command. No `import.meta.main` guard: a
 *  compiled executable reports it as false. */

import { runCommand } from "./commands";
import { runNativeHost } from "./native-host";

const args = process.argv.slice(2);
const isNativeMessaging = args[0]?.startsWith("chrome-extension://") === true;
const exitCode = isNativeMessaging ? await runNativeHost() : await runCommand(args);
// Exit explicitly: tcpip's timers would otherwise keep the process alive after the browser closes the pipe.
process.exit(exitCode);
