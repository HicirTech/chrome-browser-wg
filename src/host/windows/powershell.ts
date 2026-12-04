/** Windows PowerShell 5.1, which every supported Windows ships, for what Bun cannot do itself: read the registry
 *  without losing characters, start a process through UAC or one that outlives this process, find and stop processes.
 *  A script goes in as one -Command argument; any value inside it must go through `quote`. */

import { join } from "node:path";

export interface PowerShellResult {
  readonly exitCode: number;
  readonly stdout: string;
  readonly stderr: string;
}

const ARGUMENTS = ["-NoProfile", "-NonInteractive", "-Command"] as const;
const START_TIMEOUT_MS = 30 * 1000;

/** Output in UTF-8, whatever the console's code page. */
const PREAMBLE = "[Console]::OutputEncoding = [Text.UTF8Encoding]::new($false)";

const powershellExecutable = (): string =>
  join(process.env.SystemRoot ?? "C:\\Windows", "System32", "WindowsPowerShell", "v1.0", "powershell.exe");

/** A PowerShell single-quoted string: nothing inside it is expanded. */
export const quote = (value: string): string => `'${value.replaceAll("'", "''")}'`;

export const runPowerShell = async (script: string, timeoutMs: number): Promise<PowerShellResult> => {
  const child = Bun.spawn([powershellExecutable(), ...ARGUMENTS, `${PREAMBLE}\n${script}`], {
    stdout: "pipe",
    stderr: "pipe",
    timeout: timeoutMs,
  });
  const [stdout, stderr, exitCode] = await Promise.all([
    new Response(child.stdout).text(),
    new Response(child.stderr).text(),
    child.exited,
  ]);
  return { exitCode, stdout, stderr };
};

/** What -EncodedCommand takes: the script's UTF-16LE text in base64, which no command line quoting can change. */
const encodedCommand = (script: string): string => Buffer.from(script, "utf16le").toString("base64");

/** Starts `script` in a hidden PowerShell, in the system folder so it holds no other folder open, and returns without
 *  waiting for it. Bun ends its own child processes when it exits, detached ones too, but not one a child of it
 *  starts with Start-Process: so the script outlives this process. */
export const startPowerShell = async (script: string): Promise<void> => {
  const startArguments = `-NoProfile -NonInteractive -EncodedCommand ${encodedCommand(script)}`;
  const result = await runPowerShell(
    `Start-Process -FilePath ${quote(powershellExecutable())} -ArgumentList ${quote(startArguments)} -WindowStyle Hidden -WorkingDirectory ([Environment]::SystemDirectory)`,
    START_TIMEOUT_MS,
  );

  if (result.exitCode !== 0) {
    throw new Error(`starting PowerShell failed: ${result.stderr.trim()}`);
  }
};
