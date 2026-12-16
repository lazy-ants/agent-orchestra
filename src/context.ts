import { noopTracer, type Tracer } from './trace.js';
import type { LLM } from './types.js';

/** Everything a step needs from its environment. */
export interface Context {
  llm: LLM;
  tracer: Tracer;
  signal?: AbortSignal;
}

/** A unit of work. Every orchestrator both takes steps and returns one, so they nest freely. */
export type Step<I, O> = (input: I, ctx: Context) => Promise<O>;

export interface ContextInit {
  llm: LLM;
  tracer?: Tracer;
  signal?: AbortSignal;
}

export function createContext(init: ContextInit): Context {
  return {
    llm: init.llm,
    tracer: init.tracer ?? noopTracer,
    ...(init.signal ? { signal: init.signal } : {}),
  };
}

export function withSignal(ctx: Context, signal: AbortSignal | undefined): Context {
  const { signal: _previous, ...rest } = ctx;
  return signal ? { ...rest, signal } : rest;
}
