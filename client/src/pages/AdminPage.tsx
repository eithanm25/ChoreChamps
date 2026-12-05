import React, { useCallback, useEffect, useState } from 'react';
import { Link, Navigate } from 'react-router-dom';
import api from '../services/api';

/**
 * Admin dashboard (owners only) — read-only. Lazy-loaded at /admin, and every
 * number comes from /api/admin/*, which checks admin status on the server on
 * every request; for anyone else this page gets a 404 and redirects away.
 * Families are shown by id and parent email only.
 */

type Section = 'overview' | 'funnel' | 'locked' | 'ai' | 'families';
type Period = '7' | '30' | '90' | 'all';

const SECTIONS: Array<{ id: Section; label: string }> = [
  { id: 'overview', label: '📊 סקירה' },
  { id: 'funnel', label: '🔻 משפך המרה' },
  { id: 'locked', label: '🔒 פיצ׳רים נעולים' },
  { id: 'ai', label: '🤖 עלויות AI' },
  { id: 'families', label: '👨‍👩‍👧 משפחות' },
];

const EVENT_LABELS: Record<string, string> = {
  trial_started: 'התחילו ניסיון',
  trial_denied: 'ניסיון נדחה (כבר היה)',
  trial_ended: 'ניסיון הסתיים',
  upgrade_gate_hit: 'נתקלו בפיצ׳ר נעול',
  upgrade_screen_shown: 'ראו מסך שדרוג',
  upgrade_screen_clicked: 'לחצו על קנייה',
  checkout_opened: 'פתחו תשלום',
  subscription_started: 'נרשמו למנוי',
  subscription_canceled: 'ביטלו מנוי',
  downgraded_to_free: 'ירדו לחינמי',
  task_created: 'משימה נוצרה',
  ai_check_used: 'בדיקת AI',
  ai_check_skipped_no_quota: 'בדיקת AI דולגה (אין מכסה)',
};

const FEATURE_LABELS: Record<string, string> = {
  recurring: '🔁 משימות חוזרות',
  deadlines: '⏰ זמן יעד וקנסות',
  ai_quota: '🤖 מכסת AI',
  pdf: '📄 PDF',
  trial_ending: '⏳ סוף ניסיון',
  general: '🚀 כללי (הגדרות)',
};

const PLAN_LABELS: Record<string, string> = { free: 'חינמי', trial: 'ניסיון', premium: 'פרימיום' };

const usd = (n: number) => `$${n.toFixed(n < 1 ? 4 : 2)}`;
const date = (iso: string | null | undefined) => (iso ? new Date(iso).toLocaleDateString('he-IL') : '—');
const dateTime = (iso: string) => new Date(iso).toLocaleString('he-IL', { dateStyle: 'short', timeStyle: 'short' });

/** Loads an admin endpoint; `forbidden` once the server says this user isn't an admin. */
function useAdminData<T>(path: string | null): { data: T | null; loading: boolean; error: string | null; forbidden: boolean } {
  // `loadedPath` is the request the stored result belongs to — loading = a different path was asked for.
  const [state, setState] = useState<{ loadedPath: string | null; data: T | null; error: string | null; forbidden: boolean }>({
    loadedPath: null,
    data: null,
    error: null,
    forbidden: false,
  });
  useEffect(() => {
    if (!path) return;
    let cancelled = false;
    api
      .get<T>(path)
      .then((res) => !cancelled && setState({ loadedPath: path, data: res.data, error: null, forbidden: false }))
      .catch((err: { response?: { status?: number } }) => {
        if (cancelled) return;
        const status = err.response?.status;
        setState({ loadedPath: path, data: null, error: 'שגיאה בטעינת הנתונים', forbidden: status === 404 || status === 403 });
      });
    return () => {
      cancelled = true;
    };
  }, [path]);
  const loading = !!path && state.loadedPath !== path;
  return { data: loading ? null : state.data, loading, error: state.error, forbidden: state.forbidden };
}

function Stat({ label, value, hint }: { label: string; value: React.ReactNode; hint?: string }) {
  return (
    <div className="bg-slate-800/50 border border-slate-700/50 rounded-2xl p-4 flex flex-col gap-1">
      <span className="text-slate-400 text-xs font-bold">{label}</span>
      <span className="text-white text-2xl font-black">{value}</span>
      {hint && <span className="text-slate-500 text-[11px]">{hint}</span>}
    </div>
  );
}

