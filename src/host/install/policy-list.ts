/** List policies such as ExtensionInstallAllowlist, as Chrome and Edge read them from the registry: one key whose
 *  values are named 1, 2, 3 and so on, read up to the first missing number. So an entry goes in at that number, and
 *  removing one moves the entries after it down; other programs' entries keep their order. */

import type { RegistryValue, StringKind } from "../windows/registry";

/** A value to write, or `null` to delete it. */
export interface ValueChange {
  readonly name: string;
  readonly value: { readonly kind: StringKind; readonly data: string } | null;
}

interface ListEntry {
  readonly name: string;
  readonly value: RegistryValue;
}

const isEntry = (value: RegistryValue, entry: string): boolean => value.kind !== "Other" && value.data === entry;

/** The values the browser reads, in order. */
const readEntries = (values: ReadonlyMap<string, RegistryValue>): ListEntry[] => {
  const entries: ListEntry[] = [];

  for (let index = 1; ; index += 1) {
    const value = values.get(String(index));

    if (value === undefined) {
      return entries;
    }

    entries.push({ name: String(index), value });
  }
};

export const addEntry = (values: ReadonlyMap<string, RegistryValue>, entry: string): ValueChange[] => {
  const entries = readEntries(values);
  return entries.some(({ value }) => isEntry(value, entry))
    ? []
    : [{ name: String(entries.length + 1), value: { kind: "String", data: entry } }];
};

export const removeEntry = (values: ReadonlyMap<string, RegistryValue>, entry: string): ValueChange[] => {
  const entries = readEntries(values);
  const kept = entries.filter(({ value }) => !isEntry(value, entry));
  const changes: ValueChange[] = [];

  kept.forEach(({ name, value }, index) => {
    const target = String(index + 1);

    if (name === target) {
      return;
    }

    if (value.kind === "Other") {
      throw new Error(`list value ${name} is not a string, so it cannot move to ${target}`);
    }

    changes.push({ name: target, value });
  });

  for (let index = kept.length + 1; index <= entries.length; index += 1) {
    changes.push({ name: String(index), value: null });
  }

  return changes;
};
