import { sleep, throwIfAborted } from '../abort.js';
import { OrchestraError } from '../errors.js';
import { estimateTokens, type LLM, type LLMRequest, type LLMResponse, type Usage } from '../types.js';

export interface MockResponse {
  text: string;
  usage?: Partial<Usage>;
  /** Simulates an answer that was cut at the token limit. */
  truncated?: boolean;
  /** Simulated latency. It is cancelled by the request's abort signal. */
  delayMs?: number;
}

export type MockReplyValue = string | MockResponse | Error;
export type MockReply = MockReplyValue | ((request: LLMRequest, callIndex: number) => MockReplyValue | Promise<MockReplyValue>);

export interface MockRule {
  /** A regular expression, a substring, or a predicate, tested against all message contents joined by newlines. */
  when: RegExp | string | ((prompt: string, request: LLMRequest) => boolean);
  reply: MockReply;
}

function promptOf(request: LLMRequest): string {
  return request.messages.map((message) => message.content).join('\n');
}

function matches(rule: MockRule, request: LLMRequest): boolean {
  const prompt = promptOf(request);
  if (typeof rule.when === 'string') return prompt.includes(rule.when);
  if (rule.when instanceof RegExp) {
    rule.when.lastIndex = 0; // a pattern with the `g` or `y` flag remembers where it stopped
    return rule.when.test(prompt);
  }
  return rule.when(prompt, request);
}

/**
 * A deterministic stand-in for a model. Replies come either from a script, consumed in order,
 * or from rules, where the first matching rule wins. Every request is recorded in `calls`.
 */
export class MockLLM implements LLM {
  readonly calls: LLMRequest[] = [];
  private readonly script: MockReply[] | undefined;
  private readonly rules: MockRule[] | undefined;
  private readonly fallback: MockReply | undefined;
  private position = 0;

  private constructor(script: MockReply[] | undefined, rules: MockRule[] | undefined, fallback: MockReply | undefined) {
    this.script = script;
    this.rules = rules;
    this.fallback = fallback;
  }

  /** Replies are returned in order; running past the end of the script is an error. */
  static scripted(replies: MockReply[]): MockLLM {
    return new MockLLM([...replies], undefined, undefined);
  }

  /** The first rule whose `when` matches answers. Without a match the fallback is used, or the call fails. */
  static withRules(rules: MockRule[], fallback?: MockReply): MockLLM {
    return new MockLLM(undefined, [...rules], fallback);
  }

  get callCount(): number {
    return this.calls.length;
  }

  async complete(request: LLMRequest): Promise<LLMResponse> {
    throwIfAborted(request.signal);
    const index = this.calls.length;
    this.calls.push(request);
    const reply = this.pick(request);
    const value = typeof reply === 'function' ? await reply(request, index) : reply;
    if (value instanceof Error) throw value;
    const response: MockResponse = typeof value === 'string' ? { text: value } : value;
    if (response.delayMs) await sleep(response.delayMs, request.signal);
    return {
      text: response.text,
      usage: {
        inputTokens: response.usage?.inputTokens ?? estimateTokens(promptOf(request)),
        outputTokens: response.usage?.outputTokens ?? estimateTokens(response.text),
      },
      ...(response.truncated ? { truncated: true } : {}),
    };
  }

  private pick(request: LLMRequest): MockReply {
    if (this.script) {
      const reply = this.script[this.position++];
      if (reply === undefined) {
        throw new OrchestraError(`MockLLM script exhausted: call ${this.position} but only ${this.script.length} replies were scripted`);
      }
      return reply;
    }
    const rule = this.rules?.find((candidate) => matches(candidate, request));
    if (rule) return rule.reply;
    if (this.fallback !== undefined) return this.fallback;
    throw new OrchestraError(`MockLLM has no rule for this prompt: ${promptOf(request).slice(0, 120)}`);
  }
}
