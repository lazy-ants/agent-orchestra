import { agent } from '../agent.js';
import { linkSignals, raceAbort, throwIfAborted } from '../abort.js';
import { Budget, meter, type BudgetLimits, type BudgetSnapshot } from '../budget.js';
import type { Context, Step } from '../context.js';
import { AbortedError, BudgetExceededError, errorMessage, GuardrailError, OrchestraError, toError, type BudgetKind } from '../errors.js';
import { parseJsonObject } from '../json.js';
import type { Guardrails, Verdict } from './guardrails.js';

/** A specialist the supervisor can delegate to. */
export interface Worker {
  /** Shown to the planner so that it knows what the worker is good for. */
  description: string;
  run: Step<string, string>;
}

export type Decision = { action: 'delegate'; worker: string; input: string } | { action: 'finish'; output: string };

export interface Observation {
  step: number;
  worker: string;
  input: string;
  output?: string;
  error?: string;
  /** Why a guardrail stopped this step. The planner sees it as feedback. */
  vetoed?: string;
  /** A guardrail rewrote the input or the output. */
  redacted?: boolean;
}

export interface SupervisorState {
  task: string;
  history: readonly Observation[];
  budget: BudgetSnapshot;
}

/** Decides the next move from the task and what has happened so far. */
export type Planner = (state: SupervisorState, ctx: Context) => Promise<Decision>;

export interface SupervisorOptions {
  workers: Record<string, Worker>;
  planner: Planner;
  /** Delegations are limited to `maxSteps` (default 8). Tokens and time are optional. */
  limits?: BudgetLimits;
  /**
   * `record` (default): a failing worker is reported to the planner as an observation.
   * `fail`: the error ends the run.
   */
  onWorkerError?: 'record' | 'fail';
  /** Hooks that can veto or redact delegations, worker answers and the final answer. */
  guardrails?: Guardrails;
}

export interface SupervisorResult {
  status: 'finished' | 'budget-exhausted';
  /** The final answer; absent when the budget ran out first. */
  output?: string;
  /** Which budget ended the run. */
  exhausted?: BudgetKind;
  history: Observation[];
  usage: BudgetSnapshot;
}

/**
 * A planner decides, workers act, and hard budgets bound the whole run.
 * Running out of budget is a normal result (`budget-exhausted`), not an exception,
 * so that callers can still use the history of what was done.
 */
