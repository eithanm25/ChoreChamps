import Anthropic from '@anthropic-ai/sdk';
import { AiReview } from '../entities/Submission';

/**
 * Anthropic vision review of a chore/learning-task submission.
 *
 * Handles two kinds of tasks, distinguished by whether the parent attached a
 * reference photo when creating the task:
 * - Learning tasks: the reference photo is a blank worksheet/test/quiz; the
 *   child's execution photos show it filled in. The model grades it like a
 *   teacher, answer by answer.
 * - Chore tasks: no reference photo (the common case), or a reference photo
 *   showing a "golden standard" finished state to compare the child's result
 *   against.
 *
 * Every failure path returns null rather than throwing: an AI outage, a missing
 * API key, or a malformed response must not block a child from submitting work.
 */

/**
 * Haiku 5.5 rather than Sonnet 5: in a side-by-side on real submissions
 * (scripts/compareVisionModels.ts) it matched Sonnet on chores and was no
 * worse on a handwritten worksheet, at roughly 1/15 of the cost per review.
 */
export const REVIEW_MODEL = 'claude-haiku-5-5';

/**
 * Generous enough for adaptive thinking plus the JSON payload — max_tokens caps
 * thinking and response text together, so a tight budget truncates the answer
 * (and a truncated answer means no review at all). At high effort Haiku used
 * ~6K output tokens on a single 18-question worksheet; multi-page PDFs can
 * need several times that. Output tokens are only billed when used.
 */
const MAX_TOKENS = 32_000;

/**
 * Measured on one 18-question handwritten worksheet with a known score of 83,
 * four runs each: low scored 44–94, medium 44–89, high 78–83. High costs
 * ~0.35¢ per worksheet review on Haiku — still a fraction of Sonnet at low.
 */
const EFFORT: 'low' | 'medium' | 'high' = 'high';

/** High-effort reviews took ~30s for one page; a long multi-PDF review can take minutes. Runs in the background. */
const REQUEST_TIMEOUT_MS = 300_000;

/** Image media types Anthropic vision accepts. */
export type VisionMediaType = 'image/jpeg' | 'image/png' | 'image/gif' | 'image/webp';

const SUPPORTED_MEDIA_TYPES: readonly string[] = ['image/jpeg', 'image/png', 'image/gif', 'image/webp'];

/** One image handed to the review, already in memory (compressed on upload). */
export interface ReviewImage {
  buffer: Buffer;
  mediaType: VisionMediaType;
}

/**
 * Schema handed to structured outputs, which guarantees the response parses as
 * this shape. Note that numeric bounds are not supported in structured-output
 * schemas, so the 0–100 range is stated in the description and clamped below.
 */
const REVIEW_SCHEMA: Record<string, unknown> = {
  type: 'object',
  properties: {
    summary: {
      type: 'string',
      description: 'משפט אחד קצר בעברית (עד 15 מילים), בטון מעודד לילד.',
    },
    recommendedScore: {
      type: 'integer',
      description:
        'Quality/grade score between 0 and 100, where 0 is not done at all or entirely wrong, and 100 is done perfectly or a perfect score.',
    },
    reasoning: {
      type: 'string',
      description:
        'הסבר קצר בעברית, רק הדברים החשובים: בדף עבודה/מבחן — כמה נכון מתוך כמה, כל השאלות שבהן הילד טעה (שורה לכל טעות עם התשובה הנכונה), ו-2–3 טיפים קצרים לשיפור; בחיבור/מכתב — 2–3 טיפים לשיפור; במטלת בית — 2–3 משפטים על מה חסר ומה לשפר (או מה נעשה טוב) ומילות עידוד.',
    },
  },
  required: ['summary', 'recommendedScore', 'reasoning'],
  additionalProperties: false,
};

