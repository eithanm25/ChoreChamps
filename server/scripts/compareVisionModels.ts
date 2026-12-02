/**
 * One-off comparison: for a handful of REAL recent submissions (read-only —
 * no writes to the DB, no wallet/task mutations), run the production review
 * (reviewChorePhoto in aiVision.ts — same prompt, schema and image-building
 * code path) once per candidate model on the exact same photos, and print each
 * model's score/summary/reasoning plus its measured token usage and cost.
 * Purpose: decide whether a cheaper model is good enough to become the default.
 *
 * Run (from server/): npx ts-node scripts/compareVisionModels.ts [count] [familyName]
 * (defaults to 5 submissions if no count given; familyName is a partial,
 * case-insensitive match to limit the run to one test family)
 *
 * Every model call is billed. Only reads tasks still in 'completed' or
 * 'rejected' status — an 'approved' task has its photos already deleted from
 * R2 (see taskReview.ts), so there would be nothing left to download.
 */
import { AppDataSource } from '../src/data-source';
import { Submission } from '../src/entities/Submission';
import { TaskStatus } from '../src/entities/Task';
import { downloadObject, contentTypeForKey } from '../src/services/storage';
import { reviewChorePhoto, isSupportedVisionImage, type ReviewImage } from '../src/services/aiVision';

/** USD per million tokens (input, output) — Anthropic first-party list prices. */
const CANDIDATES: Array<{ model: string; inputPerMTok: number; outputPerMTok: number }> = [
  { model: 'claude-sonnet-5', inputPerMTok: 2, outputPerMTok: 10 },
  { model: 'claude-haiku-5-5', inputPerMTok: 0.1, outputPerMTok: 0.5 },
];

async function loadImages(keys: string[]): Promise<ReviewImage[]> {
  const images = await Promise.all(
    keys.map(async (key): Promise<ReviewImage | null> => {
      const mediaType = contentTypeForKey(key);
      if (!mediaType || !isSupportedVisionImage(mediaType)) {
        return null;
      }
      try {
        return { buffer: await downloadObject(key), mediaType };
      } catch (err) {
        console.warn(`  (could not download ${key}, skipping):`, err);
        return null;
      }
    }),
  );
  return images.filter((img): img is ReviewImage => img !== null);
}

async function main(): Promise<void> {
  const count = Number(process.argv[2]) || 5;
  const familyNameFilter = process.argv[3];

  await AppDataSource.initialize();
  console.log(
    `Connected. Fetching up to ${count} recent gradable submissions${familyNameFilter ? ` from family matching "${familyNameFilter}"` : ''}...\n`,
  );

  const query = AppDataSource.getRepository(Submission)
    .createQueryBuilder('submission')
    .innerJoinAndSelect('submission.task', 'task')
    .innerJoin('task.family', 'family')
    .where('task.status IN (:...statuses)', { statuses: [TaskStatus.COMPLETED, TaskStatus.REJECTED] });
  if (familyNameFilter) {
    query.andWhere('family."familyName" ILIKE :familyName', { familyName: `%${familyNameFilter}%` });
  }
  const submissions = await query.orderBy('submission.submittedAt', 'DESC').take(count).getMany();

  if (submissions.length === 0) {
    console.log('No gradable submissions found (need a task still waiting for parent approval, or sent back for fixing). Nothing to compare.');
    await AppDataSource.destroy();
    return;
  }

  const totals = new Map<string, { cost: number; calls: number }>();

  for (const [index, submission] of submissions.entries()) {
    const task = submission.task;
    console.log(`\n${'='.repeat(70)}`);
    console.log(`#${index + 1} — Task: "${task.title}" (submitted ${submission.submittedAt.toISOString()})`);
    console.log('='.repeat(70));

    const executionPhotos = await loadImages(submission.photoUrls);
    const referencePhotos = await loadImages(task.referencePhotoUrls ?? []);
    console.log(`(${executionPhotos.length} child photo(s), ${referencePhotos.length} reference photo(s))`);

    if (executionPhotos.length === 0) {
      console.log('(execution photos already gone from R2 — skipping this one)');
      continue;
    }

    for (const candidate of CANDIDATES) {
      let inputTokens = 0;
      let outputTokens = 0;
      const start = Date.now();
      const result = await reviewChorePhoto({
        executionPhotos,
        referencePhotos,
        title: task.title,
        description: task.description,
        model: candidate.model,
        onUsage: (usage) => {
          inputTokens = usage.input_tokens;
          outputTokens = usage.output_tokens;
        },
      });
      const elapsedMs = Date.now() - start;
      const cost = (inputTokens * candidate.inputPerMTok + outputTokens * candidate.outputPerMTok) / 1_000_000;

      const total = totals.get(candidate.model) ?? { cost: 0, calls: 0 };
      totals.set(candidate.model, { cost: total.cost + cost, calls: total.calls + 1 });

      console.log(`\n[${candidate.model} — ${elapsedMs}ms, ${inputTokens} in / ${outputTokens} out tokens, $${cost.toFixed(4)}]`);
      if (!result) {
        console.log('  (call failed or was refused — see warnings above)');
      } else {
        console.log(`  score: ${result.recommendedScore}`);
        console.log(`  summary: ${result.summary}`);
        console.log(`  reasoning: ${result.reasoning}`);
      }
    }
  }

  console.log(`\n${'='.repeat(70)}`);
  for (const [model, { cost, calls }] of totals) {
    console.log(`${model}: average $${(cost / calls).toFixed(4)} per review over ${calls} review(s)`);
  }
  console.log('Compare each pair: is the cheaper model\'s score/reasoning close enough to trust for real grading?');
  await AppDataSource.destroy();
}

main().catch((err) => {
  console.error('Script failed:', err);
  process.exit(1);
});
