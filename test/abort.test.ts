import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import { abortReason, linkSignals, raceAbort, sleep, startTimer, throwIfAborted, withTimeout } from '../src/abort.js';
import { AbortedError, BudgetExceededError, HttpError, TimeoutError, toError } from '../src/errors.js';

describe('errors', () => {
  it('names errors after their class', () => {
    assert.equal(new AbortedError('x').name, 'AbortedError');
    assert.equal(new TimeoutError(5, 'job').message, 'job timed out after 5 ms');
  });

  it('describes the exceeded budget', () => {
    const error = new BudgetExceededError('tokens', 100, 120);
    assert.equal(error.kind, 'tokens');
    assert.match(error.message, /used 120 of 100/);
  });

  it('marks transient HTTP statuses as retryable', () => {
    for (const status of [0, 408, 429, 500, 503]) assert.equal(new HttpError(status, 'x').retryable, true);
    for (const status of [400, 401, 404]) assert.equal(new HttpError(status, 'x').retryable, false);
  });

  it('wraps non-error values', () => {
    assert.equal(toError('boom').message, 'boom');
    const original = new Error('kept');
    assert.equal(toError(original), original);
  });
});

describe('abortReason / throwIfAborted', () => {
  it('does nothing without a signal or when not aborted', () => {
    throwIfAborted(undefined);
    throwIfAborted(new AbortController().signal);
  });

  it('throws an AbortedError for a plain abort', () => {
    const controller = new AbortController();
    controller.abort();
    assert.throws(() => throwIfAborted(controller.signal), AbortedError);
  });

  it('keeps library errors used as the abort reason', () => {
    const controller = new AbortController();
    const reason = new TimeoutError(10);
    controller.abort(reason);
    assert.equal(abortReason(controller.signal), reason);
  });
});

describe('linkSignals', () => {
  it('aborts when a parent aborts and carries the reason', () => {
    const parent = new AbortController();
    const link = linkSignals(parent.signal, undefined);
    assert.equal(link.signal.aborted, false);
    parent.abort(new Error('stop'));
    assert.equal(link.signal.aborted, true);
    assert.equal((link.signal.reason as Error).message, 'stop');
  });

  it('is aborted immediately when a parent is already aborted', () => {
    const parent = new AbortController();
    parent.abort();
    assert.equal(linkSignals(parent.signal).signal.aborted, true);
  });

  it('can be aborted without touching the parent', () => {
    const parent = new AbortController();
    const link = linkSignals(parent.signal);
    link.abort();
    assert.equal(link.signal.aborted, true);
    assert.equal(parent.signal.aborted, false);
  });

  it('stops listening after dispose', () => {
    const parent = new AbortController();
    const link = linkSignals(parent.signal);
    link.dispose();
    parent.abort();
    assert.equal(link.signal.aborted, false);
  });
});

describe('raceAbort', () => {
  it('resolves with the promise value', async () => {
    assert.equal(await raceAbort(new AbortController().signal, Promise.resolve(7)), 7);
  });

  it('rejects when the signal aborts before the promise settles', async () => {
    const controller = new AbortController();
    const slow = new Promise<number>((resolve) => setTimeout(() => resolve(1), 200));
    setTimeout(() => controller.abort(), 10);
    await assert.rejects(raceAbort(controller.signal, slow), AbortedError);
  });

  it('rejects immediately for an aborted signal', async () => {
    const controller = new AbortController();
    controller.abort();
    await assert.rejects(raceAbort(controller.signal, Promise.resolve(1)), AbortedError);
  });

  it('propagates rejections of the promise', async () => {
    await assert.rejects(raceAbort(new AbortController().signal, Promise.reject(new Error('bad'))), /bad/);
  });
});

describe('withTimeout', () => {
  it('returns the result when fast enough', async () => {
    assert.equal(await withTimeout(100, undefined, async () => 'ok'), 'ok');
  });

  it('throws a TimeoutError and aborts the inner signal on timeout', async () => {
    let inner: AbortSignal | undefined;
    await assert.rejects(
      withTimeout(
        20,
        undefined,
        async (signal) => {
          inner = signal;
          await sleep(500, signal);
        },
        'slow job',
      ),
      (error: unknown) => error instanceof TimeoutError && /slow job timed out after 20 ms/.test(error.message),
    );
    assert.equal(inner?.aborted, true);
  });

  it('times out even when the function ignores the signal', async () => {
    await assert.rejects(
      withTimeout(20, undefined, () => new Promise<void>((resolve) => setTimeout(resolve, 300))),
      TimeoutError,
    );
  });

  it('follows the parent signal', async () => {
    const parent = new AbortController();
    setTimeout(() => parent.abort(), 10);
    await assert.rejects(withTimeout(1_000, parent.signal, (signal) => sleep(500, signal)), AbortedError);
  });

  it('refuses to start when the parent is already aborted', async () => {
    const parent = new AbortController();
    parent.abort();
    let started = false;
    await assert.rejects(
      withTimeout(100, parent.signal, async () => {
        started = true;
      }),
      AbortedError,
    );
    assert.equal(started, false);
  });
});

describe('sleep', () => {
  it('resolves after the delay', async () => {
    const start = Date.now();
    await sleep(25);
    assert.ok(Date.now() - start >= 20);
  });

  it('rejects when aborted while sleeping', async () => {
    const controller = new AbortController();
    setTimeout(() => controller.abort(), 10);
    await assert.rejects(sleep(1_000, controller.signal), AbortedError);
  });

  it('rejects immediately for an aborted signal', async () => {
    const controller = new AbortController();
    controller.abort();
    await assert.rejects(sleep(1_000, controller.signal), AbortedError);
  });
});

describe('limits longer than a timer supports', () => {
  it('do not expire at once', async () => {
    for (const ms of [Infinity, 2 ** 31]) assert.equal(await withTimeout(ms, undefined, async () => (await sleep(20), 'done')), 'done');
  });

  it('a timer expires, and a cancelled one does not', async () => {
    const expired: string[] = [];
    startTimer(5, () => expired.push('kept'));
    startTimer(5, () => expired.push('cancelled'))();
    await sleep(30);
    assert.deepEqual(expired, ['kept']);
  });
});
