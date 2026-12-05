import React, { Suspense, lazy, useState, useEffect, useRef } from 'react';
import type { ChangeEvent, SyntheticEvent } from 'react';
import axios from 'axios';
import { Link } from 'react-router-dom';
import api from '../services/api';
import type { SafeUser } from '../App';
import ParentTasksList, { type Task } from '../components/ParentTasksList';
import ParentRewardsPanel from '../components/ParentRewardsPanel';
import RecurringTasksPanel from '../components/RecurringTasksPanel';
import { useNotify } from '../hooks/useNotify';
import { compressImageForUpload } from '../utils/compressImage';
import { splitAndUploadPdfs } from '../utils/directUpload';
import CameraCapture from '../components/CameraCapture';
import { checkPdfPageLimits, MAX_PDF_PAGES } from '../utils/pdfPageCount';
import { usePolling, FALLBACK_POLL_INTERVAL_MS } from '../hooks/usePolling';
import { useFamilyRealtime } from '../hooks/useFamilyRealtime';
import { useConfirmDialog } from '../hooks/useConfirmDialog';
import type { FamilyInfo } from '../types/family';
import { uploadLimitsFor } from '../types/family';
import LockedFeature from '../components/LockedFeature';
import {
  isUpgradeFeature,
  onOpenUpgrade,
  openUpgrade,
  TRIAL_BANNER_DAYS_LEFT,
  trialDaysLeft,
  trialDaysLeftLabel,
  type UpgradeFeature,
} from '../utils/upgrade';
import type { TaskFrequency } from '../types/task';
import { splitBalance } from '../utils/balance';
import LocalMediaThumbnail from '../components/LocalMediaThumbnail';
import ParentCoinAdjustPanel from '../components/ParentCoinAdjustPanel';
import AvatarBadge from '../components/AvatarBadge';
import ProfileSettingsPanel from '../components/ProfileSettingsPanel';
import LandingPage from './LandingPage';
import RouteLoadingFallback from '../components/RouteLoadingFallback';

// Lazy on purpose: this pulls in @paddle/paddle-js, and only ever mounts
// once a parent already inside the (already-loaded) dashboard clicks
// "upgrade" — never on initial load, never for a crawler.
const SubscriptionPage = lazy(() => import('./SubscriptionPage'));
import { registerForPushNotifications } from '../services/oneSignal';

interface DashboardProps {
  user: SafeUser; // נשתמש בו כעת בתוך הכותרת כדי לפתור את שגיאת ה-ESLint!
  onLogout: () => void;
  /** מעדכן את פרטי המשתמש המחוברים ברמת האפליקציה (App.tsx) — למשל אחרי בחירת אווטאר חדש. */
  onUserUpdate?: (patch: Partial<SafeUser>) => void;
}

export interface FamilyMember {
  id: string;
  name: string;
  role: 'parent' | 'child';
  email?: string;
  familyName: string;
  totalTasksUploaded?: number;
  lifetimeTasksCount?: number;
  /** Spendable ChoreCoins right now — the only money ledger; incremented/decremented directly by earn/spend actions. */
  balance?: number;
}

type MainTab = 'family' | 'tasks' | 'rewards' | 'wallet';

