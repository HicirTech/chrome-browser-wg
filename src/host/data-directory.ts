import { appendFileSync, mkdirSync, statSync, truncateSync } from "node:fs";
import { join } from "node:path";

const MAX_LOG_BYTES = 1024 * 1024;

export type Log = (message: string) => void;

/** %LOCALAPPDATA%\wg-split: the protected profile, the host manifest and the log. */
export const dataDirectory = (): string => {
  const base = process.env.LOCALAPPDATA;

  if (base === undefined || base === "") {
    throw new Error("LOCALAPPDATA is not set; the host keeps its data under it");
  }

  return join(base, "wg-split");
};

/** stdout carries native messaging, so the host logs to a file. Nothing logged may contain key material. */
export const createFileLog = (directory: string): Log => {
  const path = join(directory, "host.log");
  mkdirSync(directory, { recursive: true });

  try {
    if (statSync(path).size > MAX_LOG_BYTES) {
      truncateSync(path, 0);
    }
  } catch {
    // No log yet.
  }

  return (message) => appendFileSync(path, `${new Date().toISOString()} ${message}\n`);
};
