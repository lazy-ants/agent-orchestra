import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import { createContext } from '../src/context.js';
import { GuardrailError } from '../src/errors.js';
import { MockLLM } from '../src/llm/mock.js';
import { allow, chain, commonRedactions, denyPatterns, maxLength, redact, redactPatterns, veto } from '../src/patterns/guardrails.js';
import { formatHistory, supervisor, type Decision, type Planner, type Worker } from '../src/patterns/supervisor.js';
import { createTracer } from '../src/trace.js';

const ctx = (tracer?: ReturnType<typeof createTracer>) => createContext({ llm: MockLLM.scripted([]), ...(tracer ? { tracer } : {}) });
const playback = (decisions: Decision[]): Planner => {
  let i = 0;
  return async () => decisions[i++] ?? { action: 'finish', output: 'out of script' };
};
const delegate = (worker: string, input = 'go'): Decision => ({ action: 'delegate', worker, input });
const finish = (output: string): Decision => ({ action: 'finish', output });

function recorder(): Worker & { inputs: string[] } {
  const inputs: string[] = [];
  return { description: 'records', inputs, run: async (input) => (inputs.push(input), `did:${input}`) };
}

describe('beforeDelegate', () => {
  it('vetoes a delegation: the worker is not called and the planner is told why', async () => {
    const refunds = recorder();
    const seen: string[] = [];
    const planner: Planner = async (state) => {
      seen.push(formatHistory(state.history));
      return state.history.length === 0 ? delegate('refund', 'refund 900 EUR') : finish('escalated');
    };
    const result = await supervisor('s', {
      workers: { refund: refunds },
      planner,
      guardrails: { beforeDelegate: (call) => (/900/.test(call.input) ? veto('refunds above 100 EUR need a human') : allow) },
    })('t', ctx());
    assert.equal(refunds.inputs.length, 0);
    assert.equal(result.history[0]?.vetoed, 'refunds above 100 EUR need a human');
    assert.match(seen[1] ?? '', /VETOED: refunds above 100 EUR need a human/);
    assert.equal(result.output, 'escalated');
  });

  it('counts vetoed delegations as steps so a stubborn planner cannot loop forever', async () => {
    const result = await supervisor('s', {
      workers: { w: recorder() },
      planner: async () => delegate('w'),
      guardrails: { beforeDelegate: () => veto('never') },
      limits: { maxSteps: 4 },
    })('t', ctx());
    assert.equal(result.exhausted, 'steps');
    assert.equal(result.history.length, 4);
  });

  it('redacts the input the worker receives', async () => {
    const w = recorder();
    const result = await supervisor('s', {
      workers: { w },
      planner: playback([delegate('w', 'mail me at ann@example.com'), finish('ok')]),
      guardrails: { beforeDelegate: (call) => redactPatterns(commonRedactions)(call.input) },
    })('t', ctx());
    assert.deepEqual(w.inputs, ['mail me at [email]']);
    assert.equal(result.history[0]?.input, 'mail me at [email]');
    assert.equal(result.history[0]?.redacted, true);
  });

  it('is given the call and the current state', async () => {
    let captured = '';
    await supervisor('s', {
      workers: { w: recorder() },
      planner: playback([delegate('w', 'a'), delegate('w', 'b'), finish('x')]),
      guardrails: {
        beforeDelegate: (call, state) => {
          captured += `${call.worker}:${call.input}:${state.history.length};`;
          return allow;
        },
      },
    })('t', ctx());
    assert.equal(captured, 'w:a:1;w:b:2;');
  });

  it('supports asynchronous hooks', async () => {
    const w = recorder();
    await supervisor('s', {
      workers: { w },
      planner: playback([delegate('w'), finish('x')]),
      guardrails: { beforeDelegate: async () => veto('policy service said no') },
    })('t', ctx());
    assert.equal(w.inputs.length, 0);
  });
});

describe('afterWorker', () => {
  it('hides a vetoed answer from the planner', async () => {
    const leaky: Worker = { description: 'leaks', run: async () => 'internal API key: sk-123' };
    const result = await supervisor('s', {
      workers: { leaky },
      planner: playback([delegate('leaky'), finish('ok')]),
      guardrails: { afterWorker: (r) => (r.output.includes('sk-') ? veto('contains a secret') : allow) },
    })('t', ctx());
    assert.equal(result.history[0]?.output, undefined);
    assert.equal(result.history[0]?.vetoed, 'contains a secret');
  });

  it('redacts the answer before the planner sees it', async () => {
    const worker: Worker = { description: 'x', run: async () => 'customer jo@x.io paid with 4111 1111 1111 1111' };
    const result = await supervisor('s', {
      workers: { worker },
      planner: playback([delegate('worker'), finish('ok')]),
      guardrails: { afterWorker: (r) => redactPatterns(commonRedactions)(r.output) },
    })('t', ctx());
    assert.equal(result.history[0]?.output, 'customer [email] paid with [card number]');
    assert.equal(result.history[0]?.redacted, true);
  });

  it('receives the worker input that was actually used', async () => {
    let seenInput = '';
    await supervisor('s', {
      workers: { w: recorder() },
      planner: playback([delegate('w', 'secret'), finish('x')]),
      guardrails: {
        beforeDelegate: () => redact('masked'),
        afterWorker: (r) => ((seenInput = r.input), allow),
      },
    })('t', ctx());
    assert.equal(seenInput, 'masked');
  });
});

