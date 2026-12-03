/** Replay protection for transport counters (whitepaper section 5.4.6), sized like the Linux implementation:
 *  a 2048-bit window, one 32-bit word of which is slack so the window can advance without clearing live bits. */

const WORD_BITS = 32;
const WINDOW_WORDS = 64;

/** How far behind the greatest counter seen a counter may still be accepted. */
export const REPLAY_WINDOW_SIZE = (WINDOW_WORDS - 1) * WORD_BITS;

export interface ReplayWindow {
  /** Records `counter`; true when it is new and inside the window, false for a replay or a stale counter. */
  readonly accept: (counter: number) => boolean;
}

export const createReplayWindow = (): ReplayWindow => {
  const bitmap = new Uint32Array(WINDOW_WORDS);
  let greatest = -1;

  const advanceTo = (counter: number): void => {
    const currentWord = Math.floor(greatest / WORD_BITS);
    const wordsToClear = Math.min(Math.floor(counter / WORD_BITS) - currentWord, WINDOW_WORDS);

    for (let step = 1; step <= wordsToClear; step++) {
      bitmap[(currentWord + step) % WINDOW_WORDS] = 0;
    }

    greatest = counter;
  };

  const accept = (counter: number): boolean => {
    if (!Number.isSafeInteger(counter) || counter < 0) {
      return false;
    }

    if (counter > greatest) {
      advanceTo(counter);
    } else if (greatest - counter > REPLAY_WINDOW_SIZE) {
      return false;
    }

    const word = Math.floor(counter / WORD_BITS) % WINDOW_WORDS;
    const bit = 1 << counter % WORD_BITS;
    const bits = bitmap[word] ?? 0;

    if ((bits & bit) !== 0) {
      return false;
    }

    bitmap[word] = bits | bit;
    return true;
  };

  return { accept };
};
