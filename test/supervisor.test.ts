import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import { sleep } from '../src/abort.js';
import { createContext } from '../src/context.js';
import { AbortedError, OrchestraError } from '../src/errors.js';
import { MockLLM } from '../src/llm/mock.js';
import { formatHistory, llmPlanner, supervisor, type Decision, type Planner, type Worker } from '../src/patterns/supervisor.js';
import { createTracer } from '../src/trace.js';

const ctx = (llm = MockLLM.scripted([])) => createContext({ llm });

/** A planner that plays back a fixed list of decisions. */
const playback = (decisions: Decision[]): Planner => {
  let i = 0;
  return async () => decisions[i++] ?? { action: 'finish', output: 'out of script' };
};
const delegate = (worker: string, input = 'go'): Decision => ({ action: 'delegate', worker, input });
const finish = (output: string): Decision => ({ action: 'finish', output });
const echo: Worker = { description: 'echoes', run: async (input) => `echo:${input}` };

describe('supervisor', () => {
  it('runs without a time limit when maxMs is Infinity', async () => {
    const slow: Worker = { description: 'slow', run: async () => (await sleep(20), 'late') };
    const result = await supervisor('s', { workers: { slow }, planner: playback([delegate('slow'), finish('done')]), limits: { maxMs: Infinity } })('t', ctx());
    assert.equal(result.status, 'finished');
    assert.equal(result.history[0]?.output, 'late');
  });

  it('finishes immediately when the planner has the answer', async () => {
    const result = await supervisor('s', { workers: {}, planner: playback([finish('done')]) })('task', ctx());
    assert.equal(result.status, 'finished');
    assert.equal(result.output, 'done');
    assert.deepEqual(result.history, []);
  });

  it('delegates to workers and records what happened', async () => {
    const result = await supervisor('s', {
      workers: { echo },
      planner: playback([delegate('echo', 'a'), delegate('echo', 'b'), finish('ok')]),
    })('task', ctx());
    assert.equal(result.status, 'finished');
    assert.deepEqual(
      result.history.map((o) => [o.step, o.worker, o.input, o.output]),
      [
        [1, 'echo', 'a', 'echo:a'],
        [2, 'echo', 'b', 'echo:b'],
      ],
    );
    assert.equal(result.usage.stepsUsed, 2);
  });

  it('shows the planner the task and the history so far', async () => {
    const seen: string[] = [];
    const planner: Planner = async (state) => {
      seen.push(`${state.task}|${state.history.length}|${state.budget.stepsUsed}`);
      return state.history.length < 2 ? delegate('echo') : finish('x');
    };
    await supervisor('s', { workers: { echo }, planner })('T', ctx());
    assert.deepEqual(seen, ['T|0|0', 'T|1|1', 'T|2|2']);
  });

  it('stops with budget-exhausted when the step limit is reached', async () => {
    const result = await supervisor('s', {
      workers: { echo },
      planner: async () => delegate('echo'),
      limits: { maxSteps: 3 },
    })('t', ctx());
    assert.equal(result.status, 'budget-exhausted');
    assert.equal(result.exhausted, 'steps');
    assert.equal(result.output, undefined);
    assert.equal(result.history.length, 3);
  });

  it('still lets the planner finish when it needs no further step', async () => {
    const result = await supervisor('s', {
      workers: { echo },
      planner: playback([delegate('echo'), delegate('echo'), finish('fits')]),
      limits: { maxSteps: 2 },
    })('t', ctx());
    assert.equal(result.status, 'finished');
  });

  it('applies a default limit of eight steps', async () => {
    const result = await supervisor('s', { workers: { echo }, planner: async () => delegate('echo') })('t', ctx());
    assert.equal(result.history.length, 8);
    assert.equal(result.exhausted, 'steps');
  });

  it('stops when the token budget is used up, counting planner and worker calls together', async () => {
    const llm = MockLLM.withRules([], { text: 'reply', usage: { inputTokens: 40, outputTokens: 10 } });
    const talker: Worker = { description: 'talks', run: async (input, c) => (await c.llm.complete({ messages: [{ role: 'user', content: input }] })).text };
    const planner: Planner = async (_state, c) => {
      await c.llm.complete({ messages: [{ role: 'user', content: 'plan' }] });
      return delegate('talker');
    };
    const result = await supervisor('s', { workers: { talker }, planner, limits: { maxTokens: 150 } })('t', ctx(llm));
    assert.equal(result.status, 'budget-exhausted');
    assert.equal(result.exhausted, 'tokens');
    assert.ok(result.usage.tokensUsed >= 150);
    assert.equal(llm.callCount, 3); // plan, work, plan = 150 tokens; the next worker call is blocked before it reaches the provider
  });

  it('cuts a slow worker off when the time budget runs out', async () => {
    const slow: Worker = { description: 'slow', run: async (_i, c) => (await sleep(2_000, c.signal), 'late') };
    const start = Date.now();
    const result = await supervisor('s', { workers: { slow }, planner: async () => delegate('slow'), limits: { maxMs: 40 } })('t', ctx());
    assert.equal(result.exhausted, 'time');
    assert.ok(Date.now() - start < 500);
    assert.equal(result.history.length, 1);
    assert.equal(result.history[0]?.output, undefined);
  });

  it('cuts off a planner that ignores the signal', async () => {
    const stuck: Planner = () => new Promise(() => undefined);
    const result = await supervisor('s', { workers: {}, planner: stuck, limits: { maxMs: 30 } })('t', ctx());
    assert.equal(result.exhausted, 'time');
  });

  it('reports unknown workers to the planner instead of crashing', async () => {
    const result = await supervisor('s', { workers: { echo }, planner: playback([delegate('ghost'), delegate('echo'), finish('ok')]) })('t', ctx());
    assert.match(result.history[0]?.error ?? '', /unknown worker "ghost"; available: echo/);
    assert.equal(result.history[1]?.output, 'echo:go');
  });

  it('does not treat inherited properties as workers', async () => {
    const result = await supervisor('s', { workers: {}, planner: playback([delegate('toString'), finish('x')]) })('t', ctx());
    assert.match(result.history[0]?.error ?? '', /unknown worker/);
  });

  it('records worker errors as observations by default', async () => {
    const flaky: Worker = {
      description: 'fails',
      run: async () => {
        throw new Error('backend down');
      },
    };
    const result = await supervisor('s', { workers: { flaky, echo }, planner: playback([delegate('flaky'), delegate('echo'), finish('recovered')]) })('t', ctx());
    assert.equal(result.history[0]?.error, 'backend down');
    assert.equal(result.output, 'recovered');
  });

  it('can end the run on the first worker error', async () => {
    const flaky: Worker = {
      description: 'fails',
      run: async () => {
        throw new Error('backend down');
      },
    };
    await assert.rejects(supervisor('s', { workers: { flaky }, planner: playback([delegate('flaky')]), onWorkerError: 'fail' })('t', ctx()), /backend down/);
  });

  it('propagates planner errors', async () => {
    const planner: Planner = async () => {
      throw new OrchestraError('planner broke');
    };
    await assert.rejects(supervisor('s', { workers: {}, planner })('t', ctx()), /planner broke/);
  });

  it('is cancelled by the caller as an AbortedError, not as a budget result', async () => {
    const controller = new AbortController();
    const slow: Worker = { description: 'slow', run: async (_i, c) => (await sleep(2_000, c.signal), 'late') };
    setTimeout(() => controller.abort(), 20);
    await assert.rejects(
      supervisor('s', { workers: { slow }, planner: async () => delegate('slow') })('t', createContext({ llm: MockLLM.scripted([]), signal: controller.signal })),
      AbortedError,
    );
  });

  it('traces the run, each delegation and the final status', async () => {
    const tracer = createTracer();
    await supervisor('sup', { workers: { echo }, planner: playback([delegate('echo'), finish('x')]) })('t', createContext({ llm: MockLLM.scripted([]), tracer }));
    assert.ok(tracer.events.some((e) => e.name === 'sup/echo' && e.type === 'start'));
    const end = tracer.events.find((e) => e.name === 'sup' && e.type === 'end');
    assert.deepEqual(end?.data, { status: 'finished', steps: 1 });
  });
});

