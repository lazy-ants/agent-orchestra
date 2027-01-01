import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import { agent } from '../src/agent.js';
import { createContext } from '../src/context.js';
import { AbortedError, ConfigError, HttpError, OrchestraError } from '../src/errors.js';
import { hasLlmEnv, llmFromEnv, openAICompatible } from '../src/llm/openai.js';
import { MockLLM } from '../src/llm/mock.js';
import { createTracer } from '../src/trace.js';

interface Captured {
  url: string;
  init: RequestInit;
}

function fakeFetch(respond: (captured: Captured) => Response | Promise<Response>): { fetch: typeof fetch; seen: Captured[] } {
  const seen: Captured[] = [];
  const fn = (async (input: string | URL | Request, init?: RequestInit) => {
    const captured = { url: String(input), init: init ?? {} };
    seen.push(captured);
    return respond(captured);
  }) as typeof fetch;
  return { fetch: fn, seen };
}

const ok = (body: unknown) => new Response(JSON.stringify(body), { status: 200, headers: { 'content-type': 'application/json' } });
const messages = [{ role: 'user' as const, content: 'hello there' }];

describe('openAICompatible', () => {
  it('posts to /chat/completions with model, messages and auth header', async () => {
    const { fetch, seen } = fakeFetch(() => ok({ choices: [{ message: { content: 'hi' } }], usage: { prompt_tokens: 7, completion_tokens: 3 } }));
    const llm = openAICompatible({ baseURL: 'http://host/v1/', model: 'm1', apiKey: 'secret', fetch });
    const reply = await llm.complete({ messages, maxTokens: 50, temperature: 0.2 });

    assert.equal(seen[0]?.url, 'http://host/v1/chat/completions');
    const headers = seen[0]?.init.headers as Record<string, string>;
    assert.equal(headers.authorization, 'Bearer secret');
    assert.deepEqual(JSON.parse(String(seen[0]?.init.body)), { model: 'm1', messages, max_tokens: 50, temperature: 0.2 });
    assert.deepEqual(reply, { text: 'hi', usage: { inputTokens: 7, outputTokens: 3 } });
  });

  it('omits optional fields and the auth header when unset', async () => {
    const { fetch, seen } = fakeFetch(() => ok({ choices: [{ message: { content: 'x' } }] }));
    await openAICompatible({ baseURL: 'http://h', model: 'm', fetch }).complete({ messages });
    assert.deepEqual(Object.keys(JSON.parse(String(seen[0]?.init.body))), ['model', 'messages']);
    assert.equal((seen[0]?.init.headers as Record<string, string>).authorization, undefined);
  });

  it('estimates usage when the provider reports none', async () => {
    const { fetch } = fakeFetch(() => ok({ choices: [{ message: { content: '12345678' } }] }));
    const reply = await openAICompatible({ baseURL: 'http://h', model: 'm', fetch }).complete({ messages });
    assert.deepEqual(reply.usage, { inputTokens: 3, outputTokens: 2 });
  });

  it('forwards custom headers', async () => {
    const { fetch, seen } = fakeFetch(() => ok({ choices: [{ message: { content: 'x' } }] }));
    await openAICompatible({ baseURL: 'http://h', model: 'm', headers: { 'x-team': 'a' }, fetch }).complete({ messages });
    assert.equal((seen[0]?.init.headers as Record<string, string>)['x-team'], 'a');
  });

  it('turns error statuses into HttpError with the retryable flag', async () => {
    for (const [status, retryable] of [[429, true], [503, true], [401, false]] as const) {
      const { fetch } = fakeFetch(() => new Response('nope', { status }));
      await assert.rejects(
        openAICompatible({ baseURL: 'http://h', model: 'm', fetch }).complete({ messages }),
        (e: unknown) => e instanceof HttpError && e.status === status && e.retryable === retryable && /nope/.test(e.message),
      );
    }
  });

  it('never puts the API key into error messages', async () => {
    const { fetch } = fakeFetch(() => new Response('bad', { status: 500 }));
    await assert.rejects(
      openAICompatible({ baseURL: 'http://h', model: 'm', apiKey: 'sk-very-secret', fetch }).complete({ messages }),
      (e: unknown) => e instanceof Error && !e.message.includes('sk-very-secret'),
    );
  });

  it('reports network failures as retryable HttpError(0)', async () => {
    const { fetch } = fakeFetch(() => {
      throw new TypeError('fetch failed');
    });
    await assert.rejects(
      openAICompatible({ baseURL: 'http://h', model: 'm', fetch }).complete({ messages }),
      (e: unknown) => e instanceof HttpError && e.status === 0 && e.retryable,
    );
  });

  it('maps an aborted request to AbortedError', async () => {
    const controller = new AbortController();
    const { fetch } = fakeFetch(() => {
      controller.abort();
      throw new DOMException('aborted', 'AbortError');
    });
    await assert.rejects(openAICompatible({ baseURL: 'http://h', model: 'm', fetch }).complete({ messages, signal: controller.signal }), AbortedError);
  });

  it('reports a connection lost in the middle of the body as retryable', async () => {
    const { fetch } = fakeFetch(() => {
      const body = new ReadableStream<Uint8Array>({
        start(stream) {
          stream.enqueue(new TextEncoder().encode('{"choices":['));
        },
        pull(stream) {
          stream.error(new TypeError('terminated'));
        },
      });
      return new Response(body, { status: 200 });
    });
    await assert.rejects(
      openAICompatible({ baseURL: 'http://h', model: 'm', fetch }).complete({ messages }),
      (e: unknown) => e instanceof HttpError && e.status === 0 && e.retryable && /terminated/.test(e.message),
    );
  });

  it('maps an abort in the middle of the body to AbortedError', async () => {
    const controller = new AbortController();
    const { fetch } = fakeFetch(() => {
      const body = new ReadableStream<Uint8Array>({
        pull(stream) {
          controller.abort();
          stream.error(controller.signal.reason);
        },
      });
      return new Response(body, { status: 200 });
    });
    await assert.rejects(openAICompatible({ baseURL: 'http://h', model: 'm', fetch }).complete({ messages, signal: controller.signal }), AbortedError);
  });

  it('rejects malformed bodies', async () => {
    for (const body of [{}, { choices: [] }, { choices: [{ message: { content: 5 } }] }]) {
      const { fetch } = fakeFetch(() => ok(body));
      await assert.rejects(openAICompatible({ baseURL: 'http://h', model: 'm', fetch }).complete({ messages }), OrchestraError);
    }
  });

  it('rejects bodies that are not JSON', async () => {
    const { fetch } = fakeFetch(() => new Response('<html>', { status: 200 }));
    await assert.rejects(openAICompatible({ baseURL: 'http://h', model: 'm', fetch }).complete({ messages }), /not valid JSON/);
  });
});

