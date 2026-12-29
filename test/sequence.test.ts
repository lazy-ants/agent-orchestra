import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import { agent } from '../src/agent.js';
import { createContext, type Step } from '../src/context.js';
import { AbortedError, GateError, HttpError } from '../src/errors.js';
import { MockLLM } from '../src/llm/mock.js';
import { gates, sequence } from '../src/patterns/sequence.js';
import { createTracer } from '../src/trace.js';

const noRetrySleep = async () => undefined;

describe('agent', () => {
  it('sends system and user messages and returns the text', async () => {
    const llm = MockLLM.scripted(['pong']);
    const out = await agent('echo', { system: 'be brief' })('ping', createContext({ llm }));
    assert.equal(out, 'pong');
    assert.deepEqual(llm.calls[0]?.messages, [
      { role: 'system', content: 'be brief' },
      { role: 'user', content: 'ping' },
    ]);
  });

  it('omits the system message when none is given and formats the prompt', async () => {
    const llm = MockLLM.scripted(['ok']);
    await agent<{ id: number }>('lookup', { prompt: (input) => `ticket #${input.id}` })({ id: 7 }, createContext({ llm }));
    assert.deepEqual(llm.calls[0]?.messages, [{ role: 'user', content: 'ticket #7' }]);
  });

  it('passes generation parameters and the abort signal', async () => {
    const llm = MockLLM.scripted(['ok']);
    const controller = new AbortController();
    await agent('p', { maxTokens: 20, temperature: 0 })('x', createContext({ llm, signal: controller.signal }));
    assert.equal(llm.calls[0]?.maxTokens, 20);
    assert.equal(llm.calls[0]?.temperature, 0);
    assert.equal(llm.calls[0]?.signal, controller.signal);
  });

  it('retries transient errors and traces the retry', async () => {
    const llm = MockLLM.scripted([new HttpError(503, 'busy'), 'recovered']);
    const tracer = createTracer();
    const out = await agent('flaky', { retry: { sleep: noRetrySleep } })('x', createContext({ llm, tracer }));
    assert.equal(out, 'recovered');
    const retryEvent = tracer.events.find((e) => e.kind === 'retry');
    assert.equal(retryEvent?.data?.attempt, 1);
    assert.match(String(retryEvent?.data?.error), /busy/);
  });

  it('does not retry when retry is disabled', async () => {
    const llm = MockLLM.scripted([new HttpError(503, 'busy'), 'never']);
    await assert.rejects(agent('once', { retry: false })('x', createContext({ llm })), HttpError);
    assert.equal(llm.callCount, 1);
  });

  it('does not retry permanent errors', async () => {
    const llm = MockLLM.scripted([new HttpError(401, 'bad key'), 'never']);
    await assert.rejects(agent('auth', { retry: { sleep: noRetrySleep } })('x', createContext({ llm })), /bad key/);
    assert.equal(llm.callCount, 1);
  });

  it('records token usage on the span', async () => {
    const llm = MockLLM.scripted([{ text: 'a', usage: { inputTokens: 11, outputTokens: 4 } }]);
    const tracer = createTracer();
    await agent('metered')('x', createContext({ llm, tracer }));
    const end = tracer.events.find((e) => e.type === 'end');
    assert.equal(end?.data?.inputTokens, 11);
    assert.equal(end?.data?.outputTokens, 4);
  });

  it('stops on abort', async () => {
    const llm = MockLLM.scripted(['never']);
    const controller = new AbortController();
    controller.abort();
    await assert.rejects(agent('x')('in', createContext({ llm, signal: controller.signal })), AbortedError);
  });
});

