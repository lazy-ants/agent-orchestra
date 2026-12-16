import type { SupervisorState } from './supervisor.js';

export type Verdict =
  | { action: 'allow' }
  | { action: 'veto'; reason: string }
  | { action: 'redact'; value: string; reason?: string };

export const allow: Verdict = { action: 'allow' };
export const veto = (reason: string): Verdict => ({ action: 'veto', reason });
export const redact = (value: string, reason?: string): Verdict => ({ action: 'redact', value, ...(reason ? { reason } : {}) });

export interface DelegateCall {
  worker: string;
  input: string;
}

export interface WorkerResult {
  worker: string;
  input: string;
  output: string;
}

/**
 * Hooks that can stop or rewrite what flows through a supervisor.
 * Every hook may be asynchronous, so a hook can call a policy service or another model.
 */
export interface Guardrails {
  /** Runs before a worker is called. A veto skips the call; a redaction replaces the worker's input. */
  beforeDelegate?: (call: DelegateCall, state: SupervisorState) => Verdict | Promise<Verdict>;
  /** Runs on the worker's answer. A veto hides it from the planner; a redaction replaces it. */
  afterWorker?: (result: WorkerResult, state: SupervisorState) => Verdict | Promise<Verdict>;
  /** Runs on the final answer. A veto sends the planner back to work; a redaction replaces the answer. */
  beforeFinish?: (output: string, state: SupervisorState) => Verdict | Promise<Verdict>;
  /**
   * `feedback` (default): a veto is reported to the planner, which can try something else.
   * `abort`: a veto ends the run with a `GuardrailError`.
   */
  onVeto?: 'feedback' | 'abort';
}

/** A check on text. Both synchronous and asynchronous checks are accepted by `chain`. */
export type TextCheck = (text: string) => Verdict | Promise<Verdict>;
export type SyncTextCheck = (text: string) => Verdict;

/** Vetoes text that matches any of the patterns. */
export function denyPatterns(rules: Array<{ pattern: RegExp; reason: string }>): SyncTextCheck {
  return (text) => {
    for (const rule of rules) {
      rule.pattern.lastIndex = 0;
      if (rule.pattern.test(text)) return veto(rule.reason);
    }
    return allow;
  };
}

/** Replaces sensitive fragments. The verdict is `allow` when nothing matched. */
export function redactPatterns(rules: Array<{ pattern: RegExp; replacement: string }>): SyncTextCheck {
  return (text) => {
    let result = text;
    for (const rule of rules) result = result.replace(new RegExp(rule.pattern.source, rule.pattern.flags.includes('g') ? rule.pattern.flags : `${rule.pattern.flags}g`), rule.replacement);
    return result === text ? allow : redact(result, 'sensitive data removed');
  };
}

/** Vetoes text longer than `limit` characters. */
export function maxLength(limit: number): SyncTextCheck {
  return (text) => (text.length <= limit ? allow : veto(`text has ${text.length} characters, the limit is ${limit}`));
}

/** Runs checks in order. The first veto wins; redactions are applied one after another. */
export function chain(...checks: TextCheck[]): (text: string) => Promise<Verdict> {
  return async (text) => {
    let current = text;
    for (const check of checks) {
      const verdict = await check(current);
      if (verdict.action === 'veto') return verdict;
      if (verdict.action === 'redact') current = verdict.value;
    }
    return current === text ? allow : redact(current, 'sensitive data removed');
  };
}

/** Patterns for data that usually must not reach a model or a customer. They are a starting point, not a compliance tool. */
export const commonRedactions = [
  { pattern: /[\w.+-]+@[\w-]+(?:\.[\w-]+)+/g, replacement: '[email]' },
  { pattern: /\b\d(?:[ -]?\d){12,18}\b/g, replacement: '[card number]' },
];
