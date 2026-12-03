import { describe, expect, test } from "bun:test";

import { createReplayWindow, REPLAY_WINDOW_SIZE } from "../../src/host/wireguard/replay-window";

describe("replay window", () => {
  test("accepts new counters in order and out of order, and refuses repeats", () => {
    const window = createReplayWindow();

    expect([0, 1, 5, 3, 2, 4].map(window.accept)).toEqual([true, true, true, true, true, true]);
    expect([3, 5, 0].map(window.accept)).toEqual([false, false, false]);
  });

  test("accepts a counter exactly REPLAY_WINDOW_SIZE behind the greatest and refuses one further back", () => {
    const greatest = 5000;
    const window = createReplayWindow();
    window.accept(greatest);

    expect(window.accept(greatest - REPLAY_WINDOW_SIZE)).toBe(true);
    expect(window.accept(greatest - REPLAY_WINDOW_SIZE - 1)).toBe(false);
  });

  test("forgets old bits after a large jump, so recent counters still count once", () => {
    const window = createReplayWindow();
    window.accept(10);

    expect(window.accept(1_000_000)).toBe(true);
    expect(window.accept(999_999)).toBe(true);
    expect(window.accept(999_999)).toBe(false);
    expect(window.accept(10)).toBe(false);
  });

  test("refuses counters that are negative or beyond exact integers", () => {
    const window = createReplayWindow();

    expect(window.accept(-1)).toBe(false);
    expect(window.accept(Number.MAX_SAFE_INTEGER + 2)).toBe(false);
  });
});
