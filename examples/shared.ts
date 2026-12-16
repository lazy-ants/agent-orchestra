import { pathToFileURL } from 'node:url';
import { createTracer, formatTrace, hasLlmEnv, llmFromEnv, summarizeTrace, type LLM, type RecordingTracer } from '../src/index.js';

/** Real provider when LLM_BASE_URL and LLM_MODEL are set, the offline mock otherwise. */
export function pickLLM(offline: LLM): LLM {
  return hasLlmEnv() ? llmFromEnv() : offline;
}

export function title(text: string): void {
  console.log(`\n${text}\n${'─'.repeat(text.length)}`);
}

export function showTrace(tracer: RecordingTracer): void {
  title('Trace');
  console.log(formatTrace(tracer.events));
  const s = summarizeTrace(tracer.events);
  console.log(`\n${s.llmCalls} model calls, ${s.inputTokens} input and ${s.outputTokens} output tokens, ${s.retries} retries, ${s.guardrailActions} guardrail actions, ${s.errors} failed spans`);
}

export function newTracer(): RecordingTracer {
  return createTracer();
}

/** True when the file is executed directly, not imported (for example by a test). */
export function isMain(metaUrl: string): boolean {
  return process.argv[1] !== undefined && metaUrl === pathToFileURL(process.argv[1]).href;
}
