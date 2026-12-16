/**
 * Refund desk: a planner coordinates tools under hard limits, and guardrails
 * decide what may happen. Large refunds need a human; customer data is masked
 * before it reaches the planner.
 *
 *   npx tsx examples/refund-supervisor.ts
 */
import {
  allow,
  chain,
  commonRedactions,
  denyPatterns,
  llmPlanner,
  MockLLM,
  redactPatterns,
  supervisor,
  veto,
  createContext,
  type Guardrails,
  type LLM,
  type SupervisorResult,
  type Tracer,
  type Worker,
} from '../src/index.js';
import { isMain, newTracer, pickLLM, showTrace, title } from './shared.js';

export const REFUND_LIMIT_EUR = 100;

const orders: Record<string, { customer: string; email: string; total: number; status: string }> = {
  'A-1001': { customer: 'Mia Keller', email: 'mia.keller@example.com', total: 250, status: 'delivered' },
  'A-1002': { customer: 'Jonas Weber', email: 'jonas.weber@example.com', total: 40, status: 'delivered' },
};

export function buildWorkers(issued: string[]): Record<string, Worker> {
  return {
    lookup_order: {
      description: 'Finds an order by id, for example "A-1001". Returns customer, total and status.',
      run: async (input) => JSON.stringify(orders[input.trim()] ?? { error: 'order not found' }),
    },
    issue_refund: {
      description: `Issues a refund. Input format: "<order id> <amount in EUR>", for example "A-1002 40".`,
      run: async (input) => {
        issued.push(input.trim());
        return `refund queued: ${input.trim()} EUR`;
      },
    },
  };
}

export const guardrails: Guardrails = {
  beforeDelegate: (call) => {
    if (call.worker !== 'issue_refund') return allow;
    const amount = Number(call.input.trim().split(/\s+/).at(-1));
    if (!Number.isFinite(amount)) return veto('refund amount is missing or not a number');
    return amount > REFUND_LIMIT_EUR ? veto(`refunds above ${REFUND_LIMIT_EUR} EUR need approval from a human agent`) : allow;
  },
  afterWorker: (result) => redactPatterns(commonRedactions)(result.output),
  beforeFinish: chain(denyPatterns([{ pattern: /guarantee|definitely will/i, reason: 'replies must not promise outcomes' }])),
};

export function mock(): MockLLM {
  const delegate = (worker: string, input: string) => JSON.stringify({ action: 'delegate', worker, input });
  const finish = (output: string) => JSON.stringify({ action: 'finish', output });
  return MockLLM.scripted([
    // Ticket 1: a 250 EUR refund. The guardrail stops it and the planner escalates.
    delegate('lookup_order', 'A-1001'),
    delegate('issue_refund', 'A-1001 250'),
    finish('I have passed your refund of 250 EUR to a colleague for approval. You will hear back within one business day.'),
    // Ticket 2: a 40 EUR refund, within the limit.
    delegate('lookup_order', 'A-1002'),
    delegate('issue_refund', 'A-1002 40'),
    finish('Your refund of 40 EUR has been issued. It should reach your account in 3 to 5 business days.'),
  ]);
}

export const requests = ['Order A-1001 arrived damaged. I want my 250 EUR back.', 'Order A-1002 is missing a part. Please refund 40 EUR.'];

export interface RefundRun {
  results: SupervisorResult[];
  issued: string[];
}

export async function run(options: { llm?: LLM; tracer?: Tracer } = {}): Promise<RefundRun> {
  const llm = options.llm ?? pickLLM(mock());
  const ctx = createContext({ llm, ...(options.tracer ? { tracer: options.tracer } : {}) });
  const issued: string[] = [];
  const workers = buildWorkers(issued);
  const desk = supervisor('refund-desk', {
    workers,
    planner: llmPlanner(workers, { instruction: `Refunds above ${REFUND_LIMIT_EUR} EUR are not allowed without a human; escalate those.`, maxTokens: 200 }),
    guardrails,
    limits: { maxSteps: 6, maxTokens: 20_000, maxMs: 30_000 },
  });
  const results: SupervisorResult[] = [];
  for (const request of requests) results.push(await desk(request, ctx));
  return { results, issued };
}

if (isMain(import.meta.url)) {
  const tracer = newTracer();
  const { results, issued } = await run({ tracer });
  title('Refund desk');
  results.forEach((r, i) => {
    console.log(`Request: ${requests[i]}`);
    for (const o of r.history) console.log(`  #${o.step} ${o.worker}(${o.input}) ${o.vetoed ? `VETOED: ${o.vetoed}` : `→ ${o.output ?? o.error}`}`);
    console.log(`  ${r.status}: ${r.output}\n`);
  });
  console.log(`Refunds actually issued: ${issued.join(', ') || 'none'}`);
  showTrace(tracer);
}
