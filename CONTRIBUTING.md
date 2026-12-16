# Contributing

Thanks for helping. This is a small library with a deliberately narrow scope, so the best contributions are bug
fixes, sharper tests, clearer docs and new examples. If you want a new pattern or a larger change, open an issue
first so we can agree on the shape before you write code.

## Setup

Node 20 or newer.

```bash
npm ci
npm run typecheck
npm test
npm run examples
```

Everything runs offline. Tests and examples use `MockLLM`; please keep it that way, so the suite stays fast,
deterministic and free of API keys.

## Principles

- **No runtime dependencies.** Node built-ins only. A new dependency needs a strong reason.
- **Orchestrators are steps.** A pattern takes `(input, ctx)` and returns a promise, so it nests inside every other
  pattern. Do not add patterns that can only be used at the top level.
- **Failure paths are features.** Timeouts, cancellation, partial failure and budget exhaustion need tests, not just
  the happy path.
- **Cancellation must be prompt and clean.** Pass `ctx.signal` along, clear timers and remove listeners.
- **Strict TypeScript.** `strict` and `noUncheckedIndexedAccess` are on. Avoid `any` outside the loosely typed
  `Stage` of `sequence`.
- **Be honest in the docs.** If a behaviour has a limit, say so in the README's Limits section.

## Tests

- Put tests in `test/<module>.test.ts` and run them with `npm test` (the Node test runner through `tsx`).
- Prefer asserting behaviour (what a worker received, what the planner was told, which route answered) over
  implementation details.
- Use real short delays (tens of milliseconds) for timing behaviour and inject `sleep` and `random` where a retry
  would otherwise slow the test down.
- A bug fix comes with a regression test that fails without the fix.

## Pull requests

- Keep each pull request to one change, with a short description of the behaviour it changes and why.
- Run `npm run typecheck`, `npm test` and `npm run build` before pushing. CI runs them, and the examples, on Node 20
  and 22.
- Commit messages follow the conventional style used in the history: `feat:`, `fix:`, `docs:`, `test:`, `ci:`,
  `chore:`.

## Reporting bugs

Open an issue with the smallest script that shows the problem. A scripted `MockLLM` reproduction is ideal. For
security problems, follow [SECURITY.md](SECURITY.md) instead of opening a public issue.