describe('llmFromEnv', () => {
  it('lists the missing variables', () => {
    assert.throws(() => llmFromEnv({}), (e: unknown) => e instanceof ConfigError && /LLM_BASE_URL, LLM_MODEL/.test(e.message));
    assert.throws(() => llmFromEnv({ LLM_BASE_URL: 'http://h' }), /LLM_MODEL/);
  });

  it('builds a provider from the environment', () => {
    const llm = llmFromEnv({ LLM_BASE_URL: 'http://h', LLM_MODEL: 'm' });
    assert.equal(typeof llm.complete, 'function');
  });

  it('detects whether a provider is configured', () => {
    assert.equal(hasLlmEnv({}), false);
    assert.equal(hasLlmEnv({ LLM_BASE_URL: 'http://h' }), false);
    assert.equal(hasLlmEnv({ LLM_BASE_URL: 'http://h', LLM_MODEL: 'm' }), true);
  });
});

describe('Retry-After', () => {
  const retryAfterOf = async (value?: string) => {
    const { fetch } = fakeFetch(() => new Response('slow down', { status: 429, headers: value === undefined ? {} : { 'retry-after': value } }));
    const error: unknown = await openAICompatible({ baseURL: 'http://h', model: 'm', fetch }).complete({ messages }).catch((e: unknown) => e);
    assert.ok(error instanceof HttpError);
    return error.retryAfterMs;
  };

  it('is read as seconds or as a date', async () => {
    assert.equal(await retryAfterOf('2'), 2_000);
    const fromDate = await retryAfterOf(new Date(Date.now() + 60_000).toUTCString());
    assert.ok(fromDate !== undefined && fromDate > 55_000 && fromDate <= 60_000, String(fromDate));
    assert.equal(await retryAfterOf(new Date(0).toUTCString()), 0);
  });

  it('is left out when it is missing or unreadable', async () => {
    for (const value of [undefined, '', 'soon']) assert.equal(await retryAfterOf(value), undefined);
  });
});

describe('an answer cut at the token limit', () => {
  it('is marked in the response and in the trace', async () => {
    for (const [finish_reason, truncated] of [['length', true], ['stop', undefined], [undefined, undefined]] as const) {
      const { fetch } = fakeFetch(() => ok({ choices: [{ message: { content: 'cut te' }, finish_reason }] }));
      const llm = openAICompatible({ baseURL: 'http://h', model: 'm', fetch });
      assert.equal((await llm.complete({ messages })).truncated, truncated);

      const tracer = createTracer();
      assert.equal(await agent('write')('x', createContext({ llm, tracer })), 'cut te');
      assert.equal(tracer.events.at(-1)?.data?.truncated, truncated);
    }
  });

  it('can be simulated with MockLLM', async () => {
    assert.equal((await MockLLM.scripted([{ text: 'x', truncated: true }]).complete({ messages })).truncated, true);
    assert.equal((await MockLLM.scripted(['x']).complete({ messages })).truncated, undefined);
  });
});