function Table({ head, rows, empty = 'אין נתונים עדיין' }: { head: string[]; rows: React.ReactNode[][]; empty?: string }) {
  if (rows.length === 0) return <p className="text-slate-500 text-sm py-4 text-center">{empty}</p>;
  return (
    <div className="overflow-x-auto rounded-2xl border border-slate-700/50">
      <table className="w-full text-sm">
        <thead className="bg-slate-800/80 text-slate-400 text-xs">
          <tr>{head.map((h) => <th key={h} className="text-right font-bold px-3 py-2 whitespace-nowrap">{h}</th>)}</tr>
        </thead>
        <tbody>
          {rows.map((row, i) => (
            <tr key={i} className="border-t border-slate-800 text-slate-200">
              {row.map((cell, j) => <td key={j} className="px-3 py-2 align-top">{cell}</td>)}
            </tr>
          ))}
        </tbody>
      </table>
    </div>
  );
}

function PeriodPicker({ value, onChange }: { value: Period; onChange: (p: Period) => void }) {
  return (
    <div className="flex gap-1">
      {(['7', '30', '90', 'all'] as const).map((p) => (
        <button
          key={p}
          type="button"
          onClick={() => onChange(p)}
          className={`px-3 py-1 rounded-full text-xs font-bold ${value === p ? 'bg-indigo-500 text-white' : 'bg-slate-800 text-slate-400 hover:bg-slate-700'}`}
        >
          {p === 'all' ? 'הכל' : `${p} ימים`}
        </button>
      ))}
    </div>
  );
}

const Loading = () => <p className="text-slate-500 text-sm py-6 text-center">טוען...</p>;

interface Overview {
  totalFamilies: number;
  byPlan: Record<'free' | 'trial' | 'premium', number>;
  activeTrials: number;
  trialsEndingIn3Days: number;
  newThisWeek: number;
  newThisMonth: number;
  plansEnforced: boolean;
}

function OverviewSection() {
  const { data, loading, error } = useAdminData<Overview>('/api/admin/overview');
  if (loading) return <Loading />;
  if (!data) return <p className="text-rose-400 text-sm">{error}</p>;
  return (
    <div className="flex flex-col gap-4">
      {!data.plansEnforced && (
        <p className="text-amber-300 text-xs bg-amber-500/10 border border-amber-400/30 rounded-xl px-3 py-2">
          המסלולים עדיין לא הופעלו לכולם (PLANS_ENFORCED כבוי) — כל המשפחות פועלות לפי הכללים הישנים.
        </p>
      )}
      <div className="grid grid-cols-2 md:grid-cols-3 gap-3">
        <Stat label="סה״כ משפחות" value={data.totalFamilies} />
        <Stat label="חינמי" value={data.byPlan.free} />
        <Stat label="ניסיון פעיל" value={data.byPlan.trial} />
        <Stat label="פרימיום" value={data.byPlan.premium} />
        <Stat label="ניסיונות שנגמרים ב-3 ימים" value={data.trialsEndingIn3Days} />
        <Stat label="הרשמות חדשות" value={`${data.newThisWeek} / ${data.newThisMonth}`} hint="השבוע (7 ימים) / החודש" />
      </div>
    </div>
  );
}

interface Funnel {
  steps: Array<{ name: string; families: number; events: number }>;
  exits: Array<{ name: string; families: number; events: number }>;
  trialsEnded: { converted: number; notConverted: number };
}

function FunnelSection() {
  const [period, setPeriod] = useState<Period>('30');
  const { data, loading } = useAdminData<Funnel>(`/api/admin/funnel?days=${period}`);
  const top = data?.steps[0]?.families ?? 0;
  return (
    <div className="flex flex-col gap-4">
      <PeriodPicker value={period} onChange={setPeriod} />
      {loading || !data ? <Loading /> : (
        <>
          <Table
            head={['שלב', 'משפחות', '% מהשלב הראשון', 'אירועים']}
            rows={data.steps.map((s) => [
              EVENT_LABELS[s.name] ?? s.name,
              <b key="f">{s.families}</b>,
              top > 0 ? `${Math.round((s.families / top) * 100)}%` : '—',
              s.events,
            ])}
          />
          <div className="grid grid-cols-2 md:grid-cols-5 gap-3">
            {data.exits.map((e) => <Stat key={e.name} label={EVENT_LABELS[e.name] ?? e.name} value={e.families} />)}
            <Stat label="ניסיון נגמר → שילמו" value={data.trialsEnded.converted} />
            <Stat label="ניסיון נגמר → חינמי" value={data.trialsEnded.notConverted} />
          </div>
          <p className="text-slate-500 text-[11px]">כל שורה סופרת משפחות שהגיעו לשלב בתקופה שנבחרה (לא בהכרח אותן משפחות בכל השלבים).</p>
        </>
      )}
    </div>
  );
}

