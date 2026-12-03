export class TimeoutError extends Error {}

/** Settles like `promise`, or rejects with a TimeoutError after `timeoutMs`. A result that arrives after the timeout
 *  goes to `onLateResult`, so a resource it holds can be released. */
export const withTimeout = <T>(
  promise: Promise<T>,
  timeoutMs: number,
  what: string,
  onLateResult: (value: T) => void = () => undefined,
): Promise<T> =>
  new Promise<T>((resolve, reject) => {
    let timedOut = false;
    const timer = setTimeout(() => {
      timedOut = true;
      reject(new TimeoutError(`${what} timed out after ${timeoutMs} ms`));
    }, timeoutMs);

    promise.then(
      (value) => {
        clearTimeout(timer);

        if (timedOut) {
          onLateResult(value);
          return;
        }

        resolve(value);
      },
      (cause: unknown) => {
        clearTimeout(timer);
        reject(cause);
      },
    );
  });

export const describeError = (cause: unknown): string => (cause instanceof Error ? cause.message : String(cause));
