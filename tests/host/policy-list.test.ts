import { describe, expect, test } from "bun:test";

import { addEntry, removeEntry } from "../../src/host/install/policy-list";
import type { RegistryValue } from "../../src/host/windows/registry";

// Expectations follow how Chrome and Edge read a list policy from the registry: values named 1, 2, 3 ..., up to the
// first missing number.

const list = (entries: Readonly<Record<string, string>>, others: readonly string[] = []): Map<string, RegistryValue> =>
  new Map<string, RegistryValue>([
    ...Object.entries(entries).map(([name, data]): [string, RegistryValue] => [name, { kind: "String", data }]),
    ...others.map((name): [string, RegistryValue] => [name, { kind: "Other" }]),
  ]);

const set = (name: string, data: string) => ({ name, value: { kind: "String", data } as const });
const remove = (name: string) => ({ name, value: null });

describe("addEntry", () => {
  test("starts a list at 1", () => {
    expect(addEntry(list({}), "ours")).toEqual([set("1", "ours")]);
  });

  test("goes after another program's entries", () => {
    expect(addEntry(list({ 1: "theirs", 2: "also theirs" }), "ours")).toEqual([set("3", "ours")]);
  });

  test("changes nothing when the entry is already read", () => {
    expect(addEntry(list({ 1: "theirs", 2: "ours" }), "ours")).toEqual([]);
  });

  test("takes the first missing number, since an entry past it would never be read", () => {
    expect(addEntry(list({ 1: "theirs", 3: "ours" }), "ours")).toEqual([set("2", "ours")]);
  });
});

describe("removeEntry", () => {
  test("deletes the last entry", () => {
    expect(removeEntry(list({ 1: "theirs", 2: "ours" }), "ours")).toEqual([remove("2")]);
  });

  test("moves the entries after it down, in order", () => {
    expect(removeEntry(list({ 1: "ours", 2: "second", 3: "third" }), "ours")).toEqual([
      set("1", "second"),
      set("2", "third"),
      remove("3"),
    ]);
  });

  test("removes every copy of the entry", () => {
    expect(removeEntry(list({ 1: "ours", 2: "theirs", 3: "ours" }), "ours")).toEqual([set("1", "theirs"), remove("2"), remove("3")]);
  });

  test("changes nothing when the entry is not read, and leaves values past the first gap alone", () => {
    expect(removeEntry(list({ 1: "theirs", 3: "ours" }), "ours")).toEqual([]);
  });

  test("refuses to move a value that is not a string", () => {
    expect(() => removeEntry(list({ 1: "ours" }, ["2"]), "ours")).toThrow("not a string");
  });
});
