/**
 * Minimal in-process job runner for work that should happen after the HTTP
 * response is sent (photo compression, R2 uploads, AI review). Deliberately
 * not a real queue (no Redis, no persistence) — consistent with the rest of
 * the app's no-extra-infrastructure approach.
 *
 * Concurrency is capped because sharp decodes a full-size phone photo into
 * tens of MB of raw pixels; letting a burst of uploads all decode at once is
 * the fastest way to OOM a small instance. Excess jobs wait in FIFO order.
 *
 * Jobs are lost if the process dies mid-run. drainBackgroundJobs() lets the
 * SIGTERM handler (see index.ts) finish in-flight work during a normal
 * deploy/restart, which covers the common case.
 */

const MAX_CONCURRENT_JOBS = Number(process.env.BACKGROUND_JOB_CONCURRENCY) || 2;

type Job = { label: string; run: () => Promise<void> };

const queue: Job[] = [];
let running = 0;
const idleWaiters: Array<() => void> = [];

function pump(): void {
  while (running < MAX_CONCURRENT_JOBS && queue.length > 0) {
    const job = queue.shift()!;
    running += 1;
    job
      .run()
      .catch((err) => console.error(`[backgroundJobs] "${job.label}" failed:`, err))
      .finally(() => {
        running -= 1;
        pump();
        if (running === 0 && queue.length === 0) {
          idleWaiters.splice(0).forEach((resolve) => resolve());
        }
      });
  }
}

export function runInBackground(label: string, run: () => Promise<void>): void {
  queue.push({ label, run });
  pump();
}

/** Resolves once every queued and running job has finished, or after timeoutMs, whichever comes first. */
export function drainBackgroundJobs(timeoutMs: number): Promise<void> {
  if (running === 0 && queue.length === 0) {
    return Promise.resolve();
  }
  return new Promise((resolve) => {
    const timer = setTimeout(resolve, timeoutMs);
    idleWaiters.push(() => {
      clearTimeout(timer);
      resolve();
    });
  });
}