const SYSTEM_PROMPT = [
  'You review proof photos a child submitted for a task their parent assigned in a family chores-and-learning app, and recommend a quality/grade score for the parent.',
  '',
  'You may receive two kinds of images in the message, each clearly introduced by a text label right before it:',
  '  - A REFERENCE photo the parent uploaded when creating the task (optional — may be absent).',
  '  - One to three EXECUTION photos the child submitted as proof of their work (always present).',
  'Any of these may arrive as a PDF document instead of a photo, possibly with several pages — treat every page like a photo of that page, and grade across all of them.',
  '',
  'Decide which of these three modes applies, and follow it:',
  '',
  '1. LEARNING MODE — the reference photo is a worksheet, test, or quiz (blank or partially filled), or the task is a piece of writing such as an essay, composition, or letter. Act as a strict but encouraging teacher.',
  '   a. Questions with right/wrong answers (math, history, grammar, science, etc.): compare the child\'s handwritten answers in the execution photos against what the reference sheet asks and check EVERY answer carefully, then set recommendedScore to the exact percentage of correct answers (e.g. 8 correct out of 10 = 80). Children often write an answer on the line below its question, or wherever there is room — match each answer to its question by the order the answers appear in (they follow the same sequence as the questions), not strictly by which printed line it sits next to. An unanswered, illegible, or genuinely ambiguous answer counts as not correct.',
  '   b. Open-ended writing (essay, letter, composition, free-text answer): score the overall quality against what the task asked for (content, structure, language, spelling).',
  '2. CHORE-COMPARISON MODE — the reference photo shows a target "golden standard" for a household chore (e.g. a tidied room, a cleaned surface, a properly folded item) rather than questions to answer. Evaluate how closely the child\'s finished work in the execution photos matches that standard — same area, same level of tidiness/cleanliness/correctness — and score accordingly.',
  '3. STANDARD MODE — no reference photo was provided. Judge the execution photos against the chore title and description alone, exactly as if grading ordinary chore proof with no comparison target.',
  '',
  'KEEP THE WRITTEN OUTPUT SHORT. It is shown on a small task card, and the parent only needs what the child should learn from it — do all the checking in your head, and write down only the result:',
  '  - Learning mode (a): the reasoning starts with one line "X מתוך Y נכונות" (correct out of total). Then EVERY question that was wrong, unanswered, or illegible — all of them, never a partial list — one short line each, e.g. "שאלה 4: נכתב 12, התשובה הנכונה 14" (add a few words of why only when it helps the child understand the mistake). Refer to questions by their printed number (or page and position if unnumbered). Never list the correct answers one by one. Finish with 2–3 short improvement tips (one sentence each) aimed at the kind of mistakes made, e.g. "כדאי לבדוק כל תרגיל חיסור שוב בעזרת חיבור". If everything is correct, write the count line and one or two sentences of praise instead of tips.',
  '  - Learning mode (b): 2–3 short, concrete improvement tips (one sentence each). Do not rewrite or quote the child\'s text.',
  '  - Chore modes: 2–3 short sentences — what is missing and what should be done better, or what was done well if nothing is missing — followed by a few warm, motivating words for the child.',
  '  - Put each item on its own line (separated by \\n). No headings, no preamble, no restating the task.',
  'Respond ONLY with a valid JSON object matching this structure, and nothing else:',
  '{ "summary": "one short encouraging Hebrew sentence for the child (at most 15 words)", "recommendedScore": number between 0 and 100, "reasoning": "short Hebrew text for the parent, as described above" }',
  'The summary and reasoning fields must be written in Hebrew.',
  'Be fair and encouraging: this is a child\'s work, and the score suggests a bonus payout.',
  'If the execution photos do not show any attempt matching the task (or the reference sheet/standard, when present), say so in the summary and recommend a low score.',
].join('\n');

let client: Anthropic | null = null;

/**
 * Construct the client lazily so a missing ANTHROPIC_API_KEY degrades this one
 * feature instead of crashing server startup, and so dotenv has run first.
 */
