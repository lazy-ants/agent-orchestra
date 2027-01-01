# Changelog

## Unreleased

- `evaluatorOptimizer` hands the generator the critique of the attempt it is asked to improve. After a round that
  scored worse, it used to pair the best attempt with the critique of the worse one.
- JSON answers of a model keep code fences inside their text values; a fenced answer used to lose them. Braces in
  the prose before the JSON no longer make the answer unreadable.
- `gates.matches` and `MockLLM` rules give the same answer on every call when the pattern has the `g` or `y` flag;
  every second match used to fail.
- `openAICompatible`: a connection lost while the answer is being read is a retryable `HttpError`, and a cancelled
  request is an `AbortedError`. Both used to be reported as invalid JSON, so they were not retried.
- `parallel` and `fanOut` reject right after a failure or a cancellation, as documented, even when another task
  ignores the `AbortSignal`. Without `timeoutMs` they used to wait for that task.
- `llmClassifier` understands labels in any script and labels with symbols. With the labels `C` and `C++` the answer
  "C++" went to `C`; a Cyrillic label was found inside a longer word, or not at all when it contained another label.
- `maxMs: Infinity` and `timeoutMs: Infinity` mean no limit. They used to end the run after one millisecond.
- Retries wait as long as the provider asks in `Retry-After`, up to `maxDelayMs`. The header was ignored, so a rate
  limited `agent` used up its two retries in about half a second. `HttpError` has the value in `retryAfterMs`.
- The trace marks an answer that was cut at the token limit with `truncated=true`, and `LLMResponse` has the same flag.

## 0.1.0

First release.

- Orchestrators: `sequence` (validation gates), `parallel` and `fanOut` (concurrency limit, per-task timeout,
  failure policies), `router` with an LLM classifier, `evaluatorOptimizer` with an LLM evaluator, and `supervisor`
  with step, token and time budgets.
- Guardrails for the supervisor: `beforeDelegate`, `afterWorker` and `beforeFinish` hooks that can allow, veto or
  redact, plus `denyPatterns`, `redactPatterns`, `maxLength` and `chain` helpers.
- Structured traces (`createTracer`, `formatTrace`, `summarizeTrace`), retry with exponential backoff and jitter,
  budget accounting and `AbortSignal` support throughout.
- Providers: a scripted and rule-based `MockLLM`, and an OpenAI-compatible HTTP adapter configured through
  `LLM_BASE_URL`, `LLM_MODEL` and `LLM_API_KEY`.
- Four runnable examples and an offline test suite.
