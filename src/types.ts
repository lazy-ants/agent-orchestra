export type Role = 'system' | 'user' | 'assistant';

export interface ChatMessage {
  role: Role;
  content: string;
}

export interface Usage {
  inputTokens: number;
  outputTokens: number;
}

export interface LLMRequest {
  messages: ChatMessage[];
  maxTokens?: number;
  temperature?: number;
  signal?: AbortSignal;
}

export interface LLMResponse {
  text: string;
  usage: Usage;
  /** The model stopped at a token limit, so `text` is incomplete. */
  truncated?: boolean;
}

/** The only thing the orchestrators need from a model provider. */
export interface LLM {
  complete(request: LLMRequest): Promise<LLMResponse>;
}

/** Rough token estimate (about four characters per token) used when a provider reports no usage. */
export function estimateTokens(text: string): number {
  return Math.ceil(text.length / 4);
}
