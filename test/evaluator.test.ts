import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import { agent } from '../src/agent.js';
import { createContext } from '../src/context.js';
import { AbortedError, OrchestraError } from '../src/errors.js';
import { parseJsonObject } from '../src/json.js';
import { MockLLM } from '../src/llm/mock.js';
import { evaluatorOptimizer, llmEvaluator, type Evaluation, type GenerateInput } from '../src/patterns/evaluator.js';
import { createTracer } from '../src/trace.js';

const ctx = (llm = MockLLM.scripted([])) => createContext({ llm });

function scripted(candidates: string[], scores: number[], feedbacks: string[] = []) {
  const seen: GenerateInput[] = [];
  let g = 0;
  let e = 0;
  return {
    seen,
    options: {
      generate: async (input: GenerateInput) => (seen.push(input), candidates[g++] ?? 'extra'),
      evaluate: async (): Promise<Evaluation> => ({ score: scores[e] ?? 0, feedback: feedbacks[e++] ?? `fb${e}` }),
    },
  };
}

describe('evaluatorOptimizer', () => {
  it('accepts the first candidate that reaches the pass score', async () => {
    const s = scripted(['v1'], [0.9]);
    const result = await evaluatorOptimizer('opt', s.options)('write', ctx());
    assert.deepEqual({ output: result.output, stopReason: result.stopReason, rounds: result.rounds.length }, { output: 'v1', stopReason: 'accepted', rounds: 1 });
  });

  it('feeds the critique and previous best back to the generator', async () => {
    const s = scripted(['v1', 'v2'], [0.4, 0.9], ['too long', 'great']);
    const result = await evaluatorOptimizer('opt', s.options)('write', ctx());
    assert.equal(result.output, 'v2');
    assert.deepEqual(s.seen[0], { task: 'write', round: 1 });
    assert.deepEqual(s.seen[1], { task: 'write', round: 2, previous: 'v1', feedback: 'too long' });
  });

  it('stops at maxRounds and returns the best candidate, not the last one', async () => {
    const s = scripted(['a', 'b', 'c'], [0.5, 0.7, 0.3]);
    const result = await evaluatorOptimizer('opt', { ...s.options, maxRounds: 3 })('t', ctx());
    assert.equal(result.stopReason, 'max-rounds');
    assert.equal(result.output, 'b');
    assert.equal(result.score, 0.7);
    assert.equal(result.rounds.length, 3);
  });

  it('keeps the best candidate as the base for the next round', async () => {
    const s = scripted(['a', 'b', 'c'], [0.7, 0.3, 0.5]);
    await evaluatorOptimizer('opt', { ...s.options, maxRounds: 3 })('t', ctx());
    assert.equal(s.seen[2]?.previous, 'a');
  });

  it('hands over the critique of the best candidate, not of a worse later one', async () => {
    const s = scripted(['a', 'b', 'c'], [0.7, 0.3, 0.5], ['a is too long', 'b is off topic']);
    await evaluatorOptimizer('opt', { ...s.options, maxRounds: 3 })('t', ctx());
    assert.deepEqual(s.seen[2], { task: 't', round: 3, previous: 'a', feedback: 'a is too long' });
  });

  it('prefers the later candidate on equal scores', async () => {
    const s = scripted(['a', 'b'], [0.5, 0.5]);
    const result = await evaluatorOptimizer('opt', { ...s.options, maxRounds: 2 })('t', ctx());
    assert.equal(result.output, 'b');
  });

  it('stops early when improvement stalls', async () => {
    const s = scripted(['a', 'b', 'c', 'd'], [0.5, 0.52, 0.9, 0.9]);
    const result = await evaluatorOptimizer('opt', { ...s.options, maxRounds: 4, minImprovement: 0.05 })('t', ctx());
    assert.equal(result.stopReason, 'stalled');
    assert.equal(result.rounds.length, 2);
  });

  it('honours an explicit pass flag over the threshold', async () => {
    const options = {
      generate: async () => 'x',
      evaluate: async (): Promise<Evaluation> => ({ score: 0.1, feedback: '', pass: true }),
    };
    assert.equal((await evaluatorOptimizer('opt', options)('t', ctx())).stopReason, 'accepted');
  });

  it('can be made stricter or looser with passScore', async () => {
    const s = scripted(['a', 'b'], [0.85, 0.95]);
    const result = await evaluatorOptimizer('opt', { ...s.options, passScore: 0.9 })('t', ctx());
    assert.equal(result.output, 'b');
  });

  it('runs at least one round even when maxRounds is zero', async () => {
    const s = scripted(['a'], [0.1]);
    const result = await evaluatorOptimizer('opt', { ...s.options, maxRounds: 0 })('t', ctx());
    assert.equal(result.rounds.length, 1);
  });

  it('rejects invalid scores', async () => {
    for (const score of [-0.1, 1.5, Number.NaN]) {
      const options = { generate: async () => 'x', evaluate: async (): Promise<Evaluation> => ({ score, feedback: '' }) };
      await assert.rejects(evaluatorOptimizer('opt', options)('t', ctx()), OrchestraError);
    }
  });

  it('checks for abort between rounds', async () => {
    const controller = new AbortController();
    let generated = 0;
    const options = {
      generate: async () => (generated++, 'x'),
      evaluate: async (): Promise<Evaluation> => (controller.abort(), { score: 0.1, feedback: '' }),
    };
    await assert.rejects(evaluatorOptimizer('opt', options)('t', createContext({ llm: MockLLM.scripted([]), signal: controller.signal })), AbortedError);
    assert.equal(generated, 1);
  });

  it('summarises the run on the span', async () => {
    const tracer = createTracer();
    const s = scripted(['a'], [0.95]);
    await evaluatorOptimizer('opt', s.options)('t', createContext({ llm: MockLLM.scripted([]), tracer }));
    const end = tracer.events.find((e) => e.name === 'opt' && e.type === 'end');
    assert.deepEqual(end?.data, { rounds: 1, score: 0.95, stopReason: 'accepted' });
  });
});

