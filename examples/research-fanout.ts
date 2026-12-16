/**
 * Research with fan-out / fan-in: plan sub-questions, answer them in parallel
 * (some may fail), then write one brief from whatever came back.
 *
 *   npx tsx examples/research-fanout.ts
 */
import { agent, createContext, fanOut, HttpError, MockLLM, sequence, type LLM, type ParallelResult, type Step, type Tracer } from '../src/index.js';
import { isMain, newTracer, pickLLM, showTrace, title } from './shared.js';

export const topic = 'Should a mid-size online shop move from a monolith to a headless storefront?';

export function mock(): MockLLM {
  return MockLLM.withRules([
    {
      when: 'Split the research topic',
      reply: [
        'What does a headless storefront cost to run compared with a monolith?',
        'How does a headless migration affect SEO and page speed?',
        'Which integrations (ERP, PIM, payments) need rework?',
      ].join('\n'),
    },
    { when: /researcher[\s\S]*cost to run/, reply: 'Hosting and CDN costs are usually lower, but a second codebase raises engineering cost. Budget for a frontend team of two or three.' },
    { when: /researcher[\s\S]*SEO and page speed/, reply: 'Server-side rendering keeps SEO intact if URLs and redirects are preserved. Core Web Vitals typically improve after the move.' },
    { when: /researcher[\s\S]*integrations/, reply: new HttpError(503, 'research backend unavailable') },
    {
      when: 'research editor',
      reply: 'Headless can pay off if performance and frontend freedom are limiting growth: running costs drop, SEO is safe when redirects are kept, and speed improves. Cost of the extra engineering team is the main trade-off. Open gap: integration effort was not assessed, so check ERP, PIM and payment connectors before committing.',
    },
  ]);
}

const splitLines = (text: string): string[] => text.split('\n').map((line) => line.trim()).filter(Boolean);

export function buildResearch(): Step<string, string> {
  const plan = agent('plan', { system: 'Split the research topic into three short, independent sub-questions. One per line, no numbering.', maxTokens: 150 });
  const answer = agent('researcher', { system: 'You are a researcher. Answer in two sentences.', retry: false });
  const writeBrief = agent<ParallelResult<string>>('brief', {
    system: 'You are a research editor. Write a short brief from the findings. Say clearly what is missing.',
    prompt: (found) => {
      const missing = Object.keys(found.failures).length;
      return `Findings:\n${Object.values(found.outputs).join('\n\n')}\n\nSub-questions without an answer: ${missing}`;
    },
  });

  return sequence<string, string>('research', [
    {
      name: 'plan',
      run: async (topicText: string, ctx) => splitLines(await plan(topicText, ctx)),
      gate: (questions: string[]) => (questions.length >= 2 ? true : 'the plan has fewer than 2 sub-questions'),
    },
    {
      name: 'gather',
      // Two answers are enough for a brief, so one failed sub-question does not sink the run.
      run: fanOut<string[], string, string>('gather', {
        split: (questions) => questions,
        worker: async (question, ctx) => `Q: ${question}\nA: ${await answer(question, ctx)}`,
        concurrency: 2,
        timeoutMs: 10_000,
        onFailure: 'collect',
        minSuccesses: 2,
      }),
    },
    { name: 'brief', run: writeBrief },
  ]);
}

export async function run(options: { llm?: LLM; tracer?: Tracer } = {}): Promise<string> {
  const ctx = createContext({ llm: options.llm ?? pickLLM(mock()), ...(options.tracer ? { tracer: options.tracer } : {}) });
  return buildResearch()(topic, ctx);
}

if (isMain(import.meta.url)) {
  const tracer = newTracer();
  const brief = await run({ tracer });
  title(`Research: ${topic}`);
  console.log(brief);
  showTrace(tracer);
}
