import { OrchestraError } from './errors.js';

function findBalancedObject(text: string): string | undefined {
  const start = text.indexOf('{');
  if (start === -1) return undefined;
  let depth = 0;
  let inString = false;
  let escaped = false;
  for (let i = start; i < text.length; i++) {
    const char = text[i] as string;
    if (inString) {
      if (escaped) escaped = false;
      else if (char === '\\') escaped = true;
      else if (char === '"') inString = false;
      continue;
    }
    if (char === '"') inString = true;
    else if (char === '{') depth++;
    else if (char === '}' && --depth === 0) return text.slice(start, i + 1);
  }
  return undefined;
}

/**
 * Extracts the first JSON object from a model answer. Accepts bare JSON, JSON inside a code fence,
 * and JSON surrounded by prose. Throws an `OrchestraError` when there is none.
 */
export function parseJsonObject(text: string): Record<string, unknown> {
  const candidates = [text.trim(), text.replace(/```(?:json)?/gi, '').trim(), findBalancedObject(text)];
  for (const candidate of candidates) {
    if (!candidate) continue;
    try {
      const value: unknown = JSON.parse(candidate);
      if (typeof value === 'object' && value !== null && !Array.isArray(value)) return value as Record<string, unknown>;
    } catch {
      // try the next candidate
    }
  }
  throw new OrchestraError(`no JSON object found in the model answer: ${text.slice(0, 80)}`);
}
