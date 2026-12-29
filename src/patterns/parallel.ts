import { abortReason, linkSignals, raceAbort, throwIfAborted, withTimeout } from '../abort.js';
import type { Context, Step } from '../context.js';
import { AbortedError, FanOutError, toError } from '../errors.js';

export interface ParallelOptions {
  /** Maximum number of tasks running at the same time. Default: all of them. */
  concurrency?: number;
  /** Time limit for each task. A task that exceeds it fails with a `TimeoutError`. */
  timeoutMs?: number;
  /**
   * `fail` (default): the first failure cancels the other tasks and throws a `FanOutError`.
   * `collect`: every task runs; failures are reported next to the successful outputs.
   */
  onFailure?: 'fail' | 'collect';
  /** With `collect`: the least number of successful tasks required. Default 1. */
  minSuccesses?: number;
}

export interface ParallelResult<O> {
  /** Outputs by task name, in task order. */
  outputs: Record<string, O>;
  failures: Record<string, Error>;
}

interface Entry<I, O> {
  key: string;
  input: I;
  run: Step<I, O>;
}

/** Runs independent named tasks on the same input and gathers their outputs. */
export function parallel<I, O>(name: string, tasks: Record<string, Step<I, O>>, options: ParallelOptions = {}): Step<I, ParallelResult<O>> {
  return (input, ctx) =>
    ctx.tracer.span('step', name, () => {
      const entries = Object.entries(tasks).map(([key, run]): Entry<I, O> => ({ key, input, run }));
      return runPool(name, entries, options, ctx);
    });
}

export interface FanOutOptions<I, T, O> extends ParallelOptions {
  /** Splits the input into the items to process, for example the sub-questions of a research task. */
  split: (input: I) => T[] | Promise<T[]>;
  worker: Step<T, O>;
}

/** Fan-out over a list that is only known at run time. Task names are `item-<index>`. */
export function fanOut<I, T, O>(name: string, options: FanOutOptions<I, T, O>): Step<I, ParallelResult<O>> {
  return (input, ctx) =>
    ctx.tracer.span('step', name, async () => {
      const items = await options.split(input);
      const entries = items.map((item, index): Entry<T, O> => ({ key: `item-${index}`, input: item, run: options.worker }));
      return runPool(name, entries, options, ctx);
    });
}

/** The outputs of a result in task order. Failed tasks are left out. */
export function outputList<O>(result: ParallelResult<O>): O[] {
  return Object.values(result.outputs);
}

async function runPool<I, O>(name: string, entries: Array<Entry<I, O>>, options: ParallelOptions, ctx: Context): Promise<ParallelResult<O>> {
  throwIfAborted(ctx.signal);
  const mode = options.onFailure ?? 'fail';
  const concurrency = Math.max(1, Math.min(options.concurrency ?? entries.length, entries.length || 1));
  const link = linkSignals(ctx.signal);
  const results = new Map<string, O>();
  const failures: Record<string, Error> = {};
  let firstFailure: { key: string; error: Error } | undefined;
  let next = 0;

  const runEntry = async (entry: Entry<I, O>): Promise<void> => {
    const taskCtx = (signal: AbortSignal): Context => ({ ...ctx, signal });
    const execute = (signal: AbortSignal) => ctx.tracer.span('step', `${name}/${entry.key}`, () => entry.run(entry.input, taskCtx(signal)));
    try {
      const output =
        options.timeoutMs === undefined
          ? await raceAbort(link.signal, execute(link.signal))
          : await withTimeout(options.timeoutMs, link.signal, execute, entry.key);
      results.set(entry.key, output);
    } catch (raw) {
      const error = toError(raw);
      if (mode === 'fail') {
        if (firstFailure) return; // a sibling that was cancelled because of the first failure
        firstFailure = { key: entry.key, error };
        failures[entry.key] = error;
        link.abort(error);
        return;
      }
      failures[entry.key] = error;
    }
  };

  const worker = async (): Promise<void> => {
    while (!link.signal.aborted) {
      const entry = entries[next++];
      if (!entry) return;
      await runEntry(entry);
    }
  };

  try {
    await Promise.all(Array.from({ length: concurrency }, worker));
  } finally {
    link.dispose();
  }

  if (ctx.signal?.aborted) throw abortReason(ctx.signal);
  if (firstFailure) {
    if (firstFailure.error instanceof AbortedError) throw firstFailure.error;
    throw new FanOutError(`${name}: task "${firstFailure.key}" failed: ${firstFailure.error.message}`, failures, { cause: firstFailure.error });
  }

  const required = mode === 'collect' ? Math.min(options.minSuccesses ?? 1, entries.length) : 0;
  if (results.size < required) {
    throw new FanOutError(`${name}: only ${results.size} of ${entries.length} tasks succeeded, ${required} required`, failures);
  }
  const outputs: Record<string, O> = {};
  for (const entry of entries) if (results.has(entry.key)) outputs[entry.key] = results.get(entry.key) as O;
  return { outputs, failures };
}
