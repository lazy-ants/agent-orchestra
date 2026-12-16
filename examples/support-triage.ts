/**
 * Support triage: a router sends each ticket to the right specialist,
 * and fanOut handles several tickets at once. Orchestrators nest like any other step.
 *
 *   npx tsx examples/support-triage.ts
 */
import { agent, createContext, fanOut, llmClassifier, MockLLM, router, type LLM, type Routed, type Tracer } from '../src/index.js';
import { isMain, newTracer, pickLLM, showTrace, title } from './shared.js';

export const tickets = [
  'I was charged twice for my March invoice. Please refund one payment.',
  'The export button crashes the app on Safari 17.',
  'Do you offer a volume discount for 200 seats?',
  'What are your opening hours?',
];

const isClassifying = (prompt: string) => prompt.includes('exactly one of these labels');
const ticketOf = (prompt: string) => prompt.split('\n').at(-1) ?? '';

export function mock(): MockLLM {
  return MockLLM.withRules([
    { when: (p) => isClassifying(p) && /charged|invoice|refund/i.test(ticketOf(p)), reply: 'billing' },
    { when: (p) => isClassifying(p) && /crash|error|broken/i.test(ticketOf(p)), reply: 'bug' },
    { when: (p) => isClassifying(p) && /discount|seats|quote|pricing/i.test(ticketOf(p)), reply: 'sales' },
    { when: isClassifying, reply: 'unknown' },
    { when: 'billing specialist', reply: 'Thanks for flagging this. I found the duplicate charge and queued a refund of the second payment. It appears within 3 to 5 business days.' },
    { when: 'support engineer', reply: 'Sorry about that. I reproduced the crash on Safari 17 and opened a bug report. A fix is scheduled for the next release.' },
    { when: 'sales specialist', reply: 'Yes, volume pricing starts at 100 seats. I will email you a quote for 200 seats today.' },
    { when: 'front-desk', reply: 'Our support team is available Monday to Friday, 9:00 to 18:00 CET.' },
  ]);
}

export function buildTriage() {
  return router<string, string>('triage', {
    classify: llmClassifier(['billing', 'bug', 'sales'], { instruction: 'Classify support tickets.' }),
    routes: {
      billing: agent('billing', { system: 'You are the billing specialist. Answer in two sentences.' }),
      bug: agent('bug', { system: 'You are a support engineer. Answer in two sentences.' }),
      sales: agent('sales', { system: 'You are a sales specialist. Answer in two sentences.' }),
    },
    fallback: agent('front-desk', { system: 'You are the front-desk assistant. Answer in one sentence.' }),
  });
}

export async function run(options: { llm?: LLM; tracer?: Tracer } = {}): Promise<Array<{ ticket: string } & Routed<string>>> {
  const ctx = createContext({ llm: options.llm ?? pickLLM(mock()), ...(options.tracer ? { tracer: options.tracer } : {}) });
  const handleAll = fanOut<string[], string, Routed<string>>('triage-all', {
    split: (all) => all,
    worker: buildTriage(),
    concurrency: 2,
  });
  const { outputs } = await handleAll(tickets, ctx);
  return tickets.map((ticket, i) => ({ ticket, ...(outputs[`item-${i}`] as Routed<string>) }));
}

if (isMain(import.meta.url)) {
  const tracer = newTracer();
  const results = await run({ tracer });
  title('Support triage');
  for (const r of results) console.log(`[${r.route.padEnd(8)}] ${r.ticket}\n           → ${r.output}\n`);
  showTrace(tracer);
}
