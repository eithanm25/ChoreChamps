import React, { useEffect, useRef, useState } from 'react';
import type { ChangeEvent, SyntheticEvent } from 'react';
import axios from 'axios';
import api from '../services/api';
import type { SafeUser } from '../App';
import { useNotify } from '../hooks/useNotify';
import { compressImageForUpload } from '../utils/compressImage';
import { splitAndUploadPdfs } from '../utils/directUpload';
import { checkPdfPageLimits, MAX_PDF_PAGES } from '../utils/pdfPageCount';
import MediaThumbnail from '../components/MediaThumbnail';
import LocalMediaThumbnail from '../components/LocalMediaThumbnail';
import CameraCapture from '../components/CameraCapture';
import { usePolling, FALLBACK_POLL_INTERVAL_MS } from '../hooks/usePolling';
import { useFamilyRealtime } from '../hooks/useFamilyRealtime';
import ChildRewardsStore from '../components/ChildRewardsStore';
import WalletTransferPanel from '../components/WalletTransferPanel';
import AvatarBadge from '../components/AvatarBadge';
import ProfileSettingsPanel from '../components/ProfileSettingsPanel';
import type { FamilyInfo } from '../types/family';
import { uploadLimitsFor } from '../types/family';
import LandingPage from './LandingPage';
import { registerForPushNotifications } from '../services/oneSignal';
import { formatTimeLeft } from '../utils/countdown';
import { splitBalance } from '../utils/balance';

interface ChildDashboardProps {
  user: SafeUser;
  onLogout: () => void;
  /** מעדכן את פרטי המשתמש המחוברים ברמת האפליקציה (App.tsx) — למשל אחרי בחירת אווטאר חדש. */
  onUserUpdate?: (patch: Partial<SafeUser>) => void;
}

interface AiSummaryJson {
  summary: string;
  recommendedScore: number;
  reasoning: string;
}

interface Submission {
  id: string;
  photoUrls: string[];
  aiSummary: AiSummaryJson | null;
}

interface Task {
  id: string;
  title: string;
  description: string;
  basePrice: string | number;
  maxBonusPrice: string | number;
  awardedBonus: string | number | null;
  finalScore: number | null;
  rejectionNote: string | null;
  rejectionCount: number;
  status: 'open' | 'pending' | 'completed' | 'rejected' | 'approved';
  assignedTo: { id: string; name: string } | null;
  createdBy: { id: string; name: string } | null;
  /** Blank worksheet/test to answer, or "golden standard" chore example(s), if the parent attached any. */
  referencePhotoUrls: string[];
  submission?: Submission | null;
  /** Deadline metadata — latePenaltyAmount is only meaningful alongside a non-null dueAt. */
  dueAt?: string | null;
  latePenaltyAmount?: string | number | null;
}

interface FamilyMember {
  id: string;
  name: string;
  role: 'parent' | 'child';
  lifetimeTasksCount?: number;
  /** Spendable ChoreCoins right now — the only money ledger; incremented/decremented directly by earn/spend actions. */
  balance?: number;
}

type ChildTab = 'tasks-hub' | 'rewards-store' | 'family-leaderboard' | 'wallet';

