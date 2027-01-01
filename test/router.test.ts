import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import { createContext, type Step } from '../src/context.js';
import { AbortedError, RouteError } from '../src/errors.js';
import { MockLLM } from '../src/llm/mock.js';
import { llmClassifier, pickLabel, router } from '../src/patterns/router.js';
import { createTracer } from '../src/trace.js';

const ctx = (llm = MockLLM.scripted([])) => createContext({ llm });
const handler = (tag: string): Step<string, string> => async (input) => `${tag}:${input}`;

describe('router', () => {
  const route = router<string, string>('triage', {
    classify: async (input) => (input.includes('refund') ? 'billing' : input.includes('crash') ? 'bug' : 'other'),
    routes: { billing: handler('B'), bug: handler('X') },
    fallback: handler('F'),
  });

  it('sends the input to the matching route and reports which one answered', async () => {
    assert.deepEqual(await route('refund please', ctx()), { route: 'billing', output: 'B:refund please' });
    assert.deepEqual(await route('app crash', ctx()), { route: 'bug', output: 'X:app crash' });
  });

  it('uses the fallback for unknown labels', async () => {
    assert.deepEqual(await route('hello', ctx()), { route: 'fallback', output: 'F:hello' });
  });

  it('throws a RouteError naming the known routes when there is no fallback', async () => {
    const strict = router<string, string>('strict', { classify: async () => 'weird', routes: { a: handler('A'), b: handler('B') } });
    await assert.rejects(strict('x', ctx()), (e: unknown) => e instanceof RouteError && /no route for "weird"; known routes: a, b/.test(e.message));
  });

  it('does not treat inherited object properties as routes', async () => {
    const strict = router<string, string>('proto', { classify: async () => 'toString', routes: { a: handler('A') } });
    await assert.rejects(strict('x', ctx()), RouteError);
  });

  it('only runs the chosen route', async () => {
    let other = 0;
    const r = router<string, string>('one', {
      classify: async () => 'a',
      routes: { a: handler('A'), b: async () => (other++, 'B') },
    });
    await r('x', ctx());
    assert.equal(other, 0);
  });

  it('propagates errors from the chosen route and from the classifier', async () => {
    const failing = router<string, string>('f', {
      classify: async () => 'a',
      routes: {
        a: async () => {
          throw new Error('specialist failed');
        },
      },
    });
    await assert.rejects(failing('x', ctx()), /specialist failed/);
    const badClassifier = router<string, string>('g', {
      classify: async () => {
        throw new Error('classifier failed');
      },
      routes: {},
    });
    await assert.rejects(badClassifier('x', ctx()), /classifier failed/);
  });

  it('records label and route on the span', async () => {
    const tracer = createTracer();
    await route('refund', createContext({ llm: MockLLM.scripted([]), tracer }));
    const end = tracer.events.find((e) => e.name === 'triage' && e.type === 'end');
    assert.deepEqual(end?.data, { label: 'billing', route: 'billing' });
    assert.ok(tracer.events.some((e) => e.name === 'triage/classify'));
  });
});

describe('pickLabel', () => {
  const labels = ['billing', 'bug', 'sales'];

  it('matches exactly, ignoring case and surrounding punctuation', () => {
    assert.equal(pickLabel('  Billing. ', labels), 'billing');
    assert.equal(pickLabel('"bug"', labels), 'bug');
  });

  it('finds the single label inside a sentence', () => {
    assert.equal(pickLabel('I think this is a sales question', labels), 'sales');
  });

  it('does not match a label inside another word', () => {
    assert.equal(pickLabel('debugging', labels), 'debugging');
  });

  it('returns the cleaned answer when several labels appear', () => {
    assert.equal(pickLabel('billing or bug?', labels), 'billing or bug');
  });

  it('returns the cleaned answer when no label appears', () => {
    assert.equal(pickLabel('No idea.', labels), 'no idea');
  });

  it('escapes regular expression characters in labels', () => {
    assert.equal(pickLabel('route to c++ team', ['c++', 'java']), 'c++');
  });
});

describe('llmClassifier', () => {
  it('lists the labels in the system prompt and asks for deterministic output', async () => {
    const llm = MockLLM.scripted(['bug']);
    const label = await llmClassifier(['billing', 'bug'], { instruction: 'Classify support tickets.' })('it crashed', ctx(llm));
    assert.equal(label, 'bug');
    const request = llm.calls[0];
    assert.match(request?.messages[0]?.content ?? '', /Classify support tickets\.[\s\S]*billing, bug/);
    assert.equal(request?.temperature, 0);
  });

  it('normalises chatty answers', async () => {
    const label = await llmClassifier(['billing', 'bug'])('x', ctx(MockLLM.scripted(['Label: Billing'])));
    assert.equal(label, 'billing');
  });

  it('works inside a router with a model on both sides', async () => {
    const llm = MockLLM.scripted(['bug', 'Thanks, we are on it.']);
    const r = router<string, string>('support', {
      classify: llmClassifier(['billing', 'bug']),
      routes: { bug: async (input, c) => (await c.llm.complete({ messages: [{ role: 'user', content: input }] })).text, billing: handler('B') },
    });
    assert.deepEqual(await r('app crashed', ctx(llm)), { route: 'bug', output: 'Thanks, we are on it.' });
  });

  it('stops when aborted', async () => {
    const controller = new AbortController();
    controller.abort();
    await assert.rejects(llmClassifier(['a'])('x', createContext({ llm: MockLLM.scripted(['a']), signal: controller.signal })), AbortedError);
  });
});

describe('pickLabel with symbols, other scripts and overlapping labels', () => {
  it('does not take C++ for C', () => {
    const labels = ['C', 'C++'];
    for (const answer of ['C++', 'c++.', '**C++**', 'The answer is C++.']) assert.equal(pickLabel(answer, labels), 'C++', answer);
    assert.equal(pickLabel('C.', labels), 'C');
  });

  it('matches whole words in any script', () => {
    assert.equal(pickLabel('невозврат', ['возврат', 'невозврат']), 'невозврат');
    assert.equal(pickLabel('Ответ: «Счёт».', ['счёт', 'другое']), 'счёт');
    assert.equal(pickLabel('расчёт', ['счёт', 'другое']), 'расчёт');
    assert.equal(pickLabel('Über', ['über', 'unter']), 'über');
  });

  it('prefers the longer label when one contains the other, and stays undecided between two', () => {
    const labels = ['bug', 'bug report', 'sales'];
    assert.equal(pickLabel('This is a bug report', labels), 'bug report');
    assert.equal(pickLabel('bug or sales', labels), 'bug or sales');
  });
});
