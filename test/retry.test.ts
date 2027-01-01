import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import { AbortedError, BudgetExceededError, HttpError, TimeoutError } from '../src/errors.js';
import { computeDelay, isRetryable, retry } from '../src/retry.js';

const noSleep = async () => undefined;

describe('computeDelay', () => {
  it('grows exponentially without jitter', () => {
    const opts = { jitter: 'none' as const, baseDelayMs: 100 };
    assert.deepEqual([1, 2, 3, 4].map((n) => computeDelay(n, opts)), [100, 200, 400, 800]);
  });

  it('caps the delay', () => {
    assert.equal(computeDelay(10, { jitter: 'none', baseDelayMs: 100, maxDelayMs: 500 }), 500);
  });

  it('applies full jitter between 0 and the delay', () => {
    assert.equal(computeDelay(2, { baseDelayMs: 100, random: () => 0 }), 0);
    assert.equal(computeDelay(2, { baseDelayMs: 100, random: () => 0.5 }), 100);
  });

  it('applies equal jitter between half and the whole delay', () => {
    assert.equal(computeDelay(1, { baseDelayMs: 100, jitter: 'equal', random: () => 0 }), 50);
    assert.equal(computeDelay(1, { baseDelayMs: 100, jitter: 'equal', random: () => 0.999 }) < 100, true);
  });

  it('honours a custom growth factor', () => {
    assert.equal(computeDelay(3, { baseDelayMs: 10, factor: 3, jitter: 'none' }), 90);
  });
});

describe('isRetryable', () => {
  it('retries transient failures', () => {
    assert.equal(isRetryable(new HttpError(503, 'x')), true);
    assert.equal(isRetryable(new HttpError(429, 'x')), true);
    assert.equal(isRetryable(new TimeoutError(10)), true);
  });

  it('does not retry client errors, aborts, budgets or unknown errors', () => {
    assert.equal(isRetryable(new HttpError(400, 'x')), false);
    assert.equal(isRetryable(new AbortedError('x')), false);
    assert.equal(isRetryable(new BudgetExceededError('tokens', 1, 2)), false);
    assert.equal(isRetryable(new Error('bug')), false);
  });
});

describe('retry', () => {
  it('returns immediately on success', async () => {
    let calls = 0;
    assert.equal(
      await retry(async () => {
        calls++;
        return 'ok';
      }),
      'ok',
    );
    assert.equal(calls, 1);
  });

  it('retries transient errors until success and reports each retry', async () => {
    const infos: number[] = [];
    let calls = 0;
    const result = await retry(
      async (attempt) => {
        calls++;
        if (attempt < 3) throw new HttpError(503, 'busy');
        return attempt;
      },
      { sleep: noSleep, jitter: 'none', baseDelayMs: 10, onRetry: (i) => infos.push(i.delayMs) },
    );
    assert.equal(result, 3);
    assert.equal(calls, 3);
    assert.deepEqual(infos, [10, 20]);
  });

  it('gives up after the configured retries and throws the last error', async () => {
    let calls = 0;
    await assert.rejects(
      retry(
        async () => {
          calls++;
          throw new HttpError(500, `fail ${calls}`);
        },
        { retries: 2, sleep: noSleep },
      ),
      /fail 3/,
    );
    assert.equal(calls, 3);
  });

  it('does not retry non-retryable errors', async () => {
    let calls = 0;
    await assert.rejects(
      retry(
        async () => {
          calls++;
          throw new Error('bug');
        },
        { sleep: noSleep },
      ),
      /bug/,
    );
    assert.equal(calls, 1);
  });

  it('supports a custom shouldRetry', async () => {
    let calls = 0;
    const result = await retry(
      async () => {
        calls++;
        if (calls < 2) throw new Error('flaky');
        return 'done';
      },
      { sleep: noSleep, shouldRetry: (e) => e instanceof Error && e.message === 'flaky' },
    );
    assert.equal(result, 'done');
  });

  it('stops when the signal is aborted during the backoff', async () => {
    const controller = new AbortController();
    let calls = 0;
    await assert.rejects(
      retry(
        async () => {
          calls++;
          throw new HttpError(503, 'busy');
        },
        { signal: controller.signal, baseDelayMs: 1_000, jitter: 'none', onRetry: () => setTimeout(() => controller.abort(), 5) },
      ),
      AbortedError,
    );
    assert.equal(calls, 1);
  });

  it('does not start when the signal is already aborted', async () => {
    const controller = new AbortController();
    controller.abort();
    let calls = 0;
    await assert.rejects(
      retry(
        async () => {
          calls++;
        },
        { signal: controller.signal },
      ),
      AbortedError,
    );
    assert.equal(calls, 0);
  });

  it('allows zero retries', async () => {
    let calls = 0;
    await assert.rejects(
      retry(
        async () => {
          calls++;
          throw new HttpError(503, 'x');
        },
        { retries: 0, sleep: noSleep },
      ),
      HttpError,
    );
    assert.equal(calls, 1);
  });
});

describe('retry with Retry-After', () => {
  const delaysFor = async (retryAfterMs: number | undefined, maxDelayMs?: number) => {
    const waited: number[] = [];
    await retry(
      async (attempt) => {
        if (attempt === 1) throw new HttpError(429, 'slow down', { retryAfterMs });
      },
      { jitter: 'none', baseDelayMs: 100, ...(maxDelayMs === undefined ? {} : { maxDelayMs }), sleep: async (ms) => void waited.push(ms) },
    );
    return waited;
  };

  it('waits at least as long as the provider asks', async () => {
    assert.deepEqual(await delaysFor(3_000), [3_100]);
    assert.deepEqual(await delaysFor(0), [100]);
    assert.deepEqual(await delaysFor(undefined), [100]);
  });

  it('never waits longer than maxDelayMs', async () => {
    assert.deepEqual(await delaysFor(3_600_000), [10_000]);
    assert.deepEqual(await delaysFor(3_000, 500), [500]);
  });
});
