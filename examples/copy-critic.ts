/**
 * Writer and critic: the optimizer feeds the critique back until the score is good enough.
 *
 *   npx tsx examples/copy-critic.ts
 */
import { agent, createContext, evaluatorOptimizer, llmEvaluator, MockLLM, type GenerateInput, type LLM, type OptimizeResult, type Tracer } from '../src/index.js';
import { isMain, newTracer, pickLLM, showTrace, title } from './shared.js';

export const task = 'Write a one-line slogan for a deployment tool that makes releases boring.';

/** Replies alternate: writer, critic, writer, critic, ... */
export function mock(): MockLLM {
  return MockLLM.scripted([
    'Next-generation synergy for modern engineering teams.',
    '{"score": 0.3, "feedback": "Buzzwords and no concrete benefit. Say what the team gets."}',
    'Ship releases without the Friday panic.',
    '{"score": 0.7, "feedback": "Concrete, but Friday only fits some teams. Keep the calm, drop the weekday."}',
    'Releases so calm, nobody notices.',
    '{"score": 0.9, "feedback": "Short, concrete, memorable."}',
  ]);
}

export function buildOptimizer() {
  const write = agent<GenerateInput>('write', {
    system: 'You write one-line product slogans. Reply with the slogan only.',
    prompt: (input) => (input.feedback ? `${input.task}\nPrevious attempt: ${input.previous}\nFix this: ${input.feedback}` : input.task),
    maxTokens: 40,
  });
  return evaluatorOptimizer('slogan', {
    generate: write,
    evaluate: llmEvaluator({ criteria: 'Names a concrete benefit, at most eight words, no buzzwords.' }),
    maxRounds: 4,
    passScore: 0.8,
  });
}

export async function run(options: { llm?: LLM; tracer?: Tracer } = {}): Promise<OptimizeResult> {
  const ctx = createContext({ llm: options.llm ?? pickLLM(mock()), ...(options.tracer ? { tracer: options.tracer } : {}) });
  return buildOptimizer()(task, ctx);
}

if (isMain(import.meta.url)) {
  const tracer = newTracer();
  const result = await run({ tracer });
  title('Copy with a critic');
  for (const r of result.rounds) console.log(`round ${r.round}  score ${r.evaluation.score.toFixed(1)}  "${r.candidate}"\n         critic: ${r.evaluation.feedback}`);
  console.log(`\nResult (${result.stopReason}): "${result.output}"`);
  showTrace(tracer);
}