interface Locked {
  features: Array<{ feature: string; hits: number; families: number; upgradeScreensShown: number }>;
}

function LockedSection() {
  const [period, setPeriod] = useState<Period>('30');
  const { data, loading } = useAdminData<Locked>(`/api/admin/locked-features?days=${period}`);
  return (
    <div className="flex flex-col gap-4">
      <PeriodPicker value={period} onChange={setPeriod} />
      {loading || !data ? <Loading /> : (
        <>
          <Table
            head={['פיצ׳ר', 'פעמים', 'משפחות', 'מסכי שדרוג שנפתחו ממנו']}
            rows={data.features.map((f) => [FEATURE_LABELS[f.feature] ?? f.feature, <b key="h">{f.hits}</b>, f.families, f.upgradeScreensShown])}
          />
          <p className="text-slate-500 text-[11px]">קנס איחור נספר יחד עם זמן יעד (אותו פקד). מכסת AI = הגשה שעברה לאישור ידני כי נגמרו הבדיקות.</p>
        </>
      )}
    </div>
  );
}

interface AiCosts {
  month: string;
  totalUsd: number;
  calls: number;
  families: number;
  medianFamilyUsd: number;
  p90FamilyUsd: number;
  maxFamilyUsd: number;
  byPurpose: Array<{ purpose: string; usd: number; calls: number; failed: number }>;
  byPlan: Array<{ plan: string | null; usd: number; families: number }>;
  perFamily: Array<{ familyId: string | null; parentEmails: string[]; usd: number; calls: number; plans: string[] }>;
}

const PURPOSE_LABELS: Record<string, string> = { task_review: 'בדיקת משימות', search_translation: 'תרגום חיפוש בחנות' };

function AiSection({ onOpenFamily }: { onOpenFamily: (id: string) => void }) {
  const [month, setMonth] = useState(() => new Date().toISOString().slice(0, 7));
  const { data, loading } = useAdminData<AiCosts>(`/api/admin/ai-costs?month=${month}`);
  return (
    <div className="flex flex-col gap-4">
      <input
        type="month"
        value={month}
        onChange={(e) => e.target.value && setMonth(e.target.value)}
        className="self-start px-3 py-1.5 rounded-lg bg-slate-800 text-white ring-1 ring-slate-700 text-sm"
      />
      {loading || !data ? <Loading /> : (
        <>
          <div className="grid grid-cols-2 md:grid-cols-4 gap-3">
            <Stat label="סה״כ החודש" value={usd(data.totalUsd)} hint={`${data.calls} קריאות, ${data.families} משפחות`} />
            <Stat label="משפחה חציונית" value={usd(data.medianFamilyUsd)} />
            <Stat label="10% העליונים (אחוזון 90)" value={usd(data.p90FamilyUsd)} />
            <Stat label="המשפחה היקרה ביותר" value={usd(data.maxFamilyUsd)} />
          </div>
          <div className="grid md:grid-cols-2 gap-4">
            <Table head={['שימוש', 'עלות', 'קריאות', 'נכשלו']} rows={data.byPurpose.map((p) => [PURPOSE_LABELS[p.purpose] ?? p.purpose, usd(p.usd), p.calls, p.failed])} />
            <Table head={['מסלול', 'עלות', 'משפחות']} rows={data.byPlan.map((p) => [PLAN_LABELS[p.plan ?? ''] ?? '—', usd(p.usd), p.families])} />
          </div>
          <Table
            head={['עלות', 'קריאות', 'מסלול', 'מייל הורה', 'מזהה משפחה']}
            rows={data.perFamily.map((f) => [
              <b key="u">{usd(f.usd)}</b>,
              f.calls,
              f.plans.map((p) => PLAN_LABELS[p] ?? p).join(', '),
              <span key="e" dir="ltr">{f.parentEmails.join(', ') || '—'}</span>,
              f.familyId ? (
                <button key="id" type="button" onClick={() => onOpenFamily(f.familyId!)} className="text-indigo-300 hover:text-indigo-200 font-mono text-xs" dir="ltr">
                  {f.familyId.slice(0, 8)}…
                </button>
              ) : '(ללא משפחה)',
            ])}
          />
        </>
      )}
    </div>
  );
}

