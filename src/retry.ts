import { sleep as abortableSleep, throwIfAborted } from './abort.js';
import { AbortedError, BudgetExceededError, GuardrailError, HttpError, TimeoutError } from './errors.js';

const DEFAULT_MAX_DELAY_MS = 10_000;

export interface RetryInfo {
  /** The attempt that just failed, starting at 1. */
  attempt: number;
  delayMs: number;
  error: unknown;
}

export interface RetryOptions {
  /** Retries after the first attempt. Default 3, so at most 4 attempts. */
  retries?: number;
  /** Delay before the first retry. Default 200 ms. */
  baseDelayMs?: number;
  /** Upper bound for a single delay, also when the provider asks for a longer one. Default 10 000 ms. */
  maxDelayMs?: number;
  /** Growth factor per attempt. Default 2. */
  factor?: number;
  /** `full` picks uniformly in [0, delay], `equal` in [delay/2, delay], `none` uses the delay as is. Default `full`. */
  jitter?: 'full' | 'equal' | 'none';
  shouldRetry?: (error: unknown, attempt: number) => boolean;
  signal?: AbortSignal;
  onRetry?: (info: RetryInfo) => void;
  /** Injectable for tests. */
  sleep?: (ms: number, signal?: AbortSignal) => Promise<void>;
  /** Injectable for tests; must return a value in [0, 1). */
  random?: () => number;
}

/** Retries transient failures only: network errors, rate limits, 5xx and timeouts. */
export function isRetryable(error: unknown): boolean {
  if (error instanceof AbortedError || error instanceof BudgetExceededError || error instanceof GuardrailError) {
    return false;
  }
  if (error instanceof HttpError) return error.retryable;
  return error instanceof TimeoutError;
}

/** Delay before retry number `attempt` (1 = first retry), without jitter applied past the cap. */
export function computeDelay(
  attempt: number,
  options: Pick<RetryOptions, 'baseDelayMs' | 'maxDelayMs' | 'factor' | 'jitter' | 'random'> = {},
): number {
  const base = options.baseDelayMs ?? 200;
  const max = options.maxDelayMs ?? DEFAULT_MAX_DELAY_MS;
  const factor = options.factor ?? 2;
  const capped = Math.min(max, base * factor ** (attempt - 1));
  const random = options.random ?? Math.random;
  switch (options.jitter ?? 'full') {
    case 'none':
      return capped;
    case 'equal':
      return capped / 2 + random() * (capped / 2);
    default:
      return random() * capped;
  }
}

export async function retry<T>(fn: (attempt: number) => Promise<T>, options: RetryOptions = {}): Promise<T> {
  const retries = options.retries ?? 3;
  const shouldRetry = options.shouldRetry ?? isRetryable;
  const sleep = options.sleep ?? abortableSleep;
  for (let attempt = 1; ; attempt++) {
    throwIfAborted(options.signal);
    try {
      return await fn(attempt);
    } catch (error) {
      if (attempt > retries || !shouldRetry(error, attempt)) throw error;
      const backoff = computeDelay(attempt, options);
      const asked = error instanceof HttpError ? error.retryAfterMs : undefined;
      // The backoff is added so that parallel tasks do not all return at the same moment.
      const delayMs = asked === undefined ? backoff : Math.min(asked + backoff, options.maxDelayMs ?? DEFAULT_MAX_DELAY_MS);
      options.onRetry?.({ attempt, delayMs, error });
      await sleep(delayMs, options.signal);
    }
  }
}