describe('llmEvaluator', () => {
  it('asks for JSON and parses score and feedback', async () => {
    const llm = MockLLM.scripted(['{"score": 0.6, "feedback": "add a call to action"}']);
    const evaluation = await llmEvaluator({ criteria: 'short and concrete' })({ task: 't', candidate: 'c', round: 1 }, ctx(llm));
    assert.deepEqual(evaluation, { score: 0.6, feedback: 'add a call to action' });
    assert.match(llm.calls[0]?.messages[0]?.content ?? '', /short and concrete/);
    assert.match(llm.calls[0]?.messages[1]?.content ?? '', /Candidate:\nc/);
  });

  it('tolerates fenced JSON and numeric strings', async () => {
    const llm = MockLLM.scripted(['```json\n{"score": "0.75", "feedback": "ok"}\n```']);
    const evaluation = await llmEvaluator({ criteria: 'x' })({ task: 't', candidate: 'c', round: 1 }, ctx(llm));
    assert.equal(evaluation.score, 0.75);
  });

  it('fails clearly when the model does not answer with JSON', async () => {
    const llm = MockLLM.scripted(['looks good to me']);
    await assert.rejects(llmEvaluator({ criteria: 'x' })({ task: 't', candidate: 'c', round: 1 }, ctx(llm)), /no JSON object/);
  });

  it('plugs into the optimizer together with a model-backed generator', async () => {
    const llm = MockLLM.scripted(['first draft', '{"score": 0.3, "feedback": "be bolder"}', 'bolder draft', '{"score": 0.9, "feedback": "good"}']);
    const generate = agent<GenerateInput>('generate', { prompt: (i) => (i.feedback ? `${i.task}\nFix: ${i.feedback}` : i.task) });
    const result = await evaluatorOptimizer('copy', { generate, evaluate: llmEvaluator({ criteria: 'bold' }) })('slogan', ctx(llm));
    assert.equal(result.output, 'bolder draft');
    assert.match(llm.calls[2]?.messages[0]?.content ?? '', /Fix: be bolder/);
  });
});

describe('parseJsonObject', () => {
  it('parses bare JSON', () => assert.deepEqual(parseJsonObject('{"a":1}'), { a: 1 }));
  it('parses fenced JSON', () => assert.deepEqual(parseJsonObject('```json\n{"a":1}\n```'), { a: 1 }));
  it('finds JSON inside prose', () => assert.deepEqual(parseJsonObject('Sure! Here you go: {"a":{"b":2}} Hope it helps.'), { a: { b: 2 } }));
  it('is not confused by braces inside strings', () => assert.deepEqual(parseJsonObject('x {"a":"}{"} y'), { a: '}{' }));
  it('handles escaped quotes', () => assert.deepEqual(parseJsonObject('{"a":"say \\"hi\\" {"}'), { a: 'say "hi" {' }));
  it('skips braces in the prose before the JSON', () => assert.deepEqual(parseJsonObject('Filled in {name}: {"a":1}'), { a: 1 }));
  it('keeps code fences that are part of a value', () => {
    const value = { output: 'Run:\n```json\n{"x":1}\n```\ndone' };
    assert.deepEqual(parseJsonObject(`\`\`\`json\n${JSON.stringify(value)}\n\`\`\``), value);
  });
  it('does not mistake a nested object for the answer', () => assert.throws(() => parseJsonObject('{"a":{"b":1},}'), OrchestraError));
  it('rejects arrays and scalars', () => {
    assert.throws(() => parseJsonObject('[1,2]'), OrchestraError);
    assert.throws(() => parseJsonObject('42'), OrchestraError);
  });
  it('rejects text without JSON', () => assert.throws(() => parseJsonObject('nothing here'), /no JSON object/));
  it('rejects unbalanced JSON', () => assert.throws(() => parseJsonObject('{"a":1'), OrchestraError));
});