interface FamilyRow {
  familyId: string;
  parentEmails: string[];
  plan: string;
  trialEndsAt: string | null;
  createdAt: string;
}

function FamiliesSection({ onOpenFamily }: { onOpenFamily: (id: string) => void }) {
  const [input, setInput] = useState('');
  const [query, setQuery] = useState('');
  const [page, setPage] = useState(1);
  const { data, loading } = useAdminData<{ families: FamilyRow[]; hasMore: boolean }>(
    `/api/admin/families?page=${page}${query ? `&q=${encodeURIComponent(query)}` : ''}`,
  );
  return (
    <div className="flex flex-col gap-4">
      <form
        onSubmit={(e) => {
          e.preventDefault();
          setPage(1);
          setQuery(input.trim());
        }}
        className="flex gap-2"
      >
        <input
          value={input}
          onChange={(e) => setInput(e.target.value)}
          placeholder="חיפוש לפי מייל הורה או מזהה משפחה"
          className="flex-1 px-3 py-2 rounded-lg bg-slate-800 text-white placeholder-slate-500 ring-1 ring-slate-700 text-sm"
        />
        <button type="submit" className="px-4 py-2 rounded-lg bg-indigo-500 text-white text-sm font-bold">חיפוש</button>
      </form>
      {loading || !data ? <Loading /> : (
        <>
          <Table
            head={['מזהה משפחה', 'מייל הורה', 'מסלול', 'סוף ניסיון', 'נוצרה']}
            rows={data.families.map((f) => [
              <button key="id" type="button" onClick={() => onOpenFamily(f.familyId)} className="text-indigo-300 hover:text-indigo-200 font-mono text-xs" dir="ltr">
                {f.familyId.slice(0, 8)}…
              </button>,
              <span key="e" dir="ltr">{f.parentEmails.join(', ') || '—'}</span>,
              PLAN_LABELS[f.plan] ?? f.plan,
              date(f.trialEndsAt),
              date(f.createdAt),
            ])}
          />
          <div className="flex gap-2 justify-center">
            <button type="button" disabled={page === 1} onClick={() => setPage((p) => p - 1)} className="px-3 py-1 rounded-full bg-slate-800 text-slate-300 text-xs disabled:opacity-40">→ הקודם</button>
            <span className="text-slate-500 text-xs py-1">עמוד {page}</span>
            <button type="button" disabled={!data.hasMore} onClick={() => setPage((p) => p + 1)} className="px-3 py-1 rounded-full bg-slate-800 text-slate-300 text-xs disabled:opacity-40">הבא ←</button>
          </div>
        </>
      )}
    </div>
  );
}

interface FamilyDetail {
  familyId: string;
  parentEmails: string[];
  childCount: number;
  plan: string;
  tier: string;
  createdAt: string;
  trial: { startedAt: string | null; endsAt: string | null; source: string | null };
  aiChecks: { freeUsed: number; freeLimit: number; trialUsed: number; trialLimit: number; lifetimeTotal: number };
  freePdfUsed: number;
  /** Only for families listed in PLANS_ENFORCED_FAMILY_IDS (and without a real subscription). */
  testToolsAllowed: boolean;
  aiCost: { calls: number; totalUsd: number; thisMonthUsd: number };
  events: Array<{ name: string; plan: string | null; props: Record<string, unknown> | null; createdAt: string }>;
}

function formatProps(props: Record<string, unknown> | null): string {
  if (!props) return '';
  return Object.entries(props)
    .map(([k, v]) => (k === 'feature' && typeof v === 'string' ? FEATURE_LABELS[v] ?? v : `${k}: ${String(v)}`))
    .join(' · ');
}

