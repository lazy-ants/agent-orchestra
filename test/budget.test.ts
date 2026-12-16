import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import { Budget, meter } from '../src/budget.js';
import { BudgetExceededError } from '../src/errors.js';
import { createTracer } from '../src/trace.js';
import type { LLM, LLMResponse } from '../src/types.js';

function fakeLLM(tokensPerCall: number): LLM & { calls: number } {
  return {
    calls: 0,
    async complete(): Promise<LLMResponse> {
      this.calls++;
      return { text: 'x', usage: { inputTokens: tokensPerCall, outputTokens: 0 } };
    },
  };
}

describe('Budget', () => {
  it('has no limits by default', () => {
    const budget = new Budget();
    budget.recordUsage({ inputTokens: 1_000_000, outputTokens: 1_000_000 });
    for (let i = 0; i < 100; i++) budget.recordStep();
    assert.equal(budget.exceeded(), undefined);
    assert.equal(budget.hasStepAvailable(), true);
    budget.check();
  });

  it('accumulates input and output tokens and counts calls', () => {
    const budget = new Budget({ maxTokens: 100 });
    budget.recordUsage({ inputTokens: 30, outputTokens: 10 });
    budget.recordUsage({ inputTokens: 5, outputTokens: 5 });
    assert.deepEqual({ ...budget.snapshot(), elapsedMs: 0 }, { tokensUsed: 50, stepsUsed: 0, elapsedMs: 0, llmCalls: 2 });
  });

  it('reports the token limit once it is reached', () => {
    const budget = new Budget({ maxTokens: 50 });
    budget.recordUsage({ inputTokens: 49, outputTokens: 0 });
    assert.equal(budget.exceeded(), undefined);
    budget.recordUsage({ inputTokens: 1, outputTokens: 0 });
    const error = budget.exceeded();
    assert.ok(error instanceof BudgetExceededError);
    assert.equal(error.kind, 'tokens');
    assert.throws(() => budget.check(), BudgetExceededError);
  });

  it('reports the time limit using the injected clock', () => {
    let now = 1_000;
    const budget = new Budget({ maxMs: 500 }, () => now);
    now = 1_499;
    assert.equal(budget.exceeded(), undefined);
    now = 1_500;
    const error = budget.exceeded();
    assert.equal(error?.kind, 'time');
    assert.equal(error?.used, 500);
  });

  it('limits steps separately from token and time checks', () => {
    const budget = new Budget({ maxSteps: 2 });
    assert.equal(budget.hasStepAvailable(), true);
    budget.recordStep();
    budget.recordStep();
    assert.equal(budget.hasStepAvailable(), false);
    assert.equal(budget.stepError()?.kind, 'steps');
    assert.equal(budget.exceeded(), undefined);
  });
});

describe('meter', () => {
  it('records usage of every call', async () => {
    const budget = new Budget();
    const llm = meter(fakeLLM(10), budget);
    await llm.complete({ messages: [] });
    await llm.complete({ messages: [] });
    assert.equal(budget.snapshot().tokensUsed, 20);
  });

  it('blocks calls once the token budget is spent, without calling the provider', async () => {
    const inner = fakeLLM(60);
    const llm = meter(inner, new Budget({ maxTokens: 100 }));
    await llm.complete({ messages: [] });
    await llm.complete({ messages: [] }); // 60 < 100 before the call, so it is allowed to overshoot
    await assert.rejects(llm.complete({ messages: [] }), BudgetExceededError);
    assert.equal(inner.calls, 2);
  });

  it('emits a trace event when it blocks a call', async () => {
    const tracer = createTracer();
    const llm = meter(fakeLLM(10), new Budget({ maxTokens: 5 }), tracer);
    await llm.complete({ messages: [] });
    await assert.rejects(llm.complete({ messages: [] }));
    const event = tracer.events.find((e) => e.kind === 'budget');
    assert.equal(event?.name, 'blocked');
    assert.equal(event?.data?.kind, 'tokens');
  });

  it('does not record usage when the provider fails', async () => {
    const budget = new Budget();
    const llm = meter(
      {
        complete: async () => {
          throw new Error('down');
        },
      },
      budget,
    );
    await assert.rejects(llm.complete({ messages: [] }), /down/);
    assert.equal(budget.snapshot().llmCalls, 0);
  });
});
