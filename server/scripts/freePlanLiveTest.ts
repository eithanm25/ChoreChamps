/**
 * Live test of the Free plan, end to end, against the real DB, R2 and AI:
 * creates one throwaway family, turns plan rules on for it only (as if its
 * trial just ended), checks recurring pause, deadline block, no penalties,
 * 5 AI checks then manual approval, the 1-PDF / 3-page limit — then deletes
 * the family and its events/cost rows. Uses 5 real AI checks (~$0.003).
 * Runs the API routers in-process on a private port: no background timers.
 *
 *   npx tsx --env-file=.env scripts/freePlanLiveTest.ts
 */
import 'reflect-metadata';
import assert from 'assert';
import express from 'express';
import sharp from 'sharp';
import { PDFDocument } from 'pdf-lib';
import { AppDataSource } from '../src/data-source';
import authRoutes from '../src/routes/auth.routes';
import familyRoutes from '../src/routes/family.routes';
import taskRoutes from '../src/routes/task.routes';
import uploadRoutes from '../src/routes/upload.routes';
import userRoutes from '../src/routes/user.routes';
import { drainBackgroundJobs } from '../src/services/backgroundJobs';
import { generateDueRecurringTasks } from '../src/services/recurringTasks';
import { enforceDueDeadlines } from '../src/services/taskDeadlines';
import { Family } from '../src/entities/Family';
import { Task } from '../src/entities/Task';
import { ChildProfile } from '../src/entities/ChildProfile';

let BASE = '';
let passed = 0;
const step = (msg: string) => { passed++; console.log('  ✓', msg); };

async function call(token: string | null, method: string, path: string, body?: unknown) {
  const headers: Record<string, string> = {};
  if (token) headers.Authorization = `Bearer ${token}`;
  let payload: BodyInit | undefined;
  if (body instanceof FormData) payload = body;
  else if (body !== undefined) { headers['Content-Type'] = 'application/json'; payload = JSON.stringify(body); }
  const res = await fetch(BASE + path, { method, headers, body: payload });
  const text = await res.text();
  let json: any = null;
  try { json = text ? JSON.parse(text) : null; } catch { json = text; }
  return { status: res.status, json };
}

function taskForm(fields: Record<string, string>): FormData {
  const fd = new FormData();
  for (const [k, v] of Object.entries(fields)) fd.append(k, v);
  return fd;
}

async function makePdf(pages: number): Promise<Uint8Array> {
  const doc = await PDFDocument.create();
  for (let i = 0; i < pages; i++) doc.addPage([300, 300]).drawText(`Worksheet page ${i + 1}: 2+2=?`, { x: 20, y: 150, size: 14 });
  return doc.save();
}

async function uploadPdf(token: string, purpose: 'reference' | 'submission', pages: number) {
  const bytes = await makePdf(pages);
  const presign = await call(token, 'POST', '/api/uploads/pdf-url', { purpose, size: bytes.length });
  if (presign.status !== 200) return { presign, key: null as string | null };
  const put = await fetch(presign.json.uploadUrl, { method: 'PUT', headers: { 'Content-Type': 'application/pdf' }, body: Buffer.from(bytes) });
  assert.equal(put.status, 200, 'R2 PUT');
  return { presign, key: presign.json.key as string };
}