const TEST_STATES: Array<{ state: string; label: string }> = [
  { state: 'free', label: 'חינמי (בלי ניסיון)' },
  { state: 'trial_day_1', label: 'ניסיון — יום 1' },
  { state: 'trial_day_10', label: 'ניסיון — יום 10' },
  { state: 'trial_day_13', label: 'ניסיון — יום 13' },
  { state: 'trial_expired', label: 'ניסיון הסתיים' },
  { state: 'premium', label: 'פרימיום (בלי תשלום)' },
];

/** TEST ONLY — shown only for test families (the server refuses everything else anyway). */
function TestStatePanel({ familyId, onChanged }: { familyId: string; onChanged: (message: string) => void }) {
  const [resetUsage, setResetUsage] = useState(true);
  const [busy, setBusy] = useState(false);
  const [message, setMessage] = useState<string | null>(null);

  const apply = async (state: string, label: string) => {
    setBusy(true);
    setMessage(null);
    try {
      const res = await api.post<{ pushSent: boolean; trialEndedRecorded: boolean; quietHours: boolean }>(
        `/api/admin/families/${familyId}/test-state`,
        { state, resetUsage },
      );
      const notes = [`✅ המשפחה עכשיו: ${label}`];
      if (res.data.pushSent) notes.push('נשלחה התראת סוף ניסיון להורים');
      if (res.data.trialEndedRecorded) notes.push('נרשם אירוע "ניסיון הסתיים"');
      if (res.data.quietHours && (state === 'trial_day_10' || state === 'trial_day_13')) {
        notes.push('עכשיו שעות שקטות (21:00–9:00) — ההתראה תישלח אוטומטית אחרי 9:00');
      }
      onChanged(notes.join(' · '));
    } catch {
      setMessage('❌ השינוי נכשל');
    } finally {
      setBusy(false);
    }
  };

  return (
    <div className="rounded-2xl border border-dashed border-amber-400/40 bg-amber-500/5 p-4 flex flex-col gap-3">
      <div className="flex flex-col gap-0.5">
        <span className="text-amber-300 font-black text-sm">🧪 משפחת בדיקה — שינוי מצב מסלול</span>
        <span className="text-slate-400 text-[11px]">
          זמין רק למשפחות שמופיעות ב-PLANS_ENFORCED_FAMILY_IDS. פרימיום כאן לא כולל תשלום. אחרי שינוי, רעננו את האפליקציה בטאב של משפחת הבדיקה.
        </span>
      </div>
      <div className="flex flex-wrap gap-2">
        {TEST_STATES.map((t) => (
          <button
            key={t.state}
            type="button"
            disabled={busy}
            onClick={() => apply(t.state, t.label)}
            className="px-3 py-1.5 rounded-full bg-slate-800 hover:bg-slate-700 text-slate-200 text-xs font-bold disabled:opacity-50"
          >
            {t.label}
          </button>
        ))}
      </div>
      <label className="flex items-center gap-2 text-slate-300 text-xs cursor-pointer select-none">
        <input type="checkbox" checked={resetUsage} onChange={() => setResetUsage((v) => !v)} className="accent-amber-400" />
        לאפס גם את מוני בדיקות ה-AI וה-PDF (חינמי וניסיון)
      </label>
      {message && <p className="text-slate-200 text-xs">{message}</p>}
    </div>
  );
}

