import { AbortedError, OrchestraError, TimeoutError } from './errors.js';

/** Turns the reason of an aborted signal into an error, keeping library errors as they are. */
export function abortReason(signal: AbortSignal): Error {
  const reason: unknown = signal.reason;
  if (reason instanceof OrchestraError) return reason;
  const message = reason instanceof Error ? reason.message : 'aborted';
  return new AbortedError(message, { cause: reason });
}

export function throwIfAborted(signal?: AbortSignal): void {
  if (signal?.aborted) throw abortReason(signal);
}

export interface LinkedSignal {
  signal: AbortSignal;
  /** Aborts the linked signal without touching the parents. */
  abort(reason?: unknown): void;
  /** Removes the listeners added to the parent signals. */
  dispose(): void;
}

/** Creates a signal that aborts when any of the given signals aborts. */
export function linkSignals(...parents: Array<AbortSignal | undefined>): LinkedSignal {
  const controller = new AbortController();
  const cleanups: Array<() => void> = [];
  for (const parent of parents) {
    if (!parent) continue;
    if (parent.aborted) {
      controller.abort(parent.reason);
      break;
    }
    const onAbort = () => {
      if (!controller.signal.aborted) controller.abort(parent.reason);
    };
    parent.addEventListener('abort', onAbort, { once: true });
    cleanups.push(() => parent.removeEventListener('abort', onAbort));
  }
  return {
    signal: controller.signal,
    abort: (reason) => {
      if (!controller.signal.aborted) controller.abort(reason);
    },
    dispose: () => cleanups.forEach((cleanup) => cleanup()),
  };
}

/** Rejects as soon as the signal aborts, even if the promise itself ignores the signal. */
export function raceAbort<T>(signal: AbortSignal, promise: Promise<T>): Promise<T> {
  return new Promise<T>((resolve, reject) => {
    if (signal.aborted) {
      promise.catch(() => undefined);
      reject(abortReason(signal));
      return;
    }
    const onAbort = () => reject(abortReason(signal));
    signal.addEventListener('abort', onAbort, { once: true });
    promise.then(
      (value) => {
        signal.removeEventListener('abort', onAbort);
        resolve(value);
      },
      (error: unknown) => {
        signal.removeEventListener('abort', onAbort);
        reject(error);
      },
    );
  });
}

/** Runs `fn` with a signal that aborts on timeout or when the parent signal aborts. */
export async function withTimeout<T>(
  ms: number,
  parent: AbortSignal | undefined,
  fn: (signal: AbortSignal) => Promise<T>,
  label = 'operation',
): Promise<T> {
  throwIfAborted(parent);
  const link = linkSignals(parent);
  const timer = setTimeout(() => link.abort(new TimeoutError(ms, label)), ms);
  try {
    return await raceAbort(link.signal, (async () => fn(link.signal))());
  } finally {
    clearTimeout(timer);
    link.dispose();
  }
}

/** Resolves after `ms`, or rejects early when the signal aborts. */
export function sleep(ms: number, signal?: AbortSignal): Promise<void> {
  return new Promise<void>((resolve, reject) => {
    if (signal?.aborted) {
      reject(abortReason(signal));
      return;
    }
    const onAbort = () => {
      clearTimeout(timer);
      reject(abortReason(signal as AbortSignal));
    };
    const timer = setTimeout(() => {
      signal?.removeEventListener('abort', onAbort);
      resolve();
    }, ms);
    signal?.addEventListener('abort', onAbort, { once: true });
  });
}