describe('formatHistory', () => {
  it('describes an empty history', () => assert.equal(formatHistory([]), '(nothing done yet)'));

  it('prints outputs and errors one per line', () => {
    const text = formatHistory([
      { step: 1, worker: 'a', input: 'q', output: 'r' },
      { step: 2, worker: 'b', input: 'q2', error: 'bad' },
    ]);
    assert.equal(text, '#1 a("q") -> "r"\n#2 b("q2") -> ERROR: bad');
  });
});

describe('llmPlanner', () => {
  const workers = { lookup: { description: 'finds orders', run: async () => 'order 7 shipped' } };

  it('lists workers in the system prompt and the history in the user prompt', async () => {
    const llm = MockLLM.scripted(['{"action":"finish","output":"done"}']);
    const decision = await llmPlanner(workers, { instruction: 'Be brief.' })({ task: 'where is order 7?', history: [{ step: 1, worker: 'lookup', input: '7', output: 'shipped' }], budget: { tokensUsed: 0, stepsUsed: 1, elapsedMs: 0, llmCalls: 0 } }, ctx(llm));
    assert.deepEqual(decision, { action: 'finish', output: 'done' });
    const [system, user] = llm.calls[0]?.messages ?? [];
    assert.match(system?.content ?? '', /Be brief\.[\s\S]*- lookup: finds orders/);
    assert.match(user?.content ?? '', /Task: where is order 7\?[\s\S]*#1 lookup\("7"\) -> "shipped"/);
  });

  it('parses delegate decisions, also from chatty answers', async () => {
    const llm = MockLLM.scripted(['Sure. {"action":"delegate","worker":"lookup","input":"order 7"}']);
    const decision = await llmPlanner(workers)({ task: 't', history: [], budget: { tokensUsed: 0, stepsUsed: 0, elapsedMs: 0, llmCalls: 0 } }, ctx(llm));
    assert.deepEqual(decision, { action: 'delegate', worker: 'lookup', input: 'order 7' });
  });

  it('rejects decisions with missing fields', async () => {
    for (const bad of ['{"action":"delegate","worker":"lookup"}', '{"action":"finish"}', '{"action":"dance"}']) {
      const llm = MockLLM.scripted([bad]);
      await assert.rejects(llmPlanner(workers)({ task: 't', history: [], budget: { tokensUsed: 0, stepsUsed: 0, elapsedMs: 0, llmCalls: 0 } }, ctx(llm)), /invalid decision/);
    }
  });

  it('drives a whole run with a model as planner', async () => {
    const llm = MockLLM.scripted(['{"action":"delegate","worker":"lookup","input":"7"}', '{"action":"finish","output":"Order 7 has shipped."}']);
    const result = await supervisor('support', { workers, planner: llmPlanner(workers) })('where is order 7?', ctx(llm));
    assert.equal(result.output, 'Order 7 has shipped.');
    assert.equal(result.history[0]?.output, 'order 7 shipped');
    assert.ok(result.usage.tokensUsed > 0);
  });
});