function FamilyPage({ familyId, onBack }: { familyId: string; onBack: () => void }) {
  const [version, setVersion] = useState(0);
  const [testMessage, setTestMessage] = useState<string | null>(null);
  const { data, loading, error } = useAdminData<FamilyDetail>(`/api/admin/families/${familyId}?v=${version}`);
  return (
    <div className="flex flex-col gap-4">
      <button type="button" onClick={onBack} className="self-start text-indigo-300 hover:text-indigo-200 text-sm font-bold">→ חזרה</button>
      {loading ? <Loading /> : !data ? <p className="text-rose-400 text-sm">{error}</p> : (
        <>
          <div className="flex flex-col gap-1">
            <span className="text-slate-400 text-xs">מזהה משפחה</span>
            <span className="text-white font-mono text-sm" dir="ltr">{data.familyId}</span>
            <span className="text-slate-300 text-sm" dir="ltr">{data.parentEmails.join(', ') || '—'}</span>
          </div>
          <div className="grid grid-cols-2 md:grid-cols-4 gap-3">
            <Stat label="מסלול" value={PLAN_LABELS[data.plan] ?? data.plan} hint={`נוצרה ${date(data.createdAt)} · ${data.childCount} ילדים`} />
            <Stat label="ניסיון" value={data.trial.endsAt ? date(data.trial.endsAt) : '—'} hint={data.trial.startedAt ? `התחיל ${date(data.trial.startedAt)} (${data.trial.source ?? '?'})` : 'לא היה ניסיון'} />
            <Stat
              label="בדיקות AI"
              value={data.aiChecks.lifetimeTotal}
              hint={`חינמי ${data.aiChecks.freeUsed}/${data.aiChecks.freeLimit} · ניסיון ${data.aiChecks.trialUsed}/${data.aiChecks.trialLimit} · PDF חינמי ${data.freePdfUsed}/1`}
            />
            <Stat label="עלות AI" value={usd(data.aiCost.totalUsd)} hint={`החודש ${usd(data.aiCost.thisMonthUsd)} · ${data.aiCost.calls} קריאות`} />
          </div>
          {testMessage && <p className="text-emerald-300 text-xs bg-emerald-500/10 border border-emerald-500/30 rounded-xl px-3 py-2">{testMessage}</p>}
          {data.testToolsAllowed && (
            <TestStatePanel
              familyId={data.familyId}
              onChanged={(message) => {
                setTestMessage(message);
                setVersion((v) => v + 1);
              }}
            />
          )}
          <h3 className="text-white font-black text-sm mt-2">ציר זמן ({data.events.length})</h3>
          <Table
            head={['מתי', 'אירוע', 'מסלול', 'פרטים']}
            rows={data.events.map((e) => [
              <span key="t" className="whitespace-nowrap text-slate-400 text-xs">{dateTime(e.createdAt)}</span>,
              EVENT_LABELS[e.name] ?? e.name,
              PLAN_LABELS[e.plan ?? ''] ?? '—',
              <span key="p" className="text-slate-400 text-xs">{formatProps(e.props)}</span>,
            ])}
          />
        </>
      )}
    </div>
  );
}

export default function AdminPage(): React.ReactNode {
  const { data: me, loading, forbidden } = useAdminData<{ admin: boolean }>('/api/admin/me');
  const [section, setSection] = useState<Section>('overview');
  const [familyId, setFamilyId] = useState<string | null>(null);
  const openFamily = useCallback((id: string) => {
    setSection('families');
    setFamilyId(id);
  }, []);

  if (loading) return <div className="min-h-screen bg-slate-950"><Loading /></div>;
  if (forbidden || !me?.admin) return <Navigate to="/" replace />;

  return (
    <div className="min-h-screen bg-slate-950 text-white" dir="rtl">
      <div className="max-w-6xl mx-auto p-4 sm:p-6 flex flex-col gap-5">
        <header className="flex items-center justify-between gap-3">
          <h1 className="text-xl sm:text-2xl font-black">🛠️ ניהול</h1>
          <Link to="/parent-dashboard" className="px-4 py-2 rounded-full bg-slate-800 hover:bg-slate-700 text-slate-300 text-sm font-bold">חזרה לאפליקציה ←</Link>
        </header>
        <nav className="flex flex-wrap gap-2">
          {SECTIONS.map((s) => (
            <button
              key={s.id}
              type="button"
              onClick={() => {
                setSection(s.id);
                setFamilyId(null);
              }}
              className={`px-4 py-2 rounded-full text-sm font-bold transition-all ${section === s.id ? 'bg-indigo-500 text-white' : 'bg-slate-800/80 text-slate-400 hover:text-slate-200'}`}
            >
              {s.label}
            </button>
          ))}
        </nav>
        <main>
          {section === 'overview' && <OverviewSection />}
          {section === 'funnel' && <FunnelSection />}
          {section === 'locked' && <LockedSection />}
          {section === 'ai' && <AiSection onOpenFamily={openFamily} />}
          {section === 'families' && (familyId ? <FamilyPage familyId={familyId} onBack={() => setFamilyId(null)} /> : <FamiliesSection onOpenFamily={openFamily} />)}
        </main>
      </div>
    </div>
  );
}