function getClient(): Anthropic | null {
  if (client) {
    return client;
  }

  const apiKey = process.env.ANTHROPIC_API_KEY;
  if (!apiKey) {
    console.warn('[aiVision] ANTHROPIC_API_KEY is not set; skipping AI review');
    return null;
  }

  client = new Anthropic({ apiKey, timeout: REQUEST_TIMEOUT_MS });
  return client;
}

export interface ReviewChorePhotoParams {
  /** The child's proof photos, already compressed on upload. At least one photo or document is required. */
  executionPhotos: ReviewImage[];
  /**
   * Public URLs of the child's proof PDFs (Premium). Anthropic downloads them
   * itself, so a PDF never has to pass through (or sit in the memory of) this
   * server during a review. Page count is limited at upload — see
   * MAX_PDF_PAGES in services/directUploads.ts.
   */
  executionPdfUrls?: string[];
  /** Public URLs of the parent's reference PDFs (Premium worksheets) — same as executionPdfUrls. */
  referencePdfUrls?: string[];
  /**
   * The parent's optional reference/target photo(s) (blank worksheet or
   * "golden standard" chore example) — how many there can be is tier-gated
   * (see subscriptionLimits.ts). Omit or pass an empty array when the task
   * has no reference photos.
   */
  referencePhotos?: ReviewImage[];
  title: string;
  description: string;
  /**
   * The parent marked the task as homework ("בדיקת שיעורי בית"): use learning
   * mode — unless the submission clearly isn't schoolwork, in which case the
   * model falls back to the chore mode that fits. False/omitted: the model
   * picks the mode itself.
   */
  isHomework?: boolean;
  /** Overrides the default model (MODEL above) — used by scripts/compareVisionModels.ts to A/B a cheaper model against real submissions without duplicating this prompt/schema/image-building logic anywhere. Production callers never pass this. */
  model?: string;
  /** Receives the API's token usage for the call (scripts/compareVisionModels.ts uses it to report real per-review cost). */
  onUsage?: (usage: Anthropic.Usage) => void;
  /** Overrides the default effort (EFFORT above) — for measurement scripts only. */
  effort?: 'low' | 'medium' | 'high';
}

/** Build one Anthropic image block from an in-memory image. */
function buildImageBlock({ buffer, mediaType }: ReviewImage): Anthropic.ImageBlockParam {
  return {
    type: 'image',
    source: { type: 'base64', media_type: mediaType, data: buffer.toString('base64') },
  };
}

/** Build one Anthropic PDF document block that Anthropic fetches from a public URL. */
function buildPdfUrlBlock(url: string): Anthropic.DocumentBlockParam {
  return { type: 'document', source: { type: 'url', url } };
}

/** Keep only images with a media type Anthropic vision accepts. */
export function isSupportedVisionImage(mediaType: string): mediaType is VisionMediaType {
  return SUPPORTED_MEDIA_TYPES.includes(mediaType);
}

/**
 * Ask Claude to review the child's execution photos/PDF pages (optionally
 * against the parent's reference photos/PDF pages) and recommend a score.
 * Returns null if the review could not be produced for any reason — a review
 * needs at least one execution photo or document to say anything meaningful.
 * Reference material is optional and simply omitted if none is usable, with
 * the review proceeding in STANDARD MODE.
 */
