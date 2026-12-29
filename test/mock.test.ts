import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import { MockLLM } from '../src/llm/mock.js';
import { AbortedError, OrchestraError } from '../src/errors.js';

const ask = (text: string, extra: object = {}) => ({ messages: [{ role: 'user' as const, content: text }], ...extra });

describe('MockLLM.scripted', () => {
  it('returns replies in order', async () => {
    const llm = MockLLM.scripted(['one', 'two']);
    assert.equal((await llm.complete(ask('a'))).text, 'one');
    assert.equal((await llm.complete(ask('b'))).text, 'two');
  });

  it('fails clearly when the script is exhausted', async () => {
    const llm = MockLLM.scripted(['only']);
    await llm.complete(ask('a'));
    await assert.rejects(llm.complete(ask('b')), (e: unknown) => e instanceof OrchestraError && /exhausted/.test(e.message));
  });

  it('throws scripted errors', async () => {
    const llm = MockLLM.scripted([new Error('rate limited'), 'fine']);
    await assert.rejects(llm.complete(ask('a')), /rate limited/);
    assert.equal((await llm.complete(ask('a'))).text, 'fine');
  });

  it('accepts functions that see the request and the call index', async () => {
    const llm = MockLLM.scripted([(req, i) => `${i}:${req.messages[0]?.content}`]);
    assert.equal((await llm.complete(ask('hello'))).text, '0:hello');
  });

  it('accepts async functions', async () => {
    const llm = MockLLM.scripted([async () => 'later']);
    assert.equal((await llm.complete(ask('x'))).text, 'later');
  });

  it('records every request', async () => {
    const llm = MockLLM.scripted(['a', 'b']);
    await llm.complete(ask('first'));
    await llm.complete(ask('second'));
    assert.equal(llm.callCount, 2);
    assert.equal(llm.calls[1]?.messages[0]?.content, 'second');
  });
});

describe('MockLLM.withRules', () => {
  const llm = () =>
    MockLLM.withRules([
      { when: /refund/i, reply: 'billing' },
      { when: 'crash', reply: 'bug' },
      { when: (prompt) => prompt.length > 20, reply: 'long' },
    ]);

  it('matches a regular expression', async () => assert.equal((await llm().complete(ask('I want a REFUND'))).text, 'billing'));
  it('matches repeatedly with a global pattern', async () => {
    const global = MockLLM.withRules([{ when: /refund/g, reply: 'billing' }], 'other');
    for (let i = 0; i < 3; i++) assert.equal((await global.complete(ask('refund'))).text, 'billing');
  });
  it('matches a substring', async () => assert.equal((await llm().complete(ask('app crash'))).text, 'bug'));
  it('matches a predicate', async () => assert.equal((await llm().complete(ask('x'.repeat(30)))).text, 'long'));

  it('lets the first matching rule win', async () => {
    assert.equal((await llm().complete(ask('crash and refund'))).text, 'billing');
  });

  it('searches system messages too', async () => {
    const reply = await llm().complete({
      messages: [
        { role: 'system', content: 'handle refund requests' },
        { role: 'user', content: 'hi' },
      ],
    });
    assert.equal(reply.text, 'billing');
  });

  it('fails when nothing matches and there is no fallback', async () => {
    await assert.rejects(llm().complete(ask('hi')), /no rule/);
  });

  it('uses the fallback when given', async () => {
    const withFallback = MockLLM.withRules([], 'default');
    assert.equal((await withFallback.complete(ask('anything'))).text, 'default');
  });
});

describe('MockLLM usage and timing', () => {
  it('estimates token usage from text length', async () => {
    const reply = await MockLLM.scripted(['12345678']).complete(ask('1234'));
    assert.deepEqual(reply.usage, { inputTokens: 1, outputTokens: 2 });
  });

  it('lets a reply override usage', async () => {
    const reply = await MockLLM.scripted([{ text: 'x', usage: { inputTokens: 500 } }]).complete(ask('a'));
    assert.equal(reply.usage.inputTokens, 500);
    assert.equal(reply.usage.outputTokens, 1);
  });

  it('simulates latency and honours abort while waiting', async () => {
    const controller = new AbortController();
    const llm = MockLLM.scripted([{ text: 'slow', delayMs: 500 }]);
    setTimeout(() => controller.abort(), 10);
    await assert.rejects(llm.complete(ask('a', { signal: controller.signal })), AbortedError);
  });

  it('does not consume a reply when the signal is already aborted', async () => {
    const controller = new AbortController();
    controller.abort();
    const llm = MockLLM.scripted(['kept']);
    await assert.rejects(llm.complete(ask('a', { signal: controller.signal })), AbortedError);
    assert.equal((await llm.complete(ask('a'))).text, 'kept');
  });
});