export default function ParentDashboard({ user, onLogout, onUserUpdate }: DashboardProps): React.ReactNode {
  const [members, setMembers] = useState<FamilyMember[]>([]);
  const { requestConfirm, confirmDialog } = useConfirmDialog();
  const [loading, setLoading] = useState(true);
  // קישור מהתראה (למשל "הגיע הזמן להזמין"): ‎/parent-dashboard?tab=rewards&reward=<id>
  // או מהתראת סוף הניסיון: ‎/parent-dashboard?upgrade=trial_ending
  const [deepLink] = useState(() => {
    const params = new URLSearchParams(window.location.search);
    return { tab: params.get('tab'), rewardId: params.get('reward'), upgrade: params.get('upgrade') };
  });
  const [mainTab, setMainTab] = useState<MainTab>(deepLink.tab === 'rewards' ? 'rewards' : 'family');
  useEffect(() => {
    // מנקים את הפרמטרים מהכתובת, כדי שרענון הדף לא יקפוץ שוב לאותו תגמול
    if (deepLink.tab || deepLink.rewardId || deepLink.upgrade) {
      window.history.replaceState(window.history.state, '', window.location.pathname);
    }
  }, [deepLink]);
  // פאנל הגדרות פרופיל (אווטאר, סיסמה, קוד משפחה) ומסך שדרוג מסלול — נפתחים מכותרת הדף
  const [settingsOpen, setSettingsOpen] = useState(false);
  const [subscriptionOpen, setSubscriptionOpen] = useState(() => isUpgradeFeature(deepLink.upgrade));
  const [helpOpen, setHelpOpen] = useState(false);
  // קישור "ניהול" — מוצג רק אם השרת אישר שהמשתמש מנהל (לכל השאר מחזיר 404)
  const [isAdmin, setIsAdmin] = useState(false);
  useEffect(() => {
    let cancelled = false;
    api.get('/api/admin/me').then(() => !cancelled && setIsAdmin(true)).catch(() => {});
    return () => {
      cancelled = true;
    };
  }, []);
  const [form, setForm] = useState({ name: '', password: '' });
  const [inviteLink, setInviteLink] = useState<string | null>(null);
  const [formLoading, setFormLoading] = useState(false);
  const { notifySuccess, notifyError } = useNotify();
  const [taskForm, setTaskForm] = useState({
    title: '', description: '', basePrice: '', maxBonusPrice: '', assignedToId: '', useAiReview: true,
    isRecurring: false, frequency: 'daily' as TaskFrequency,
    hasDeadline: false, deadlineHours: '', deadlineMinutes: '', latePenaltyAmount: '', isHomework: false,
  });
  const [taskLoading, setTaskLoading] = useState(false);
  // מסלול המנוי ומכסת בדיקות ה-AI — נטענים מ-/api/family/me ומשפיעים על טופס פרסום המשימה למטה
  const [familyInfo, setFamilyInfo] = useState<FamilyInfo | null>(null);
  const familyTier = familyInfo?.tier ?? 'free';
  const { maxReference: maxReferencePhotos, pdf: allowReferencePdf, pdfLimits } = uploadLimitsFor(familyInfo);
  // מה מותר במסלול הנוכחי — בלי מידע מהשרת (טעינה ראשונה) הכל פתוח, והשרת אוכף בכל מקרה
  const recurringLocked = familyInfo?.entitlements?.recurringTasks === false;
  const deadlinesLocked = familyInfo?.entitlements?.deadlines === false;
  // מסך השדרוג המשותף: נפתח מכל פקד נעול, מתשובת 403 של השרת, מההגדרות או מבאנר הניסיון
  const [upgradeFeature, setUpgradeFeature] = useState<UpgradeFeature>(() =>
    isUpgradeFeature(deepLink.upgrade) ? deepLink.upgrade : 'general',
  );
  useEffect(() => onOpenUpgrade((feature) => {
    setUpgradeFeature(feature);
    setSubscriptionOpen(true);
  }), []);
  // באנר סוף הניסיון: מיום 10 מתוך 14 (נשארו 5 ימים כולל היום), אפשר להסתיר עד מחר
  const daysLeftInTrial = familyInfo?.plan === 'trial' ? trialDaysLeft(familyInfo.trialEndsAt) : null;
  const trialBannerKey = `trialBannerHidden:${new Date().toDateString()}`;
  const [trialBannerHidden, setTrialBannerHidden] = useState(() => localStorage.getItem(trialBannerKey) === '1');
  const showTrialBanner = daysLeftInTrial !== null && daysLeftInTrial <= TRIAL_BANNER_DAYS_LEFT && !trialBannerHidden;
  // תמונות/קבצי ייחוס אופציונליים (דף עבודה ריק למבחן, או תקן ניקיון לדוגמה)
  // שההורה מצרף בעת יצירת המשימה — כמות מותרת תלוית-מסלול (ראו uploadLimitsFor)
  const [referencePhotos, setReferencePhotos] = useState<File[]>([]);
  const [referenceCameraOpen, setReferenceCameraOpen] = useState(false);
  const [referencePhotoPreviews, setReferencePhotoPreviews] = useState<string[]>([]);
  // מנקה את כל ה-blob URLs האחרונים גם אם הרכיב יורד מהמסך באמצע מילוי הטופס
  const referencePhotoPreviewsRef = useRef<string[]>([]);
  useEffect(() => {
    referencePhotoPreviewsRef.current = referencePhotoPreviews;
  }, [referencePhotoPreviews]);
  useEffect(() => {
    return () => {
      referencePhotoPreviewsRef.current.forEach((url) => URL.revokeObjectURL(url));
    };
  }, []);
  const [tasks, setTasks] = useState<Task[]>([]);
  const [showPassword, setShowPassword] = useState(false);
  // תופס את שם הילד/ה שנוצר/ה ברגע היצירה, כדי שכפתור השיתוף לא יקרא בטעות
  // מה-form החי (שכבר התאפס לאחר ההצלחה, ועלול היה גם להשתנות בין ההוספה לשיתוף)
  const [lastCreatedMember, setLastCreatedMember] = useState<{ name: string } | null>(null);
  // מוצג בכותרת הדשבורד — נטען מחדש מהשרת (לא רק מ-user בזיכרון) כדי לעבוד נכון
  // גם אחרי רענון עמוד או עבור הורה נוסף שהצטרף בלי לעבור דרך יצירת המשפחה
  const [familyCode, setFamilyCode] = useState<string | null>(user.familyCode ?? null);
  // מצב טעינה עבור יצירת קוד הזמנת הורה נוסף (מתחדש בכל לחיצה — חד-פעמי)
  const [coParentInviteLoading, setCoParentInviteLoading] = useState(false);


  // שליפת חברי המשפחה מהשרת
  const refreshMembers = async () => {
    try {
      const response = await api.get('/api/tasks/family-members');
      setMembers(response.data.members || []);
    } catch (err: unknown) {
      if (axios.isAxiosError(err)) {
        console.error(err.response?.data?.error || err.message);
      }
    } finally {
      setLoading(false);
    }
  };

  // שליפת פרטי המשפחה — קוד ההתחברות, מסלול המנוי ומכסת בדיקות ה-AI החינמיות (חד-פעמית)
  const refreshFamilyInfo = async () => {
    try {
      const familyRes = await api.get('/api/family/me');
      setFamilyCode(familyRes.data.family?.familyCode ?? null);
      setFamilyInfo(familyRes.data.family ?? null);
    } catch (err: unknown) {
      if (axios.isAxiosError(err)) {
        console.error(err.response?.data?.error || err.message);
      }
    }
  };

  useEffect(() => {
    const loadInitialData = async () => {
      await refreshMembers();
      await refreshFamilyInfo();
    };
    loadInitialData();
  }, []);

  // רישום המכשיר להתראות Push (OneSignal) — מתייג עם userId/familyId/role
  // ומבקש הרשאת התראות. אין-אופ שקט אם VITE_ONESIGNAL_APP_ID לא מוגדר.
  useEffect(() => {
    if (!user.familyId) return;
    registerForPushNotifications({ id: user.id, role: user.role, familyId: user.familyId });
  }, [user.id, user.familyId, user.role]);

  // מתעדכן ברקע כדי שמכסת בדיקות ה-AI תישאר נכונה גם אחרי שהילד שולח משימות —
  // ה-Broadcast מהשרת הוא המסלול הראשי, ה-polling רק רשת ביטחון איטית
  usePolling(refreshFamilyInfo, FALLBACK_POLL_INTERVAL_MS);

  // מרעננים ברקע כדי שהוספת/מחיקת בן משפחה מבוצעת בסשן אחר תופיע כאן בלי
  // רענון ידני — שוב, ה-polling כאן הוא רק רשת ביטחון איטית
  usePolling(refreshMembers, FALLBACK_POLL_INTERVAL_MS);

  // רענון בזמן אמת לכל דבר שמשפיע על הדשבורד הזה (מכסת AI, חברי משפחה)
  useFamilyRealtime(user.familyId, () => {
    refreshFamilyInfo();
    refreshMembers();
  });

  const handleInputChange = (e: ChangeEvent<HTMLInputElement | HTMLSelectElement>) => {
    const { name, value } = e.target;
    setForm(prev => ({ ...prev, [name]: value }));
  };

  // טופס המשימה כולל גם textarea לתיאור, ולכן הטיפוס רחב יותר מ-handleInputChange
  const handleTaskInputChange = (e: ChangeEvent<HTMLInputElement | HTMLTextAreaElement | HTMLSelectElement>) => {
    const { name, value } = e.target;
    setTaskForm(prev => ({ ...prev, [name]: value }));
  };

  const toggleUseAiReview = () => {
    setTaskForm(prev => ({ ...prev, useAiReview: !prev.useAiReview }));
  };

  const toggleIsRecurring = () => {
    setTaskForm(prev => ({ ...prev, isRecurring: !prev.isRecurring }));
  };

  const handleFrequencyChange = (e: ChangeEvent<HTMLSelectElement>) => {
    setTaskForm(prev => ({ ...prev, frequency: e.target.value as TaskFrequency }));
  };

  const toggleHasDeadline = () => {
    setTaskForm(prev => ({ ...prev, hasDeadline: !prev.hasDeadline }));
  };

  // הוספת ילד/ה חדש/ה למשפחה (הורים נוספים מצטרפים רק דרך הזמנת Google — ראו למטה)
  async function handleAddMember(e: SyntheticEvent) {
    e.preventDefault();
    if (!form.name.trim() || !form.password) return;

    setFormLoading(true);
    setInviteLink(null);
    try {
      const response = await api.post('/api/family/add-child', {
        name: form.name.trim(),
        password: form.password,
      });

      if (response.data.uniqueLink) {
        setInviteLink(response.data.uniqueLink);
      }
      // נשמר כאן, לפני איפוס הטופס, כדי שכפתור השיתוף תמיד ידבר על החבר שבאמת נוצר
      setLastCreatedMember({ name: form.name.trim() });
      notifySuccess(`${form.name.trim()} נוסף/ה בהצלחה למערכת`);
      setForm({ name: '', password: '' });
      await refreshMembers();
    } catch (err: unknown) {
      let errorMessage = 'שגיאה בהוספת ילד/ה';
      if (axios.isAxiosError(err)) {
        errorMessage = err.response?.data?.error || err.message;
      }
      notifyError(errorMessage);
    } finally {
      setFormLoading(false);
    }
  }

    // פונקציית מחיקת בן משפחה עם עדכון ויזואלי מהיר (Optimistic UI Update)
  const handleDeleteMember = (memberId: string, memberName: string) => {
    // הגנה בפרונט: מניעת מחיקה עצמית
    if (memberId === user.id) {
      notifyError('אינך יכול למחוק את עצמך מהמערכת!');
      return;
    }

    requestConfirm(`האם אתם בטוחים שברצונכם להסיר את ${memberName} מהקבוצה המשפחתית?`, () => confirmDeleteMember(memberId));
  };

  const confirmDeleteMember = async (memberId: string) => {
    try {
      await api.delete(`/api/family/member/${memberId}`);

      // עדכון מקומי מהיר: מוחקים את המשתמש מה-State והכרטיס מתאדה מהמסך בשבריר שנייה
      setMembers(prev => prev.filter(m => m.id !== memberId));
    } catch (err: unknown) {
      let errorMessage = 'שגיאה בהסרת בן המשפחה';
      if (axios.isAxiosError(err)) {
        errorMessage = err.response?.data?.error || err.message;
      }
      notifyError(errorMessage);
    }
  };


  // בחירת תמונות/קבצי ייחוס אופציונליים (דף עבודה/מבחן ריק, או תקן ניקיון לדוגמה)
  // — הכמות המותרת תלוית-מסלול (ראו maxReferencePhotos למטה)
  const handleReferencePhotoChange = async (e: ChangeEvent<HTMLInputElement>) => {
    if (!e.target.files) return;
    const remainingSlots = maxReferencePhotos - referencePhotos.length;
    const picked = Array.from(e.target.files).slice(0, Math.max(0, remainingSlots));
    e.target.value = '';

    if (picked.length === 0) {
      notifyError(`אפשר לצרף עד ${maxReferencePhotos} ${allowReferencePdf ? 'קבצים' : 'תמונות'} ייחוס למשימה`);
      return;
    }

    const { accepted, errors } = await checkPdfPageLimits(picked, referencePhotos, pdfLimits);
    if (errors.length > 0) {
      notifyError(errors.join('\n'));
    }
    if (accepted.length === 0) return;

    setReferencePhotos((prev) => [...prev, ...accepted]);
    setReferencePhotoPreviews((prev) => [...prev, ...accepted.map((file) => URL.createObjectURL(file))]);
  };

  // תמונת ייחוס שצולמה עכשיו במצלמה החיה — נכנסת לאותה רשימה כמו קובץ שנבחר מהמכשיר
  const handleReferenceCameraCapture = (file: File) => {
    setReferencePhotos((prev) => [...prev, file]);
    setReferencePhotoPreviews((prev) => [...prev, URL.createObjectURL(file)]);
  };

  const removeReferencePhoto = (indexToRemove: number) => {
    URL.revokeObjectURL(referencePhotoPreviews[indexToRemove]);
    setReferencePhotos((prev) => prev.filter((_, idx) => idx !== indexToRemove));
    setReferencePhotoPreviews((prev) => prev.filter((_, idx) => idx !== indexToRemove));
  };

  const clearReferencePhotos = () => {
    referencePhotoPreviews.forEach((url) => URL.revokeObjectURL(url));
    setReferencePhotos([]);
    setReferencePhotoPreviews([]);
  };

  async function handleCreateTask(e: SyntheticEvent) {
    e.preventDefault();
    const { title, description, basePrice, maxBonusPrice } = taskForm;
    if (!title.trim() || !basePrice || !maxBonusPrice) return;

    const wantsHomework = taskForm.useAiReview && taskForm.isHomework;
    if (wantsHomework && referencePhotos.length === 0) {
      notifyError('בבדיקת שיעורי בית צריך לצרף צילום או PDF של דף העבודה');
      return;
    }

    // טיימר יעד: למשימה רגילה מחשבים כאן זמן אבסולוטי (לא בשרת, כדי שלקוח
    // ושרת לעולם לא יפרשו "עכשיו" אחרת). למשימה מחזורית שולחים את משך הזמן
    // הגולמי בלבד — לתבנית אין "רגע יעד" משלה, כל מופע מחשב את שלו מחדש
    // ברגע שהוא נוצר (ראו buildOccurrenceFromTemplate בשרת).
    let dueAtIso: string | null = null;
    let deadlineTotalMinutes: number | null = null;
    if (taskForm.hasDeadline) {
      const hours = Number(taskForm.deadlineHours) || 0;
      const minutes = Number(taskForm.deadlineMinutes) || 0;
      if (hours <= 0 && minutes <= 0) {
        notifyError('יש להזין זמן יעד גדול מאפס (שעות ו/או דקות)');
        return;
      }
      deadlineTotalMinutes = hours * 60 + minutes;
      if (!taskForm.isRecurring) {
        dueAtIso = new Date(Date.now() + deadlineTotalMinutes * 60_000).toISOString();
      }
    }

    setTaskLoading(true);
    try {
      // FormData במקום JSON כדי לתמוך בצירוף תמונת הייחוס האופציונלית
      const formData = new FormData();
      formData.append('title', title.trim());
      formData.append('description', description.trim());
      formData.append('basePrice', String(Number(basePrice)));
      formData.append('maxBonusPrice', String(Number(maxBonusPrice)));
      if (taskForm.assignedToId) {
        formData.append('assignedToId', taskForm.assignedToId);
      }
      // PDFs go straight to R2 (never through our server); images are shrunk
      // on the device first and sent with the form.
      const { otherFiles, pdfKeys } = await splitAndUploadPdfs(referencePhotos, 'reference');
      const uploadFiles = await Promise.all(otherFiles.map(compressImageForUpload));
      uploadFiles.forEach((file) => {
        formData.append('referencePhoto', file);
      });
      if (pdfKeys.length > 0) {
        formData.append('pdfKeys', JSON.stringify(pdfKeys));
      }
      formData.append('useAiReview', String(taskForm.useAiReview));
      formData.append('isHomework', String(wantsHomework));
      formData.append('isRecurring', String(taskForm.isRecurring));
      if (taskForm.isRecurring) {
        formData.append('frequency', taskForm.frequency);
      }
      if (dueAtIso) {
        formData.append('dueAt', dueAtIso);
        formData.append('latePenaltyAmount', String(Number(taskForm.latePenaltyAmount) || 0));
      } else if (deadlineTotalMinutes) {
        formData.append('deadlineDurationMinutes', String(deadlineTotalMinutes));
        formData.append('latePenaltyAmount', String(Number(taskForm.latePenaltyAmount) || 0));
      }

      const response = await api.post('/api/tasks', formData);

      notifySuccess(`המשימה: "${title.trim()}" פורסמה בהצלחה ללוח הביתי! 🎉`);

      if (response.data.task) {
        setTasks(prevTasks => [response.data.task, ...prevTasks]);
      }

      // איפוס הטופס ורענון רשימת המשפחה (כדי לעדכן את כמות המשימות שההורה העלה)
      setTaskForm({
        title: '', description: '', basePrice: '', maxBonusPrice: '', assignedToId: '', useAiReview: true,
        isRecurring: false, frequency: 'daily',
        hasDeadline: false, deadlineHours: '', deadlineMinutes: '', latePenaltyAmount: '', isHomework: false,
      });
      clearReferencePhotos();
      setMembers(prevMembers =>
        prevMembers.map(member =>
          member.id === user.id
            ? { ...member, totalTasksUploaded: (member.totalTasksUploaded || 0) + 1 }
            : member
        )
      );
    } catch (err: unknown) {
      let errorMessage = 'שגיאה בפרסום המשימה';
      if (axios.isAxiosError(err)) {
        errorMessage = err.response?.data?.error || err.message;
      } else if (err instanceof Error) {
        errorMessage = err.message;
      }
      notifyError(errorMessage);
    } finally {
      setTaskLoading(false);
    }
  }

    // פונקציית שיתוף חכמה התומכת במגירת השיתוף של הטלפון הנייד (Web Share API)
  const handleShareInvite = async (memberName: string, link: string) => {
    // הטקסט המעוצב והחם שהמשפחה תקבל בוואטסאפ או במייל
    const shareData = {
      title: `הצטרפות לאפליקציית ChoreChamps 🏆`,
      text: `היי ${memberName}, פתחתי לך חשבון של צ׳אמפ.\nהצטרפו למשפחת ${familyName} והתחילו ליהנות מ-ChoreChamps! 🏆✨\n\nקוד המשפחה והשם שלכם כבר ממולאים בקישור, רק הקישו את ה-PIN שקבענו. עובד מכל מכשיר, גם אם תשכחו את הקישור אפשר תמיד להיכנס עם קוד המשפחה 🆔${familyCode ? ` (${familyCode})` : ''} והשם שלכם:\n`,
      url: link // הקישור הקצר והחכם שלכם
    };

    // בדיקה: האם הדפדפן בנייד תומך במגירת השיתוף הטבעית?
    if (navigator.share && navigator.canShare && navigator.canShare(shareData)) {
      try {
        await navigator.share(shareData);
      } catch (err) {
        console.log('השיתוף בוטל או נכשל', err);
      }
    } else {
      // רשת ביטחון למחשב נייח: מעתיקים ללוח ומציגים הודעה נעימה
      try {
        const fullText = `${shareData.text}${shareData.url}`;
        await navigator.clipboard.writeText(fullText);
        notifySuccess(`📋 הקישור וההודעה המעוצבת הועתקו בהצלחה. מעבירים לוואטסאפ או למייל כדי לשלוח ל-${memberName}.`);
      } catch (err) {
        notifyError('שגיאה בהעתקת הקישור' + String(err));
      }
    }
  };

  // יצירת קוד הזמנה חד-פעמי טרי (מבטל אוטומטית כל קוד קודם) ושיתופו מיד —
  // ההורה לא מקליד שום שם/אימייל, ה-Google של ההורה השני הוא מקור האמת היחיד
  const handleShareCoParentInvite = async () => {
    setCoParentInviteLoading(true);
    try {
      const response = await api.post('/api/family/co-parent-invite');
      const link: string = response.data.uniqueLink;

      const shareData = {
        title: 'הצטרפות כהורה נוסף ל-ChoreChamps 🏆',
        text: `היי, בואו תצטרפו כהורה נוסף למשפחת ${familyName} ב-ChoreChamps! 👑\nלחצו על הקישור והתחברו עם חשבון Google כדי להצטרף מיד:\n`,
        url: link,
      };

      if (navigator.share && navigator.canShare && navigator.canShare(shareData)) {
        try {
          await navigator.share(shareData);
        } catch (err) {
          console.log('השיתוף בוטל או נכשל', err);
        }
      } else {
        await navigator.clipboard.writeText(`${shareData.text}${shareData.url}`);
        notifySuccess('📋 קישור ההזמנה להורה נוסף הועתק בהצלחה');
      }
    } catch (err: unknown) {
      let errorMessage = 'שגיאה ביצירת קישור ההזמנה';
      if (axios.isAxiosError(err)) {
        errorMessage = err.response?.data?.error || err.message;
      }
      notifyError(errorMessage);
    } finally {
      setCoParentInviteLoading(false);
    }
  };


  // תיקון שגיאת ה-Cascading Renders: שליפת שם המשפחה בצורה בטוחה מתוך החבר הראשון במערך
  const familyName = members.length > 0 ? members[0].familyName : 'המשפחה שלי';

  if (loading) {
    return (
      <div className="min-h-screen bg-slate-900 flex items-center justify-center text-white" dir="rtl">
        <div className="text-xl font-medium animate-pulse">טוען את מרכז הבקרה המשפחתי...</div>
      </div>
    );
  }

  return (
    <div className="min-h-screen bg-slate-900 text-white p-4 sm:p-6 text-right font-sans" dir="rtl">
      {confirmDialog}
      <div className="max-w-6xl mx-auto flex flex-col gap-5 sm:gap-6">

        {/* ראש הדף - כותרת עליונה */}
        <header className="bg-slate-800/60 backdrop-blur border border-slate-700/60 p-5 sm:p-6 rounded-2xl flex flex-col md:flex-row justify-between items-start md:items-center gap-4 shadow-xl">
          <div className="w-full md:w-auto">
            <h1 className="text-xl sm:text-2xl font-black text-transparent bg-clip-text bg-gradient-to-r from-amber-400 to-orange-400 leading-tight">
              משפחת {familyName} — מרכז בקרה להורים 🚀
            </h1>
            <p className="text-slate-400 text-xs mt-1">שלום {user.name}, כאן תוכל לנהל משימות, לעקוב אחר התקדמות הילדים ולחלק דמי כיס חכמים</p>
            {familyCode && (
              <p className="mt-2 inline-flex items-center gap-2 bg-emerald-500/10 border border-emerald-500/30 text-emerald-300 text-xs font-bold px-3 py-1.5 rounded-full">
                🆔 קוד המשפחה שלכם להתחברות: <span className="font-mono tracking-widest text-sm text-emerald-200">{familyCode}</span>
              </p>
            )}
          </div>
          <div className="flex items-center gap-3 flex-wrap w-full md:w-auto justify-between md:justify-end">
            <button
              type="button"
              onClick={() => setSettingsOpen(true)}
              className="flex items-center gap-2 pl-3 pr-1.5 py-1.5 rounded-full bg-slate-800/80 hover:bg-slate-700 border border-slate-700/60 transition-all"
              title="הגדרות פרופיל"
            >
              <AvatarBadge name={user.name} avatarUrl={user.avatarUrl} size="sm" />
              <span className="text-slate-200 text-sm font-bold">{user.name.split(' ')[0]}</span>
              <span className="text-slate-400 text-sm">⚙️</span>
            </button>
            <button
              type="button"
              onClick={() => setHelpOpen(true)}
              title="מדריך שימוש"
              className="w-9 h-9 shrink-0 rounded-full bg-slate-800/80 hover:bg-slate-700 border border-slate-700/60 text-slate-300 flex items-center justify-center text-sm font-black transition-all"
            >
              ?
            </button>
            {isAdmin && (
              <Link
                to="/admin"
                className="px-4 py-2 bg-slate-800/80 hover:bg-slate-700 border border-slate-700/60 text-slate-200 rounded-full text-sm font-bold transition-all"
              >
                🛠️ ניהול
              </Link>
            )}
            <button
              onClick={onLogout}
              className="px-5 py-2 bg-rose-500/10 hover:bg-rose-500/20 text-rose-400 border border-rose-500/30 rounded-full text-sm font-bold transition-all shadow-lg"
            >
              התנתק מהחשבון
            </button>
          </div>
        </header>

        {helpOpen && <LandingPage mode="modal" onClose={() => setHelpOpen(false)} />}

        {settingsOpen && (
          <ProfileSettingsPanel
            user={user}
            familyCode={familyCode}
            familyTier={familyTier}
            onClose={() => setSettingsOpen(false)}
            onAvatarChange={(avatarUrl) => onUserUpdate?.({ avatarUrl })}
            onOpenSubscription={() => {
              setSettingsOpen(false);
              openUpgrade('general');
            }}
            onAccountDeleted={onLogout}
          />
        )}

        {subscriptionOpen && (
          // A local boundary, not just the app-level one in App.tsx — without
          // it, suspending here would bubble up and blank the whole
          // already-rendered dashboard behind it, not just this overlay.
          <Suspense fallback={<RouteLoadingFallback />}>
            <SubscriptionPage
              currentTier={familyTier}
              onClose={() => setSubscriptionOpen(false)}
              familyId={user.familyId ?? null}
              email={user.email}
              feature={upgradeFeature}
              plan={familyInfo?.plan}
              trialEndsAt={familyInfo?.trialEndsAt}
            />
          </Suspense>
        )}

        {showTrialBanner && (
          <div className="w-full rounded-2xl border border-amber-400/30 bg-gradient-to-l from-amber-500/10 to-indigo-500/10 p-4 flex flex-col sm:flex-row sm:items-center gap-3" dir="rtl">
            <div className="flex-1 flex flex-col gap-0.5">
              <span className="text-amber-300 font-black text-sm">
                ⏳ {trialDaysLeftLabel(daysLeftInTrial)}
              </span>
              <span className="text-slate-300 text-xs leading-relaxed">
                אחרי הניסיון המשימות החוזרות יושהו, לא יהיו זמני יעד וקנסות חדשים, ובדיקות ה-AI יוגבלו. שום דבר לא נמחק.
              </span>
            </div>
            <div className="flex gap-2 shrink-0">
              <button
                type="button"
                onClick={() => openUpgrade('trial_ending')}
                className="px-4 py-2 rounded-full bg-gradient-to-r from-indigo-500 to-violet-500 text-white text-xs font-black shadow-lg hover:from-indigo-600 hover:to-violet-600 transition-all"
              >
                המשיכו עם צ׳אמפ 🚀
              </button>
              <button
                type="button"
                onClick={() => {
                  localStorage.setItem(trialBannerKey, '1');
                  setTrialBannerHidden(true);
                }}
                className="px-3 py-2 rounded-full bg-slate-800 text-slate-400 text-xs font-bold hover:bg-slate-700 transition-all"
              >
                אחר כך
              </button>
            </div>
          </div>
        )}

        <nav className="bg-slate-800/40 p-1.5 rounded-2xl sm:rounded-full ring-1 ring-slate-700/50 flex flex-col sm:flex-row gap-2 w-full sm:max-w-lg">
          <button
            type="button"
            onClick={() => setMainTab('family')}
            className={`w-full sm:w-auto sm:flex-1 py-2.5 sm:py-2 px-3 sm:px-2 rounded-full text-sm sm:text-xs font-bold transition-all whitespace-nowrap ${
              mainTab === 'family' ? 'bg-indigo-500 text-white shadow-lg' : 'text-slate-400 hover:text-slate-200'
            }`}
          >
            🏡 ניהול המשפחה
          </button>
          <button
            type="button"
            onClick={() => setMainTab('tasks')}
            className={`w-full sm:w-auto sm:flex-1 py-2.5 sm:py-2 px-3 sm:px-2 rounded-full text-sm sm:text-xs font-bold transition-all whitespace-nowrap ${
              mainTab === 'tasks' ? 'bg-indigo-500 text-white shadow-lg' : 'text-slate-400 hover:text-slate-200'
            }`}
          >
            📋 לוח המשימות ופרסום
          </button>
          <button
            type="button"
            onClick={() => setMainTab('rewards')}
            className={`w-full sm:w-auto sm:flex-1 py-2.5 sm:py-2 px-3 sm:px-2 rounded-full text-sm sm:text-xs font-bold transition-all whitespace-nowrap ${
              mainTab === 'rewards' ? 'bg-indigo-500 text-white shadow-lg' : 'text-slate-400 hover:text-slate-200'
            }`}
          >
            🎁 חנות הפרסים
          </button>
          <button
            type="button"
            onClick={() => setMainTab('wallet')}
            className={`w-full sm:w-auto sm:flex-1 py-2.5 sm:py-2 px-3 sm:px-2 rounded-full text-sm sm:text-xs font-bold transition-all whitespace-nowrap ${
              mainTab === 'wallet' ? 'bg-indigo-500 text-white shadow-lg' : 'text-slate-400 hover:text-slate-200'
            }`}
          >
            💸 העברת כספים
          </button>
        </nav>

        {/* === טאב 1: ניהול חברי המשפחה והוספת פרופילים === */}
        {mainTab === 'family' && (
          <div className="grid grid-cols-1 lg:grid-cols-3 gap-5 sm:gap-6">
            {/* כרטיסי חברי המשפחה */}
            <section className="lg:col-span-2 flex flex-col gap-4">
              <h2 className="text-lg font-bold text-slate-300 flex items-center gap-2">
                <span>👥</span> חברי הקבוצה המשפחתית ({members.length})
              </h2>
              <div className="grid grid-cols-1 md:grid-cols-2 gap-4">
                {members.map((member) => (
                  <div 
                    key={member.id} 
                    className={`p-5 rounded-2xl border transition-all shadow-lg ${
                      member.role === 'parent' ? 'bg-slate-800/40 border-slate-700/50' : 'bg-indigo-950/20 border-indigo-500/20 shadow-indigo-500/5'
                    }`}
                  >
                    <div className="flex items-start justify-between gap-2 mb-3">
                      <h3 className="font-bold text-white text-base min-w-0 break-words">{member.name}</h3>
                      <div className="flex items-center gap-1.5 shrink-0">
                        <span className={`px-2.5 py-0.5 rounded-full text-xs font-bold whitespace-nowrap ${
                          member.role === 'parent' ? 'bg-purple-500/10 text-purple-400 border border-purple-500/20' : 'bg-emerald-500/10 text-emerald-400 border border-emerald-500/20'
                        }`}>
                          {member.role === 'parent' ? 'הורה מנהל' : 'צ׳אמפ / ילד'}
                        </span>
                        {member.id !== user.id && (
                          <button
                            type="button"
                            onClick={() => handleDeleteMember(member.id, member.name)}
                            className="text-xs opacity-40 hover:opacity-100 hover:scale-110 text-red-400 transition-all p-1 cursor-pointer"
                            title={`הסר את ${member.name} מהמשפחה`}
                          >
                            🗑️
                          </button>
                        )}
                      </div>
                    </div>
                    <div className="text-xs text-slate-400 flex flex-col gap-1.5 pt-2 border-t border-slate-700/40">
                      {member.email && <p>📧 אימייל: <span className="text-slate-300">{member.email}</span></p>}
                      {member.role === 'parent' ? (
                        <p className="mt-1 text-purple-400 font-medium">📝 משימות שהעלה/יוזם: {member.totalTasksUploaded || 0}</p>
                      ) : (
                        <div className="flex flex-col gap-1 mt-1 font-medium">
                          <p className="text-emerald-400">🏆 סך משימות שביצע אי פעם: {member.lifetimeTasksCount || 0}</p>
                          <p className="text-amber-400">
                            💰 יתרת מטבעות זמינה: {splitBalance(member.balance || 0).displayBalance}
                            {splitBalance(member.balance || 0).debt > 0 && (
                              <span className="text-rose-400"> (חוב: {splitBalance(member.balance || 0).debt})</span>
                            )}
                          </p>
                        </div>

                      )}
                      
                    </div>
                  </div>
                ))}
              </div>
            </section>

            {/* טופס הוספת חבר משפחה */}
            <section className="flex flex-col gap-4">
              <div className="bg-gradient-to-b from-indigo-950/40 to-slate-900/40 border border-indigo-500/30 p-4 rounded-2xl shadow-xl flex flex-col gap-2">
                <h3 className="text-sm font-bold text-indigo-300 flex items-center gap-2">
                  <span>👑</span> הזמינו הורה נוסף עם Google
                </h3>
                <p className="text-[11px] text-slate-400 leading-relaxed">
                  שלחו קישור חד-פעמי להורה השני — הוא/היא יתחברו עם חשבון Google משלהם ויצטרפו מיד לקבוצה המשפחתית שלכם, בלי שתצטרכו להקליד עבורם שם או לקבוע סיסמה.
                </p>
                <button
                  type="button"
                  onClick={handleShareCoParentInvite}
                  disabled={coParentInviteLoading}
                  className="w-full py-2 mt-1 rounded-xl bg-gradient-to-r from-indigo-500 to-violet-500 text-white font-bold text-xs flex items-center justify-center gap-2 shadow-md hover:from-indigo-600 transition-all disabled:opacity-50"
                >
                  <span>🌐</span> {coParentInviteLoading ? 'מייצר קישור...' : 'שיתוף קישור הזמנה להורה נוסף'}
                </button>
              </div>

              <h2 className="text-lg font-bold text-slate-300 flex items-center gap-2">
                <span>➕</span> הוספת ילד/ה למשפחה
              </h2>
              <div className="bg-slate-800/40 border border-slate-700/50 p-5 rounded-2xl shadow-xl">
                <form onSubmit={handleAddMember} className="flex flex-col gap-4" autoComplete="off">
                  <div className="flex flex-col gap-1">
                    <label className="text-slate-300 text-xs font-medium">שם פרטי</label>
                    <input
                      type="text"
                      autoComplete="off"
                      name="name"
                      value={form.name}
                      onChange={handleInputChange}
                      placeholder="לדוגמה: נועם"
                      className="w-full px-3 py-2 rounded-lg bg-slate-800 text-white placeholder-slate-500 ring-1 ring-slate-700 focus:outline-none focus:ring-2 focus:ring-indigo-400 text-sm"
                      required
                      disabled={formLoading}
                    />
                  </div>
                  <div className="flex flex-col gap-1">
                    <label className="text-slate-300 text-xs font-medium">קוד PIN</label>
                    <div className="relative w-full">
                    <input
                      type={showPassword ? 'text' : 'password'} // 🔥 משתנה דינמי לפי מצב הלחיצה
                      name="password"
                      autoComplete="new-password"
                      value={form.password}
                      onChange={handleInputChange}
                      placeholder="קבעו סיסמה או PIN — כל שילוב תווים אפשרי"
                      className="w-full pl-10 pr-3 py-2 rounded-lg bg-slate-800 text-white placeholder-slate-500 ring-1 ring-slate-700 focus:outline-none focus:ring-2 focus:ring-indigo-400 text-sm text-left font-mono"
                      required
                      disabled={formLoading}
                    />
                    {/* 🔥 כפתור העין הזוהר - נחשף בלחיצה ומצטמצם בעזיבה */}
                    <button
                      type="button"
                      onMouseDown={() => setShowPassword(true)}
                      onMouseUp={() => setShowPassword(false)}
                      onMouseLeave={() => setShowPassword(false)} // ביטחון: אם העכבר ברח הצידה
                      onTouchStart={() => setShowPassword(true)}   // תמיכה מלאה במסכי מגע בטלפון!
                      onTouchEnd={() => setShowPassword(false)}
                      onTouchCancel={() => setShowPassword(false)} // ביטחון: אם המגע בוטל (למשל גלילה או התראה)
                      className="absolute left-3 top-1/2 -translate-y-1/2 text-xs opacity-50 hover:opacity-100 transition-opacity select-none cursor-pointer p-1"
                      title="החזק כדי להציג סיסמה"
                    >
                      👁️
                    </button>
                  </div>
                  </div>

                  <button
                    type="submit"
                    disabled={formLoading || !form.name.trim() || !form.password}
                    className="w-full py-2 rounded-full bg-gradient-to-r from-indigo-500 to-violet-500 text-white text-sm font-bold shadow-md hover:from-indigo-600 hover:to-violet-600 transition-all disabled:opacity-50"
                  >
                    {formLoading ? 'מייצר פרופיל...' : 'פתח פרופיל ילד/ה'}
                  </button>
                </form>

                {inviteLink && (
                <div className="mt-5 p-3.5 bg-emerald-500/10 border border-emerald-500/30 rounded-xl flex flex-col gap-2 shadow-inner animate-fade-in text-right">
                  <p className="text-emerald-400 text-xs font-bold flex items-center gap-1">
                    <span>✅</span> הפרופיל נוצר בהצלחה!
                  </p>
                  
                  {/* כפתור השיתוף המרכזי שפותח את הוואטסאפ/אינסטגרם בנייד */}
                  <button
                    type="button"
                    onClick={() => handleShareInvite(lastCreatedMember?.name || 'הצ׳אמפ', inviteLink)}
                    className="w-full py-2.5 mt-1 rounded-xl bg-gradient-to-r from-emerald-500 to-teal-500 text-white font-bold text-xs flex items-center justify-center gap-2 shadow-md hover:from-emerald-600 transition-all border border-emerald-400/20"
                  >
                    <span>📲</span> לחצו לשיתוף מהיר (וואטסאפ, מייל וכו׳)
                  </button>

                  <p className="text-[10px] text-slate-400 leading-tight mt-1">
                    בלחיצה על הכפתור תוכלו לשלוח ישירות את הודעת ההצטרפות המעוצבת של משפחת {familyName} יחד עם האייקון 🏆!
                  </p>
                </div>
              )}

              </div>
            </section>
          </div>
        )}

                {mainTab === 'tasks' && (
          <div className="flex flex-col gap-6 animate-fade-in">
            {/* משימות מחזוריות פעילות — התבניות עצמן מוסתרות מהלוח הרגיל, זה המקום היחיד לראות ולעצור סדרה פעילה */}
            <RecurringTasksPanel />

            {/* לוח המעקב החכם (עם 3 הטאבים הפנימיים, צילומי התמונות וניתוח ה-JSONB) */}
            <ParentTasksList tasks={tasks} setTasks={setTasks} familyTier={familyInfo?.tier} familyId={user.familyId} />

            {/* טופס פרסום המשימות */}
            <section className="flex flex-col gap-4">
              <h2 className="text-lg font-bold text-slate-300 flex items-center gap-2">
                <span>📋</span> פרסום משימה חדשה לבית
              </h2>
              <div className="bg-gradient-to-b from-slate-800/60 to-slate-900/60 border border-slate-700/60 p-6 rounded-2xl shadow-xl">
                <form onSubmit={handleCreateTask} className="grid grid-cols-1 md:grid-cols-2 gap-6">
                  
                  {/* צד ימין: כותרת, תיאור ושיוך ילד */}
                  <div className="flex flex-col gap-4">
                    <div className="flex flex-col gap-1">
                      <label className="text-slate-200 text-sm font-medium">שם המשימה / הכותרת</label>
                      <input
                        type="text"
                        name="title"
                        value={taskForm.title}
                        onChange={handleTaskInputChange}
                        placeholder="לדוגמה: שטיפת כלים של ארוחת ערב"
                        className="w-full px-4 py-2 rounded-lg bg-slate-800 text-white placeholder-slate-500 ring-1 ring-slate-700 focus:outline-none focus:ring-2 focus:ring-indigo-400 text-sm"
                        required
                        disabled={taskLoading}
                      />
                    </div>
                    <div className="flex flex-col gap-1">
                      <label className="text-slate-200 text-sm font-medium">מה צריך לעשות? (תיאור המטלה)</label>
                      <textarea
                        name="description"
                        value={taskForm.description}
                        onChange={handleTaskInputChange}
                        placeholder="הסבר קצר לילדים..."
                        className="w-full h-24 px-4 py-2 rounded-lg bg-slate-800 text-white placeholder-slate-500 ring-1 ring-slate-700 focus:outline-none focus:ring-2 focus:ring-indigo-400 text-sm resize-none"
                        disabled={taskLoading}
                      />
                    </div>
                    {/* שיוך לילד ספציפי (אופציונלי) */}
                    <div className="flex flex-col gap-1">
                      <label className="text-slate-200 text-sm font-medium">🎯 שיוך לילד ספציפי (אופציונלי)</label>
                      <select
                        name="assignedToId"
                        value={taskForm.assignedToId}
                        onChange={handleTaskInputChange}
                        className="w-full px-4 py-2 rounded-lg bg-slate-800 text-white ring-1 ring-slate-700 focus:outline-none focus:ring-2 focus:ring-indigo-400 text-sm font-medium"
                        disabled={taskLoading}
                      >
                        <option value="">🔓 פתוח לכולם — כל הקודם זוכה!</option>
                        {members
                          .filter(m => m.role === 'child')
                          .map(child => (
                            <option key={child.id} value={child.id}>👦 {child.name}</option>
                          ))}
                      </select>
                    </div>

                    {/* 🔁 משימה מחזורית — יוצרת אוטומטית מופע חדש וזהה כל יום/שבוע/חודש (נעול במסלול החינמי) */}
                    {recurringLocked ? (
                      <LockedFeature feature="recurring" label="משימה מחזורית" />
                    ) : (
                    <div className={`flex flex-col gap-2 p-3 rounded-xl border transition-all ${
                      taskForm.isRecurring ? 'bg-indigo-950/20 border-indigo-500/30' : 'bg-slate-800/40 border-slate-700/50'
                    }`}>
                      <label className="flex items-center gap-2.5 cursor-pointer select-none">
                        <input
                          type="checkbox"
                          checked={taskForm.isRecurring}
                          onChange={toggleIsRecurring}
                          disabled={taskLoading}
                          className="w-4 h-4 rounded accent-indigo-500 cursor-pointer"
                        />
                        <span className="text-slate-200 text-sm font-bold flex items-center gap-1">
                          <span>🔁</span> משימה מחזורית?
                        </span>
                      </label>

                      {taskForm.isRecurring && (
                        <div className="flex flex-col gap-1 pr-6">
                          <label className="text-slate-400 text-[11px] font-medium">כל כמה זמן ליצור משימה חדשה?</label>
                          <select
                            name="frequency"
                            value={taskForm.frequency}
                            onChange={handleFrequencyChange}
                            className="w-full px-3 py-2 rounded-lg bg-slate-800 text-white ring-1 ring-slate-700 focus:outline-none focus:ring-2 focus:ring-indigo-400 text-sm font-medium"
                            disabled={taskLoading}
                          >
                            <option value="daily">☀️ כל יום</option>
                            <option value="weekly">📅 כל שבוע</option>
                            <option value="monthly">🗓️ כל חודש</option>
                          </select>
                          <p className="text-slate-500 text-[11px] leading-relaxed mt-0.5">
                            משימה חדשה וזהה תיווצר אוטומטית במחזור הבא, כל עוד המשימה הזו עדיין קיימת בלוח.
                          </p>
                        </div>
                      )}
                    </div>
                    )}

                    {/* ⏰ טיימר יעד — אם לא מושלם בזמן, המשימה חוזרת ללוח הפתוח וגובה קנס (נעול במסלול החינמי) */}
                    {deadlinesLocked ? (
                      <LockedFeature feature="deadlines" label="משימה עם טיימר יעד וקנס איחור" />
                    ) : (
                    <div className={`flex flex-col gap-2 p-3 rounded-xl border transition-all ${
                      taskForm.hasDeadline ? 'bg-indigo-950/20 border-indigo-500/30' : 'bg-slate-800/40 border-slate-700/50'
                    }`}>
                      <label className="flex items-center gap-2.5 cursor-pointer select-none">
                        <input
                          type="checkbox"
                          checked={taskForm.hasDeadline}
                          onChange={toggleHasDeadline}
                          disabled={taskLoading}
                          className="w-4 h-4 rounded accent-indigo-500 cursor-pointer"
                        />
                        <span className="text-slate-200 text-sm font-bold flex items-center gap-1">
                          <span>⏰</span> משימה עם טיימר יעד?
                        </span>
                      </label>

                      {taskForm.hasDeadline && (
                        <div className="flex flex-col gap-2 pr-6">
                          <label className="text-slate-400 text-[11px] font-medium">תוך כמה זמן המשימה צריכה להסתיים?</label>
                          <div className="grid grid-cols-2 gap-2">
                            <div className="flex flex-col gap-1">
                              <label className="text-slate-500 text-[10px]">שעות</label>
                              <input
                                type="number"
                                name="deadlineHours"
                                min="0"
                                step="1"
                                value={taskForm.deadlineHours}
                                onChange={handleTaskInputChange}
                                placeholder="2"
                                className="w-full px-3 py-2 rounded-lg bg-slate-800 text-white placeholder-slate-500 ring-1 ring-slate-700 focus:outline-none focus:ring-2 focus:ring-indigo-400 text-sm text-left"
                                disabled={taskLoading}
                              />
                            </div>
                            <div className="flex flex-col gap-1">
                              <label className="text-slate-500 text-[10px]">דקות</label>
                              <input
                                type="number"
                                name="deadlineMinutes"
                                min="0"
                                max="59"
                                step="1"
                                value={taskForm.deadlineMinutes}
                                onChange={handleTaskInputChange}
                                placeholder="30"
                                className="w-full px-3 py-2 rounded-lg bg-slate-800 text-white placeholder-slate-500 ring-1 ring-slate-700 focus:outline-none focus:ring-2 focus:ring-indigo-400 text-sm text-left"
                                disabled={taskLoading}
                              />
                            </div>
                          </div>
                          <label className="text-slate-400 text-[11px] font-medium mt-1">קנס איחור (מטבעות, אופציונלי)</label>
                          <input
                            type="number"
                            name="latePenaltyAmount"
                            min="0"
                            step="0.1"
                            value={taskForm.latePenaltyAmount}
                            onChange={handleTaskInputChange}
                            placeholder="0"
                            className="w-full px-3 py-2 rounded-lg bg-slate-800 text-white placeholder-slate-500 ring-1 ring-slate-700 focus:outline-none focus:ring-2 focus:ring-indigo-400 text-sm text-left"
                            disabled={taskLoading}
                          />
                          <p className="text-slate-500 text-[11px] leading-relaxed mt-0.5">
                            הטיימר מתחיל לרוץ מרגע הפרסום, בלי קשר לשיוך. אם הזמן נגמר ואף אחד לא סיים: המשימה חוזרת ללוח הפתוח, וכל הילדים ייקנסו בסכום שקבעתם. אם הייתה משויכת לילד/ה מסוים/ת: רק הוא/היא ייקנסו, והמשימה חוזרת לפתוחה לכולם.
                          </p>
                        </div>
                      )}
                    </div>
                    )}

                    {/* תמונות/קבצי ייחוס אופציונליים — דף עבודה/מבחן ריק, או תקן ניקיון לדוגמה */}
                    <div className="flex flex-col gap-1">
                      <label className="text-slate-200 text-sm font-medium">
                        📎 תמונות ייחוס למשימה (אופציונלי, עד {maxReferencePhotos})
                      </label>
                      <p className="text-slate-500 text-[11px] leading-relaxed mb-1">
                        הילד/ה יראו כל תמונה או קובץ שתעלו כאן, להמחשה בלבד.
                      </p>
                      <p className="text-amber-400/90 text-[11px] leading-relaxed mb-1">
                        ⚠️ ה-AI ישווה את התמונה הזו למה שהילד/ה ישלחו רק אם תשאירו את תיבת "בדיקת AI אוטומטית" למטה מסומנת — בלי זה, התמונה תוצג לילד/ה להמחשה בלבד, בלי השוואה אוטומטית.
                      </p>

                      {referencePhotos.length < maxReferencePhotos && (
                        <div className="grid grid-cols-2 gap-2">
                          <label className="py-3 bg-slate-800 hover:bg-slate-700 border border-dashed border-slate-600 rounded-xl flex items-center justify-center gap-2 cursor-pointer transition-colors text-slate-300 font-bold text-sm text-center">
                            <span>📁</span>
                            {allowReferencePdf ? 'בחירת תמונה או PDF' : 'בחירה מהמכשיר'}
                            <input
                              type="file"
                              accept={allowReferencePdf ? 'image/*,application/pdf' : 'image/*'}
                              multiple
                              onChange={handleReferencePhotoChange}
                              className="hidden"
                              disabled={taskLoading}
                            />
                          </label>
                          <button
                            type="button"
                            onClick={() => setReferenceCameraOpen(true)}
                            disabled={taskLoading}
                            className="py-3 bg-slate-800 hover:bg-slate-700 border border-dashed border-slate-600 rounded-xl flex items-center justify-center gap-2 transition-colors text-slate-300 font-bold text-sm disabled:opacity-50"
                          >
                            <span>📷</span> צילום עכשיו
                          </button>
                        </div>
                      )}
                      {referencePhotos.length > 0 && referencePhotos.length < maxReferencePhotos && (
                        <p className="text-slate-500 text-[11px]">
                          אפשר להוסיף עוד ({referencePhotos.length}/{maxReferencePhotos})
                        </p>
                      )}
                      {allowReferencePdf && (
                        <p className="text-indigo-300/80 text-[11px] leading-relaxed">
                          🤖 בדיקת ה-AI קוראת כל עמוד בקבצי PDF — {pdfLimits.maxFiles === 1 ? `במסלול החינמי קובץ אחד של עד ${pdfLimits.maxPages} עמודים` : `עד ${MAX_PDF_PAGES} עמודים בסך הכל למשימה, מספיק לכמעט כל דף עבודה או מבחן`}.
                        </p>
                      )}
                      {familyInfo?.entitlements && !allowReferencePdf && (
                        <LockedFeature feature="pdf" label="צירוף דף עבודה ב-PDF" compact />
                      )}
                      {referenceCameraOpen && (
                        <CameraCapture
                          title="צילום תמונת ייחוס"
                          onCapture={handleReferenceCameraCapture}
                          onClose={() => setReferenceCameraOpen(false)}
                          remainingSlots={maxReferencePhotos - referencePhotos.length}
                        />
                      )}

                      {referencePhotos.length > 0 && (
                        <div className="flex gap-2 flex-wrap mt-1">
                          {referencePhotos.map((file, idx) => (
                            <LocalMediaThumbnail
                              key={idx}
                              file={file}
                              previewUrl={referencePhotoPreviews[idx]}
                              onRemove={() => removeReferencePhoto(idx)}
                              className="w-20 h-20"
                            />
                          ))}
                        </div>
                      )}
                    </div>

                    {/* 🤖 הפעלת בדיקת AI אוטומטית למשימה הזו — עם מכסת השימושים הנותרת */}
                    <div className={`flex flex-col gap-2 p-3 rounded-xl border transition-all ${
                      taskForm.useAiReview ? 'bg-indigo-950/20 border-indigo-500/30' : 'bg-slate-800/40 border-slate-700/50'
                    }`}>
                      <label className="flex items-center gap-2.5 cursor-pointer select-none">
                        <input
                          type="checkbox"
                          checked={taskForm.useAiReview}
                          onChange={toggleUseAiReview}
                          disabled={taskLoading}
                          className="w-4 h-4 rounded accent-indigo-500 cursor-pointer"
                        />
                        <span className="text-slate-200 text-sm font-bold flex items-center gap-1">
                          <span>🤖</span> הפעלת בדיקת AI אוטומטית למשימה הזו
                        </span>
                      </label>

                      {taskForm.useAiReview && (
                        <div className="pr-6 flex flex-col gap-1">
                          <label className="flex items-center gap-2.5 cursor-pointer select-none">
                            <input
                              type="checkbox"
                              checked={taskForm.isHomework}
                              onChange={() => setTaskForm(prev => ({ ...prev, isHomework: !prev.isHomework }))}
                              disabled={taskLoading}
                              className="w-4 h-4 rounded accent-indigo-500 cursor-pointer"
                            />
                            <span className="text-slate-200 text-sm font-bold">📝 בדיקת שיעורי בית</span>
                          </label>
                          <p className="text-[11px] text-slate-400 leading-relaxed pr-6">
                            סמנו רק כשהילד צריך להגיש דף עבודה או שיעורי בית לבדיקה (למשל חשבון, אנגלית, הבנת הנקרא). אל תסמנו במטלות בית כמו סידור חדר, שטיפת כלים או הוצאת הכלב.
                          </p>
                          {taskForm.isHomework && referencePhotos.length === 0 && (
                            <p className="text-[11px] text-amber-400 leading-relaxed pr-6">
                              📎 צרפו למעלה צילום או PDF של דף העבודה — ה-AI בודק את התשובות מולו.
                            </p>
                          )}
                        </div>
                      )}

                      {familyInfo && familyInfo.plan !== 'premium' && familyInfo.tier === 'free' ? (
                        typeof familyInfo.aiUsagesRemaining === 'number' && familyInfo.aiUsagesRemaining > 0 ? (
                          <p className="text-[11px] text-slate-400 leading-relaxed pr-6">
                            נותרו לכם <span className="text-indigo-400 font-bold">{familyInfo.aiUsagesRemaining}</span> {familyInfo.plan === 'trial' ? 'בדיקות AI בתקופת הניסיון' : 'בדיקות AI חינמיות'} 💙 אפשר גם לכבות את הבדיקה למשימות פשוטות ולשמור אותן להמשך.
                          </p>
                        ) : (
                          <div className="flex flex-col gap-1 pr-6">
                            <p className="text-[11px] text-rose-400 leading-relaxed">
                              נגמרו בדיקות ה-AI 🤖 משימות שיוגשו יחכו לאישור ידני שלכם.
                            </p>
                            <LockedFeature feature="ai_quota" compact />
                          </div>
                        )
                      ) : (
                        familyInfo && (
                          <p className="text-[11px] text-emerald-400 leading-relaxed pr-6">✨ במסלול שלכם בדיקות ה-AI ללא הגבלה</p>
                        )
                      )}
                    </div>
                  </div>

                  {/* צד שמאל: כספים, באנר טוסט וכפתור submit */}
                  <div className="flex flex-col gap-4 justify-between">
                    <div className="grid grid-cols-2 gap-4">
                      <div className="flex flex-col gap-1">
                        <label className="text-slate-200 text-sm font-medium min-h-[2.5rem] flex items-end">💰 מחיר בסיס (מטבעות)</label>
                        <input
                          type="number"
                          name="basePrice"
                          step="0.01"
                          min="0.01"
                          value={taskForm.basePrice}
                          onChange={handleTaskInputChange}
                          placeholder="10"
                          className="w-full px-4 py-2 rounded-lg bg-slate-800 text-white placeholder-slate-500 ring-1 ring-slate-700 focus:outline-none focus:ring-2 focus:ring-indigo-400 text-sm text-left"
                          required
                          disabled={taskLoading}
                        />
                      </div>
                      <div className="flex flex-col gap-1">
                        <label className="text-slate-200 text-sm font-medium min-h-[2.5rem] flex items-end">✨ בונוס גג (מטבעות)</label>
                        <input
                          type="number"
                          name="maxBonusPrice"
                          step="0.01"
                          min="0"
                          value={taskForm.maxBonusPrice}
                          onChange={handleTaskInputChange}
                          placeholder="5"
                          className="w-full px-4 py-2 rounded-lg bg-slate-800 text-white placeholder-slate-500 ring-1 ring-slate-700 focus:outline-none focus:ring-2 focus:ring-indigo-400 text-sm text-left"
                          required
                          disabled={taskLoading}
                        />
                      </div>
                    </div>

                    <div className="pt-2">
                      <button
                        type="submit"
                        disabled={taskLoading || !taskForm.title.trim() || !taskForm.basePrice || !taskForm.maxBonusPrice}
                        className="w-full py-3 rounded-full bg-gradient-to-r from-violet-500 to-indigo-500 text-white text-sm font-bold shadow-lg hover:from-violet-600 hover:to-indigo-600 transition-all disabled:opacity-50 shadow-indigo-500/10"
                      >
                        {taskLoading ? 'מפרסם משימה...' : 'פרסם משימה חדשה ללוח הבית 🚀'}
                      </button>
                    </div>
                  </div>

                </form>
              </div>
            </section>
          </div>
        )}

        {/* === טאב 3: חנות הפרסים — פרסום תגמולים וניהול הקטלוג === */}
        {mainTab === 'rewards' && <ParentRewardsPanel familyId={user.familyId} focusRewardId={deepLink.rewardId} />}

        {/* === טאב 4: העברת כספים — זיכוי/חיוב ישיר של ילד, זמין לכל המשפחות === */}
        {mainTab === 'wallet' && (
          <ParentCoinAdjustPanel
            authProvider={user.authProvider}
            children={members
              .filter((m) => m.role === 'child')
              .map((m) => ({ id: m.id, name: m.name, balance: m.balance }))}
            onAdjustComplete={(childId, newBalance) => {
              setMembers((prev) => prev.map((m) => (m.id === childId ? { ...m, balance: newBalance } : m)));
            }}
          />
        )}
      </div>
    </div>
  );
}


