import type { TraceEvent } from './trace.js';

interface Node {
  start: TraceEvent;
  end?: TraceEvent;
  children: Node[];
}

export interface FormatTraceOptions {
  /** Include span attributes such as token counts. Default true. */
  showData?: boolean;
  /** Attribute text longer than this is cut. Default 80. */
  maxDataLength?: number;
}

function formatValue(value: unknown): string {
  if (typeof value === 'string') return /^[\w./:-]+$/.test(value) ? value : JSON.stringify(value);
  return typeof value === 'object' && value !== null ? JSON.stringify(value) : String(value);
}

function formatData(data: Record<string, unknown> | undefined, max: number): string {
  if (!data || Object.keys(data).length === 0) return '';
  const text = Object.entries(data)
    .map(([key, value]) => `${key}=${formatValue(value)}`)
    .join(' ');
  return ` ${text.length > max ? `${text.slice(0, max - 1)}…` : text}`;
}

/** Renders recorded events as an indented tree: where the time went, what failed and what it cost. */
export function formatTrace(events: readonly TraceEvent[], options: FormatTraceOptions = {}): string {
  const showData = options.showData ?? true;
  const max = options.maxDataLength ?? 80;
  const roots: Node[] = [];
  const spans = new Map<number, Node>();

  for (const event of events) {
    if (event.type === 'end' || event.type === 'error') {
      const node = spans.get(event.id);
      if (node) node.end = event;
      continue;
    }
    const node: Node = { start: event, children: [] };
    if (event.type === 'start') spans.set(event.id, node);
    const parent = event.parentId === undefined ? undefined : spans.get(event.parentId);
    (parent ? parent.children : roots).push(node);
  }

  const lines: string[] = [];
  const render = (node: Node, depth: number): void => {
    const { start, end } = node;
    const pad = '  '.repeat(depth);
    const label = `${start.name} [${start.kind}]`;
    if (start.type === 'event') {
      lines.push(`${pad}• ${label}${showData ? formatData(start.data, max) : ''}`);
    } else if (!end) {
      lines.push(`${pad}… ${label} (unfinished)`);
    } else if (end.type === 'error') {
      lines.push(`${pad}✗ ${label} ${end.durationMs ?? 0}ms — ${end.error ?? 'failed'}`);
    } else {
      lines.push(`${pad}▸ ${label} ${end.durationMs ?? 0}ms${showData ? formatData(end.data, max) : ''}`);
    }
    node.children.forEach((child) => render(child, depth + 1));
  };
  roots.forEach((root) => render(root, 0));
  return lines.join('\n');
}

export interface TraceSummary {
  spans: number;
  llmCalls: number;
  inputTokens: number;
  outputTokens: number;
  errors: number;
  retries: number;
  /** Vetoes and redactions applied by guardrails. */
  guardrailActions: number;
  gateFailures: number;
}

/** Totals over a trace, for logs and dashboards. */
export function summarizeTrace(events: readonly TraceEvent[]): TraceSummary {
  const summary: TraceSummary = { spans: 0, llmCalls: 0, inputTokens: 0, outputTokens: 0, errors: 0, retries: 0, guardrailActions: 0, gateFailures: 0 };
  for (const event of events) {
    if (event.type === 'start') summary.spans++;
    if (event.type === 'error') summary.errors++;
    if (event.type === 'end' && event.kind === 'llm') {
      summary.llmCalls++;
      summary.inputTokens += Number(event.data?.inputTokens ?? 0);
      summary.outputTokens += Number(event.data?.outputTokens ?? 0);
    }
    if (event.type === 'event' && event.kind === 'retry') summary.retries++;
    if (event.type === 'event' && event.kind === 'guardrail') summary.guardrailActions++;
    if (event.type === 'event' && event.kind === 'gate') summary.gateFailures++;
  }
  return summary;
}
