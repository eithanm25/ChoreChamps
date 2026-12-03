import React, { useState, useEffect, useRef } from 'react';
import type { ChangeEvent, SyntheticEvent } from 'react';
import axios from 'axios';
import api from '../services/api';
import { usePolling, FALLBACK_POLL_INTERVAL_MS } from '../hooks/usePolling';
import { useFamilyRealtime } from '../hooks/useFamilyRealtime';
import RewardCard from './RewardCard';
import PendingFulfillmentCard from './PendingFulfillmentCard';
import StoreSearchPage from './StoreSearchPage';
import { useNotify } from '../hooks/useNotify';
import { openPurchaseLink } from '../utils/purchaseLink';
import { formatProductPrice, formatSoldCount } from '../types/reward';
import type { RewardDto, RewardCategory, RewardType, StoreProduct } from '../types/reward';

interface FamilyChild {
  id: string;
  name: string;
  role: 'parent' | 'child';
}

const emptyForm = {
  title: '',
  description: '',
  category: 'household' as RewardCategory,
  type: 'collaborative' as RewardType,
  targetAmount: '',
  targetChildId: '',
};

/**
 * Parent's rewards workspace: a step-by-step publish form (store products
 * chosen from a live search of the real product store, never a pasted URL), the active
 * reward catalog, a dedicated fulfillment queue for purchases that still need
 * to be handed over, and a collapsible history of what's already been
 * delivered.
 */
interface ParentRewardsPanelProps {
  /** For subscribing to this family's realtime "something changed" channel. */
  familyId?: string | null;
  /** A reward to scroll to and highlight once loaded (opened from a notification). */
  focusRewardId?: string | null;
}

const FOCUS_HIGHLIGHT_CLASSES = ['ring-2', 'ring-amber-400', 'ring-offset-2', 'ring-offset-slate-900'];
const FOCUS_HIGHLIGHT_MS = 4000;