export function supervisor(name: string, options: SupervisorOptions): Step<string, SupervisorResult> {
  return (task, ctx) =>
    ctx.tracer.span('step', name, async (span) => {
      const limits: BudgetLimits = { maxSteps: 8, ...options.limits };
      const budget = new Budget(limits);
      const link = linkSignals(ctx.signal);
      const inner: Context = { ...ctx, llm: meter(ctx.llm, budget, ctx.tracer), signal: link.signal };
      const history: Observation[] = [];
      const timer =
        limits.maxMs === undefined
          ? undefined
          : setTimeout(() => link.abort(new BudgetExceededError('time', limits.maxMs as number, limits.maxMs as number)), limits.maxMs);

      const result = (status: SupervisorResult['status'], extra: Partial<SupervisorResult> = {}): SupervisorResult => ({
        status,
        ...extra,
        history,
        usage: budget.snapshot(),
      });

      const { beforeDelegate, afterWorker, beforeFinish, onVeto = 'feedback' } = options.guardrails ?? {};
      const stateNow = (): SupervisorState => ({ task, history, budget: budget.snapshot() });
      const screen = async (
        stage: string,
        check: (() => Verdict | Promise<Verdict>) | undefined,
        value: string,
        meta: Record<string, unknown>,
      ): Promise<{ value: string; redacted: boolean; vetoed?: string }> => {
        if (!check) return { value, redacted: false };
        const verdict = await check();
        if (verdict.action === 'allow') return { value, redacted: false };
        inner.tracer.event('guardrail', stage, { action: verdict.action, ...(verdict.reason ? { reason: verdict.reason } : {}), ...meta });
        if (verdict.action === 'redact') return { value: verdict.value, redacted: true };
        if (onVeto === 'abort') throw new GuardrailError(`${stage} vetoed: ${verdict.reason}`);
        return { value, redacted: false, vetoed: verdict.reason };
      };
      const takeStep = (worker: string, input: string): Observation => {
        const stepError = budget.stepError();
        if (stepError) throw stepError;
        budget.recordStep();
        const observation: Observation = { step: history.length + 1, worker, input };
        history.push(observation);
        return observation;
      };

      try {
        for (;;) {
          throwIfAborted(inner.signal);
          budget.check();
          const decision = await raceAbort(link.signal, options.planner(stateNow(), inner));

          if (decision.action === 'finish') {
            const outcome = await screen('beforeFinish', beforeFinish ? () => beforeFinish(decision.output, stateNow()) : undefined, decision.output, {});
            if (outcome.vetoed !== undefined) {
              takeStep('(final answer)', decision.output).vetoed = outcome.vetoed;
              continue;
            }
            span.set({ status: 'finished', steps: history.length });
            return result('finished', { output: outcome.value });
          }

          const worker = Object.hasOwn(options.workers, decision.worker) ? options.workers[decision.worker] : undefined;
          const observation = takeStep(decision.worker, decision.input);
          if (!worker) {
            observation.error = `unknown worker "${decision.worker}"; available: ${Object.keys(options.workers).join(', ')}`;
            continue;
          }

          const gate = await screen(
            'beforeDelegate',
            beforeDelegate ? () => beforeDelegate({ worker: decision.worker, input: decision.input }, stateNow()) : undefined,
            decision.input,
            { worker: decision.worker },
          );
          if (gate.vetoed !== undefined) {
            observation.vetoed = gate.vetoed;
            continue;
          }
          if (gate.redacted) {
            observation.input = gate.value;
            observation.redacted = true;
          }

          try {
            const output = await raceAbort(
              link.signal,
              inner.tracer.span('step', `${name}/${decision.worker}`, () => worker.run(gate.value, inner), { step: observation.step }),
            );
            const answer = await screen(
              'afterWorker',
              afterWorker ? () => afterWorker({ worker: decision.worker, input: gate.value, output }, stateNow()) : undefined,
              output,
              { worker: decision.worker },
            );
            if (answer.vetoed !== undefined) observation.vetoed = answer.vetoed;
            else {
              observation.output = answer.value;
              if (answer.redacted) observation.redacted = true;
            }
          } catch (error) {
            if (error instanceof AbortedError || error instanceof BudgetExceededError || error instanceof GuardrailError || options.onWorkerError === 'fail') throw error;
            observation.error = errorMessage(error);
          }
        }
      } catch (error) {
        if (error instanceof BudgetExceededError) {
          span.set({ status: 'budget-exhausted', exhausted: error.kind, steps: history.length });
          return result('budget-exhausted', { exhausted: error.kind });
        }
        throw toError(error);
      } finally {
        if (timer) clearTimeout(timer);
        link.dispose();
      }
    });
}

/** One line per observation, for planner prompts and logs. */
export function formatHistory(history: readonly Observation[]): string {
  if (history.length === 0) return '(nothing done yet)';
  return history
    .map((o) => `#${o.step} ${o.worker}(${JSON.stringify(o.input)}) -> ${o.error !== undefined ? `ERROR: ${o.error}` : o.vetoed !== undefined ? `VETOED: ${o.vetoed}` : JSON.stringify(o.output)}`)
    .join('\n');
}

export interface LlmPlannerOptions {
  /** Extra guidance for the planner, such as policies or the desired tone of the final answer. */
  instruction?: string;
  maxTokens?: number;
}

/** A planner backed by a model that answers with one JSON decision per turn. */
export function llmPlanner(workers: Record<string, Worker>, options: LlmPlannerOptions = {}): Planner {
  const catalogue = Object.entries(workers)
    .map(([key, worker]) => `- ${key}: ${worker.description}`)
    .join('\n');
  const plan = agent<SupervisorState>('plan', {
    temperature: 0,
    ...(options.maxTokens !== undefined ? { maxTokens: options.maxTokens } : {}),
    system:
      `You coordinate workers to complete a task.${options.instruction ? ` ${options.instruction}` : ''}\nWorkers:\n${catalogue}\n` +
      'Reply with JSON only, either {"action":"delegate","worker":"<name>","input":"<request for the worker>"} or {"action":"finish","output":"<final answer>"}.',
    prompt: (state) => `Task: ${state.task}\n\nProgress so far:\n${formatHistory(state.history)}`,
  });
  return async (state, ctx) => parseDecision(await plan(state, ctx));
}

function parseDecision(answer: string): Decision {
  const value = parseJsonObject(answer);
  if (value.action === 'finish' && typeof value.output === 'string') return { action: 'finish', output: value.output };
  if (value.action === 'delegate' && typeof value.worker === 'string' && typeof value.input === 'string') {
    return { action: 'delegate', worker: value.worker, input: value.input };
  }
  throw new OrchestraError(`planner returned an invalid decision: ${answer.slice(0, 120)}`);
}
