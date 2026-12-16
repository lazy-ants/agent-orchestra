import { agent, type AgentOptions } from '../agent.js';
import { throwIfAborted } from '../abort.js';
import type { Context, Step } from '../context.js';
import { OrchestraError } from '../errors.js';
import { parseJsonObject } from '../json.js';

export interface Evaluation {
  /** Quality between 0 (useless) and 1 (perfect). */
  score: number;
  /** What to improve. It is handed to the generator for the next round. */
  feedback: string;
  /** Overrides the score threshold when set. */
  pass?: boolean;
}

export interface GenerateInput {
  task: string;
  round: number;
  /** The previous best attempt and the critique of it; absent in round 1. */
  previous?: string;
  feedback?: string;
}

export interface EvaluateInput {
  task: string;
  candidate: string;
  round: number;
}

export interface EvaluatorOptimizerOptions {
  generate: Step<GenerateInput, string>;
  evaluate: Step<EvaluateInput, Evaluation>;
  /** Hard limit on generate/evaluate rounds. Default 3. */
  maxRounds?: number;
  /** A candidate with at least this score is accepted. Default 0.8. */
  passScore?: number;
  /** Stop early when a round improves on the best score by less than this. Disabled by default. */
  minImprovement?: number;
}

export interface Round {
  round: number;
  candidate: string;
  evaluation: Evaluation;
}

export type StopReason = 'accepted' | 'max-rounds' | 'stalled';

export interface OptimizeResult {
  /** The best candidate seen, which is not necessarily the last. */
  output: string;
  score: number;
  stopReason: StopReason;
  rounds: Round[];
}

/** Generate, critique, improve: repeat until the critic is satisfied or the limits are reached. */
export function evaluatorOptimizer(name: string, options: EvaluatorOptimizerOptions): Step<string, OptimizeResult> {
  const maxRounds = Math.max(1, options.maxRounds ?? 3);
  const passScore = options.passScore ?? 0.8;

  return (task, ctx) =>
    ctx.tracer.span('step', name, async (span) => {
      const rounds: Round[] = [];
      let best: Round | undefined;
      let stopReason: StopReason = 'max-rounds';

      for (let round = 1; round <= maxRounds; round++) {
        throwIfAborted(ctx.signal);
        const last = rounds.at(-1);
        const input: GenerateInput = { task, round, ...(best ? { previous: best.candidate, feedback: last?.evaluation.feedback ?? best.evaluation.feedback } : {}) };
        const candidate = await ctx.tracer.span('step', `${name}/generate`, () => options.generate(input, ctx), { round });
        const evaluation = validate(await ctx.tracer.span('step', `${name}/evaluate`, () => options.evaluate({ task, candidate, round }, ctx), { round }));
        const current: Round = { round, candidate, evaluation };
        rounds.push(current);

        const improvement = best ? evaluation.score - best.evaluation.score : Infinity;
        if (!best || evaluation.score >= best.evaluation.score) best = current;
        ctx.tracer.event('event', `${name}/round`, { round, score: evaluation.score });

        if (evaluation.pass ?? evaluation.score >= passScore) {
          stopReason = 'accepted';
          break;
        }
        if (options.minImprovement !== undefined && improvement < options.minImprovement && round < maxRounds) {
          stopReason = 'stalled';
          break;
        }
      }

      const winner = best as Round;
      span.set({ rounds: rounds.length, score: winner.evaluation.score, stopReason });
      return { output: winner.candidate, score: winner.evaluation.score, stopReason, rounds };
    });
}

function validate(evaluation: Evaluation): Evaluation {
  if (typeof evaluation.score !== 'number' || Number.isNaN(evaluation.score) || evaluation.score < 0 || evaluation.score > 1) {
    throw new OrchestraError(`evaluator returned an invalid score: ${String(evaluation.score)} (expected a number from 0 to 1)`);
  }
  return evaluation;
}

export interface LlmEvaluatorOptions extends Omit<AgentOptions<EvaluateInput>, 'system' | 'prompt'> {
  /** What a good answer looks like. */
  criteria: string;
}

/** A critic backed by a model that answers with `{"score": 0..1, "feedback": "..."}`. */
export function llmEvaluator(options: LlmEvaluatorOptions): Step<EvaluateInput, Evaluation> {
  const { criteria, ...rest } = options;
  const critique = agent<EvaluateInput>('evaluate', {
    temperature: 0,
    ...rest,
    system: `You are a strict reviewer. Criteria: ${criteria}\nReply with JSON only: {"score": <number from 0 to 1>, "feedback": "<what to improve>"}.`,
    prompt: (input) => `Task: ${input.task}\n\nCandidate:\n${input.candidate}`,
  });
  return async (input, ctx: Context) => {
    const parsed = parseJsonObject(await critique(input, ctx));
    const score = typeof parsed.score === 'string' ? Number(parsed.score) : parsed.score;
    return { score: score as number, feedback: typeof parsed.feedback === 'string' ? parsed.feedback : '' };
  };
}
