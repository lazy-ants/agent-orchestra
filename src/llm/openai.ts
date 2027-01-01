import { abortReason } from '../abort.js';
import { ConfigError, HttpError, OrchestraError } from '../errors.js';
import { estimateTokens, type LLM, type LLMRequest, type LLMResponse } from '../types.js';

export interface OpenAICompatibleOptions {
  /** Base URL that serves `POST /chat/completions`, for example `http://localhost:11434/v1`. */
  baseURL: string;
  model: string;
  apiKey?: string;
  headers?: Record<string, string>;
  /** Injectable for tests. Defaults to the global `fetch`. */
  fetch?: typeof fetch;
}

interface ChatCompletionBody {
  choices?: Array<{ message?: { content?: unknown }; finish_reason?: unknown }>;
  usage?: { prompt_tokens?: unknown; completion_tokens?: unknown };
}

function numberOr(value: unknown, fallback: number): number {
  return typeof value === 'number' && Number.isFinite(value) ? value : fallback;
}

/** Reads `Retry-After`, which is a number of seconds or an HTTP date. */
function parseRetryAfter(value: string | null): number | undefined {
  if (!value?.trim()) return undefined;
  const ms = /^\s*\d+(\.\d+)?\s*$/.test(value) ? Number(value) * 1000 : Date.parse(value) - Date.now();
  return Number.isFinite(ms) ? Math.max(0, ms) : undefined;
}

/** An adapter for any server that speaks the widely used `/chat/completions` JSON protocol. */
export function openAICompatible(options: OpenAICompatibleOptions): LLM {
  const doFetch = options.fetch ?? globalThis.fetch;
  const url = `${options.baseURL.replace(/\/+$/, '')}/chat/completions`;

  return {
    async complete(request: LLMRequest): Promise<LLMResponse> {
      const headers: Record<string, string> = { 'content-type': 'application/json', ...options.headers };
      if (options.apiKey) headers.authorization = `Bearer ${options.apiKey}`;
      const body = {
        model: options.model,
        messages: request.messages,
        ...(request.maxTokens !== undefined ? { max_tokens: request.maxTokens } : {}),
        ...(request.temperature !== undefined ? { temperature: request.temperature } : {}),
      };

      let response: Response;
      try {
        response = await doFetch(url, {
          method: 'POST',
          headers,
          body: JSON.stringify(body),
          ...(request.signal ? { signal: request.signal } : {}),
        });
      } catch (error) {
        if (request.signal?.aborted) throw abortReason(request.signal);
        throw new HttpError(0, `request to ${url} failed: ${error instanceof Error ? error.message : String(error)}`, { cause: error });
      }

      if (!response.ok) {
        const detail = (await response.text().catch(() => '')).slice(0, 200);
        throw new HttpError(response.status, `provider answered ${response.status}${detail ? `: ${detail}` : ''}`, {
          retryAfterMs: parseRetryAfter(response.headers.get('retry-after')),
        });
      }

      let parsed: ChatCompletionBody;
      try {
        parsed = (await response.json()) as ChatCompletionBody;
      } catch (error) {
        if (request.signal?.aborted) throw abortReason(request.signal);
        if (error instanceof SyntaxError) throw new OrchestraError('provider returned a body that is not valid JSON', { cause: error });
        throw new HttpError(0, `reading the response of ${url} failed: ${error instanceof Error ? error.message : String(error)}`, { cause: error });
      }
      const content = parsed.choices?.[0]?.message?.content;
      if (typeof content !== 'string') throw new OrchestraError('provider response has no choices[0].message.content');

      const promptText = request.messages.map((message) => message.content).join('\n');
      return {
        text: content,
        usage: {
          inputTokens: numberOr(parsed.usage?.prompt_tokens, estimateTokens(promptText)),
          outputTokens: numberOr(parsed.usage?.completion_tokens, estimateTokens(content)),
        },
        ...(parsed.choices?.[0]?.finish_reason === 'length' ? { truncated: true } : {}),
      };
    },
  };
}

/** Builds a provider from `LLM_BASE_URL`, `LLM_MODEL` and, optionally, `LLM_API_KEY`. */
export function llmFromEnv(env: Record<string, string | undefined> = process.env): LLM {
  const missing = ['LLM_BASE_URL', 'LLM_MODEL'].filter((name) => !env[name]);
  if (missing.length > 0) throw new ConfigError(`missing environment variables: ${missing.join(', ')}`);
  return openAICompatible({
    baseURL: env.LLM_BASE_URL as string,
    model: env.LLM_MODEL as string,
    ...(env.LLM_API_KEY ? { apiKey: env.LLM_API_KEY } : {}),
  });
}

/** True when the environment is configured for a real provider. */
export function hasLlmEnv(env: Record<string, string | undefined> = process.env): boolean {
  return Boolean(env.LLM_BASE_URL && env.LLM_MODEL);
}
