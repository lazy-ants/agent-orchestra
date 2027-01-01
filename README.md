# agent-orchestra

[![CI](https://github.com/lazy-ants/agent-orchestra/actions/workflows/ci.yml/badge.svg)](https://github.com/lazy-ants/agent-orchestra/actions/workflows/ci.yml)
[![License: MIT](https://img.shields.io/badge/license-MIT-blue.svg)](LICENSE)

Composable orchestration patterns for LLM agents, in TypeScript with no runtime dependencies.

Five patterns, one tiny interface, and the parts a production agent workflow needs around them: guardrails,
budgets, retries, cancellation and traces. Everything runs offline against a scripted mock model, so the
orchestration logic is testable without an API key.

```
sequence · parallel / fanOut · router · evaluatorOptimizer · supervisor
```

## Why

Most agent failures in production are not model failures. They are orchestration failures: a loop that never ends,
a tool call nobody approved, one slow branch that stalls everything, a bill nobody capped, a run nobody can explain
afterwards. These patterns make those concerns explicit and testable instead of leaving them to prompt wording.

## Install

The package is not on npm yet. Install it from GitHub (it builds on install; Node 20 or newer):

```bash
npm install github:lazy-ants/agent-orchestra
```

## Thirty seconds

```ts
import { agent, createContext, gates, MockLLM, sequence } from '@lazy-ants/agent-orchestra';

// Swap MockLLM for openAICompatible({ baseURL, model, apiKey }) to use a real model.
const llm = MockLLM.scripted(['- invoices are late\n- support is slow', 'Late invoices and slow support hurt retention.']);

const summarize = sequence<string, string>('summarize', [
  { name: 'extract', run: agent('extract', { system: 'List the key points.' }) },
  { name: 'compress', run: agent('compress', { system: 'Write a one-sentence summary.' }), gate: gates.maxChars(200) },
]);

console.log(await summarize('…a long customer interview…', createContext({ llm })));
```

Every orchestrator both takes steps and returns one (`Step<I, O>` = `(input, ctx) => Promise<O>`), so they nest freely:
a `router` can send a ticket to a `supervisor`, and a `fanOut` can run a `router` for each ticket.

## Which pattern?

| You need | Use | Shape |
|---|---|---|
| A fixed pipeline where each step builds on the last, with checks in between | [`sequence`](#sequence) | A → gate → B → gate → C |
| Independent work that should overlap in time, tolerating partial failure | [`parallel`](#parallel-and-fanout) / `fanOut` | one input → many tasks → merged result |
| Different handling for different kinds of input | [`router`](#router) | classify → one specialist |
| Quality that improves when a critic pushes back | [`evaluatorOptimizer`](#evaluatoroptimizer) | generate ⇄ critique, bounded |
| Open-ended work where the next step depends on the last result | [`supervisor`](#supervisor) | planner decides, workers act, budgets and guardrails bound it |

Prefer the simplest pattern that fits: a `sequence` you can read in one screen beats a `supervisor` that decides for
itself. Reach for the supervisor only when the path is truly not known in advance.

## Patterns

### sequence

Prompt chaining. Each stage receives the previous output. A **gate** checks a stage's output before the next stage
sees it; a rejected output stops the chain with a `GateError`, or re-runs the stage while `maxAttempts` allows.

```mermaid
flowchart LR
  I[input] --> S1[stage 1] --> G1{gate}
  G1 -- pass --> S2[stage 2] --> G2{gate}
  G2 -- pass --> O[output]
  G1 -- reject --> R[re-run or GateError]
  G2 -- reject --> R
```

```ts
sequence('article', [
  { name: 'outline', run: agent('outline') },
  { name: 'draft', run: agent('draft'), gate: gates.all(gates.nonEmpty, gates.maxChars(4000)), maxAttempts: 2 },
]);
```

Built-in gates: `nonEmpty`, `maxChars`, `matches`, `all`. A gate is any function returning `true` or a reason string.

### parallel and fanOut

`parallel` runs named tasks on the same input. `fanOut` splits the input into items only known at run time and runs a
worker for each. Both support a **concurrency limit**, a **per-task timeout** and a **failure policy**:

- `onFailure: 'fail'` (default): the first failure cancels the other tasks and throws a `FanOutError`.
- `onFailure: 'collect'`: every task runs; failures are reported next to the outputs, and `minSuccesses` says how many
  must succeed.

```mermaid
flowchart LR
  I[input] --> T1[task a]
  I --> T2[task b]
  I --> T3[task c]
  T1 --> M[outputs + failures]
  T2 --> M
  T3 --> M
```

```ts
const gather = fanOut<string[], string, string>('gather', {
  split: (questions) => questions,
  worker: answerQuestion,
  concurrency: 3,
  timeoutMs: 10_000,
  onFailure: 'collect',
  minSuccesses: 2,
});
const { outputs, failures } = await gather(questions, ctx);
```

### router

Classify first, then hand the untouched input to the matching specialist. `llmClassifier` asks a model to answer with
exactly one label and normalises chatty answers; inputs that match no route go to `fallback`, or throw a `RouteError`.

```mermaid
flowchart LR
  I[input] --> C{classify}
  C -- billing --> B[billing specialist]
  C -- bug --> G[support engineer]
  C -- other --> F[fallback]
```

```ts
router('triage', {
  classify: llmClassifier(['billing', 'bug', 'sales'], { instruction: 'Classify support tickets.' }),
  routes: { billing: billingAgent, bug: bugAgent, sales: salesAgent },
  fallback: frontDeskAgent,
});
// -> { route: 'billing', output: '…' }
```

### evaluatorOptimizer

A generator and a critic in a bounded loop. The critique goes back to the generator; the loop ends when the score
reaches `passScore`, when `maxRounds` is used up, or when progress stalls (`minImprovement`). The result is the **best**
candidate seen, not necessarily the last.

```mermaid
flowchart LR
  T[task] --> G[generate]
  G --> E{evaluate}
  E -- "score >= passScore" --> A[accept best]
  E -- "feedback" --> G
  E -- "max rounds or stalled" --> B[return best so far]
```

```ts
evaluatorOptimizer('slogan', {
  generate: write,
  evaluate: llmEvaluator({ criteria: 'Names a concrete benefit, at most eight words.' }),
  maxRounds: 4,
  passScore: 0.8,
});
// -> { output, score, stopReason: 'accepted' | 'max-rounds' | 'stalled', rounds }
```

### supervisor

A planner decides the next move, named workers act, and **hard budgets** bound the whole run (steps, tokens and
wall-clock time). Running out of budget is a normal result (`status: 'budget-exhausted'`) with the full history, not an
exception. **Guardrails** can veto or redact at three points.

```mermaid
flowchart TD
  T[task] --> P{planner}
  P -- delegate --> BD[beforeDelegate guardrail]
  BD -- allow or redact --> W[worker]
  BD -- veto --> H[history: vetoed]
  W --> AW[afterWorker guardrail]
  AW --> H2[history: output]
  H --> P
  H2 --> P
  P -- finish --> BF[beforeFinish guardrail]
  BF -- allow or redact --> O[final answer]
  BF -- veto --> H
  P -. "steps / tokens / time exhausted" .-> X[budget-exhausted]
```

```ts
const workers = { lookup_order: lookupWorker, issue_refund: refundWorker };

supervisor('refund-desk', {
  workers,
  planner: llmPlanner(workers),
  limits: { maxSteps: 6, maxTokens: 20_000, maxMs: 30_000 },
  guardrails: {
    beforeDelegate: (call) => (call.worker === 'issue_refund' && amountOf(call) > 100 ? veto('needs a human') : allow),
    afterWorker: (result) => redactPatterns(commonRedactions)(result.output),
  },
});
```

A veto is reported to the planner as feedback (`VETOED: …`) so it can try something else, or ends the run with a
`GuardrailError` if you set `onVeto: 'abort'`. Vetoed steps count against `maxSteps`, so a stubborn planner cannot
loop forever.

The planner is just a function `(state, ctx) => Decision`. `llmPlanner` is one implementation that asks a model for
JSON; a rule-based planner works too and is often the better choice for stable processes.

## Around the patterns

| Concern | What you get |
|---|---|
| **Traces** | `createTracer()` records nested spans and events (`step`, `llm`, `retry`, `gate`, `guardrail`, `budget`). `formatTrace` prints a tree, `summarizeTrace` totals calls, tokens, retries and guardrail actions, `onEvent` forwards events to your logger. An answer cut at the token limit is marked `truncated=true`. |
| **Retries** | `agent` retries transient provider errors (429, 5xx, network, timeouts) with exponential backoff and jitter, and waits as long as a `Retry-After` header asks, up to `maxDelayMs` (10 s by default). Client errors and cancellations are never retried. |
| **Budgets** | `Budget` and `meter(llm, budget)` count tokens, steps and time. The supervisor applies them for you. |
| **Cancellation** | Pass an `AbortSignal` in the context. It reaches the model call, retries, parallel tasks and sleeps; `parallel` cancels siblings after a failure. |
| **Providers** | One method: `llm.complete(request)`. `openAICompatible` talks to any server that speaks the common `/chat/completions` JSON protocol. `MockLLM` is scripted or rule-based. |

```ts
import { createContext, createTracer, formatTrace, summarizeTrace } from '@lazy-ants/agent-orchestra';

const tracer = createTracer();
await workflow(input, createContext({ llm, tracer, signal: AbortSignal.timeout(60_000) }));
console.log(formatTrace(tracer.events));
console.log(summarizeTrace(tracer.events));
```

## Examples

Four runnable examples, all offline by default:

```bash
npm install
npm run example:triage     # router + fanOut: sort support tickets to specialists
npm run example:research   # sequence + fanOut: parallel research that survives a failed branch
npm run example:copy       # evaluatorOptimizer: a writer and a critic
npm run example:refund     # supervisor + guardrails: a 250 EUR refund is stopped, a 40 EUR one goes through
```

Set `LLM_BASE_URL`, `LLM_MODEL` and optionally `LLM_API_KEY` to run them against a real provider. The text will
differ from the scripted replies, and a model that does not follow the JSON format will make the planner fail
loudly instead of guessing.

The refund example prints this trace (shortened):

```
▸ refund-desk [step] status=finished steps=2
  ▸ plan [llm] inputTokens=143 outputTokens=16
  ▸ refund-desk/lookup_order [step] step=1
  • afterWorker [guardrail] action=redact reason="sensitive data removed" worker=lookup_order
  ▸ plan [llm] inputTokens=169 outputTokens=17
  • beforeDelegate [guardrail] action=veto reason="refunds above 100 EUR need approval from a human agent"
```

## Limits

Read these before relying on it:

- **A library, not a platform.** No persistence, no resuming a half-finished run, no streaming and no queue. State
  lives in memory for the duration of one call.
- **Tests prove orchestration, not model quality.** The scripted mock checks that routing, budgets, vetoes and
  cancellation behave. How well a real model classifies, plans or critiques is yours to evaluate on your own data.
- **The token budget is soft.** It is checked before each model call, so the last call can overshoot it. Token counts
  come from the provider, or from a rough characters-divided-by-four estimate when it reports none.
- **Cancellation is cooperative.** The library rejects promptly on abort or timeout, but work that ignores the
  `AbortSignal` keeps running in the background until it finishes.
- **Guardrails are plain functions.** The built-in regular expressions (`commonRedactions`) catch obvious e-mail
  addresses and card-like numbers. They are a starting point, not a compliance tool, and they only see what passes
  through the supervisor, not what a worker does internally.
- **`llmPlanner` and `llmEvaluator` parse JSON out of free text.** They tolerate code fences and surrounding prose,
  but a malformed answer raises an error. There is no tool-calling protocol layer.
- **Traces stay in memory.** Use `onEvent` to forward them. There is no OpenTelemetry exporter.
- **Pre-1.0.** The API may change between minor versions.

## Layout

```
src/
  agent.ts            one model call as a step
  patterns/           sequence, parallel, router, evaluator, supervisor, guardrails
  llm/                MockLLM and the OpenAI-compatible adapter
  budget.ts retry.ts trace.ts abort.ts context.ts errors.ts format.ts json.ts
examples/             runnable demos
test/                 offline tests
```

## Development

```bash
npm ci
npm run typecheck
npm test
npm run build
```

## License

MIT © Lazy Ants