describe('sequence', () => {
  const upper: Step<string, string> = async (s) => s.toUpperCase();
  const exclaim: Step<string, string> = async (s) => `${s}!`;

  it('feeds the output of each stage into the next', async () => {
    const run = sequence('shout', [
      { name: 'upper', run: upper },
      { name: 'exclaim', run: exclaim },
    ]);
    assert.equal(await run('hi', createContext({ llm: MockLLM.scripted([]) })), 'HI!');
  });

  it('works with model calls as stages', async () => {
    const llm = MockLLM.scripted(['outline', 'article']);
    const run = sequence('write', [
      { name: 'outline', run: agent('outline') },
      { name: 'draft', run: agent('draft') },
    ]);
    assert.equal(await run('topic', createContext({ llm })), 'article');
    assert.equal(llm.calls[1]?.messages[0]?.content, 'outline');
  });

  it('returns the input for an empty chain', async () => {
    assert.equal(await sequence('noop', [])('same', createContext({ llm: MockLLM.scripted([]) })), 'same');
  });

  it('stops at a failing gate with a GateError naming the stage', async () => {
    let reached = false;
    const run = sequence('guarded', [
      { name: 'draft', run: async () => '', gate: gates.nonEmpty },
      {
        name: 'publish',
        run: async () => {
          reached = true;
          return 'done';
        },
      },
    ]);
    await assert.rejects(run('x', createContext({ llm: MockLLM.scripted([]) })), (e: unknown) => e instanceof GateError && e.stage === 'draft' && /empty/.test(e.message));
    assert.equal(reached, false);
  });

  it('re-runs a stage while its gate rejects and attempts remain', async () => {
    let calls = 0;
    const run = sequence('retrying', [
      {
        name: 'draft',
        run: async () => (++calls < 3 ? 'bad' : 'good'),
        gate: gates.matches(/good/, '"good"'),
        maxAttempts: 3,
      },
    ]);
    assert.equal(await run('x', createContext({ llm: MockLLM.scripted([]) })), 'good');
    assert.equal(calls, 3);
  });

  it('gives up when attempts are used up', async () => {
    let calls = 0;
    const run = sequence('hopeless', [{ name: 's', run: async () => (calls++, 'bad'), gate: () => 'never good enough', maxAttempts: 2 }]);
    await assert.rejects(run('x', createContext({ llm: MockLLM.scripted([]) })), /never good enough/);
    assert.equal(calls, 2);
  });

  it('supports asynchronous gates', async () => {
    const run = sequence('async-gate', [{ name: 's', run: async () => 'ok', gate: async () => true as const }]);
    assert.equal(await run('x', createContext({ llm: MockLLM.scripted([]) })), 'ok');
  });

  it('propagates stage errors unchanged', async () => {
    const run = sequence('failing', [
      {
        name: 'boom',
        run: async () => {
          throw new Error('stage exploded');
        },
      },
    ]);
    await assert.rejects(run('x', createContext({ llm: MockLLM.scripted([]) })), /stage exploded/);
  });

  it('checks for abort between stages', async () => {
    const controller = new AbortController();
    let second = false;
    const run = sequence('abortable', [
      { name: 'first', run: async () => (controller.abort(), 'a') },
      { name: 'second', run: async () => ((second = true), 'b') },
    ]);
    await assert.rejects(run('x', createContext({ llm: MockLLM.scripted([]), signal: controller.signal })), AbortedError);
    assert.equal(second, false);
  });

  it('nests stage spans under the sequence span and traces gate failures', async () => {
    const tracer = createTracer();
    const run = sequence('traced', [{ name: 'a', run: upper, gate: () => 'nope' }]);
    await assert.rejects(run('x', createContext({ llm: MockLLM.scripted([]), tracer })));
    const outer = tracer.events.find((e) => e.name === 'traced' && e.type === 'start');
    const inner = tracer.events.find((e) => e.name === 'a' && e.type === 'start');
    assert.equal(inner?.parentId, outer?.id);
    assert.equal(tracer.events.find((e) => e.kind === 'gate')?.data?.reason, 'nope');
  });
});

describe('gates', () => {
  it('nonEmpty rejects whitespace', () => {
    assert.equal(gates.nonEmpty('  \n'), 'output is empty');
    assert.equal(gates.nonEmpty('x'), true);
  });

  it('maxChars enforces the limit', () => {
    assert.equal(gates.maxChars(3)('abc'), true);
    assert.match(String(gates.maxChars(3)('abcd')), /4 characters, the limit is 3/);
  });

  it('matches describes the expectation', () => {
    assert.equal(gates.matches(/^\d+$/)('123'), true);
    assert.match(String(gates.matches(/^\d+$/, 'digits only')('a1')), /digits only/);
  });

  it('matches works repeatedly with global patterns', () => {
    const gate = gates.matches(/ok/g);
    assert.deepEqual([gate('ok'), gate('ok'), gate('ok')], [true, true, true]);
  });

  it('all returns the first rejection', async () => {
    const check = gates.all<string>(gates.nonEmpty, gates.maxChars(2), gates.matches(/a/));
    assert.equal(await check('ab'), true);
    assert.match(String(await check('')), /empty/);
    assert.match(String(await check('abc')), /limit is 2/);
    assert.match(String(await check('bb')), /does not match/);
  });
});
