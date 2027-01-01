import type { Context, Step } from './context.js';
import { errorMessage } from './errors.js';
import { retry, type RetryOptions } from './retry.js';

export interface AgentOptions<I> {
  /** System prompt sent before the input. */
  system?: string;
  /** Turns the input into the user message. Defaults to `String(input)`. */
  prompt?: (input: I) => string;
  maxTokens?: number;
  temperature?: number;
  /** Retry policy for transient provider errors. Default: 2 retries. Pass `false` to disable. */
  retry?: RetryOptions | false;
}

/** A single model call as a step: input in, text out. */
export function agent<I = string>(name: string, options: AgentOptions<I> = {}): Step<I, string> {
  const toPrompt = options.prompt ?? ((input: I) => String(input));
  return (input: I, ctx: Context) =>
    ctx.tracer.span('llm', name, async (span) => {
      const messages = [
        ...(options.system ? [{ role: 'system' as const, content: options.system }] : []),
        { role: 'user' as const, content: toPrompt(input) },
      ];
      const call = () =>
        ctx.llm.complete({
          messages,
          ...(options.maxTokens !== undefined ? { maxTokens: options.maxTokens } : {}),
          ...(options.temperature !== undefined ? { temperature: options.temperature } : {}),
          ...(ctx.signal ? { signal: ctx.signal } : {}),
        });
      const response =
        options.retry === false
          ? await call()
          : await retry(call, {
              retries: 2,
              ...options.retry,
              ...(ctx.signal ? { signal: ctx.signal } : {}),
              onRetry: (info) => {
                ctx.tracer.event('retry', name, { attempt: info.attempt, delayMs: Math.round(info.delayMs), error: errorMessage(info.error) });
                options.retry && options.retry.onRetry?.(info);
              },
            });
      span.set({ inputTokens: response.usage.inputTokens, outputTokens: response.usage.outputTokens, ...(response.truncated ? { truncated: true } : {}) });
      return response.text;
    });
}
