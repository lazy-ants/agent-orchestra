import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import { sleep } from '../src/abort.js';
import { createContext, type Step } from '../src/context.js';
import { AbortedError, FanOutError, TimeoutError } from '../src/errors.js';
import { MockLLM } from '../src/llm/mock.js';
import { fanOut, outputList, parallel } from '../src/patterns/parallel.js';
import { createTracer } from '../src/trace.js';

const ctx = () => createContext({ llm: MockLLM.scripted([]) });
const delayed =
  (ms: number, value: string): Step<string, string> =>
  async (_input, c) => {
    await sleep(ms, c.signal);
    return value;
  };
const failing =
  (message: string, ms = 0): Step<string, string> =>
  async (_input, c) => {
    await sleep(ms, c.signal);
    throw new Error(message);
  };

describe('parallel', () => {
  it('runs all tasks on the same input and returns outputs in task order', async () => {
    const run = parallel<string, string>('p', {
      slow: delayed(30, 'S'),
      fast: delayed(1, 'F'),
      echo: async (input) => input,
    });
    const result = await run('in', ctx());
    assert.deepEqual(Object.keys(result.outputs), ['slow', 'fast', 'echo']);
    assert.deepEqual(result.outputs, { slow: 'S', fast: 'F', echo: 'in' });
    assert.deepEqual(result.failures, {});
  });

  it('runs tasks concurrently', async () => {
    const start = Date.now();
    await parallel<string, string>('p', { a: delayed(60, 'a'), b: delayed(60, 'b'), c: delayed(60, 'c') })('x', ctx());
    assert.ok(Date.now() - start < 150, 'three 60 ms tasks should overlap');
  });

  it('honours the concurrency limit', async () => {
    let running = 0;
    let peak = 0;
    const task: Step<string, string> = async (_i, c) => {
      peak = Math.max(peak, ++running);
      await sleep(15, c.signal);
      running--;
      return 'ok';
    };
    const tasks = Object.fromEntries(Array.from({ length: 6 }, (_, i) => [`t${i}`, task]));
    const result = await parallel<string, string>('limited', tasks, { concurrency: 2 })('x', ctx());
    assert.equal(Object.keys(result.outputs).length, 6);
    assert.equal(peak, 2);
  });

  it('handles an empty task list', async () => {
    assert.deepEqual(await parallel('empty', {})('x', ctx()), { outputs: {}, failures: {} });
  });

  it('fails fast: the first failure cancels the others and throws FanOutError', async () => {
    let cancelled = false;
    const long: Step<string, string> = async (_i, c) => {
      try {
        await sleep(500, c.signal);
      } catch (error) {
        cancelled = true;
        throw error;
      }
      return 'late';
    };
    const start = Date.now();
    await assert.rejects(
      parallel<string, string>('ff', { long, bad: failing('boom', 10) })('x', ctx()),
      (e: unknown) => e instanceof FanOutError && /task "bad" failed: boom/.test(e.message) && Object.keys(e.failures).join() === 'bad',
    );
    assert.equal(cancelled, true);
    assert.ok(Date.now() - start < 300);
  });

  it('does not start queued tasks after a failure', async () => {
    const started: string[] = [];
    const task = (name: string, fail: boolean): Step<string, string> => async () => {
      started.push(name);
      if (fail) throw new Error('x');
      return name;
    };
    await assert.rejects(parallel<string, string>('q', { a: task('a', true), b: task('b', false), c: task('c', false) }, { concurrency: 1 })('x', ctx()));
    assert.deepEqual(started, ['a']);
  });

  it('collects failures when asked to', async () => {
    const result = await parallel<string, string>('c', { good: delayed(1, 'yes'), bad: failing('nope') }, { onFailure: 'collect' })('x', ctx());
    assert.deepEqual(result.outputs, { good: 'yes' });
    assert.equal(result.failures.bad?.message, 'nope');
  });

  it('requires a minimum number of successes when collecting', async () => {
    const tasks = { a: failing('1'), b: failing('2'), c: delayed(1, 'ok') };
    await assert.rejects(parallel<string, string>('m', tasks, { onFailure: 'collect', minSuccesses: 2 })('x', ctx()), /only 1 of 3 tasks succeeded, 2 required/);
    const ok = await parallel<string, string>('m', tasks, { onFailure: 'collect', minSuccesses: 1 })('x', ctx());
    assert.deepEqual(Object.keys(ok.outputs), ['c']);
  });

  it('fails collect mode when every task fails (default minimum of one)', async () => {
    await assert.rejects(parallel<string, string>('all-bad', { a: failing('1'), b: failing('2') }, { onFailure: 'collect' })('x', ctx()), FanOutError);
  });

  it('applies the timeout per task', async () => {
    const result = await parallel<string, string>('t', { slow: delayed(300, 'S'), fast: delayed(1, 'F') }, { onFailure: 'collect', timeoutMs: 40 })('x', ctx());
    assert.deepEqual(result.outputs, { fast: 'F' });
    assert.ok(result.failures.slow instanceof TimeoutError);
  });

  it('turns a timeout into a FanOutError in fail mode', async () => {
    await assert.rejects(parallel<string, string>('t', { slow: delayed(300, 'S') }, { timeoutMs: 20 })('x', ctx()), (e: unknown) => e instanceof FanOutError && e.cause instanceof TimeoutError);
  });

  it('stops everything when the caller aborts', async () => {
    const controller = new AbortController();
    setTimeout(() => controller.abort(), 15);
    await assert.rejects(
      parallel<string, string>('a', { x: delayed(500, 'x'), y: delayed(500, 'y') })('in', createContext({ llm: MockLLM.scripted([]), signal: controller.signal })),
      AbortedError,
    );
  });

  it('does not wait for a task that ignores the signal', async () => {
    const stuck: Step<string, string> = () => new Promise(() => undefined);
    await assert.rejects(parallel('p', { stuck, bad: failing('boom', 5) })('in', ctx()), (e: unknown) => e instanceof FanOutError && /task "bad" failed: boom/.test(e.message));

    const controller = new AbortController();
    setTimeout(() => controller.abort(), 5);
    await assert.rejects(parallel('p', { stuck })('in', createContext({ llm: MockLLM.scripted([]), signal: controller.signal })), AbortedError);
  });

  it('refuses to start when already aborted', async () => {
    const controller = new AbortController();
    controller.abort();
    let ran = false;
    await assert.rejects(
      parallel<string, string>('a', { x: async () => ((ran = true), 'x') })('in', createContext({ llm: MockLLM.scripted([]), signal: controller.signal })),
      AbortedError,
    );
    assert.equal(ran, false);
  });

  it('traces the group and every task as nested spans', async () => {
    const tracer = createTracer();
    await parallel<string, string>('group', { a: delayed(1, 'a'), b: delayed(1, 'b') })('x', createContext({ llm: MockLLM.scripted([]), tracer }));
    const group = tracer.events.find((e) => e.name === 'group' && e.type === 'start');
    const children = tracer.events.filter((e) => e.type === 'start' && e.parentId === group?.id).map((e) => e.name);
    assert.deepEqual(children.sort(), ['group/a', 'group/b']);
  });
});

