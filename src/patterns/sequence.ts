import { throwIfAborted } from '../abort.js';
import type { Context, Step } from '../context.js';
import { GateError } from '../errors.js';

/** A gate returns `true` to let the output through, or a reason string to reject it. */
export type Gate<O> = (output: O) => true | string | Promise<true | string>;

export interface Stage<I = any, O = any> {
  name: string;
  run: Step<I, O>;
  /** Validates the stage output before the next stage sees it. */
  gate?: Gate<O>;
  /** How often the stage may run when its gate rejects the output. Default 1, so no re-run. */
  maxAttempts?: number;
}

/**
 * Prompt chaining: each stage receives the output of the previous one.
 * A failing gate stops the chain with a `GateError`, or re-runs the stage while attempts remain.
 */
export function sequence<I = string, O = string>(name: string, stages: Stage[]): Step<I, O> {
  return (input: I, ctx: Context) =>
    ctx.tracer.span('step', name, async () => {
      let value: unknown = input;
      for (const stage of stages) {
        throwIfAborted(ctx.signal);
        value = await runStage(stage, value, ctx);
      }
      return value as O;
    });
}

async function runStage(stage: Stage, input: unknown, ctx: Context): Promise<unknown> {
  const maxAttempts = Math.max(1, stage.maxAttempts ?? 1);
  for (let attempt = 1; ; attempt++) {
    const output = await ctx.tracer.span('step', stage.name, () => stage.run(input, ctx), { attempt });
    if (!stage.gate) return output;
    const verdict = await stage.gate(output);
    if (verdict === true) return output;
    ctx.tracer.event('gate', stage.name, { passed: false, attempt, reason: verdict });
    if (attempt >= maxAttempts) throw new GateError(stage.name, verdict);
  }
}

/** Ready-made gates for the most common checks on text output. */
export const gates = {
  nonEmpty: (output: string): true | string => (output.trim().length > 0 ? true : 'output is empty'),
  maxChars:
    (limit: number) =>
    (output: string): true | string =>
      output.length <= limit ? true : `output has ${output.length} characters, the limit is ${limit}`,
  matches:
    (pattern: RegExp, description = String(pattern)) =>
    (output: string): true | string => {
      pattern.lastIndex = 0; // a pattern with the `g` or `y` flag remembers where it stopped
      return pattern.test(output) ? true : `output does not match ${description}`;
    },
  /** Combines gates; the first rejection wins. */
  all:
    <O>(...checks: Array<Gate<O>>): Gate<O> =>
    async (output) => {
      for (const check of checks) {
        const verdict = await check(output);
        if (verdict !== true) return verdict;
      }
      return true;
    },
};
