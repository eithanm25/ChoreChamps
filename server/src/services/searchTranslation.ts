import { logAiUsage } from './aiCost';
import Anthropic from '@anthropic-ai/sdk';

/**
 * Turns a parent's Hebrew product search into English search words before it
 * goes to the product store — the store's search matches Hebrew words poorly
 * (e.g. "לגו" returned sleep masks) while English ones work well. English
 * searches pass through untouched, at no cost.
 *
 * Only the parent's own search words are sent to the model — never any
 * product data from the store (our data declaration keeps that on our server).
 * Any failure falls back to the original words, so search never breaks.
 */

const MODEL = 'claude-haiku-5-5';
const REQUEST_TIMEOUT_MS = 8_000;
const HEBREW = /[֐-׿]/;

const SYSTEM_PROMPT = [
  'You convert a Hebrew online-shopping search into the short English search words a shopper would type into an international store.',
  'Reply with ONLY the English search words — no quotes, no explanation, at most 8 words.',
  'Keep brand and product names in their usual English form (e.g. "לגו" -> "lego", "כדור כדורגל" -> "soccer ball").',
].join('\n');

const CACHE_MAX = 500;
const cache = new Map<string, string>();

let client: Anthropic | null = null;

function getClient(): Anthropic | null {
  if (!client && process.env.ANTHROPIC_API_KEY) {
    client = new Anthropic({ apiKey: process.env.ANTHROPIC_API_KEY, timeout: REQUEST_TIMEOUT_MS, maxRetries: 1 });
  }
  return client;
}

/** `billing` (who searched) is only for the per-family AI cost log — nothing about the family is sent to the model. */
export async function toEnglishSearchQuery(
  query: string,
  billing: { familyId: string | null; plan: string | null } = { familyId: null, plan: null },
): Promise<string> {
  if (!HEBREW.test(query)) {
    return query;
  }
  const cached = cache.get(query);
  if (cached) {
    return cached;
  }

  const anthropic = getClient();
  if (!anthropic) {
    return query;
  }

  try {
    const response = await anthropic.messages.create({
      model: MODEL,
      max_tokens: 1_000,
      system: SYSTEM_PROMPT,
      output_config: { effort: 'low' },
      messages: [{ role: 'user', content: query }],
    });
    const text = response.content
      .filter((block): block is Anthropic.TextBlock => block.type === 'text')
      .map((block) => block.text)
      .join(' ')
      .replace(/["'`]/g, '')
      .replace(/\s+/g, ' ')
      .trim();
    // Reject anything that isn't a short Latin-script search phrase.
    const usable = !!text && text.length <= 80 && !HEBREW.test(text);
    logAiUsage({
      familyId: billing.familyId,
      purpose: 'search_translation',
      model: MODEL,
      plan: billing.plan,
      usage: response.usage,
      succeeded: usable,
    });
    if (!usable) {
      return query;
    }

    if (cache.size >= CACHE_MAX) {
      const oldest = cache.keys().next().value;
      if (oldest !== undefined) {
        cache.delete(oldest);
      }
    }
    cache.set(query, text);
    return text;
  } catch (err) {
    console.warn('[searchTranslation] falling back to the original query:', err instanceof Error ? err.message : err);
    return query;
  }
}
