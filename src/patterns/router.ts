import { agent, type AgentOptions } from '../agent.js';
import type { Context, Step } from '../context.js';
import { RouteError } from '../errors.js';

export interface RouterOptions<I, O> {
  /** Decides which route handles the input. Its result is matched against the keys of `routes`. */
  classify: Step<I, string>;
  routes: Record<string, Step<I, O>>;
  /** Handles inputs whose label matches no route. Without it such inputs throw a `RouteError`. */
  fallback?: Step<I, O>;
}

export interface Routed<O> {
  route: string;
  output: O;
}

/** Classify first, then hand the untouched input to the matching specialist. */
export function router<I, O>(name: string, options: RouterOptions<I, O>): Step<I, Routed<O>> {
  return (input: I, ctx: Context) =>
    ctx.tracer.span('step', name, async (span) => {
      const label = await ctx.tracer.span('step', `${name}/classify`, () => options.classify(input, ctx));
      const handler = Object.hasOwn(options.routes, label) ? options.routes[label] : undefined;
      span.set({ label, route: handler ? label : options.fallback ? 'fallback' : 'none' });
      if (handler) return { route: label, output: await ctx.tracer.span('step', `${name}/${label}`, () => handler(input, ctx)) };
      if (options.fallback) {
        return { route: 'fallback', output: await ctx.tracer.span('step', `${name}/fallback`, () => (options.fallback as Step<I, O>)(input, ctx)) };
      }
      throw new RouteError(`${name}: no route for "${label}"; known routes: ${Object.keys(options.routes).join(', ')}`);
    });
}

export interface LlmClassifierOptions<I> extends Omit<AgentOptions<I>, 'system'> {
  /** Describes the task to the model. The list of labels is appended automatically. */
  instruction?: string;
}

const EDGE_PUNCTUATION = /^[\s"'`*.,:;!?()[\]{}<>«»“”‘’]+|[\s"'`*.,:;!?()[\]{}<>«»“”‘’]+$/g;

/** Normalises a free-text model answer to one of the labels, or returns it lower-cased if none is found. */
export function pickLabel(answer: string, labels: readonly string[]): string {
  const text = answer.trim().toLowerCase();
  const cleaned = text.replace(EDGE_PUNCTUATION, '');
  const exact = labels.find((label) => label.toLowerCase() === text) ?? labels.find((label) => label.toLowerCase() === cleaned);
  if (exact !== undefined) return exact;

  // Longer labels go first and are cut out, so that "bug report" is not taken for "bug" as well.
  let rest = text;
  const found: string[] = [];
  for (const label of [...labels].sort((a, b) => b.length - a.length)) {
    const without = rest.replace(new RegExp(`(?<![\\p{L}\\p{N}_-])${escapeRegExp(label.toLowerCase())}(?![\\p{L}\\p{N}_-])`, 'gu'), '\n');
    if (without !== rest) found.push(label);
    rest = without;
  }
  return found.length === 1 ? (found[0] as string) : cleaned;
}

/** A classifier that asks the model to answer with exactly one of the labels. */
export function llmClassifier<I = string>(labels: readonly string[], options: LlmClassifierOptions<I> = {}): Step<I, string> {
  const { instruction = 'Classify the message.', ...rest } = options;
  const classify = agent<I>('classify', {
    temperature: 0,
    maxTokens: 16,
    ...rest,
    system: `${instruction}\nAnswer with exactly one of these labels and nothing else: ${labels.join(', ')}.`,
  });
  return async (input, ctx) => pickLabel(await classify(input, ctx), labels);
}

function escapeRegExp(text: string): string {
  return text.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}
