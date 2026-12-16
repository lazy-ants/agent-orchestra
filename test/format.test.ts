import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import { agent, createContext, createTracer, formatTrace, gates, MockLLM, sequence, summarizeTrace, supervisor, type TraceEvent } from '../src/index.js';
import * as api from '../src/index.js';

function ticking(): () => number {
  let t = 0;
  return () => (t += 5);
}

describe('formatTrace', () => {
  it('renders nested spans with durations and token counts', async () => {
    const tracer = createTracer({ now: ticking() });
    const llm = MockLLM.scripted([{ text: 'a', usage: { inputTokens: 10, outputTokens: 2 } }]);
    await sequence('write', [{ name: 'draft', run: agent('draft') }])('topic', createContext({ llm, tracer }));
    assert.equal(
      formatTrace(tracer.events),
      ['▸ write [step] 25ms', '  ▸ draft [step] 15ms attempt=1', '    ▸ draft [llm] 5ms inputTokens=10 outputTokens=2'].join('\n'),
    );
  });

  it('marks failed spans with the error', async () => {
    const tracer = createTracer({ now: ticking() });
    await assert.rejects(
      tracer.span('step', 'boom', async () => {
        throw new Error('it broke');
      }),
    );
    assert.equal(formatTrace(tracer.events), '✗ boom [step] 5ms — it broke');
  });

  it('shows point events under their parent', async () => {
    const tracer = createTracer({ now: ticking() });
    await tracer.span('step', 'outer', async () => tracer.event('guardrail', 'beforeDelegate', { action: 'veto', reason: 'too risky' }));
    assert.deepEqual(formatTrace(tracer.events).split('\n'), ['▸ outer [step] 10ms', '  • beforeDelegate [guardrail] action=veto reason="too risky"']);
  });

  it('can hide attributes and truncates long ones', async () => {
    const tracer = createTracer({ now: ticking() });
    await tracer.span('step', 's', async (span) => span.set({ note: 'x'.repeat(200) }));
    assert.equal(formatTrace(tracer.events, { showData: false }), '▸ s [step] 5ms');
    const line = formatTrace(tracer.events, { maxDataLength: 20 });
    assert.ok(line.endsWith('…'));
    assert.ok(line.length < 60);
  });

  it('reports spans that never finished', () => {
    const events: TraceEvent[] = [{ id: 1, type: 'start', kind: 'step', name: 'hanging', at: 0 }];
    assert.equal(formatTrace(events), '… hanging [step] (unfinished)');
  });

  it('is empty for no events', () => assert.equal(formatTrace([]), ''));
});

describe('summarizeTrace', () => {
  it('totals calls, tokens, retries, gates and guardrail actions', async () => {
    const tracer = createTracer();
    const llm = MockLLM.scripted([
      { text: 'a', usage: { inputTokens: 10, outputTokens: 5 } },
      { text: 'b', usage: { inputTokens: 20, outputTokens: 1 } },
    ]);
    const ctx = createContext({ llm, tracer });
    await agent('one')('x', ctx);
    await sequence('two', [{ name: 's', run: agent('two'), gate: gates.maxChars(10) }])('y', ctx);
    tracer.event('retry', 'x');
    tracer.event('gate', 'x');
    tracer.event('guardrail', 'x');
    const summary = summarizeTrace(tracer.events);
    assert.equal(summary.llmCalls, 2);
    assert.equal(summary.inputTokens, 30);
    assert.equal(summary.outputTokens, 6);
    assert.equal(summary.retries, 1);
    assert.equal(summary.gateFailures, 1);
    assert.equal(summary.guardrailActions, 1);
    assert.equal(summary.errors, 0);
  });

  it('counts failed spans', async () => {
    const tracer = createTracer();
    await assert.rejects(supervisor('s', { workers: {}, planner: async () => { throw new Error('x'); } })('t', createContext({ llm: MockLLM.scripted([]), tracer })));
    assert.equal(summarizeTrace(tracer.events).errors, 1);
  });
});

describe('public API', () => {
  it('exports every orchestrator and the building blocks', () => {
    for (const name of ['sequence', 'parallel', 'fanOut', 'router', 'evaluatorOptimizer', 'supervisor', 'agent', 'retry', 'Budget', 'meter', 'createTracer', 'MockLLM', 'openAICompatible', 'llmFromEnv', 'formatTrace']) {
      assert.ok(name in api, `${name} should be exported`);
    }
  });
});