describe('fanOut', () => {
  it('splits the input and processes each item', async () => {
    const run = fanOut<string, string, number>('words', {
      split: (text) => text.split(' '),
      worker: async (word) => word.length,
    });
    const result = await run('a bb ccc', ctx());
    assert.deepEqual(outputList(result), [1, 2, 3]);
    assert.deepEqual(Object.keys(result.outputs), ['item-0', 'item-1', 'item-2']);
  });

  it('supports an asynchronous split, for example a model that plans sub-questions', async () => {
    const llm = MockLLM.scripted(['q1\nq2']);
    const run = fanOut<string, string, string>('research', {
      split: async (topic) => (await llm.complete({ messages: [{ role: 'user', content: topic }] })).text.split('\n'),
      worker: async (question) => `answer to ${question}`,
    });
    assert.deepEqual(outputList(await run('topic', ctx())), ['answer to q1', 'answer to q2']);
  });

  it('handles an empty split', async () => {
    const result = await fanOut<string, string, string>('none', { split: () => [], worker: async (s) => s })('x', ctx());
    assert.deepEqual(result, { outputs: {}, failures: {} });
  });

  it('limits concurrency and tolerates failures in collect mode', async () => {
    let running = 0;
    let peak = 0;
    const run = fanOut<number, number, number>('nums', {
      split: (n) => Array.from({ length: n }, (_, i) => i),
      worker: async (i, c) => {
        peak = Math.max(peak, ++running);
        await sleep(10, c.signal);
        running--;
        if (i === 3) throw new Error('three is unlucky');
        return i * 2;
      },
      concurrency: 3,
      onFailure: 'collect',
    });
    const result = await run(8, ctx());
    assert.equal(peak, 3);
    assert.equal(Object.keys(result.outputs).length, 7);
    assert.match(result.failures['item-3']?.message ?? '', /unlucky/);
  });
});
