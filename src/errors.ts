/** Base class for every error thrown by this library. */
export class OrchestraError extends Error {
  constructor(message: string, options?: { cause?: unknown }) {
    super(message, options);
    this.name = new.target.name;
  }
}

/** The run was cancelled through an AbortSignal. */
export class AbortedError extends OrchestraError {}

/** An operation did not finish within its time limit. */
export class TimeoutError extends OrchestraError {
  readonly ms: number;
  constructor(ms: number, label = 'operation') {
    super(`${label} timed out after ${ms} ms`);
    this.ms = ms;
  }
}

export type BudgetKind = 'tokens' | 'steps' | 'time';

/** A token, step or time budget has been used up. */
export class BudgetExceededError extends OrchestraError {
  readonly kind: BudgetKind;
  readonly limit: number;
  readonly used: number;
  constructor(kind: BudgetKind, limit: number, used: number) {
    super(`${kind} budget exceeded: used ${used} of ${limit}`);
    this.kind = kind;
    this.limit = limit;
    this.used = used;
  }
}

/** A validation gate rejected the output of a stage. */
export class GateError extends OrchestraError {
  readonly stage: string;
  constructor(stage: string, reason: string) {
    super(`gate failed after "${stage}": ${reason}`);
    this.stage = stage;
  }
}

/** The router could not map a classification to a route. */
export class RouteError extends OrchestraError {}

/** A guardrail vetoed an action and the run is configured to abort on veto. */
export class GuardrailError extends OrchestraError {}

/** One or more parallel tasks failed. */
export class FanOutError extends OrchestraError {
  readonly failures: Readonly<Record<string, Error>>;
  constructor(message: string, failures: Record<string, Error>, options?: { cause?: unknown }) {
    super(message, options);
    this.failures = failures;
  }
}

/** An HTTP provider answered with an error, or could not be reached (status 0). */
export class HttpError extends OrchestraError {
  readonly status: number;
  readonly retryable: boolean;
  /** How long the provider asked to wait, from its `Retry-After` header. */
  readonly retryAfterMs?: number;
  constructor(status: number, message: string, options: { cause?: unknown; retryAfterMs?: number | undefined } = {}) {
    super(message, 'cause' in options ? { cause: options.cause } : undefined);
    this.status = status;
    if (options.retryAfterMs !== undefined) this.retryAfterMs = options.retryAfterMs;
    this.retryable = status === 0 || status === 408 || status === 429 || status >= 500;
  }
}

/** Invalid configuration, for example missing environment variables. */
export class ConfigError extends OrchestraError {}

export function errorMessage(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

export function toError(value: unknown): Error {
  return value instanceof Error ? value : new Error(String(value));
}
