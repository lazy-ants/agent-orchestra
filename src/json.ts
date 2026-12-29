import { OrchestraError } from './errors.js';

/** The end (exclusive) of the braces that open at `start`, or -1 when they never close. */
function endOfBalanced(text: string, start: number): number {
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
    else if (char === '}' && --depth === 0) return i + 1;
  }
  return -1;
}

/** Every outermost `{...}` in the text, in order. */
function* balancedObjects(text: string): Generator<string> {
  let start = text.indexOf('{');
  while (start !== -1) {
    const end = endOfBalanced(text, start);
    if (end === -1) return;
    yield text.slice(start, end);
    start = text.indexOf('{', end);
  }
}

/**
 * Extracts the first JSON object from a model answer. Accepts bare JSON, JSON inside a code fence,
 * and JSON surrounded by prose, even when the prose has braces of its own. Throws an `OrchestraError` when there is none.
 */
export function parseJsonObject(text: string): Record<string, unknown> {
  for (const candidate of balancedObjects(text)) {
    try {
      const value: unknown = JSON.parse(candidate);
      if (typeof value === 'object' && value !== null && !Array.isArray(value)) return value as Record<string, unknown>;
    } catch {
      // try the next candidate
    }
  }
  throw new OrchestraError(`no JSON object found in the model answer: ${text.slice(0, 80)}`);
}