export default function ParentRewardsPanel({ familyId, focusRewardId }: ParentRewardsPanelProps): React.ReactNode {
  const [rewards, setRewards] = useState<RewardDto[]>([]);
  const [children, setChildren] = useState<FamilyChild[]>([]);
  const [loading, setLoading] = useState(true);
  const [form, setForm] = useState(emptyForm);
  const [formLoading, setFormLoading] = useState(false);
  const { notifySuccess, notifyError } = useNotify();

  // המוצר שנבחר מחיפוש החנות (רק כשהקטגוריה היא "מוצר אמיתי מחנות")
  const [selectedProduct, setSelectedProduct] = useState<StoreProduct | null>(null);
  // null = עדיין בודקים; false = חנות המוצרים כבויה כרגע
  const [storeEnabled, setStoreEnabled] = useState<boolean | null>(null);
  // עמוד החיפוש בחנות (מסך מלא) פתוח
  const [storeOpen, setStoreOpen] = useState(false);

  // ⏳ פרסים ממתינים למימוש: מזהי תגמולים שבתהליך סימון כ"סופק" ברגע זה
  const [fulfillingIds, setFulfillingIds] = useState<Set<string>>(new Set());
  const [historyExpanded, setHistoryExpanded] = useState(false);

  const fetchRewards = async () => {
    try {
      const response = await api.get('/api/rewards');
      setRewards(response.data.rewards || []);
    } catch (err: unknown) {
      if (axios.isAxiosError(err)) console.error(err.message);
    } finally {
      setLoading(false);
    }
  };

  useEffect(() => {
    const loadInitial = async () => {
      await fetchRewards();
      try {
        const statusRes = await api.get<{ enabled: boolean }>('/api/store/status');
        setStoreEnabled(statusRes.data.enabled);
      } catch {
        setStoreEnabled(false);
      }
      try {
        const membersRes = await api.get('/api/tasks/family-members');
        const allMembers: FamilyChild[] = membersRes.data.members || [];
        setChildren(allMembers.filter((m) => m.role === 'child'));
      } catch (err: unknown) {
        if (axios.isAxiosError(err)) console.error(err.message);
      }
    };
    loadInitial();
  }, []);

  // התראה פתחה את האפליקציה על תגמול מסוים — גוללים אליו ומדגישים אותו לרגע (פעם אחת)
  const focusHandled = useRef(false);
  useEffect(() => {
    if (loading || !focusRewardId || focusHandled.current) return;
    focusHandled.current = true;
    const el = document.getElementById(`reward-${focusRewardId}`);
    if (!el) return;
    el.scrollIntoView({ behavior: 'smooth', block: 'center' });
    el.classList.add(...FOCUS_HIGHLIGHT_CLASSES);
    const timer = setTimeout(() => el.classList.remove(...FOCUS_HIGHLIGHT_CLASSES), FOCUS_HIGHLIGHT_MS);
    return () => clearTimeout(timer);
  }, [loading, focusRewardId]);

  usePolling(fetchRewards, FALLBACK_POLL_INTERVAL_MS);
  useFamilyRealtime(familyId, fetchRewards);

  const handleInputChange = (e: ChangeEvent<HTMLInputElement | HTMLTextAreaElement | HTMLSelectElement>) => {
    const { name, value } = e.target;

    // מעבר קטגוריה מנקה את המוצר שנבחר
    if (name === 'category') {
      setSelectedProduct(null);
      setForm((prev) => ({ ...prev, category: value as RewardCategory }));
      // בחירה ב"מוצר אמיתי מחנות" פותחת ישר את עמוד החיפוש
      if (value === 'marketplace') setStoreOpen(true);
      return;
    }

    setForm((prev) => ({ ...prev, [name]: value }));
  };

  const handleCreate = async (e: SyntheticEvent) => {
    e.preventDefault();
    if (!form.title.trim() || !form.targetAmount) return;
    if (form.category === 'marketplace' && !selectedProduct) return;

    setFormLoading(true);
    try {
      await api.post('/api/rewards', {
        title: form.title.trim(),
        description: form.description.trim(),
        category: form.category,
        type: form.type,
        targetAmount: Number(form.targetAmount),
        productId: form.category === 'marketplace' ? selectedProduct?.productId : undefined,
        targetChildId: form.type === 'individual' ? form.targetChildId || undefined : undefined,
      });

      notifySuccess(`התגמול "${form.title.trim()}" פורסם בהצלחה לחנות! 🎉`);
      setForm(emptyForm);
      setSelectedProduct(null);
      await fetchRewards();
    } catch (err: unknown) {
      let errorMessage = 'שגיאה בפרסום התגמול';
      if (axios.isAxiosError(err)) {
        errorMessage = err.response?.data?.error || err.message;
      }
      notifyError(errorMessage);
    } finally {
      setFormLoading(false);
    }
  };

  /**
   * סימון פרס כ"סופק" — עדכון אופטימי: הכרטיס נעלם מיד מתור ה"ממתין למימוש"
   * ועובר להיסטוריה, עוד לפני שהתשובה מהשרת חזרה. אם הבקשה נכשלת, המצב חוזר
   * לאחור ומוצגת שגיאה.
   */
  const handleFulfillPurchase = async (rewardId: string) => {
    if (fulfillingIds.has(rewardId)) return;

    const previousRewards = rewards;
    setFulfillingIds((prev) => new Set(prev).add(rewardId));
    setRewards((prev) =>
      prev.map((r) => (r.id === rewardId ? { ...r, status: 'fulfilled', fulfilledAt: new Date().toISOString() } : r)),
    );

    try {
      await api.post(`/api/rewards/${rewardId}/fulfill`);
      await fetchRewards();
    } catch (err: unknown) {
      setRewards(previousRewards);
      let errorMessage = 'שגיאה בסימון התגמול כמומש';
      if (axios.isAxiosError(err)) errorMessage = err.response?.data?.error || err.message;
      notifyError(errorMessage);
    } finally {
      setFulfillingIds((prev) => {
        const next = new Set(prev);
        next.delete(rewardId);
        return next;
      });
    }
  };

  const handleBuy = async (rewardId: string) => {
    try {
      await openPurchaseLink(rewardId);
    } catch (err: unknown) {
      let errorMessage = 'לא הצלחנו לפתוח את קישור הרכישה';
      if (axios.isAxiosError(err)) errorMessage = err.response?.data?.error || err.message;
      notifyError(errorMessage);
    }
  };

  const handleArchive = async (rewardId: string) => {
    try {
      const response = await api.post(`/api/rewards/${rewardId}/archive`);
      notifySuccess(response.data.message);
      await fetchRewards();
    } catch (err: unknown) {
      let errorMessage = 'שגיאה בביטול התגמול';
      if (axios.isAxiosError(err)) errorMessage = err.response?.data?.error || err.message;
      notifyError(errorMessage);
    }
  };

  if (loading) {
    return <div className="p-6 text-center text-slate-400 text-sm animate-pulse">טוען את חנות הפרסים...</div>;
  }

  const activeRewards = rewards.filter((r) => r.status === 'active');
  const pendingFulfillment = rewards.filter((r) => r.status === 'completed');
  const fulfilledHistory = rewards.filter((r) => r.status === 'fulfilled');

  return (
    <div className="flex flex-col gap-6 animate-fade-in">
      {/* טופס פרסום תגמול חדש */}
      <section className="bg-gradient-to-b from-slate-800/60 to-slate-900/60 border border-slate-700/60 p-6 rounded-2xl shadow-xl flex flex-col gap-4">
        <h2 className="text-lg font-bold text-slate-300 flex items-center gap-2">
          <span>🎁</span> פרסום תגמול חדש לחנות
        </h2>

        <form onSubmit={handleCreate} className="grid grid-cols-1 md:grid-cols-2 gap-6">
          <div className="flex flex-col gap-4">
            <div className="flex flex-col gap-1">
              <label className="text-slate-200 text-sm font-medium">קטגוריה</label>
              <select
                name="category"
                value={form.category}
                onChange={handleInputChange}
                className="w-full px-4 py-2 rounded-lg bg-slate-800 text-white ring-1 ring-slate-700 focus:outline-none focus:ring-2 focus:ring-indigo-400 text-sm font-medium"
                disabled={formLoading}
              >
                <option value="household">🏠 תגמול שווה לילד</option>
                <option value="marketplace" disabled={storeEnabled === false}>
                  🛒 מוצר אמיתי מחנות{storeEnabled === false ? ' (לא זמין כרגע)' : ''}
                </option>
              </select>
            </div>

            {form.category === 'marketplace' && (
              <div className="flex flex-col gap-2">
                <label className="text-slate-200 text-sm font-medium">בחירת מוצר</label>
                {selectedProduct ? (
                  <div className="flex items-center gap-3 p-3 rounded-xl bg-slate-800 ring-1 ring-indigo-500/40">
                    <img
                      src={selectedProduct.imageUrl}
                      alt=""
                      className="w-20 h-20 rounded-lg object-cover bg-white ring-1 ring-slate-700 shrink-0"
                    />
                    <div className="flex-1 min-w-0 flex flex-col gap-1">
                      <p className="text-white text-xs font-bold line-clamp-2 leading-snug">{selectedProduct.title}</p>
                      <p className="text-emerald-400 text-sm font-black">
                        {formatProductPrice(selectedProduct.price, selectedProduct.currency)}
                      </p>
                      {selectedProduct.soldCount ? (
                        <p className="text-slate-400 text-[11px]">🔥 {formatSoldCount(selectedProduct.soldCount)} נמכרו</p>
                      ) : null}
                    </div>
                    <button
                      type="button"
                      onClick={() => setStoreOpen(true)}
                      disabled={formLoading}
                      className="shrink-0 px-3 py-1.5 rounded-full bg-slate-700 hover:bg-slate-600 text-slate-200 text-[11px] font-bold transition-all"
                    >
                      🔄 שנה מוצר
                    </button>
                  </div>
                ) : (
                  <button
                    type="button"
                    onClick={() => setStoreOpen(true)}
                    disabled={formLoading}
                    className="w-full py-4 rounded-xl border-2 border-dashed border-indigo-500/50 bg-indigo-500/10 hover:bg-indigo-500/20 text-indigo-200 text-sm font-bold transition-all"
                  >
                    🔍 חיפוש ובחירת מוצר מהחנות
                  </button>
                )}
                <StoreSearchPage
                  open={storeOpen}
                  onClosed={() => setStoreOpen(false)}
                  onSelect={setSelectedProduct}
                />
              </div>
            )}

            {(form.category === 'household' || selectedProduct) && (
              <>
                <div className="flex flex-col gap-1">
                  <label className="text-slate-200 text-sm font-medium">
                    {form.category === 'marketplace' ? 'שם התגמול (כך הילדים יראו אותו)' : 'שם התגמול'}
                  </label>
                  <input
                    type="text"
                    name="title"
                    value={form.title}
                    onChange={handleInputChange}
                    placeholder={form.category === 'marketplace' ? 'לדוגמה: ערכת לגו חדשה' : 'לדוגמה: שעה נוספת פלייסטיישן'}
                    className="w-full px-4 py-2 rounded-lg bg-slate-800 text-white placeholder-slate-500 ring-1 ring-slate-700 focus:outline-none focus:ring-2 focus:ring-indigo-400 text-sm"
                    required
                    disabled={formLoading}
                  />
                </div>

                <div className="flex flex-col gap-1">
                  <label className="text-slate-200 text-sm font-medium">תיאור</label>
                  <textarea
                    name="description"
                    value={form.description}
                    onChange={handleInputChange}
                    placeholder="פרטים נוספים על התגמול..."
                    className="w-full h-20 px-4 py-2 rounded-lg bg-slate-800 text-white placeholder-slate-500 ring-1 ring-slate-700 focus:outline-none focus:ring-2 focus:ring-indigo-400 text-sm resize-none"
                    disabled={formLoading}
                  />
                </div>
              </>
            )}
          </div>

          <div className="flex flex-col gap-4 justify-between">
            <div className="flex flex-col gap-3">
              <div className="flex flex-col gap-1">
                <label className="text-slate-200 text-sm font-medium">💰 מחיר (מטבעות)</label>
                <input
                  type="number"
                  name="targetAmount"
                  step="0.01"
                  value={form.targetAmount}
                  onChange={handleInputChange}
                  placeholder="100"
                  className="w-full px-4 py-2 rounded-lg bg-slate-800 text-white placeholder-slate-500 ring-1 ring-slate-700 focus:outline-none focus:ring-2 focus:ring-indigo-400 text-sm text-left"
                  required
                  disabled={formLoading}
                />
              </div>

              <div className="flex flex-col gap-2">
                <label className="text-slate-200 text-sm font-medium">סוג הפרס</label>
                <label className="flex items-center gap-2 px-3 py-2 rounded-lg bg-slate-800 ring-1 ring-slate-700 cursor-pointer text-sm">
                  <input
                    type="radio"
                    name="type"
                    value="collaborative"
                    checked={form.type === 'collaborative'}
                    onChange={handleInputChange}
                    disabled={formLoading}
                  />
                  👪 פרס משפחתי שיתופי (לכל הילדים)
                </label>
                <label className="flex items-center gap-2 px-3 py-2 rounded-lg bg-slate-800 ring-1 ring-slate-700 cursor-pointer text-sm">
                  <input
                    type="radio"
                    name="type"
                    value="individual"
                    checked={form.type === 'individual'}
                    onChange={handleInputChange}
                    disabled={formLoading}
                  />
                  👤 פרס אישי ליחיד
                </label>

                {form.type === 'individual' && (
                  <select
                    name="targetChildId"
                    value={form.targetChildId}
                    onChange={handleInputChange}
                    className="w-full px-3 py-2 rounded-lg bg-slate-800 text-white ring-1 ring-slate-700 focus:outline-none focus:ring-2 focus:ring-indigo-400 text-sm font-medium"
                    required={form.type === 'individual'}
                    disabled={formLoading}
                  >
                    <option value="">בחרו ילד/ה...</option>
                    {children.map((c) => (
                      <option key={c.id} value={c.id}>👦 {c.name}</option>
                    ))}
                  </select>
                )}
              </div>
            </div>

            <button
              type="submit"
              disabled={
                formLoading ||
                !form.title.trim() ||
                !form.targetAmount ||
                (form.category === 'marketplace' && !selectedProduct)
              }
              className="w-full py-3 rounded-full bg-gradient-to-r from-violet-500 to-indigo-500 text-white text-sm font-bold shadow-lg hover:from-violet-600 hover:to-indigo-600 transition-all disabled:opacity-50"
            >
              {formLoading ? 'מפרסם תגמול...' : 'פרסם תגמול לחנות 🚀'}
            </button>
          </div>
        </form>
      </section>

      {/* ⏳ פרסים ממתינים למימוש */}
      {pendingFulfillment.length > 0 && (
        <section className="flex flex-col gap-3">
          <h2 className="text-lg font-bold text-amber-300 flex items-center gap-2">
            <span>⏳</span> פרסים ממתינים למימוש ({pendingFulfillment.length})
          </h2>
          <div className="grid grid-cols-1 md:grid-cols-2 gap-3">
            {pendingFulfillment.map((reward) => (
              <div key={reward.id} id={`reward-${reward.id}`} className="rounded-2xl transition-shadow">
                <PendingFulfillmentCard
                  reward={reward}
                  onFulfill={() => handleFulfillPurchase(reward.id)}
                  onBuy={() => handleBuy(reward.id)}
                  busy={fulfillingIds.has(reward.id)}
                />
              </div>
            ))}
          </div>
        </section>
      )}

      {/* קטלוג התגמולים הפעילים */}
      <section className="flex flex-col gap-3">
        <h2 className="text-lg font-bold text-slate-300 flex items-center gap-2">
          <span>📋</span> קטלוג התגמולים הפעילים ({activeRewards.length})
        </h2>
        {activeRewards.length === 0 ? (
          <div className="text-center py-8 bg-slate-800/10 border border-slate-800 rounded-2xl text-slate-500 text-xs">
            עדיין לא פרסמתם תגמולים. השתמשו בטופס למעלה כדי להתחיל! 🎁
          </div>
        ) : (
          <div className="grid grid-cols-1 md:grid-cols-2 gap-3">
            {activeRewards.map((reward) => (
              <div key={reward.id} id={`reward-${reward.id}`} className="rounded-2xl transition-shadow">
                <RewardCard
                  reward={reward}
                  mode="parent"
                  onArchive={() => handleArchive(reward.id)}
                  onBuy={() => handleBuy(reward.id)}
                />
              </div>
            ))}
          </div>
        )}
      </section>

      {/* ✅ היסטוריית פרסים שסופקו — מוצג מכווץ כברירת מחדל, כדי לשמור על דשבורד נקי */}
      {fulfilledHistory.length > 0 && (
        <section className="flex flex-col gap-3">
          <button
            type="button"
            onClick={() => setHistoryExpanded((prev) => !prev)}
            className="w-full flex items-center justify-between gap-2 px-4 py-3 rounded-2xl bg-slate-800/30 hover:bg-slate-800/50 border border-slate-800 transition-all"
          >
            <h2 className="text-sm font-bold text-emerald-400 flex items-center gap-2">
              <span>✅</span> היסטוריית פרסים שסופקו ({fulfilledHistory.length})
            </h2>
            <span className={`text-slate-400 text-xs transition-transform ${historyExpanded ? 'rotate-180' : ''}`}>▼</span>
          </button>

          {historyExpanded && (
            <div className="grid grid-cols-1 md:grid-cols-2 gap-3">
              {fulfilledHistory.map((reward) => (
                <PendingFulfillmentCard key={reward.id} reward={reward} />
              ))}
            </div>
          )}
        </section>
      )}
    </div>
  );
}
