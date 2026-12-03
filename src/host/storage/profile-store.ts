/** The imported WireGuard config, kept as protected bytes in the host's data directory. */

import { mkdir, rename, rm } from "node:fs/promises";
import { join } from "node:path";

const PROFILE_FILE = "profile.dat";

export interface DataProtector {
  readonly protect: (data: Uint8Array) => Uint8Array;
  readonly unprotect: (data: Uint8Array) => Uint8Array;
}

export interface ProfileStore {
  /** The stored config text, or null when none was imported. */
  readonly load: () => Promise<string | null>;
  readonly save: (configText: string) => Promise<void>;
  readonly remove: () => Promise<void>;
}

export const createProfileStore = (directory: string, protector: DataProtector): ProfileStore => {
  const path = join(directory, PROFILE_FILE);

  const load = async (): Promise<string | null> => {
    const file = Bun.file(path);

    if (!(await file.exists())) {
      return null;
    }

    return new TextDecoder().decode(protector.unprotect(new Uint8Array(await file.arrayBuffer())));
  };

  const save = async (configText: string): Promise<void> => {
    const temporaryPath = `${path}.tmp`;
    await mkdir(directory, { recursive: true });
    await Bun.write(temporaryPath, protector.protect(new TextEncoder().encode(configText)));
    await rename(temporaryPath, path);
  };

  const remove = (): Promise<void> => rm(path, { force: true });

  return { load, save, remove };
};
