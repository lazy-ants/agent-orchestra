import { BudgetExceededError } from './errors.js';
import type { Tracer } from './trace.js';
import type { LLM, Usage } from './types.js';

export interface BudgetLimits {
  /** Input plus output tokens across all metered calls. */
  maxTokens?: number;
  /** Units of work such as supervisor delegations. */
  maxSteps?: number;
  /** Wall-clock time since the budget was created. */
  maxMs?: number;
}

export interface BudgetSnapshot {
  tokensUsed: number;
  stepsUsed: number;
  elapsedMs: number;
  llmCalls: number;
}

export class Budget {
  readonly limits: Readonly<BudgetLimits>;
  private readonly now: () => number;
  private readonly startedAt: number;
  private tokens = 0;
  private steps = 0;
  private calls = 0;

  constructor(limits: BudgetLimits = {}, now: () => number = Date.now) {
    this.limits = { ...limits };
    this.now = now;
    this.startedAt = now();
  }

  recordUsage(usage: Usage): void {
    this.tokens += usage.inputTokens + usage.outputTokens;
    this.calls += 1;
  }

  recordStep(): void {
    this.steps += 1;
  }

  snapshot(): BudgetSnapshot {
    return { tokensUsed: this.tokens, stepsUsed: this.steps, elapsedMs: this.now() - this.startedAt, llmCalls: this.calls };
  }

  /** The first token or time limit that is used up, if any. */
  exceeded(): BudgetExceededError | undefined {
    const { maxTokens, maxMs } = this.limits;
    if (maxTokens !== undefined && this.tokens >= maxTokens) return new BudgetExceededError('tokens', maxTokens, this.tokens);
    const elapsed = this.now() - this.startedAt;
    if (maxMs !== undefined && elapsed >= maxMs) return new BudgetExceededError('time', maxMs, elapsed);
    return undefined;
  }

  /** Whether one more step fits into the step limit. */
  hasStepAvailable(): boolean {
    const { maxSteps } = this.limits;
    return maxSteps === undefined || this.steps < maxSteps;
  }

  stepError(): BudgetExceededError | undefined {
    const { maxSteps } = this.limits;
    return maxSteps !== undefined && this.steps >= maxSteps ? new BudgetExceededError('steps', maxSteps, this.steps) : undefined;
  }

  /** Throws when the token or time budget is used up. */
  check(): void {
    const error = this.exceeded();
    if (error) throw error;
  }
}

/**
 * Wraps a provider so that every call is checked against and recorded in the budget.
 * The limit is soft: it is checked before a call, so the last call may overshoot it.
 */
export function meter(llm: LLM, budget: Budget, tracer?: Tracer): LLM {
  return {
    async complete(request) {
      const exceeded = budget.exceeded();
      if (exceeded) {
        tracer?.event('budget', 'blocked', { kind: exceeded.kind, limit: exceeded.limit, used: exceeded.used });
        throw exceeded;
      }
      const response = await llm.complete(request);
      budget.recordUsage(response.usage);
      return response;
    },
  };
}
