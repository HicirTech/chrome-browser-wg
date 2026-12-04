/** What a release holds and where `install` puts it. scripts/package.ts and the installer share these names. */

import { join } from "node:path";
import { pathToFileURL } from "node:url";

export const PRODUCT_NAME = "WG Split";
export const EXECUTABLE_FILE = "wg-split-host.exe";
export const CRX_FILE = "wg-split.crx";

export interface InstallLayout {
  readonly directory: string;
  readonly executable: string;
  readonly crx: string;
}

export const installLayout = (programFiles: string): InstallLayout => {
  const directory = join(programFiles, PRODUCT_NAME);
  return { directory, executable: join(directory, EXECUTABLE_FILE), crx: join(directory, CRX_FILE) };
};

/** The ExtensionInstallSources pattern for `directory`. The browser matches it against the file URL it opens, which
 *  is percent-encoded, so a space must be %20 here too. */
export const installSourcePattern = (directory: string): string => `${pathToFileURL(directory).href}/*`;