describe('beforeFinish', () => {
  it('sends the planner back to work when the final answer is vetoed', async () => {
    const result = await supervisor('s', {
      workers: {},
      planner: playback([finish('You will definitely win the case.'), finish('I cannot promise an outcome.')]),
      guardrails: { beforeFinish: (output) => (/definitely/.test(output) ? veto('no guarantees') : allow) },
    })('t', ctx());
    assert.equal(result.output, 'I cannot promise an outcome.');
    assert.equal(result.history[0]?.worker, '(final answer)');
    assert.equal(result.history[0]?.vetoed, 'no guarantees');
  });

  it('redacts the final answer', async () => {
    const result = await supervisor('s', {
      workers: {},
      planner: playback([finish('write to boss@corp.com')]),
      guardrails: { beforeFinish: (output) => redactPatterns(commonRedactions)(output) },
    })('t', ctx());
    assert.equal(result.output, 'write to [email]');
  });

  it('cannot veto forever: the step budget ends the run', async () => {
    const result = await supervisor('s', {
      workers: {},
      planner: async () => finish('nope'),
      guardrails: { beforeFinish: () => veto('never acceptable') },
      limits: { maxSteps: 3 },
    })('t', ctx());
    assert.equal(result.status, 'budget-exhausted');
    assert.equal(result.output, undefined);
  });
});

describe('onVeto: abort', () => {
  it('throws a GuardrailError instead of giving feedback', async () => {
    const w = recorder();
    await assert.rejects(
      supervisor('s', {
        workers: { w },
        planner: playback([delegate('w')]),
        guardrails: { onVeto: 'abort', beforeDelegate: () => veto('forbidden') },
      })('t', ctx()),
      (e: unknown) => e instanceof GuardrailError && /beforeDelegate vetoed: forbidden/.test(e.message),
    );
    assert.equal(w.inputs.length, 0);
  });

  it('is not swallowed as a worker error', async () => {
    await assert.rejects(
      supervisor('s', {
        workers: { w: recorder() },
        planner: playback([delegate('w')]),
        guardrails: { onVeto: 'abort', afterWorker: () => veto('bad answer') },
      })('t', ctx()),
      GuardrailError,
    );
  });

  it('still allows redactions', async () => {
    const result = await supervisor('s', {
      workers: {},
      planner: playback([finish('a@b.co')]),
      guardrails: { onVeto: 'abort', beforeFinish: (o) => redactPatterns(commonRedactions)(o) },
    })('t', ctx());
    assert.equal(result.output, '[email]');
  });
});

describe('guardrail tracing', () => {
  it('emits an event for every veto and redaction, and none for allowed calls', async () => {
    const tracer = createTracer();
    await supervisor('s', {
      workers: { w: recorder() },
      planner: playback([delegate('w', 'a@b.co'), delegate('w', 'fine'), finish('x')]),
      guardrails: { beforeDelegate: (call) => (call.input === 'fine' ? veto('no') : redactPatterns(commonRedactions)(call.input)) },
    })('t', ctx(tracer));
    const events = tracer.events.filter((e) => e.kind === 'guardrail');
    assert.deepEqual(events.map((e) => e.data?.action), ['redact', 'veto']);
    assert.equal(events[1]?.data?.reason, 'no');
  });
});

describe('check helpers', () => {
  it('denyPatterns vetoes with the reason of the matching rule', () => {
    const check = denyPatterns([{ pattern: /drop table/i, reason: 'sql' }, { pattern: /rm -rf/, reason: 'shell' }]);
    assert.deepEqual(check('please DROP TABLE users'), { action: 'veto', reason: 'sql' });
    assert.deepEqual(check('rm -rf /'), { action: 'veto', reason: 'shell' });
    assert.deepEqual(check('hello'), allow);
  });

  it('denyPatterns works repeatedly with global patterns', () => {
    const check = denyPatterns([{ pattern: /bad/g, reason: 'bad' }]);
    assert.equal(check('bad').action, 'veto');
    assert.equal(check('bad').action, 'veto');
  });

  it('redactPatterns replaces every occurrence and reports nothing when clean', () => {
    const check = redactPatterns(commonRedactions);
    assert.deepEqual(check('a@b.co and c@d.io'), { action: 'redact', value: '[email] and [email]', reason: 'sensitive data removed' });
    assert.deepEqual(check('nothing here'), allow);
  });

  it('commonRedactions covers card numbers with separators', () => {
    const check = redactPatterns(commonRedactions);
    assert.equal((check('card 4111-1111-1111-1111 ok') as { value: string }).value, 'card [card number] ok');
  });

  it('maxLength vetoes long text', () => {
    assert.equal(maxLength(5)('12345'), allow);
    assert.equal(maxLength(5)('123456').action, 'veto');
  });

  it('chain applies redactions in order and stops at the first veto', async () => {
    const check = chain(redactPatterns([{ pattern: /secret/g, replacement: 'xxx' }]), maxLength(8), denyPatterns([{ pattern: /xxx/, reason: 'still odd' }]));
    assert.deepEqual(await check('fine'), allow);
    assert.equal((await check('top secret')).action, 'veto'); // 'top xxx' is 7 chars, so the deny rule fires
    assert.equal(((await check('a very long text')) as { reason: string }).reason, 'text has 16 characters, the limit is 8');
  });

  it('chain returns the redacted text when nothing vetoes', async () => {
    const check = chain(redactPatterns(commonRedactions));
    assert.deepEqual(await check('x@y.zz'), { action: 'redact', value: '[email]', reason: 'sensitive data removed' });
  });
});
