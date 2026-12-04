/** Administrator rights, which `install` and `uninstall` need for HKLM and Program Files. */

import { mkdtemp, readFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { quote, runPowerShell } from "./powershell";

const WHOAMI_TIMEOUT_MS = 10 * 1000;
/** Long enough to answer the UAC prompt and copy the host. */
const ELEVATED_RUN_TIMEOUT_MS = 30 * 60 * 1000;
/** What Windows reports when the UAC prompt is declined. */
const ERROR_CANCELLED = 1223;
/** Mandatory labels of an elevated administrator and of SYSTEM; the labels' names are translated, their SIDs not. */
const ELEVATED_LABELS = ["S-1-16-12288", "S-1-16-16384"];

export const isElevated = async (): Promise<boolean> => {
  const whoami = join(process.env.SystemRoot ?? "C:\\Windows", "System32", "whoami.exe");
  const child = Bun.spawn([whoami, "/groups", "/fo", "csv", "/nh"], { stdout: "pipe", stderr: "ignore", timeout: WHOAMI_TIMEOUT_MS });
  const [groups, exitCode] = await Promise.all([new Response(child.stdout).text(), child.exited]);

  if (exitCode !== 0) {
    throw new Error(`whoami /groups failed with exit code ${exitCode}`);
  }

  return ELEVATED_LABELS.some((label) => groups.includes(label));
};

export type ElevatedRun =
  | { readonly declined: true }
  | { readonly declined: false; readonly exitCode: number; readonly output: string | null; readonly error: string };

/** One argument of a Windows command line, quoted the way programs split it again (CommandLineToArgvW). */
export const commandLineArgument = (argument: string): string =>
  argument !== "" && !/[\s"]/.test(argument)
    ? argument
    : `"${argument.replace(/(\\*)"/g, '$1$1\\"').replace(/(\\+)$/, "$1$1")}"`;

/** Runs this executable again as administrator, through the UAC prompt, without a window, and waits for it. It gets
 *  `--result-file <path>` after `args`, and what it writes there comes back as `output`. */
export const runElevated = async (args: readonly string[]): Promise<ElevatedRun> => {
  const directory = await mkdtemp(join(tmpdir(), "wg-split-"));
  const resultFile = join(directory, "result.json");
  const argumentLine = [...args, "--result-file", resultFile].map(commandLineArgument).join(" ");
  // Start-Process -Wait would also wait for whatever the elevated process leaves running, so wait for it alone;
  // reading Handle first keeps its exit code available after it ends.
  const script = [
    "try {",
    `  $process = Start-Process -FilePath ${quote(process.execPath)} -ArgumentList ${quote(argumentLine)} -Verb RunAs -WindowStyle Hidden -PassThru -ErrorAction Stop`,
    "} catch {",
    "  $cause = $_.Exception",
    "  while ($null -ne $cause -and -not ($cause -is [ComponentModel.Win32Exception])) { $cause = $cause.InnerException }",
    `  if ($null -ne $cause -and $cause.NativeErrorCode -eq ${ERROR_CANCELLED}) { exit ${ERROR_CANCELLED} }`,
    "  [Console]::Error.WriteLine($_.Exception.Message)",
    "  exit 1",
    "}",
    "$null = $process.Handle",
    "$process.WaitForExit()",
    "exit $process.ExitCode",
  ].join("\n");

  try {
    const result = await runPowerShell(script, ELEVATED_RUN_TIMEOUT_MS);

    if (result.exitCode === ERROR_CANCELLED) {
      return { declined: true };
    }

    const output = await readFile(resultFile, "utf8").catch(() => null);
    return { declined: false, exitCode: result.exitCode, output, error: result.stderr.trim() };
  } finally {
    await rm(directory, { recursive: true, force: true });
  }
};