async function main() {
  await AppDataSource.initialize();
  const app = express();
  app.use(express.json());
  app.use('/api/auth', authRoutes);
  app.use('/api/family', familyRoutes);
  app.use('/api/tasks', taskRoutes);
  app.use('/api/uploads', uploadRoutes);
  app.use('/api/users', userRoutes);
  const server = app.listen(0);
  BASE = `http://127.0.0.1:${(server.address() as any).port}`;
  const famRepo = AppDataSource.getRepository(Family);
  const taskRepo = AppDataSource.getRepository(Task);

  const stamp = Date.now();
  const signup = await call(null, 'POST', '/api/auth/signup', { email: `free-path-test-${stamp}@example.com`, password: 'TestPass!2026x', name: 'בדיקה' });
  assert.equal(signup.status, 201, JSON.stringify(signup.json));
  let parent = signup.json.token as string;
  const created = await call(parent, 'POST', '/api/family/create', { familyName: `בדיקת חינמי ${stamp}` });
  assert.ok(created.status < 300, JSON.stringify(created.json));
  if (created.json?.token) parent = created.json.token;
  const me0 = await call(parent, 'GET', '/api/family/me');
  const familyId: string = me0.json.family.id;
  const familyCode: string = me0.json.family.familyCode;
  console.log(`test family ${familyId}`);

  let cleanupOk = false;
  try {
    const child = await call(parent, 'POST', '/api/family/add-child', { name: 'ילדבדיקה', password: 'Kid!2026x' });
    assert.equal(child.status, 201, JSON.stringify(child.json));
    const childLogin = await call(null, 'POST', '/api/auth/profile-login', { familyCode, username: 'ילדבדיקה', password: 'Kid!2026x' });
    assert.equal(childLogin.status, 200, JSON.stringify(childLogin.json));
    const kid = childLogin.json.token as string;
    const childId: string = child.json.child.id;

    // ── Before plans apply to this family (= a family whose trial is about to end) ──
    const rec = await call(parent, 'POST', '/api/tasks', taskForm({ title: 'האכלת הדג', description: 'כל יום', basePrice: '2', maxBonusPrice: '3', useAiReview: 'false', isRecurring: 'true', frequency: 'daily' }));
    assert.equal(rec.status, 201, JSON.stringify(rec.json));
    const dueAt = new Date(Date.now() + 60 * 60_000).toISOString();
    const dl = await call(parent, 'POST', '/api/tasks', taskForm({ title: 'סידור החדר עד הערב', description: 'עם קנס', basePrice: '2', maxBonusPrice: '3', useAiReview: 'false', dueAt, latePenaltyAmount: '5', assignedToId: childId }));
    assert.equal(dl.status, 201, JSON.stringify(dl.json));
    step('legacy rules: recurring task + deadline task with a 5-coin penalty created');

    // ── Rules ON for this family only → it is now on Free ──
    process.env.PLANS_ENFORCED_FAMILY_IDS = familyId;
    const me1 = await call(parent, 'GET', '/api/family/me');
    assert.equal(me1.json.family.plan, 'free');
    assert.equal(me1.json.family.aiUsagesRemaining, 5);
    assert.deepEqual(
      [me1.json.family.entitlements.recurringTasks, me1.json.family.entitlements.deadlines, me1.json.family.entitlements.latePenalties, me1.json.family.entitlements.pdfUploads, me1.json.family.entitlements.pdfMaxPages],
      [false, false, false, true, 3],
    );
    step('/me: plan free, 5 AI checks, no recurring/deadlines/penalties, 1 PDF of 3 pages');

    // Recurring: blocked for new tasks, existing series paused (not deleted)
    const rec2 = await call(parent, 'POST', '/api/tasks', taskForm({ title: 'השקיית עציצים', description: 'x', basePrice: '1', maxBonusPrice: '1', useAiReview: 'false', isRecurring: 'true', frequency: 'daily' }));
    assert.equal(rec2.status, 403); assert.equal(rec2.json.upgrade, 'recurring');
    step(`new recurring task blocked (403, upgrade=recurring): "${rec2.json.error}"`);
    const template = await taskRepo.findOneOrFail({ where: { family: { id: familyId }, isRecurring: true } });
    await taskRepo.update({ id: template.id }, { lastGeneratedAt: new Date(Date.now() - 2 * 86400_000) });
    const countBefore = await taskRepo.count({ where: { family: { id: familyId } } });
    await generateDueRecurringTasks(familyId);
    assert.equal(await taskRepo.count({ where: { family: { id: familyId } } }), countBefore);
    const templates = await call(parent, 'GET', '/api/tasks/recurring-templates');
    assert.equal(templates.json.paused, true);
    assert.ok(await taskRepo.findOneBy({ id: template.id }));
    step('existing recurring series paused: due occurrence NOT generated, template kept, API reports paused');

    // Deadline: blocked for new tasks
    const dl2 = await call(parent, 'POST', '/api/tasks', taskForm({ title: 'שיעורים עד 8', description: 'x', basePrice: '1', maxBonusPrice: '1', useAiReview: 'false', dueAt }));
    assert.equal(dl2.status, 403); assert.equal(dl2.json.upgrade, 'deadlines');
    step(`new deadline blocked (403, upgrade=deadlines): "${dl2.json.error}"`);

    // Penalty off: the existing deadline passes on an accepted task
    const balanceBefore = (await AppDataSource.getRepository(ChildProfile).findOneByOrFail({ id: childId })).balance;
    await taskRepo.update({ id: dl.json.task.id }, { dueAt: new Date(Date.now() - 60_000) });
    await enforceDueDeadlines(familyId);
    const balanceAfter = (await AppDataSource.getRepository(ChildProfile).findOneByOrFail({ id: childId })).balance;
    assert.equal(balanceAfter, balanceBefore);
    step(`existing deadline expired with NO penalty (balance ${balanceBefore} → ${balanceAfter})`);

    // ── AI checks: 5 used, 6th goes to manual approval ──
    const png = await sharp({ create: { width: 480, height: 360, channels: 3, background: '#d9c9a8' } })
      .composite([{ input: Buffer.from('<svg width="480" height="360"><rect x="60" y="120" width="360" height="160" fill="#3b6ea5"/><rect x="80" y="90" width="120" height="50" fill="#fff"/></svg>') }])
      .jpeg().toBuffer();
    for (let i = 1; i <= 6; i++) {
      const t = await call(parent, 'POST', '/api/tasks', taskForm({ title: `סידור המיטה ${i}`, description: 'לסדר את המיטה עם השמיכה הכחולה', basePrice: '1', maxBonusPrice: '2', useAiReview: 'true', assignedToId: childId }));
      assert.equal(t.status, 201, JSON.stringify(t.json));
      const fd = new FormData();
      fd.append('photos', new Blob([new Uint8Array(png)], { type: 'image/jpeg' }), 'bed.jpg');
      const sub = await call(kid, 'POST', `/api/tasks/${t.json.task.id}/submit`, fd);
      assert.ok(sub.status < 300, `submit ${i}: ${sub.status} ${JSON.stringify(sub.json)}`);
      await drainBackgroundJobs(90_000);
      const fam = await famRepo.findOneByOrFail({ id: familyId });
      const s: any[] = await AppDataSource.query(`SELECT "aiSummary" IS NOT NULL AS ai FROM submissions WHERE "taskId" = $1`, [t.json.task.id]);
      const approve = await call(parent, 'POST', `/api/tasks/${t.json.task.id}/review`, { action: 'approve', finalScore: 80 });
      assert.ok(approve.status < 300, `approve ${i}: ${JSON.stringify(approve.json)}`);
      console.log(`    submission ${i}: AI review=${s[0]?.ai} freeAiUsed=${fam.freeAiUsed} manual approve=${approve.status}`);
      if (i <= 5) assert.ok(s[0]?.ai && fam.freeAiUsed === i);
      else assert.ok(!s[0]?.ai && fam.freeAiUsed === 5);
    }
    const me2 = await call(parent, 'GET', '/api/family/me');
    assert.equal(me2.json.family.aiUsagesRemaining, 0);
    step('5 AI checks used; 6th submission accepted without AI and approved manually; 0 left');

    // ── PDF: 1 lifetime PDF, max 3 pages ──
    const four = await uploadPdf(parent, 'reference', 4);
    const t4 = await call(parent, 'POST', '/api/tasks', taskForm({ title: 'דף עבודה', description: 'x', basePrice: '1', maxBonusPrice: '1', useAiReview: 'false', pdfKeys: JSON.stringify([four.key]) }));
    assert.ok(t4.status >= 400, `4 pages should fail: ${t4.status}`);
    assert.equal((await famRepo.findOneByOrFail({ id: familyId })).freePdfUsed, 0);
    step(`4-page PDF rejected (${t4.status}: "${t4.json.error}"), free PDF not used up`);
    const three = await uploadPdf(parent, 'reference', 3);
    const t3 = await call(parent, 'POST', '/api/tasks', taskForm({ title: 'דף עבודה', description: 'x', basePrice: '1', maxBonusPrice: '1', useAiReview: 'false', pdfKeys: JSON.stringify([three.key]) }));
    assert.equal(t3.status, 201, JSON.stringify(t3.json));
    assert.equal((await famRepo.findOneByOrFail({ id: familyId })).freePdfUsed, 1);
    step('3-page PDF accepted, free PDF now used');
    const second = await uploadPdf(parent, 'reference', 1);
    assert.equal(second.presign.status, 403); assert.equal(second.presign.json.upgrade, 'pdf');
    const kidPdf = await uploadPdf(kid, 'submission', 1);
    assert.equal(kidPdf.presign.status, 403);
    step(`second PDF blocked for parent and child (403, upgrade=pdf): "${second.presign.json.error}"`);

    // Resume: with rules off again (≈ upgrade), the paused series generates right away
    process.env.PLANS_ENFORCED_FAMILY_IDS = '';
    const n0 = await taskRepo.count({ where: { family: { id: familyId } } });
    await generateDueRecurringTasks(familyId);
    assert.equal(await taskRepo.count({ where: { family: { id: familyId } } }), n0 + 1);
    step('after leaving Free, the paused recurring series resumed immediately');

    const events: any[] = await AppDataSource.query(
      `SELECT name, props->>'feature' AS feature, COUNT(*)::int AS n FROM analytics_events WHERE "familyId" = $1 GROUP BY 1, 2 ORDER BY 1, 2`, [familyId]);
    console.log('  events:', events.map((e) => `${e.name}${e.feature ? `(${e.feature})` : ''}×${e.n}`).join(', '));
    const cost: any[] = await AppDataSource.query(`SELECT COUNT(*)::int AS calls, COALESCE(SUM("costUsd"), 0) AS usd FROM ai_usage WHERE "familyId" = $1`, [familyId]);
    console.log(`  AI cost logged: ${cost[0].calls} calls, $${Number(cost[0].usd).toFixed(5)}`);
    assert.equal(cost[0].calls, 5);
    step('upgrade_gate_hit / ai_check_* events and per-call AI cost rows recorded');
  } finally {
    process.env.PLANS_ENFORCED_FAMILY_IDS = '';
    const purge = await call(parent, 'DELETE', '/api/users/purge-account');
    await AppDataSource.query(`DELETE FROM analytics_events WHERE "familyId" = $1`, [familyId]);
    await AppDataSource.query(`DELETE FROM ai_usage WHERE "familyId" = $1`, [familyId]);
    const left = await famRepo.countBy({ id: familyId });
    cleanupOk = purge.status === 200 && left === 0;
    console.log(`cleanup: purge ${purge.status}, family rows left ${left}`);
    server.close();
    await AppDataSource.destroy();
  }
  console.log(`${passed} checks passed${cleanupOk ? '' : ' (CLEANUP INCOMPLETE)'}`);
}

main().catch((err) => { console.error('FAIL', err); process.exit(1); });
