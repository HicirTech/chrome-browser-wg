/** Run as its own process by the startPowerShell test: starts a script that waits for this process to end, then
 *  writes the file named on the command line, and exits at once. */

import { quote, startPowerShell } from "../../src/host/windows/powershell";

const marker = process.argv[2];

if (marker === undefined) {
  throw new Error("usage: bun tests/fakes/start-powershell.ts <file to write>");
}

await startPowerShell(
  `Wait-Process -Id ${process.pid} -ErrorAction SilentlyContinue; Set-Content -LiteralPath ${quote(marker)} -Value done`,
);