export default function ChildDashboard({ user, onLogout, onUserUpdate }: ChildDashboardProps): React.ReactNode {
  const [activeMainTab, setActiveMainTab] = useState<ChildTab>('tasks-hub');
  const [tasks, setTasks] = useState<Task[]>([]);
  const [members, setMembers] = useState<FamilyMember[]>([]);
  const [loading, setLoading] = useState(true);
  const [actionLoading, setActionLoading] = useState(false);
  const [previewUrls, setPreviewUrls] = useState<string[]>([]);

  // סטייט להגשת מטלה
  const [submittingTaskId, setSubmittingTaskId] = useState<string | null>(null);
  const [proofDescription, setProofDescription] = useState('');
  const [selectedPhotos, setSelectedPhotos] = useState<File[]>([]);
  const { notifySuccess, notifyError } = useNotify();
  // מצלמה חיה (Free/Premium בלבד) — ראו CameraCapture.tsx לסיבה שזה לא input רגיל
  const [cameraOpen, setCameraOpen] = useState(false);
  // פאנל הגדרות פרופיל (אווטאר, PIN, קוד משפחה) — נפתח מכותרת הדף. אין אפשרות
  // שדרוג מסלול מכאן בכלל — זו זכות של הורים בלבד, ראו ProfileSettingsPanel
  const [settingsOpen, setSettingsOpen] = useState(false);
  const [helpOpen, setHelpOpen] = useState(false);

  // סטייט לצפייה באחים
  const [selectedSibling, setSelectedSibling] = useState<FamilyMember | null>(null);

  // מסלול המנוי של המשפחה — קובע אם חובה לצלם עם המצלמה בלבד (Free) או שמותר גם
  // להעלות קבצים/PDF קיימים (Premium), וכמה תמונות מותר לצרף להגשה
  const [familyInfo, setFamilyInfo] = useState<FamilyInfo | null>(null);
  const familyTier = familyInfo?.tier ?? 'free';
  const { maxExecution: maxExecutionPhotos, pdf: allowPdfUploads, pdfLimits } = uploadLimitsFor(familyInfo);

  // מעקב אחר כל ה-blob URLs שנוצרו כדי לנקות אותם גם אם הרכיב יורד מהמסך באמצע הגשה
  const previewUrlsRef = useRef<string[]>([]);
  useEffect(() => {
    previewUrlsRef.current = previewUrls;
  }, [previewUrls]);
  useEffect(() => {
    return () => {
      previewUrlsRef.current.forEach((url) => URL.revokeObjectURL(url));
    };
  }, []);

  const fetchDashboardData = async () => {
    try {
      const tasksRes = await api.get('/api/tasks/family-tasks');
      setTasks(tasksRes.data.tasks || []);

      const membersRes = await api.get('/api/tasks/family-members');
      setMembers(membersRes.data.members || []);

      const familyRes = await api.get('/api/family/me');
      setFamilyInfo(familyRes.data.family ?? null);
    } catch (err: unknown) {
      if (axios.isAxiosError(err)) console.error(err.message);
    } finally {
      setLoading(false);
    }
  };

  useEffect(() => {
    const loadInitialData = async () => {
      await fetchDashboardData();
    };
    loadInitialData();
  }, []);

  // רישום המכשיר להתראות Push (OneSignal) — מתייג עם userId/familyId/role
  // ומבקש הרשאת התראות. אין-אופ שקט אם VITE_ONESIGNAL_APP_ID לא מוגדר.
  useEffect(() => {
    if (!user.familyId) return;
    registerForPushNotifications({ id: user.id, role: user.role, familyId: user.familyId });
  }, [user.id, user.familyId, user.role]);

  // רענון בזמן אמת — ה-Broadcast מהשרת (ראו useFamilyRealtime) הוא המסלול
  // הראשי כעת; ה-polling נשאר רק כרשת ביטחון איטית למקרה של הודעה שהוחמצה
  usePolling(fetchDashboardData, FALLBACK_POLL_INTERVAL_MS);
  useFamilyRealtime(user.familyId, fetchDashboardData);

  const handlePhotoChange = async (e: ChangeEvent<HTMLInputElement>) => {
    if (!e.target.files) return;
    const remainingSlots = maxExecutionPhotos - selectedPhotos.length;
    const picked = Array.from(e.target.files).slice(0, Math.max(0, remainingSlots));
    e.target.value = '';

    if (picked.length === 0) {
      notifyError(`אפשר לצרף עד ${maxExecutionPhotos} ${allowPdfUploads ? 'קבצים' : 'תמונות'} למשימה`);
      return;
    }

    const { accepted, errors } = await checkPdfPageLimits(picked, selectedPhotos, pdfLimits);
    if (errors.length > 0) {
      notifyError(errors.join('\n'));
    }
    if (accepted.length === 0) return;

    // שומרים את הקבצים האמיתיים בסטייט
    setSelectedPhotos(prev => [...prev, ...accepted]);
    // מייצרים כתובות אינטרנט זמניות בדפדפן רק בשביל ה-Preview הויזואלי
    setPreviewUrls(prev => [...prev, ...accepted.map(file => URL.createObjectURL(file))]);
  };

  // תמונה שצולמה בפועל דרך המצלמה החיה (Free/Premium) — נכנסת לאותו state כמו קובץ שנבחר
  const handleCameraCapture = (file: File) => {
    setSelectedPhotos(prev => [...prev, file]);
    setPreviewUrls(prev => [...prev, URL.createObjectURL(file)]);
  };

  const removePhoto = (indexToRemove: number) => {
    setSelectedPhotos(prev => prev.filter((_, idx) => idx !== indexToRemove));
    // מנקים גם את ה-Preview הזמני מהזיכרון של הדפדפן כדי למנוע זליגת זיכרון
    URL.revokeObjectURL(previewUrls[indexToRemove]);
    setPreviewUrls(prev => prev.filter((_, idx) => idx !== indexToRemove));
  };

  const closeSubmitForm = () => {
    previewUrls.forEach((url) => URL.revokeObjectURL(url));
    setSubmittingTaskId(null);
    setSelectedPhotos([]);
    setPreviewUrls([]);
    setProofDescription('');
  };

  // חטיפת משימה פתוחה (⚡)
  const handleAcceptTask = async (taskId: string) => {
    setActionLoading(true);
    try {
      await api.post(`/api/tasks/${taskId}/accept`);
      // חטיפת משימה היא פעולה מהירה וצפויה — המשימה עצמה מופיעה מיד ברשימה
      // "בתהליך", אין צורך במודל נוסף שהילד צריך לסגור בשביל זה.
      await fetchDashboardData();
    } catch (err: unknown) {
      let msg = 'שגיאה בחטיפת המשימה';
      if (axios.isAxiosError(err)) msg = err.response?.data?.error || err.message;
      notifyError(msg);
    } finally {
      setActionLoading(false);
    }
  };

  // שליחת המשימה להורים עם הוכחה (📸) — גם להגשה ראשונה וגם לתיקון אחרי דחייה
  const handleSendToParents = async (e: SyntheticEvent) => {
    e.preventDefault();
    if (actionLoading || !submittingTaskId || selectedPhotos.length === 0) return;

    const taskTitle = tasks.find((task) => task.id === submittingTaskId)?.title || 'המשימה';

    setActionLoading(true);
    try {
      const formData = new FormData();
      formData.append('childNotes', proofDescription.trim());
      // PDFs go straight to R2 (never through our server); photos are shrunk
      // on the device first and sent with the form.
      const { otherFiles, pdfKeys } = await splitAndUploadPdfs(selectedPhotos, 'submission');
      const uploadFiles = await Promise.all(otherFiles.map(compressImageForUpload));
      uploadFiles.forEach((file) => {
        formData.append('photos', file);
      });
      if (pdfKeys.length > 0) {
        formData.append('pdfKeys', JSON.stringify(pdfKeys));
      }

      const response = await api.post(`/api/tasks/${submittingTaskId}/submit`, formData);

      const taskResponse = response.data?.task;

      setTasks((prevTasks) =>
        prevTasks.map((task) =>
          task.id === submittingTaskId
            ? {
                ...task,
                status: taskResponse?.status ?? 'completed',
                rejectionNote: null,
                submission: response.data?.submission ?? task.submission,
              }
            : task,
        ),
      );

      // מנקים את ה-blob URLs שנוצרו לפני איפוס הטופס, כדי לא לזלוג זיכרון
      previewUrls.forEach((url) => URL.revokeObjectURL(url));
      setSubmittingTaskId(null);
      setProofDescription('');
      setSelectedPhotos([]);
      setPreviewUrls([]);
      await fetchDashboardData();

      notifySuccess(`🎉 כל הכבוד! "${taskTitle}" נשלחה להורים ומחכה לאישור שלהם`);
    } catch (err: unknown) {
      let errorText = 'שגיאה בשליחת המשימה להורים';
      if (axios.isAxiosError(err)) {
        errorText = err.response?.data?.error || err.message;
      } else if (err instanceof Error) {
        errorText = err.message;
      }
      notifyError(errorText);
    } finally {
      setActionLoading(false);
    }
  };

  const currentChildProfile = members.find(m => m.id === user.id);
  const currentBalance = currentChildProfile?.balance || 0;
  const currentBalanceSplit = splitBalance(currentBalance);

  const openAvailableTasks = tasks.filter(t => t.status === 'open' && !t.assignedTo);

  // המשימה היחידה שהילד יכול לעבוד עליה כרגע (המגבלה של מקסימום 'pending' אחד נאכפת בשרת)
  const myPendingTask = tasks.find(t => t.assignedTo?.id === user.id && t.status === 'pending');
  // משימות שכבר נשלחו וממתינות לבדיקת הורה — יכול להיות יותר מאחת בו-זמנית
  const myCompletedTasks = tasks.filter(t => t.assignedTo?.id === user.id && t.status === 'completed');
  // משימות שההורה החזיר לתיקון — "כמוסת התיקונים"
  const myRejectedTasks = tasks.filter(t => t.assignedTo?.id === user.id && t.status === 'rejected');

  // המגבלה בפועל על "חטיפת" משימה חדשה: רק 'pending' חוסם, לא 'completed' ולא 'rejected' —
  // כך שהילד חופשי להמשיך לעבוד בזמן שמשימה קודמת ממתינה לאישור או לתיקון.
  const hasBlockingPendingTask = !!myPendingTask;

  const renderSubmitForm = (submitLabel: string) => (
    <form onSubmit={handleSendToParents} className="bg-slate-900/60 p-4 border border-slate-800 rounded-xl flex flex-col gap-4 text-xs animate-fade-in text-right">
      <span className="font-bold text-emerald-400 flex items-center gap-1">
        <span>📸</span> צילום הוכחה לביצוע המשימה
      </span>

      {/* כפתור המצלמה/העלאה */}
      <div className="flex flex-col gap-2">
        {allowPdfUploads ? (
          <label className={`w-full py-3 bg-slate-800 border border-dashed border-slate-600 rounded-xl flex items-center justify-center gap-2 transition-colors text-slate-300 font-bold ${selectedPhotos.length >= maxExecutionPhotos ? 'opacity-40 cursor-not-allowed' : 'hover:bg-slate-700 cursor-pointer'}`}>
            <span>📎</span>
            {selectedPhotos.length >= maxExecutionPhotos
              ? `הגעתם למקסימום ${maxExecutionPhotos} קבצים`
              : selectedPhotos.length > 0
                ? `הוסף/י עוד קובץ (${selectedPhotos.length}/${maxExecutionPhotos})`
                : 'לחץ/י כאן כדי לצרף תמונה או קובץ PDF'}
            <input
              type="file"
              accept="image/*,application/pdf"
              multiple
              onChange={handlePhotoChange}
              className="hidden"
              disabled={actionLoading || selectedPhotos.length >= maxExecutionPhotos}
            />
          </label>
        ) : null}
        {allowPdfUploads && (
          <p className="text-indigo-300/80 text-[11px] leading-relaxed text-center">
            🤖 אפשר לצרף {pdfLimits.maxFiles === 1 ? 'קובץ PDF אחד' : 'קבצי PDF'} של עד {pdfLimits.maxPages ?? MAX_PDF_PAGES} עמודים בסך הכל — ה-AI יקרא כל עמוד.
          </p>
        )}
        {allowPdfUploads ? null : (
          <>
            {/* אין כאן input type="file" בכלל — ה-capture="environment" של HTML נופל בחזרה
                לבורר קבצים רגיל בדפדפני דסקטופ (ואף בחלק מהניידים), ולא באמת אוכף מצלמה.
                המצלמה החיה של CameraCapture היא מנגנון האכיפה בפועל. */}
            <button
              type="button"
              onClick={() => setCameraOpen(true)}
              disabled={actionLoading || selectedPhotos.length >= maxExecutionPhotos}
              className={`w-full py-3 bg-slate-800 border border-dashed border-slate-600 rounded-xl flex items-center justify-center gap-2 transition-colors text-slate-300 font-bold ${selectedPhotos.length >= maxExecutionPhotos ? 'opacity-40 cursor-not-allowed' : 'hover:bg-slate-700 cursor-pointer'}`}
            >
              <span>📷</span>
              {selectedPhotos.length >= maxExecutionPhotos
                ? `הגעתם למקסימום ${maxExecutionPhotos} תמונות`
                : selectedPhotos.length > 0
                  ? `צלם/י עוד תמונה (${selectedPhotos.length}/${maxExecutionPhotos})`
                  : 'לחץ כאן כדי לפתוח מצלמה ולצלם'}
            </button>
            <p className="text-[10px] text-slate-500 text-center">📷 חובה לצלם עכשיו דרך המצלמה — אי אפשר לבחור תמונה קיימת מהמכשיר</p>
          </>
        )}
      </div>

      {cameraOpen && (
        <CameraCapture
          onCapture={handleCameraCapture}
          onClose={() => setCameraOpen(false)}
          remainingSlots={maxExecutionPhotos - selectedPhotos.length}
        />
      )}

      {/* 🖼️ תצוגה מקדימה (Preview) של התמונות/קבצים שנבחרו כולל כפתור מחיקה קטן */}
      {previewUrls.length > 0 && (
        <div className="flex flex-col gap-1.5">
          <span className="text-slate-400 text-[10px]">{allowPdfUploads ? 'הקבצים שנבחרו לשליחה:' : 'התמונות שנבחרו לשליחה:'}</span>
          <div className="flex gap-2 overflow-x-auto py-1">
            {previewUrls.map((previewUrl, idx) =>
              selectedPhotos[idx] ? (
                <LocalMediaThumbnail
                  key={idx}
                  file={selectedPhotos[idx]}
                  previewUrl={previewUrl}
                  onRemove={() => removePhoto(idx)}
                  className="w-16 h-16 flex-shrink-0"
                />
              ) : null,
            )}
          </div>
        </div>
      )}

      <div className="flex flex-col gap-1">
        <label className="text-slate-400 font-medium">הערות להורים (אופציונלי):</label>
        <textarea
          value={proofDescription}
          onChange={(e) => setProofDescription(e.target.value)}
          placeholder="רוצים לספר להורים משהו על המשימה? (לדוגמה: ניקיתי ממש טוב וגם ריססתי מטהר אוויר!)"
          className="w-full h-16 p-2 bg-slate-800 rounded-lg text-white resize-none border border-slate-700 focus:outline-none focus:border-indigo-500"
          disabled={actionLoading}
        />
      </div>

      <div className="flex gap-2 justify-end mt-1 border-t border-slate-800/80 pt-3">
        <button type="button" onClick={closeSubmitForm} className="px-4 py-1.5 bg-slate-800 text-slate-300 rounded-lg font-bold">ביטול</button>
        <button
          type="submit"
          disabled={actionLoading || selectedPhotos.length === 0}
          className="px-5 py-1.5 bg-gradient-to-r from-emerald-500 to-teal-500 font-black text-white rounded-lg shadow-md hover:from-emerald-600 transition-all disabled:opacity-30 disabled:cursor-not-allowed"
        >
          {actionLoading ? 'מעלה משימה...' : submitLabel}
        </button>
      </div>
    </form>
  );

  if (loading) {
    return (
      <div className="min-h-screen bg-slate-900 flex items-center justify-center text-white" dir="rtl">
        <div className="text-xl font-black text-transparent bg-clip-text bg-gradient-to-r from-amber-400 to-orange-400 animate-pulse">טוען את עולם הצ׳אמפס... 🪙</div>
      </div>
    );
  }
    return (
    <div className="min-h-screen bg-slate-900 text-white p-5 text-right font-sans flex flex-col gap-6" dir="rtl">
      <div className="max-w-4xl w-full mx-auto flex flex-col gap-5">
        {/* ראש דף משחקי */}
        <header className="bg-slate-800/50 border border-slate-700/50 p-4 sm:p-5 rounded-2xl flex flex-col gap-3 shadow-xl">
          <div className="w-full">
            <h1 className="text-lg sm:text-xl font-black text-transparent bg-clip-text bg-gradient-to-r from-emerald-400 to-teal-400">שלום הצ'מפיון {user.name}! 💪</h1>
            <p className="text-slate-400 text-xs mt-0.5">מבצעים מטלות ומרוויחים פרסים! 🏆</p>
          </div>
          {/* שורת כלים קומפקטית — פרופיל, עזרה והתנתקות */}
          <div className="flex items-center justify-between gap-2 w-full">
            <button
              type="button"
              onClick={() => setSettingsOpen(true)}
              className="flex items-center gap-2 pl-3 pr-1.5 py-1.5 rounded-full bg-slate-800/80 hover:bg-slate-700 border border-slate-700/60 transition-all"
              title="הגדרות פרופיל"
            >
              <AvatarBadge name={user.name} avatarUrl={user.avatarUrl} size="sm" />
              <span className="text-slate-200 text-xs font-bold">{user.name.split(' ')[0]}</span>
              <span className="text-slate-400 text-xs">⚙️</span>
            </button>
            <div className="flex items-center gap-2">
              <button
                type="button"
                onClick={() => setHelpOpen(true)}
                title="מדריך שימוש"
                className="w-8 h-8 shrink-0 rounded-full bg-slate-800/80 hover:bg-slate-700 border border-slate-700/60 text-slate-300 flex items-center justify-center text-xs font-black transition-all"
              >
                ?
              </button>
              <button onClick={onLogout} className="px-4 py-1.5 bg-rose-500/10 text-rose-400 border border-rose-500/20 rounded-full text-xs font-bold hover:bg-rose-500/20 transition-all">התנתק</button>
            </div>
          </div>
        </header>

        {helpOpen && <LandingPage mode="modal" onClose={() => setHelpOpen(false)} />}

        {settingsOpen && (
          <ProfileSettingsPanel
            user={user}
            familyCode={familyInfo?.familyCode ?? null}
            onClose={() => setSettingsOpen(false)}
            onAvatarChange={(avatarUrl) => onUserUpdate?.({ avatarUrl })}
            onAccountDeleted={onLogout}
          />
        )}

        {/* 🪙 כרטיס קופת זהב נוצצת */}
        <div className="bg-gradient-to-r from-amber-500/20 to-orange-500/20 border border-amber-500/30 p-5 rounded-2xl shadow-xl flex items-center gap-4 relative overflow-hidden">
          <div className="text-3xl animate-bounce">🪙</div>
          <div>
            <span className="text-slate-400 text-xs font-bold block">הארנק שלי 💰</span>
            <span className="text-2xl font-black text-amber-400 drop-shadow-md">{currentBalanceSplit.displayBalance}</span>
            {currentBalanceSplit.debt > 0 && (
              <p className="text-rose-400 text-[10px] font-bold mt-0.5">
                חוב: {currentBalanceSplit.debt} מטבעות — ינוכה אוטומטית כשתצברו מספיק 💪
              </p>
            )}
          </div>
        </div>

        {/* בורר טאבים אפליקטיבי — גריד רחב-מלא, בלי גלילה אופקית */}
        <nav className="grid grid-cols-4 gap-1.5 bg-slate-800/40 p-1.5 rounded-2xl ring-1 ring-slate-700/40 text-[11px] font-bold">
          <button
            onClick={() => { setActiveMainTab('tasks-hub'); setSelectedSibling(null); }}
            className={`flex flex-col items-center justify-center gap-0.5 py-2 rounded-xl transition-all ${activeMainTab === 'tasks-hub' ? 'bg-indigo-500 text-white' : 'text-slate-400'}`}
          >
            <span className="text-base leading-none">🎯</span>
            <span>מטלות</span>
          </button>
          <button
            onClick={() => setActiveMainTab('rewards-store')}
            className={`flex flex-col items-center justify-center gap-0.5 py-2 rounded-xl transition-all ${activeMainTab === 'rewards-store' ? 'bg-indigo-500 text-white' : 'text-slate-400'}`}
          >
            <span className="text-base leading-none">🎁</span>
            <span>פרסים</span>
          </button>
          <button
            onClick={() => setActiveMainTab('family-leaderboard')}
            className={`flex flex-col items-center justify-center gap-0.5 py-2 rounded-xl transition-all ${activeMainTab === 'family-leaderboard' ? 'bg-indigo-500 text-white' : 'text-slate-400'}`}
          >
            <span className="text-base leading-none">👥</span>
            <span>משפחה</span>
          </button>
          <button
            onClick={() => setActiveMainTab('wallet')}
            className={`flex flex-col items-center justify-center gap-0.5 py-2 rounded-xl transition-all ${activeMainTab === 'wallet' ? 'bg-indigo-500 text-white' : 'text-slate-400'}`}
          >
            <span className="text-base leading-none">💸</span>
            <span>ארנק</span>
          </button>
        </nav>

        {/* === טאב 1: לוח משימות פתוחות + המשימה הפעילה שלי === */}
        {activeMainTab === 'tasks-hub' && (
          <div className="flex flex-col gap-6 animate-fade-in">
            <section className="flex flex-col gap-3">
              <h2 className="text-base font-bold text-slate-300">🎯 מטלות פנויות לחטיפה! 🔥</h2>
              {openAvailableTasks.length === 0 ? (
                <div className="text-center py-6 bg-slate-800/10 border border-slate-800 rounded-xl text-slate-500 text-xs">הלוח ריק! מחכים למטלות מאבא ואמא. 📭</div>
              ) : (
                <div className="grid grid-cols-1 md:grid-cols-2 gap-3">
                  {openAvailableTasks.map(task => (
                    <div key={task.id} className="p-4 rounded-xl bg-slate-800/30 border border-slate-700/40 flex flex-col justify-between gap-3">
                      <div>
                        <div className="flex items-center gap-1.5 flex-wrap">
                          <h3 className="font-bold text-white text-sm">{task.title}</h3>
                          {task.dueAt && (
                            <span className="px-2 py-0.5 rounded-full text-[9px] font-bold whitespace-nowrap bg-amber-500/10 text-amber-300 border border-amber-500/20">
                              ⏰ {formatTimeLeft(task.dueAt)}
                            </span>
                          )}
                        </div>
                        {task.description && <p className="text-slate-400 text-xs leading-relaxed mt-1">{task.description}</p>}
                      </div>
                      <div className="flex justify-between items-center border-t border-slate-800 pt-2.5">
                        <div className="flex gap-3 text-[11px] font-bold">
                          <span className="text-emerald-400">💰 בסיס: {Number(task.basePrice)} ₪</span>
                          <span className="text-purple-400">✨ בונוס: {Number(task.maxBonusPrice)} ₪</span>
                        </div>
                        <button onClick={() => handleAcceptTask(task.id)} disabled={actionLoading || hasBlockingPendingTask} className="px-3 py-1 bg-gradient-to-r from-indigo-500 to-violet-500 hover:from-indigo-600 rounded-lg text-xs font-black transition-all disabled:opacity-30">חטוף! ⚡</button>
                      </div>
                    </div>
                  ))}
                </div>
              )}
            </section>

            {/* ⏳ המשימה שלי */}
            <section className="flex flex-col gap-3 mt-2">
              <h2 className="text-base font-bold text-slate-300">המשימה שלי ⏳</h2>
              {!myPendingTask ? (
                <div className="text-center py-6 bg-slate-800/10 border border-slate-800 rounded-xl text-slate-500 text-xs">אינך מבצע שום משימה כרגע. חטוף משימה מהלוח שלמעלה כדי להתחיל להרוויח! 💰</div>
              ) : (
                <div className="p-5 rounded-2xl bg-indigo-950/20 border border-indigo-500/30 shadow-xl flex flex-col gap-4">
                  <div className="flex justify-between items-start border-b border-indigo-500/10 pb-3">
                    <div>
                      <span className="text-[10px] text-indigo-400 font-bold tracking-wider uppercase">בביצוע</span>
                      <h3 className="font-black text-white text-base mt-0.5">{myPendingTask.title}</h3>
                      {myPendingTask.description && <p className="text-slate-400 text-xs leading-relaxed mt-1">{myPendingTask.description}</p>}
                    </div>
                    <div className="flex flex-col items-end gap-1 shrink-0">
                      <span className="px-2 py-0.5 rounded-full text-[10px] font-bold bg-indigo-500/20 text-indigo-400 whitespace-nowrap">
                        🏃 בתהליך ביצוע
                      </span>
                      {myPendingTask.dueAt && (
                        <span className="px-2 py-0.5 rounded-full text-[9px] font-bold whitespace-nowrap bg-amber-500/10 text-amber-300 border border-amber-500/20">
                          ⏰ {formatTimeLeft(myPendingTask.dueAt)}
                        </span>
                      )}
                    </div>
                  </div>

                  {myPendingTask.referencePhotoUrls.length > 0 && (
                    <div className="flex flex-col gap-1.5">
                      <span className="text-slate-400 text-[10px] font-bold">📎הקבצים שהועלו על ידי ההורה:</span>
                      <div className="flex gap-2 overflow-x-auto py-1">
                        {myPendingTask.referencePhotoUrls.map((url, idx) => (
                          <MediaThumbnail
                            key={idx}
                            url={url}
                            alt="תמונת ייחוס למשימה"
                            className="w-28 h-28 rounded-lg border border-indigo-500/40 shadow-md"
                            allowDownload={familyTier === 'premium'}
                          />
                        ))}
                      </div>
                    </div>
                  )}

                  {submittingTaskId !== myPendingTask.id ? (
                    <div className="flex flex-col sm:flex-row justify-between items-center gap-3">
                      <div className="flex gap-4 text-xs font-bold text-slate-300">
                        <span className="text-emerald-400">💰 שכר בסיס: {Number(myPendingTask.basePrice)} ₪</span>
                        <span className="text-purple-400">✨ בונוס גג: {Number(myPendingTask.maxBonusPrice)} ₪</span>
                      </div>
                      <button type="button" onClick={() => setSubmittingTaskId(myPendingTask.id)} className="w-full sm:w-auto px-6 py-2 bg-gradient-to-r from-emerald-500 to-teal-500 font-black text-xs rounded-full shadow-lg hover:from-emerald-600 transition-all">סיימתי! הפעל מצלמה 📸</button>
                    </div>
                  ) : (
                    renderSubmitForm('שלח להורים! 🚀')
                  )}
                </div>
              )}
            </section>

            {/* 📩 משימות שממתינות לאישור ההורים — יכולות להיות כמה בו-זמנית */}
            {myCompletedTasks.length > 0 && (
              <section className="flex flex-col gap-3">
                <h2 className="text-base font-bold text-slate-300">📩 ממתין לאישור ההורים ({myCompletedTasks.length})</h2>
                <div className="flex flex-col gap-3">
                  {myCompletedTasks.map((task) => (
                    <div key={task.id} className="relative overflow-hidden bg-gradient-to-br from-emerald-500/15 via-teal-500/10 to-emerald-500/5 border border-emerald-500/30 rounded-2xl p-5 flex flex-col gap-4 shadow-lg shadow-emerald-500/10">
                      <div className="flex items-start gap-3">
                        <span className="text-3xl animate-bounce">🎉</span>
                        <div className="flex flex-col">
                          <span className="text-emerald-300 font-black text-sm">{task.title}</span>
                          <span className="text-slate-400 text-[11px] mt-1 leading-relaxed">
                            ההוכחה שצילמת נשמרה והועברה לאישור. ברגע שההורים יאשרו — הכסף ייכנס ישר לקופה שלך 🪙
                          </span>
                        </div>
                      </div>

                      <div className="grid grid-cols-3 gap-2 border-t border-emerald-500/10 pt-3 text-center">
                        <div className="flex flex-col gap-0.5">
                          <span className="text-[9px] text-slate-500 font-bold">תמונות שנשלחו</span>
                          <span className="text-sm font-black text-white">{task.submission?.photoUrls?.length || 0} 📸</span>
                        </div>
                        <div className="flex flex-col gap-0.5">
                          <span className="text-[9px] text-slate-500 font-bold">שכר בסיס מובטח</span>
                          <span className="text-sm font-black text-emerald-400">{Number(task.basePrice)} ₪</span>
                        </div>
                        <div className="flex flex-col gap-0.5">
                          <span className="text-[9px] text-slate-500 font-bold">בונוס אפשרי</span>
                          <span className="text-sm font-black text-purple-400">עד {Number(task.maxBonusPrice)} ₪</span>
                        </div>
                      </div>

                      {task.submission?.photoUrls && task.submission.photoUrls.length > 0 && (
                        <div className="flex flex-col gap-1">
                          <span className="text-[10px] text-slate-500 font-bold">📸 מה ששלחת:</span>
                          <div className="flex gap-2 overflow-x-auto py-1">
                            {task.submission.photoUrls.map((url, idx) => (
                              <MediaThumbnail
                                key={idx}
                                url={url}
                                alt="ההוכחה ששלחת"
                                className="w-16 h-16 rounded-lg border border-emerald-500/30"
                                allowDownload={familyTier === 'premium'}
                              />
                            ))}
                          </div>
                        </div>
                      )}

                      <div className="flex items-center gap-2 bg-slate-900/40 rounded-xl px-3 py-2">
                        <span className="text-base animate-pulse">⏳</span>
                        <span className="text-[11px] text-slate-300 font-medium">
                          ממתין לאישור של {task.createdBy?.name || 'ההורים'} — נעדכן אותך ברגע שיאשרו
                        </span>
                      </div>
                    </div>
                  ))}
                </div>
              </section>
            )}

            {/* 🔧 כמוסת "משימות לתיקון" — משימות שההורה החזיר עם הערה */}
            {myRejectedTasks.length > 0 && (
              <section className="flex flex-col gap-3">
                <h2 className="text-base font-bold text-slate-300">🔧 משימות לתיקון ({myRejectedTasks.length})</h2>
                <div className="flex flex-col gap-3">
                  {myRejectedTasks.map((task) => (
                    <div key={task.id} className="p-5 rounded-2xl bg-rose-950/20 border border-rose-500/30 shadow-xl flex flex-col gap-4">
                      <div className="flex justify-between items-start border-b border-rose-500/10 pb-3">
                        <div>
                          <span className="text-[10px] text-rose-400 font-bold tracking-wider uppercase">חזר לתיקון{task.rejectionCount > 1 ? ` (ניסיון ${task.rejectionCount + 1})` : ''}</span>
                          <h3 className="font-black text-white text-base mt-0.5">{task.title}</h3>
                        </div>
                        <span className="px-2 py-0.5 rounded-full text-[10px] font-bold bg-rose-500/20 text-rose-400">
                          🔧 נדרש תיקון
                        </span>
                      </div>

                      {task.rejectionNote && (
                        <div className="bg-slate-900/50 border border-rose-500/10 rounded-xl p-3 flex flex-col gap-1">
                          <span className="text-[10px] text-rose-300 font-bold">💬 מה {task.createdBy?.name || 'ההורים'} ביקשו לתקן:</span>
                          <p className="text-slate-300 text-xs leading-relaxed">{task.rejectionNote}</p>
                        </div>
                      )}

                      {task.referencePhotoUrls.length > 0 && (
                        <div className="flex flex-col gap-1.5">
                          <span className="text-slate-400 text-[10px] font-bold">📎 דף העבודה / התקן להשוואה:</span>
                          <div className="flex gap-2 overflow-x-auto py-1">
                            {task.referencePhotoUrls.map((url, idx) => (
                              <MediaThumbnail
                                key={idx}
                                url={url}
                                alt="תמונת ייחוס למשימה"
                                className="w-28 h-28 rounded-lg border border-rose-500/40 shadow-md"
                                allowDownload={familyTier === 'premium'}
                              />
                            ))}
                          </div>
                        </div>
                      )}

                      {submittingTaskId !== task.id ? (
                        <div className="flex flex-col sm:flex-row justify-between items-center gap-3">
                          <div className="flex gap-4 text-xs font-bold text-slate-300">
                            <span className="text-emerald-400">💰 שכר בסיס: {Number(task.basePrice)} ₪</span>
                            <span className="text-purple-400">✨ בונוס גג: {Number(task.maxBonusPrice)} ₪</span>
                          </div>
                          <button type="button" onClick={() => setSubmittingTaskId(task.id)} className="w-full sm:w-auto px-6 py-2 bg-gradient-to-r from-rose-500 to-orange-500 font-black text-xs rounded-full shadow-lg hover:from-rose-600 transition-all">תקן ושלח שוב 📸</button>
                        </div>
                      ) : (
                        renderSubmitForm('שלח תיקון להורים! 🚀')
                      )}
                    </div>
                  ))}
                </div>
              </section>
            )}
          </div>
        )}

        {/* === טאב 2: חנות הפרסים — פרסים אישיים ויעד משפחתי משותף === */}
        {activeMainTab === 'rewards-store' && (
          <ChildRewardsStore user={user} balance={currentChildProfile?.balance ?? 0} />
        )}

        {/* === טאב 3: רשימת בני משפחה וצפייה בפרופיל של אחים ואחיות === */}
        {activeMainTab === 'family-leaderboard' && (
          <div className="grid grid-cols-1 md:grid-cols-3 gap-5 items-start">
            <section className="md:col-span-1 flex flex-col gap-2">
              <h2 className="text-base font-bold text-slate-300">👥 בני המשפחה שלי</h2>
              <div className="flex flex-col gap-2">
                {members.map(member => (
                  <div
                    key={member.id}
                    onClick={() => member.role === 'child' && setSelectedSibling(member)}
                    className={`p-3 rounded-xl border text-right transition-all shadow-md ${member.role === 'child' ? 'cursor-pointer hover:border-indigo-500/60' : ''} ${selectedSibling?.id === member.id ? 'bg-indigo-950/20 border-indigo-500 ring-2 ring-indigo-500/20' : 'bg-slate-800/40 border-slate-700/50'}`}
                  >
                    <div className="flex justify-between items-center">
                      <span className="font-bold text-white text-xs">{member.name} {member.id === user.id ? '(אני)' : ''}</span>
                      <span className={`text-[9px] font-bold px-2 py-0.5 rounded-full ${member.role === 'parent' ? 'bg-purple-500/10 text-purple-400' : 'bg-emerald-500/10 text-emerald-400'}`}>{member.role === 'parent' ? 'הורה' : 'צ׳אמפ'}</span>
                    </div>
                    {member.role === 'child' && (
                      <p className="text-[10px] text-slate-400 mt-1 font-medium">
                        🏆 ביצע {member.lifetimeTasksCount || 0} משימות • 💰 יתרת מטבעות: {splitBalance(member.balance || 0).displayBalance}
                        {splitBalance(member.balance || 0).debt > 0 && (
                          <span className="text-rose-400"> (חוב: {splitBalance(member.balance || 0).debt})</span>
                        )}
                      </p>
                    )}
                  </div>
                ))}
              </div>
            </section>

            {/* 🔥 לוח צפייה מתקדם במשימות של האחים עם הכיתובים הדינמיים שלך! */}
            <section className="md:col-span-2 flex flex-col gap-3">
              <h2 className="text-base font-bold text-slate-300">📋 לוח המשימות של האחים</h2>
              {!selectedSibling ? (                 <div className="text-center py-10 bg-slate-800/10 border border-slate-800 rounded-2xl text-slate-500 text-xs">
                  לחצו על אחד מהאחים ברשימה מימין כדי לראות את ההיסטוריה והמשימות הפעילות שלו! 👦👧
                </div>
              ) : (
                <div className="bg-slate-800/30 border border-slate-700/50 p-4 rounded-2xl shadow-xl flex flex-col gap-3">
                  <header className="border-b border-slate-800 pb-2 flex justify-between items-center">
                    <h3 className="font-black text-indigo-400 text-sm">פרופיל המשימות של {selectedSibling.name}</h3>
                    <button type="button" onClick={() => setSelectedSibling(null)} className="text-[10px] text-slate-500 hover:text-slate-300">סגור X</button>
                  </header>

                  {tasks.filter(t => t.assignedTo?.id === selectedSibling.id).length === 0 ? (
                    <div className="text-center py-6 text-slate-600 text-xs">לאח/אחות זו אין עדיין היסטוריית משימות רשומה.</div>
                  ) : (
                    <div className="flex flex-col gap-2 max-h-72 overflow-y-auto pr-1">
                      {tasks
                        .filter(t => t.assignedTo?.id === selectedSibling.id)
                        .map(task => (
                          <div key={task.id} className="p-3 bg-slate-900/60 border border-slate-800/80 rounded-xl flex flex-col gap-1.5 text-xs">
                            <div className="flex justify-between items-start gap-2">
                              <span className="font-bold text-white leading-tight">{task.title}</span>
                              <span className={`px-2 py-0.5 rounded-full text-[9px] font-bold whitespace-nowrap ${
                                task.status === 'approved' ? 'bg-emerald-500/10 text-emerald-400 border border-emerald-500/20' :
                                task.status === 'completed' ? 'bg-amber-500/10 text-amber-400 border border-amber-500/20' :
                                task.status === 'rejected' ? 'bg-rose-500/10 text-rose-400 border border-rose-500/20' :
                                'bg-indigo-500/10 text-indigo-400 border border-indigo-500/20'
                              }`}>
                                {task.status === 'approved' ? `✅ אושר ע"י ${task.createdBy?.name || 'הורה'} לאחר ביצועו של ${selectedSibling.name}` :
                                 task.status === 'completed' ? `📩 הושלם ע"י ${selectedSibling.name}` :
                                 task.status === 'rejected' ? `🔧 חזר לתיקון` : '⏳ בתהליך עבודה'}
                              </span>
                            </div>
                            <div className="flex gap-4 text-[10px] text-slate-400 font-semibold border-t border-slate-800/60 pt-1.5">
                              <span>💰 בסיס: {Number(task.basePrice)} ₪</span>
                              {task.status === 'approved' ? (
                                <span className="text-amber-400">🎁 בונוס שניתן: {Number(task.awardedBonus || 0).toFixed(2)} ₪</span>
                              ) : (
                                <span>✨ בונוס גג: {Number(task.maxBonusPrice)} ₪</span>
                              )}
                            </div>
                          </div>
                        ))}
                    </div>
                  )}
                </div>
              )}
            </section>
          </div>
        )}

        {/* === טאב 4: ארנק — העברת מטבעות לאחים, זמין לכל המשפחות === */}
        {activeMainTab === 'wallet' && (
          <WalletTransferPanel
            currentUserId={user.id}
            children={members
              .filter((m) => m.role === 'child')
              .map((m) => ({ id: m.id, name: m.name, balance: m.balance }))}
            onTransferComplete={(patch) => {
              setMembers((prev) =>
                prev.map((m) => {
                  const update = patch.find((p) => p.childId === m.id);
                  return update ? { ...m, balance: update.newBalance } : m;
                }),
              );
            }}
          />
        )}

      </div>
    </div>
  );
}
