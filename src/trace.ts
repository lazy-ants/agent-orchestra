import { AsyncLocalStorage } from 'node:async_hooks';
import { errorMessage } from './errors.js';

export type TraceKind = 'step' | 'llm' | 'retry' | 'gate' | 'guardrail' | 'budget' | 'event';

export interface TraceEvent {
  id: number;
  parentId?: number;
  type: 'start' | 'end' | 'error' | 'event';
  kind: TraceKind;
  name: string;
  /** Epoch milliseconds. */
  at: number;
  durationMs?: number;
  data?: Record<string, unknown>;
  error?: string;
}

export interface Span {
  readonly id: number;
  /** Attaches attributes that are reported on the span's end event. */
  set(data: Record<string, unknown>): void;
}

export interface Tracer {
  /** Runs `fn` inside a span; spans started inside `fn` become its children. */
  span<T>(kind: TraceKind, name: string, fn: (span: Span) => Promise<T>, data?: Record<string, unknown>): Promise<T>;
  /** Records a point-in-time event under the current span. */
  event(kind: TraceKind, name: string, data?: Record<string, unknown>): void;
}

export interface RecordingTracer extends Tracer {
  readonly events: readonly TraceEvent[];
  clear(): void;
}

export interface TracerOptions {
  /** Called synchronously for every event, for example to forward it to a logger. */
  onEvent?: (event: TraceEvent) => void;
  /** Maximum number of events kept in memory; the oldest are dropped first. Default 10 000. */
  maxEvents?: number;
  now?: () => number;
}

export function createTracer(options: TracerOptions = {}): RecordingTracer {
  const now = options.now ?? (() => Date.now());
  const maxEvents = options.maxEvents ?? 10_000;
  const current = new AsyncLocalStorage<number>();
  const events: TraceEvent[] = [];
  let nextId = 1;

  const push = (event: TraceEvent): void => {
    if (events.length >= maxEvents) events.shift();
    events.push(event);
    options.onEvent?.(event);
  };

  const base = (id: number, parentId: number | undefined) => (parentId === undefined ? { id } : { id, parentId });

  return {
    get events() {
      return events;
    },
    clear() {
      events.length = 0;
    },
    async span(kind, name, fn, data) {
      const id = nextId++;
      const parentId = current.getStore();
      const startedAt = now();
      const attributes: Record<string, unknown> = { ...data };
      push({ ...base(id, parentId), type: 'start', kind, name, at: startedAt, ...(data ? { data: { ...data } } : {}) });
      const span: Span = {
        id,
        set: (extra) => {
          Object.assign(attributes, extra);
        },
      };
      try {
        const result = await current.run(id, () => fn(span));
        const endedAt = now();
        push({
          ...base(id, parentId),
          type: 'end',
          kind,
          name,
          at: endedAt,
          durationMs: endedAt - startedAt,
          ...(Object.keys(attributes).length > 0 ? { data: { ...attributes } } : {}),
        });
        return result;
      } catch (error) {
        const endedAt = now();
        push({
          ...base(id, parentId),
          type: 'error',
          kind,
          name,
          at: endedAt,
          durationMs: endedAt - startedAt,
          error: errorMessage(error),
          ...(Object.keys(attributes).length > 0 ? { data: { ...attributes } } : {}),
        });
        throw error;
      }
    },
    event(kind, name, data) {
      const id = nextId++;
      push({ ...base(id, current.getStore()), type: 'event', kind, name, at: now(), ...(data ? { data: { ...data } } : {}) });
    },
  };
}

/** A tracer that records nothing. This is the default so that tracing costs nothing unless asked for. */
export const noopTracer: Tracer = {
  span: (_kind, _name, fn) => fn({ id: 0, set: () => undefined }),
  event: () => undefined,
};
