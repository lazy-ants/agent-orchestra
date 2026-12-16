import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import { createTracer, summarizeTrace } from '../src/index.js';
import * as copy from '../examples/copy-critic.js';
import * as refund from '../examples/refund-supervisor.js';
import * as research from '../examples/research-fanout.js';
import * as triage from '../examples/support-triage.js';

describe('example: support triage', () => {
  it('routes every ticket to the right specialist and falls back for the rest', async () => {
    const llm = triage.mock();
    const results = await triage.run({ llm });
    assert.deepEqual(results.map((r) => r.route), ['billing', 'bug', 'sales', 'fallback']);
    assert.match(results[0]?.output ?? '', /duplicate charge/);
    assert.match(results[3]?.output ?? '', /Monday to Friday/);
    assert.equal(llm.callCount, 8); // one classification and one answer per ticket
  });

  it('keeps ticket text out of the other specialists prompts', async () => {
    const llm = triage.mock();
    await triage.run({ llm });
    const billingCalls = llm.calls.filter((c) => c.messages[0]?.content.includes('billing specialist'));
    assert.equal(billingCalls.length, 1);
    assert.match(billingCalls[0]?.messages[1]?.content ?? '', /charged twice/);
  });
});

describe('example: research fan-out', () => {
  it('writes a brief even though one sub-question failed, and says what is missing', async () => {
    const tracer = createTracer();
    const brief = await research.run({ llm: research.mock(), tracer });
    assert.match(brief, /Open gap: integration effort was not assessed/);
    const summary = summarizeTrace(tracer.events);
    assert.equal(summary.errors, 2); // the failed researcher span and its task span
    assert.equal(summary.llmCalls, 4);
  });

  it('tells the editor how many sub-questions had no answer', async () => {
    const llm = research.mock();
    await research.run({ llm });
    const editorCall = llm.calls.find((c) => c.messages[0]?.content.includes('research editor'));
    assert.match(editorCall?.messages[1]?.content ?? '', /Sub-questions without an answer: 1/);
    assert.match(editorCall?.messages[1]?.content ?? '', /Core Web Vitals/);
  });
});

describe('example: copy with a critic', () => {
  it('improves the slogan over three rounds and accepts the last one', async () => {
    const result = await copy.run({ llm: copy.mock() });
    assert.equal(result.stopReason, 'accepted');
    assert.deepEqual(result.rounds.map((r) => r.evaluation.score), [0.3, 0.7, 0.9]);
    assert.equal(result.output, 'Releases so calm, nobody notices.');
  });

  it('hands the critique to the writer in the next round', async () => {
    const llm = copy.mock();
    await copy.run({ llm });
    const secondWriterPrompt = llm.calls[2]?.messages.at(-1)?.content ?? '';
    assert.match(secondWriterPrompt, /Previous attempt: Next-generation synergy/);
    assert.match(secondWriterPrompt, /Fix this: Buzzwords and no concrete benefit/);
  });
});

describe('example: refund supervisor', () => {
  it('stops the 250 EUR refund, escalates it, and issues only the 40 EUR one', async () => {
    const { results, issued } = await refund.run({ llm: refund.mock() });
    assert.deepEqual(issued, ['A-1002 40']);
    assert.equal(results[0]?.status, 'finished');
    assert.match(results[0]?.history[1]?.vetoed ?? '', /above 100 EUR need approval/);
    assert.match(results[0]?.output ?? '', /colleague for approval/);
    assert.equal(results[1]?.history[1]?.output, 'refund queued: A-1002 40 EUR');
  });

  it('never shows customer e-mail addresses to the planner', async () => {
    const llm = refund.mock();
    await refund.run({ llm });
    for (const call of llm.calls) assert.doesNotMatch(JSON.stringify(call.messages), /example\.com/);
    assert.match(JSON.stringify(llm.calls[1]?.messages), /\[email\]/);
  });

  it('stays within its limits', async () => {
    const { results } = await refund.run({ llm: refund.mock() });
    for (const r of results) {
      assert.ok(r.usage.stepsUsed <= 6);
      assert.ok(r.usage.tokensUsed < 20_000);
    }
  });
});
