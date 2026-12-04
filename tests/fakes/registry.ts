/** An in-memory registry with the behaviour install relies on: key paths ignore case, writing a value creates its key
 *  and the key's parents, deleting a key deletes its subkeys, deleting what is not there does nothing. */

import type { Registry, RegistryKey, RegistryValue } from "../../src/host/windows/registry";

interface StoredKey {
  readonly path: string;
  readonly values: Map<string, RegistryValue>;
}

export interface FakeRegistry extends Registry {
  /** Every key with its values, by lower-cased path, for comparing whole states. */
  readonly snapshot: () => Record<string, Record<string, RegistryValue>>;
}

const parentOf = (path: string): string => path.slice(0, path.lastIndexOf("\\"));

export const createFakeRegistry = (initial: Readonly<Record<string, Readonly<Record<string, string>>>> = {}): FakeRegistry => {
  const keys = new Map<string, StoredKey>();

  const ensure = (path: string): StoredKey => {
    const parts = path.split("\\");
    let stored: StoredKey | undefined;

    for (let length = 1; length <= parts.length; length += 1) {
      const prefix = parts.slice(0, length).join("\\");
      stored = keys.get(prefix.toLowerCase());

      if (stored === undefined) {
        stored = { path: prefix, values: new Map() };
        keys.set(prefix.toLowerCase(), stored);
      }
    }

    return stored as StoredKey;
  };

  for (const [path, values] of Object.entries(initial)) {
    const stored = ensure(path);

    for (const [name, data] of Object.entries(values)) {
      stored.values.set(name, { kind: "String", data });
    }
  }

  const read = async (paths: readonly string[]): Promise<ReadonlyMap<string, RegistryKey>> =>
    new Map(
      paths.flatMap((path): [string, RegistryKey][] => {
        const stored = keys.get(path.toLowerCase());
        const subkeyCount = [...keys.keys()].filter((other) => parentOf(other) === path.toLowerCase()).length;
        return stored === undefined ? [] : [[path, { values: new Map(stored.values), subkeyCount }]];
      }),
    );

  return {
    read,
    setString: async (path, name, data, kind = "String") => {
      ensure(path).values.set(name, { kind, data });
    },
    setDword: async (path, name) => {
      ensure(path).values.set(name, { kind: "Other" });
    },
    deleteValue: async (path, name) => {
      keys.get(path.toLowerCase())?.values.delete(name);
    },
    deleteKey: async (path) => {
      const lower = path.toLowerCase();

      for (const other of [...keys.keys()]) {
        if (other === lower || other.startsWith(`${lower}\\`)) {
          keys.delete(other);
        }
      }
    },
    snapshot: () =>
      Object.fromEntries([...keys.entries()].sort().map(([lower, stored]) => [lower, Object.fromEntries(stored.values)])),
  };
};
