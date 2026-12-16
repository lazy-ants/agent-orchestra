# Security policy

## Reporting a vulnerability

Please do not open a public issue for security problems. Use GitHub's private vulnerability reporting:
**Security → Report a vulnerability** on this repository. Include a description, the affected function and a
minimal reproduction (a scripted `MockLLM` test is ideal).

## What this library does and does not protect against

This library coordinates model calls. It is not a security boundary on its own.

- **Prompt injection is not solved here.** Text that reaches a model can try to steer it, including text returned
  by a worker. Guardrails (`beforeDelegate`, `afterWorker`, `beforeFinish`) give you the place to enforce policy
  outside the model, which is the right layer, but you must write the policy.
- **Give workers the least privilege they need.** The supervisor's veto and budget limits reduce the damage a
  misguided planner can do. They do not replace authorisation inside the tools a worker calls.
- **The built-in redaction patterns are a starting point.** `commonRedactions` catches obvious e-mail addresses and
  card-like numbers. It is not a data-loss-prevention or compliance tool.
- **Secrets.** `openAICompatible` sends the API key only in the `Authorization` header and keeps it out of error
  messages. Traces record step names, timings, token counts, guardrail reasons and error messages, but not prompts or
  completions. Error messages can still carry a short excerpt: a parse failure quotes up to 120 characters of the
  model answer, and a provider error quotes the start of the response body. Treat trace output as potentially
  sensitive, and do not put secrets or personal data into attributes you add with `span.set`.
- **Budgets bound cost, softly.** The token budget is checked before each call, so one call can overshoot it. Set the
  limits of your provider account as well.

## Supported versions

The project is pre-1.0. Security fixes are made on the latest release only.
