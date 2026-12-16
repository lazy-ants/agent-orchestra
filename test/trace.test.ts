import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import { createContext, withSignal } from '../src/context.js';
import { createTracer, noopTracer, type TraceEvent } from '../src/trace.js';
import type { LLM } from '../src/types.js';

const llm: LLM = { complete: async () => ({ text: '', usage: { inputTokens: 0, outputTokens: 0 } }) };

function fakeClock(): () => number {
  let t = 1_000;
  return () => (t += 10);
}

describe('createTracer', () => {
  it('records start and end events with duration', async () => {
    const tracer = createTracer({ now: fakeClock() });
    const result = await tracer.span('step', 'work', async () => 42);
    assert.equal(result, 42);
    assert.deepEqual(
      tracer.events.map((e) => [e.type, e.kind, e.name]),
      [
        ['start', 'step', 'work'],
        ['end', 'step', 'work'],
      ],
    );
    assert.equal(tracer.events[1]?.durationMs, 10);
  });

  it('nests spans, including across awaits and parallel branches', async () => {
    const tracer = createTracer();
    await tracer.span('step', 'outer', async () => {
      await Promise.all([
        tracer.span('step', 'a', async () => {
          await new Promise((r) => setTimeout(r, 5));
          tracer.event('event', 'inside-a');
        }),
        tracer.span('step', 'b', async () => undefined),
      ]);
    });
    const byName = (name: string) => tracer.events.find((e) => e.name === name && e.type !== 'end');
    const outer = byName('outer');
    assert.equal(outer?.parentId, undefined);
    assert.equal(byName('a')?.parentId, outer?.id);
    assert.equal(byName('b')?.parentId, outer?.id);
    assert.equal(byName('inside-a')?.parentId, byName('a')?.id);
  });

  it('reports errors and rethrows them', async () => {
    const tracer = createTracer();
    await assert.rejects(
      tracer.span('llm', 'call', async () => {
        throw new Error('provider down');
      }),
      /provider down/,
    );
    const last = tracer.events.at(-1);
    assert.equal(last?.type, 'error');
    assert.equal(last?.error, 'provider down');
  });

  it('adds attributes set during the span to the end event', async () => {
    const tracer = createTracer();
    await tracer.span('llm', 'call', async (span) => span.set({ inputTokens: 12 }), { model: 'm' });
    assert.deepEqual(tracer.events[0]?.data, { model: 'm' });
    assert.deepEqual(tracer.events[1]?.data, { model: 'm', inputTokens: 12 });
  });

  it('forwards every event to onEvent', async () => {
    const seen: TraceEvent[] = [];
    const tracer = createTracer({ onEvent: (e) => seen.push(e) });
    await tracer.span('step', 's', async () => tracer.event('budget', 'checked'));
    assert.equal(seen.length, 3);
  });

  it('drops the oldest events beyond maxEvents', async () => {
    const tracer = createTracer({ maxEvents: 3 });
    for (let i = 0; i < 5; i++) tracer.event('event', `e${i}`);
    assert.deepEqual(
      tracer.events.map((e) => e.name),
      ['e2', 'e3', 'e4'],
    );
  });

  it('clears recorded events', () => {
    const tracer = createTracer();
    tracer.event('event', 'x');
    tracer.clear();
    assert.equal(tracer.events.length, 0);
  });
});

describe('noopTracer', () => {
  it('runs the function and returns its value', async () => {
    assert.equal(await noopTracer.span('step', 'x', async () => 'v'), 'v');
    noopTracer.event('event', 'ignored');
  });
});

describe('createContext', () => {
  it('defaults to the no-op tracer and no signal', () => {
    const ctx = createContext({ llm });
    assert.equal(ctx.tracer, noopTracer);
    assert.equal('signal' in ctx, false);
  });

  it('replaces or removes the signal without mutating the original', () => {
    const controller = new AbortController();
    const ctx = createContext({ llm });
    const withIt = withSignal(ctx, controller.signal);
    assert.equal(withIt.signal, controller.signal);
    assert.equal('signal' in withSignal(withIt, undefined), false);
    assert.equal('signal' in ctx, false);
  });
});