export async function reviewChorePhoto({
  executionPhotos,
  executionPdfUrls,
  referencePhotos,
  referencePdfUrls,
  title,
  description,
  isHomework,
  model,
  onUsage,
  effort,
}: ReviewChorePhotoParams): Promise<AiReview | null> {
  const executionBlocks = [
    ...executionPhotos.map(buildImageBlock),
    ...(executionPdfUrls ?? []).map(buildPdfUrlBlock),
  ];
  if (executionBlocks.length === 0) {
    console.warn('[aiVision] No execution photos or documents provided');
    return null;
  }

  const anthropic = getClient();
  if (!anthropic) {
    return null;
  }

  try {
    const content: Array<Anthropic.TextBlockParam | Anthropic.ImageBlockParam | Anthropic.DocumentBlockParam> = [];

    const referenceBlocks = [
      ...(referencePhotos ?? []).map(buildImageBlock),
      ...(referencePdfUrls ?? []).map(buildPdfUrlBlock),
    ];

    if (referenceBlocks.length > 0) {
      content.push({
        type: 'text',
        text: `REFERENCE photo${referenceBlocks.length > 1 ? 's' : ''} the parent uploaded when creating this task (a blank worksheet/test to grade against, or a golden-standard example of the finished chore):`,
      });
      content.push(...referenceBlocks);
    }

    content.push({
      type: 'text',
      text: `EXECUTION photo${executionBlocks.length > 1 ? 's' : ''} the child submitted as proof of their work:`,
    });
    content.push(...executionBlocks);

    content.push({
      type: 'text',
      text: [
        `Chore title: ${title}`,
        `Chore description: ${description}`,
        ...(isHomework
          ? [
              'The parent marked this task as HOMEWORK to be checked (a worksheet, homework or piece of writing): use LEARNING MODE. Only if the execution material clearly is not schoolwork at all (e.g. a photo of a room or dishes), ignore this and use the chore mode that fits instead.',
            ]
          : []),
        'Review the attached photo(s) for this task, following the mode rules in your system instructions, and return the JSON object.',
      ].join('\n'),
    });

    const messages: Anthropic.MessageParam[] = [{ role: 'user', content }];
    const reviewModel = model ?? REVIEW_MODEL;

    // Streamed because a detailed per-question breakdown of a long worksheet
    // can produce a large response; the SDK refuses non-streaming requests
    // whose max_tokens implies a very long generation.
    const response = await anthropic.messages
      .stream({
        model: reviewModel,
        max_tokens: MAX_TOKENS,
        system: SYSTEM_PROMPT,
        output_config: {
          effort: effort ?? EFFORT,
          format: { type: 'json_schema', schema: REVIEW_SCHEMA },
        },
        messages,
      })
      .finalMessage();

    onUsage?.(response.usage);

    if (response.stop_reason === 'refusal') {
      console.warn('[aiVision] Model declined to review the photo');
      return null;
    }

    if (response.stop_reason === 'max_tokens') {
      console.warn('[aiVision] Response truncated before the JSON was complete');
      return null;
    }

    const text = response.content
      .filter((block): block is Anthropic.TextBlock => block.type === 'text')
      .map((block) => block.text)
      .join('')
      .trim();

    if (!text) {
      console.warn('[aiVision] Response contained no text block');
      return null;
    }

    return parseReview(text);
  } catch (error) {
    // Covers file-read failures, timeouts, rate limits, and API errors alike —
    // the caller only needs to know a review is unavailable.
    if (error instanceof Anthropic.APIError) {
      console.error(`[aiVision] Anthropic API error ${error.status}:`, error.message);
    } else {
      console.error('[aiVision] Failed to review photo:', error);
    }
    return null;
  }
}

/**
 * Validate and normalize the model's JSON. Structured outputs make a schema
 * mismatch very unlikely, but this stays defensive so a bad payload can never
 * reach the database or the payout calculation.
 */
function parseReview(text: string): AiReview | null {
  let parsed: unknown;
  try {
    parsed = JSON.parse(text);
  } catch {
    console.warn('[aiVision] Response was not valid JSON');
    return null;
  }

  if (typeof parsed !== 'object' || parsed === null) {
    return null;
  }

  const { summary, recommendedScore, reasoning } = parsed as Record<string, unknown>;

  if (typeof summary !== 'string' || typeof reasoning !== 'string') {
    console.warn('[aiVision] Response was missing summary or reasoning');
    return null;
  }

  const score = Number(recommendedScore);
  if (!Number.isFinite(score)) {
    console.warn('[aiVision] Response had a non-numeric recommendedScore');
    return null;
  }

  return {
    summary: summary.trim(),
    recommendedScore: Math.min(100, Math.max(0, Math.round(score))),
    reasoning: reasoning.trim(),
  };
}
