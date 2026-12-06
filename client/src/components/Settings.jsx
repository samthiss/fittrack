import { useEffect, useState } from 'react';
import { api } from '../api';
import EnergyBalance from './EnergyBalance';
import Icon from './Icon';
import NotificationSettings from './NotificationSettings';
import FoodDuplicates from './FoodDuplicates';
import { useLanguage } from '../i18n/LanguageContext';
import { mealMacros } from '../data/mealMacros';
import {
  REP_RANGE_OPTIONS,
  REST_STEP_SECONDS,
  MIN_REST_SECONDS,
  MAX_REST_SECONDS,
  parseRestByReps,
  formatRestLabel,
} from '../data/restTargets';

const GOAL_KEYS = ['lose', 'maintain', 'gain'];
// Same order and keys as BMR_METHODS in server/tdee.js, best estimate first.
const BMR_METHODS = ['katch', 'mifflin', 'manual'];

// An activity log carries a free-text label only when the user typed one; otherwise all it has is
// the type key ('velo_ville'). The readable name lives in activity_settings, which arrives as the
// activityTypes prop — without this the TDEE screen shows raw keys.
function activityLabel(activity, activityTypes) {
  if (activity.label && activity.label.trim()) return activity.label;
  return activityTypes?.find((a) => a.type === activity.type)?.label || activity.type;
}
const PACE_OPTIONS = [500, 750, 1000];
// La prise de masse ne se règle pas comme la sèche : un surplus de 500 kcal fait surtout du gras.
// Un petit excédent, réglé au pas de 25 entre 50 et 250 kcal par jour, suffit à construire du
// muscle sans en prendre plus que nécessaire.
const GAIN_MIN = 50;
const GAIN_MAX = 250;
const GAIN_STEP = 25;
const GAIN_DEFAULT = 150;
const clampGain = (v) => Math.min(GAIN_MAX, Math.max(GAIN_MIN, Math.round(v / GAIN_STEP) * GAIN_STEP));
const WATER_ML_PRESETS = [250, 500, 700, 1000];
const WATER_GOAL_PRESETS = [3000, 4000];
const SEX_KEYS = ['male', 'female', 'other'];
const MEAL_ICONS = { breakfast: 'sunrise', lunch: 'utensils', dinner: 'moon' };
const SNACK_TIMES = ['morning', 'afternoon', 'evening'];

// profile.extra_snacks holds every en-cas customization: extra slots ({key:'snack_<n>', label,
// time}) and, optionally, an override entry for the base slot ({key:'snack', time, removed}) —
// the base slot can be given a time-of-day or removed entirely, same as any extra one.
function parseSnackConfig(profile) {
  let list = [];
  if (profile?.extra_snacks) {
    try {
      const parsed = JSON.parse(profile.extra_snacks);
      if (Array.isArray(parsed)) list = parsed;
    } catch {
      list = [];
    }
  }
  const baseOverride = list.find((s) => s && s.key === 'snack');
  const extras = list.filter((s) => s && typeof s.key === 'string' && s.key.startsWith('snack_') && typeof s.label === 'string' && s.label.trim());
  const slots = [];
  if (!baseOverride?.removed) {
    slots.push({ key: 'snack', label: null, time: baseOverride?.time ?? null, isBase: true });
  }
  for (const s of extras) slots.push({ key: s.key, label: s.label, time: s.time ?? null, isBase: false });
  return slots; // every currently-active snack slot (base + extras), in insertion order
}

// breakfast, any 'morning' snacks, lunch, any 'afternoon' snacks, dinner, any 'evening' snacks,
// then any snacks left untagged — mirrors the server's mealsFor() ordering.
function orderedMealKeys(snacks) {
  const byTime = (time) => snacks.filter((s) => s.time === time).map((s) => s.key);
  return ['breakfast', ...byTime('morning'), 'lunch', ...byTime('afternoon'), 'dinner', ...byTime('evening'), ...byTime(null)];
}

function defaultShare(key, snackCount) {
  if (key === 'breakfast') return 0.15;
  if (key === 'lunch') return 0.35;
  if (key === 'dinner') return 0.45;
  return snackCount > 0 ? 0.05 / snackCount : 0;
}

function parseMealShares(profile, snacks) {
  const allKeys = ['breakfast', 'lunch', 'dinner', ...snacks.map((s) => s.key)];
  if (profile?.meal_shares) {
    try {
      const parsed = JSON.parse(profile.meal_shares);
      if (allKeys.every((k) => typeof parsed[k] === 'number')) return parsed;
    } catch {
      // malformed — fall through to defaults
    }
  }
  const shares = {};
  for (const k of ['breakfast', 'lunch', 'dinner']) shares[k] = defaultShare(k, snacks.length);
  for (const s of snacks) shares[s.key] = defaultShare('snack', snacks.length);
  return shares;
}

function mealLabel(key, snacks, t) {
  if (['breakfast', 'lunch', 'dinner'].includes(key)) return t(`mealName.${key}`);
  const snack = snacks.find((s) => s.key === key);
  if (!snack) return key;
  return snack.isBase ? t('mealName.snack') : snack.label;
}

function iconForActivity(type) {
  if (type === 'force') return 'dumbbell';
  if (type === 'velo_ville') return 'bike';
  if (type === 'stepper') return 'footprints';
  if (type?.startsWith('marche')) return 'footprints';
  return 'activity';
}

// A small "Réglages" back-header, identical across every sub-screen.
function SubHeader({ title, onBack, t }) {
  return (
    <div className="meal-detail-header" style={{ marginBottom: 4 }}>
      <button type="button" className="meal-detail-back-btn" onClick={onBack} aria-label={t('meal.back')}>
        <Icon name="chevron-left" size={20} />
      </button>
      <div className="meal-detail-heading">
        <div className="day-nav-subtitle">{t('nav.settings')}</div>
        <div className="meal-detail-title" style={{ fontSize: 21 }}>{title}</div>
      </div>
    </div>
  );
}

export default function Settings({
  profile,
  summary,
  initialScreen,
  activityTypes,
  email,
  mustChangePassword,
  onRefreshSummary,
  onSaveProfile,
  onLogout,
}) {
  const { t, lang, setLang } = useLanguage();
  // Read once on mount — Settings unmounts when the tab changes, so a later deep-link arrives as a
  // fresh mount rather than a prop update on a live screen the user is already navigating.
  const [screen, setScreen] = useState(initialScreen || 'home');

  // --- Shared profile-field state (sourced once from `profile`, saved piecemeal per screen) ---
  const [bmr, setBmr] = useState('');
  const [bmrMethod, setBmrMethod] = useState('mifflin');
  const [metabolismSaved, setMetabolismSaved] = useState(false);
  // Which half of the screen is showing: the TDEE breakdown, or burned-vs-eaten for the day.
  const [tdeeTab, setTdeeTab] = useState('tdee');
  const [stepsPerDay, setStepsPerDay] = useState('');
  // Ce qu'un pas vaut en kcal, pour que le chiffre suive la saisie en direct.
  const [stepRate, setStepRate] = useState(null);
  useEffect(() => {
    if (screen !== 'metabolism') return;
    api.getSteps().then(setStepRate).catch(() => {});
  }, [screen, profile]);
  const [sex, setSex] = useState('');
  const [birthdate, setBirthdate] = useState('');
  const [restingHr, setRestingHr] = useState('');
  const [heightCm, setHeightCm] = useState('');
  const [weightKg, setWeightKg] = useState('');
  const [targetWeightKg, setTargetWeightKg] = useState('');
  const [bodyFatPct, setBodyFatPct] = useState('');
  const [proteinPct, setProteinPct] = useState(30);
  const [carbsPct, setCarbsPct] = useState(35);
  // Protéines et lipides en grammes : les glucides prennent le reste de la cible (server/macros.js).
  const [proteinG, setProteinG] = useState('');
  const [fatG, setFatG] = useState('');
  const [savingMacros, setSavingMacros] = useState(false);
  const [saving, setSaving] = useState(false);

  useEffect(() => {
    if (profile) {
      setBmr(profile.bmr);
      // NULL bmr_method means "choisir pour moi" — mirror the server's rule (server/tdee.js) so
      // the screen opens on the method actually in use rather than on an empty selection.
      setBmrMethod(profile.bmr_method || (profile.body_fat_pct != null ? 'katch' : 'mifflin'));
      setStepsPerDay(profile.steps_per_day ?? '');
      setSex(profile.sex || '');
      setBirthdate(profile.birthdate || '');
      setRestingHr(profile.resting_hr ?? '');
      setHeightCm(profile.height_cm ?? '');
      setWeightKg(profile.weight_kg ?? '');
      setTargetWeightKg(profile.target_weight_kg ?? '');
      setBodyFatPct(profile.body_fat_pct ?? '');
      setProteinPct(profile.protein_pct ?? 30);
      setProteinG(profile.protein_g ?? '');
      setFatG(profile.fat_g ?? '');
      setCarbsPct(profile.carbs_pct ?? 35);
    }
  }, [profile]);

  // The TDEE screen's EAT part is the day's logged activities, so it goes stale the moment one is
  // added from the Activités tab. Refreshing when the screen itself opens covers every way in —
  // the tab bar, the Réglages list, and the journal card's "Voir le détail", which sets the view
  // directly and so never passed through handleViewChange's refresh.
  useEffect(() => {
    if (screen === 'metabolism') onRefreshSummary?.();
  }, [screen, onRefreshSummary]);

  const fatPct = Math.max(0, 100 - proteinPct - carbsPct);

  async function saveMacros() {
    setSavingMacros(true);
    try {
      // Sans saisie, ce sont les grammes de l'ancienne répartition qui s'enregistrent : appuyer sur
      // Enregistrer sans rien toucher fige les chiffres affichés, il ne les remet pas à zéro.
      await onSaveProfile({
        protein_g: proteinG !== '' ? Number(proteinG) : Math.round((targetIntake * proteinPct) / 100 / 4),
        fat_g: fatG !== '' ? Number(fatG) : Math.round((targetIntake * fatPct) / 100 / 9),
      });
      setScreen('home');
    } finally {
      setSavingMacros(false);
    }
  }

  async function handleSaveInfo() {
    if (saving) return;
    setSaving(true);
    try {
      await onSaveProfile({
        sex: sex || null,
        birthdate: birthdate || null,
        resting_hr: restingHr !== '' ? Number(restingHr) : null,
      });
      setScreen('home');
    } finally {
      setSaving(false);
    }
  }

  async function handleSaveMeasurements() {
    if (saving) return;
    setSaving(true);
    try {
      await onSaveProfile({
        height_cm: heightCm !== '' ? Number(heightCm) : null,
        weight_kg: weightKg !== '' ? Number(weightKg) : undefined,
        target_weight_kg: targetWeightKg !== '' ? Number(targetWeightKg) : null,
        body_fat_pct: bodyFatPct !== '' ? Number(bodyFatPct) : null,
      });
      setScreen('home');
    } finally {
      setSaving(false);
    }
  }

  async function handleSaveMetabolism() {
    if (saving) return;
    setSaving(true);
    try {
      await onSaveProfile({
        bmr_method: bmrMethod,
        // Only meaningful for the 'manual' method, but saved either way so switching to manual
        // and back doesn't lose the number that was typed.
        bmr: Number(bmr) || 0,
        steps_per_day: stepsPerDay !== '' ? Number(stepsPerDay) : null,
      });
      // Stay put rather than jumping back to Réglages: onSaveProfile refreshes the summary, so the
      // total and its four parts visibly settle on their new values — which is the whole point of
      // having changed a method or a step count. Same pattern as the Repas du jour screen.
      setMetabolismSaved(true);
      setTimeout(() => setMetabolismSaved(false), 2500);
    } finally {
      setSaving(false);
    }
  }

  // --- Repas du jour screen state (per-meal kcal budget + en-cas slots, base included) ---
  const [mealKcal, setMealKcal] = useState({ breakfast: 0, snack: 0, lunch: 0, dinner: 0 });
  const [snacks, setSnacks] = useState([]);
  const [mealsSaved, setMealsSaved] = useState(false);
  const [editingTimeKey, setEditingTimeKey] = useState(null);
  // L'activité du jour va dans l'en-cas : les repas se répartissent alors la cible sans l'EAT, et
  // l'en-cas reçoit les kcal des séances en plus de sa part (voir server/mealBudget.js).
  const [eatToSnack, setEatToSnack] = useState(false);
  const [workoutProtein, setWorkoutProtein] = useState(30);
  const mealOrder = orderedMealKeys(snacks);
  const todayEat = summary?.tdeeBreakdown?.eat || 0;
  const mealsBase = (on, snackCount) =>
    Math.max(0, (summary?.targetIntake || 0) - (on && snackCount > 0 ? todayEat : 0));

  function toggleEatToSnack() {
    // Garder les parts, changer la base : les curseurs se recalent sur la nouvelle cible.
    const from = mealsBase(eatToSnack, snacks.length);
    const to = mealsBase(!eatToSnack, snacks.length);
    setMealKcal((v) => {
      const next = {};
      for (const k of Object.keys(v)) next[k] = from > 0 ? Math.round(((Number(v[k]) || 0) / from) * to) : 0;
      return next;
    });
    setEatToSnack((v) => !v);
  }

  useEffect(() => {
    if (profile && summary) {
      const snackList = parseSnackConfig(profile);
      const shares = parseMealShares(profile, snackList);
      setEatToSnack(!!profile.eat_to_snack);
      setWorkoutProtein(profile.workout_snack_protein_g ?? 30);
      const target = Math.max(0, (summary.targetIntake || 0) - (profile.eat_to_snack && snackList.length > 0 ? summary.tdeeBreakdown?.eat || 0 : 0));
      const next = {};
      for (const key of ['breakfast', 'lunch', 'dinner', ...snackList.map((s) => s.key)]) next[key] = Math.round(target * (shares[key] ?? 0));
      setSnacks(snackList);
      setMealKcal(next);
    }
  }, [profile, summary]);

  const mealKcalTotal = mealOrder.reduce((s, k) => s + (Number(mealKcal[k]) || 0), 0);

  function addSnack() {
    const key = `snack_${Date.now()}`;
    const n = snacks.length + 1; // "En-cas 2", "En-cas 3"... (base counts as "1")
    setSnacks((list) => [...list, { key, label: `${t('mealName.snack')} ${n}`, time: null, isBase: false }]);
    setMealKcal((v) => ({ ...v, [key]: 0 }));
  }

  function removeSnack(key) {
    setSnacks((list) => list.filter((s) => s.key !== key));
    setMealKcal((v) => {
      const next = { ...v };
      delete next[key];
      return next;
    });
  }

  function updateSnack(key, patch) {
    setSnacks((list) => list.map((s) => (s.key === key ? { ...s, ...patch } : s)));
  }

  async function handleSaveMeals() {
    if (saving) return;
    setSaving(true);
    try {
      const target = mealsBase(eatToSnack, snacks.length);
      const allKeys = ['breakfast', 'lunch', 'dinner', ...snacks.map((s) => s.key)];
      const shares = {};
      for (const key of allKeys) shares[key] = target > 0 ? (Number(mealKcal[key]) || 0) / target : 0;

      const baseSnack = snacks.find((s) => s.isBase);
      const extraPayload = snacks.filter((s) => !s.isBase).map((s) => ({ key: s.key, label: s.label, time: s.time }));
      const extra_snacks = baseSnack
        ? baseSnack.time
          ? [{ key: 'snack', time: baseSnack.time }, ...extraPayload]
          : extraPayload
        : [{ key: 'snack', removed: true }, ...extraPayload];

      await onSaveProfile({ meal_shares: shares, extra_snacks, eat_to_snack: eatToSnack, workout_snack_protein_g: Number(workoutProtein) || 0 });
      // Stay on this screen (rather than jumping back to Réglages) so adjustments can keep going.
      setMealsSaved(true);
      setTimeout(() => setMealsSaved(false), 2500);
    } finally {
      setSaving(false);
    }
  }

  // --- Goal screen state ---
  const [goalType, setGoalType] = useState('lose');
  const [pace, setPace] = useState(750);
  const [autoTarget, setAutoTarget] = useState(true);
  const [rebalance, setRebalance] = useState(false);
  const [rebalanceMode, setRebalanceMode] = useState('spread');
  const [manualKcal, setManualKcal] = useState('');
  const [savingGoal, setSavingGoal] = useState(false);

  useEffect(() => {
    if (profile) {
      setGoalType(profile.goal);
      if (profile.goal_kcal) setPace(profile.goal === 'gain' ? clampGain(profile.goal_kcal) : profile.goal_kcal);
      setAutoTarget(profile.manual_target_kcal == null);
      setRebalance(!!profile.rebalance_surplus);
      setRebalanceMode(profile.rebalance_mode === 'next_day' ? 'next_day' : 'spread');
      setManualKcal(profile.manual_target_kcal ?? '');
    }
  }, [profile]);

  // Les deux réglages n'ont pas la même échelle : passer de la sèche à la prise de masse repart
  // d'un surplus raisonnable plutôt que d'un excédent de 750 kcal.
  function selectGoalType(g) {
    setGoalType(g);
    if (g === 'gain' && (pace < GAIN_MIN || pace > GAIN_MAX)) setPace(GAIN_DEFAULT);
    if (g === 'lose' && !PACE_OPTIONS.includes(pace)) setPace(750);
  }

  async function handleSaveGoalScreen() {
    if (savingGoal) return;
    setSavingGoal(true);
    try {
      await onSaveProfile({
        goal: goalType,
        goal_kcal: goalType === 'gain' ? clampGain(pace) : pace,
        manual_target_kcal: autoTarget ? null : Number(manualKcal) || 0,
        rebalance_surplus: rebalance,
        rebalance_mode: rebalanceMode,
      });
      setScreen('home');
    } finally {
      setSavingGoal(false);
    }
  }

  // --- Water screen state ---
  const [defaultWaterMl, setDefaultWaterMl] = useState(700);
  const [waterGoalMl, setWaterGoalMl] = useState(4000);
  const [savingWater, setSavingWater] = useState(false);

  useEffect(() => {
    if (profile) {
      setDefaultWaterMl(profile.default_water_ml || 700);
      setWaterGoalMl(profile.water_goal_ml || 4000);
    }
  }, [profile]);

  async function handleSaveWaterScreen() {
    if (savingWater) return;
    setSavingWater(true);
    try {
      await onSaveProfile({ default_water_ml: defaultWaterMl, water_goal_ml: waterGoalMl });
      setScreen('home');
    } finally {
      setSavingWater(false);
    }
  }

  // --- Rest-between-sets screen state (one duration per rep range) ---
  const [restByReps, setRestByReps] = useState(() => parseRestByReps(null));
  const [savingRest, setSavingRest] = useState(false);

  useEffect(() => {
    if (profile) setRestByReps(parseRestByReps(profile));
  }, [profile]);

  function stepRest(range, delta) {
    setRestByReps((prev) => ({
      ...prev,
      [range]: Math.min(MAX_REST_SECONDS, Math.max(MIN_REST_SECONDS, (prev[range] || 0) + delta)),
    }));
  }

  async function handleSaveRestScreen() {
    if (savingRest) return;
    setSavingRest(true);
    try {
      await onSaveProfile({ rest_by_reps: restByReps });
      setScreen('home');
    } finally {
      setSavingRest(false);
    }
  }

  // --- Activity settings screen state ---
  const [activitySearch, setActivitySearch] = useState('');

  // --- Password screen ---
  const [currentPassword, setCurrentPassword] = useState('');
  const [newPassword, setNewPassword] = useState('');
  const [pwStatus, setPwStatus] = useState(null);
  const [pwLoading, setPwLoading] = useState(false);

  async function handleChangePassword() {
    if (newPassword.length < 8) {
      setPwStatus({ text: t('account.passwordTooShort'), error: true });
      return;
    }
    setPwLoading(true);
    setPwStatus(null);
    try {
      await api.changePassword(currentPassword, newPassword);
      setPwStatus({ text: t('account.passwordUpdated'), error: false });
      setCurrentPassword('');
      setNewPassword('');
    } catch (err) {
      setPwStatus({ text: err.message || t('account.passwordChangeFailed'), error: true });
    } finally {
      setPwLoading(false);
    }
  }

  if (!profile) return null;

  const initials = (email || '?').slice(0, 2).toUpperCase();
  const targetIntake = summary?.targetIntake;

  // --- Informations screen (sex + birthdate + resting heart rate) ---
  if (screen === 'info') {
    return (
      <div>
        <SubHeader title={t('settings.info')} onBack={() => setScreen('home')} t={t} />

        <h4 className="section-label" style={{ marginTop: 0 }}>{t('profile.sex')}</h4>
        <div className="type-list-row" style={{ marginTop: 0 }}>
          {SEX_KEYS.map((s) => (
            <button key={s} type="button" className={sex === s ? 'type-pill active' : 'type-pill'} onClick={() => setSex(s)}>
              {t(`profile.sex.${s}`)}
            </button>
          ))}
        </div>

        <h4 className="section-label">{t('profile.birthdate')}</h4>
        <div className="search-input-row">
          <input type="date" className="search-input" value={birthdate} onChange={(e) => setBirthdate(e.target.value)} />
        </div>

        <h4 className="section-label">
          {t('profile.restingHr')} <span style={{ textTransform: 'none', fontWeight: 400 }}>({t('profile.optional')})</span>
        </h4>
        <div className="search-input-row">
          <input type="number" min="25" max="120" step="1" inputMode="numeric" className="search-input" value={restingHr} onChange={(e) => setRestingHr(e.target.value)} />
          <span className="unit">bpm</span>
        </div>
        <p style={{ fontSize: 13, color: 'var(--text-muted)', marginTop: 6 }}>{t('profile.restingHrHint')}</p>

        <button
          type="button"
          className="meal-add-cta"
          style={{ marginTop: 20, marginBottom: 20 }}
          onClick={handleSaveInfo}
          disabled={saving}
        >
          <Icon name="check" size={20} />
          {saving ? t('addFood.saving') : t('meal.save')}
        </button>
      </div>
    );
  }

  // --- Poids & Mensurations screen ---
  if (screen === 'measurements') {
    return (
      <div>
        <SubHeader title={t('settings.measurements')} onBack={() => setScreen('home')} t={t} />

        <div style={{ display: 'flex', gap: 12 }}>
          <div style={{ flex: 1 }}>
            <h4 className="section-label" style={{ marginTop: 0 }}>{t('profile.height')}</h4>
            <div className="search-input-row">
              <input type="number" min="0" step="any" className="search-input" value={heightCm} onChange={(e) => setHeightCm(e.target.value)} />
              <span className="unit">cm</span>
            </div>
          </div>
          <div style={{ flex: 1 }}>
            <h4 className="section-label" style={{ marginTop: 0 }}>{t('profile.weight')}</h4>
            <div className="search-input-row">
              <input type="number" min="0" step="any" className="search-input" value={weightKg} onChange={(e) => setWeightKg(e.target.value)} />
              <span className="unit">kg</span>
            </div>
          </div>
        </div>

        <h4 className="section-label">{t('onboarding.targetWeight')}</h4>
        <div className="search-input-row">
          <input type="number" min="0" step="any" className="search-input" value={targetWeightKg} onChange={(e) => setTargetWeightKg(e.target.value)} />
          <span className="unit">kg</span>
        </div>

        <h4 className="section-label">
          {t('profile.bodyFat')} <span style={{ textTransform: 'none', fontWeight: 400 }}>({t('profile.optional')})</span>
        </h4>
        <div className="search-input-row">
          <input type="number" min="0" max="100" step="any" className="search-input" value={bodyFatPct} onChange={(e) => setBodyFatPct(e.target.value)} />
          <span className="unit">%</span>
        </div>

        <button
          type="button"
          className="meal-add-cta"
          style={{ marginTop: 20, marginBottom: 20 }}
          onClick={handleSaveMeasurements}
          disabled={saving}
        >
          <Icon name="check" size={20} />
          {saving ? t('addFood.saving') : t('meal.save')}
        </button>
      </div>
    );
  }

  // --- TDEE screen ---
  // BMR + NEAT + TEF + EAT. Only the step count (NEAT) and the manual-BMR escape hatch are typed
  // in; everything else is what the server computed for today, shown read-only so the screen can't
  // drift from the number the journal and the daily target actually use.
  if (screen === 'metabolism') {
    const breakdown = summary?.tdeeBreakdown;
    const parts = breakdown
      ? [
          { key: 'bmr', value: breakdown.bmr },
          { key: 'neat', value: breakdown.neat },
          { key: 'tef', value: breakdown.tef },
          { key: 'eat', value: breakdown.eat },
        ]
      : [];

    return (
      <div>
        <SubHeader title={t('balance.title')} onBack={() => setScreen('home')} t={t} />

        <div className="type-list-row" style={{ marginBottom: 4 }}>
          {['tdee', 'balance'].map((tab) => (
            <button
              key={tab}
              type="button"
              className={tdeeTab === tab ? 'type-pill active' : 'type-pill'}
              onClick={() => setTdeeTab(tab)}
            >
              {tab === 'tdee' ? t('balance.tabTdee') : t('balance.tabBalance')}
            </button>
          ))}
        </div>

        {tdeeTab === 'balance' && <EnergyBalance balance={summary?.energyBalance} />}

        {tdeeTab === 'tdee' && (
        <>
        <p className="hint" style={{ marginTop: -4 }}>{t('tdee.subtitle')}</p>

        {breakdown && (
          <div className="card tdee-total-card">
            <span className="tdee-total-label">{t('tdee.total')}</span>
            <b className="tdee-total-value">{breakdown.total}</b>
            <span className="tdee-total-unit">kcal</span>
            <div className="tdee-bar">
              {parts.map((p) => (
                <span
                  key={p.key}
                  className={`tdee-bar-seg tdee-seg-${p.key}`}
                  style={{ flexGrow: Math.max(0, p.value) }}
                />
              ))}
            </div>
            <div className="tdee-legend">
              {parts.map((p) => (
                <span key={p.key} className="tdee-legend-item">
                  <span className={`tdee-dot tdee-seg-${p.key}`} />
                  {t(`tdee.${p.key}`)} <b>{p.value}</b>
                </span>
              ))}
            </div>
          </div>
        )}

        {/* --- BMR --- */}
        <h4 className="section-label">
          {t('tdee.bmr')} <span className="tdee-part-full">{t('tdee.bmrFull')}</span>
        </h4>
        <p className="hint" style={{ marginTop: -4 }}>{t('tdee.bmrHint')}</p>
        <div className="settings-goal-card">
          {BMR_METHODS.map((method) => {
            const estimate = breakdown?.bmrOptions?.[method] ?? null;
            const unavailable = method !== 'manual' && estimate == null;
            return (
              <button
                key={method}
                type="button"
                className={bmrMethod === method ? 'tdee-method-row active' : 'tdee-method-row'}
                onClick={() => setBmrMethod(method)}
                disabled={unavailable}
              >
                <div className="tdee-method-text">
                  <span className="tdee-method-label">{t(`tdee.method.${method}`)}</span>
                  <span className="tdee-method-sub">
                    {unavailable ? t('tdee.methodUnavailable') : t(`tdee.method.${method}Sub`)}
                  </span>
                </div>
                {method === 'manual' ? (
                  <div className="search-input-row tdee-field" onClick={(e) => e.stopPropagation()}>
                    <input
                      type="number"
                      min="0"
                      step="any"
                      className="search-input"
                      value={bmr}
                      onChange={(e) => setBmr(e.target.value)}
                    />
                    <span className="unit">kcal</span>
                  </div>
                ) : (
                  <span className="tdee-method-value">{estimate != null ? `${estimate} kcal` : '—'}</span>
                )}
              </button>
            );
          })}
        </div>

        {/* --- NEAT --- */}
        <h4 className="section-label">
          {t('tdee.neat')} <span className="tdee-part-full">{t('tdee.neatFull')}</span>
          <span className="tdee-badge manual">{t('tdee.manual')}</span>
        </h4>
        <p className="hint" style={{ marginTop: -4 }}>{t('tdee.neatHint')}</p>
        <div className="settings-goal-card">
          <div className="tdee-input-row">
            <span className="settings-list-label">{t('tdee.steps')}</span>
            <div className="search-input-row tdee-field">
              <input
                type="number"
                min="0"
                max="100000"
                step="500"
                className="search-input"
                value={stepsPerDay}
                onChange={(e) => setStepsPerDay(e.target.value)}
              />
            </div>
          </div>
          {stepRate?.kcalPerStep > 0 ? (
            <div className="tdee-derived">
              = <b>{Math.round((Number(stepsPerDay) || 0) * stepRate.kcalPerStep)}</b> kcal
            </div>
          ) : (
            breakdown && (
              <div className="tdee-derived">
                = <b>{breakdown.neat}</b> kcal
              </div>
            )
          )}

        </div>

        {/* --- TEF --- */}
        <h4 className="section-label">
          {t('tdee.tef')} <span className="tdee-part-full">{t('tdee.tefFull')}</span>
          <span className="tdee-badge">{t('tdee.auto')}</span>
        </h4>
        <p className="hint" style={{ marginTop: -4 }}>{t('tdee.tefHint')}</p>
        <div className="settings-goal-card">
          <div className="tdee-input-row">
            <span className="settings-list-label">
              {breakdown ? `${breakdown.tefPct}% ${t('tdee.tefShare')}` : '—'}
            </span>
            <span className="tdee-method-value">{breakdown ? `${breakdown.tef} kcal` : '—'}</span>
          </div>
        </div>

        {/* --- EAT --- */}
        <h4 className="section-label">
          {t('tdee.eat')} <span className="tdee-part-full">{t('tdee.eatFull')}</span>
          <span className="tdee-badge">{t('tdee.auto')}</span>
        </h4>
        <p className="hint" style={{ marginTop: -4 }}>{t('tdee.eatHint')}</p>
        <div className="settings-goal-card">
          <div className="tdee-input-row">
            <span className="settings-list-label">
              {summary?.activities?.length > 0
                ? summary.activities.map((a) => activityLabel(a, activityTypes)).join(' · ')
                : t('tdee.eatEmpty')}
            </span>
            <span className="tdee-method-value">{breakdown ? `${breakdown.eat} kcal` : '—'}</span>
          </div>
        </div>

        <button
          type="button"
          className="meal-add-cta"
          style={{ marginTop: 20, marginBottom: 20 }}
          onClick={handleSaveMetabolism}
          disabled={saving}
        >
          <Icon name="check" size={20} />
          {saving ? t('addFood.saving') : t('meal.save')}
        </button>
        {metabolismSaved && (
          <p className="hint success" style={{ textAlign: 'center', marginTop: -12 }}>{t('tdee.saved')}</p>
        )}
        </>
        )}
      </div>
    );
  }

  // --- Repas du jour screen (per-meal kcal budget) ---
  if (screen === 'meals') {
    const target = mealsBase(eatToSnack, snacks.length);
    const eatGoesToSnack = eatToSnack && snacks.length > 0 && todayEat > 0;
    const onTarget = target > 0 && Math.abs(mealKcalTotal - target) <= 25;
    return (
      <div>
        <SubHeader title={t('settings.meals')} onBack={() => setScreen('home')} t={t} />
        <p className="hint" style={{ marginTop: -4 }}>{t('settings.mealsHint')}</p>

        <div className="settings-goal-card" style={{ marginBottom: 18 }}>
          <div className="settings-list-row" style={{ padding: '2px 0 8px', margin: 0 }} onClick={toggleEatToSnack}>
            <span className="settings-list-label">{t('settings.eatToSnack')}</span>
            <button
              type="button"
              className={eatToSnack ? 'toggle-switch on' : 'toggle-switch'}
              onClick={(e) => {
                e.stopPropagation();
                toggleEatToSnack();
              }}
              aria-pressed={eatToSnack}
            >
              <span className="toggle-switch-thumb" />
            </button>
          </div>
          <p className="hint" style={{ margin: 0 }}>
            {t(snacks.length > 0 ? 'settings.eatToSnackHint' : 'settings.eatToSnackNoSnack')}
          </p>
          {eatToSnack && snacks.length > 0 && (
            <div className="tdee-input-row" style={{ marginTop: 10 }}>
              <span className="settings-list-label">{t('settings.workoutProtein')}</span>
              <div className="search-input-row tdee-field">
                <input
                  type="number"
                  min="0"
                  max="150"
                  step="5"
                  className="search-input"
                  value={workoutProtein}
                  onChange={(e) => setWorkoutProtein(e.target.value)}
                />
                <span className="unit">g</span>
              </div>
            </div>
          )}
        </div>

        <div style={{ display: 'flex', flexDirection: 'column', gap: 18 }}>
          {mealOrder.map((key) => {
            const snack = snacks.find((s) => s.key === key) || null;
            const pct = target > 0 ? (mealKcal[key] / target) * 100 : 0;
            return (
              <div key={key}>
                <div style={{ display: 'flex', alignItems: 'center', justifyContent: 'space-between', marginBottom: 8 }}>
                  {snack && !snack.isBase ? (
                    <input
                      type="text"
                      value={snack.label}
                      onChange={(e) => updateSnack(key, { label: e.target.value })}
                      style={{ background: 'none', border: 0, padding: 0, fontSize: 14.5, fontWeight: 600, flex: 1 }}
                    />
                  ) : (
                    <span style={{ display: 'inline-flex', alignItems: 'center', gap: 8, fontSize: 14.5, fontWeight: 600 }}>
                      <Icon name={MEAL_ICONS[key] || 'apple'} size={17} color="var(--acc)" />
                      {mealLabel(key, snacks, t)}
                    </span>
                  )}
                  <span style={{ display: 'inline-flex', alignItems: 'center', gap: 10, flex: 'none' }}>
                    <b style={{ fontSize: 13.5 }}>{Math.round(mealKcal[key] || 0)} kcal</b>
                    {snack && eatGoesToSnack && (
                      <span style={{ fontSize: 12, color: 'var(--acc)' }}>
                        +{Math.round(todayEat / snacks.length)}
                      </span>
                    )}
                    <span style={{ fontSize: 12, color: 'var(--text-muted)', width: 34, textAlign: 'right' }}>{Math.round(pct)}%</span>
                    {snack && (
                      <button type="button" className="entry-icon-btn entry-delete-btn" style={{ width: 28, height: 28 }} onClick={() => removeSnack(key)} aria-label={t('planner.remove')}>
                        <Icon name="x" size={14} />
                      </button>
                    )}
                  </span>
                </div>
                <input
                  type="range"
                  className="gauge-slider"
                  min="0"
                  max={Math.max(target, 100)}
                  step="10"
                  value={mealKcal[key] || 0}
                  onChange={(e) => setMealKcal((v) => ({ ...v, [key]: e.target.value }))}
                  style={{ background: `linear-gradient(to right, var(--acc) ${pct}%, var(--ink-700, var(--border-subtle)) ${pct}%)` }}
                />
                {target > 0 && (() => {
                  // Les macros du repas suivent sa part, et l'en-cas reçoit ce que la séance du jour
                  // ajoute (que des glucides quand protéines et lipides sont fixés en grammes).
                  const m = mealMacros({
                    share: (Number(mealKcal[key]) || 0) / target,
                    base: target,
                    eat: eatGoesToSnack ? todayEat : 0,
                    snackCount: snacks.length,
                    isSnack: !!snack,
                    profile,
                    workoutProtein: Number(workoutProtein) || 0,
                  });
                  return (
                    <div className="hint" style={{ margin: '6px 0 0', fontSize: 12 }}>
                      {t('nutrient.protein')} {Math.round(m.protein)} g · {t('nutrient.carbs')} {Math.round(m.carbs)} g · {t('nutrient.fat')} {Math.round(m.fat)} g
                    </div>
                  );
                })()}
                {snack && (snack.time == null || editingTimeKey === key) ? (
                  <div className="type-list-row" style={{ marginTop: 8 }}>
                    {SNACK_TIMES.map((time) => (
                      <button
                        key={time}
                        type="button"
                        className={snack.time === time ? 'type-pill active' : 'type-pill'}
                        onClick={() => {
                          updateSnack(key, { time: snack.time === time ? null : time });
                          setEditingTimeKey(null);
                        }}
                      >
                        {t(`settings.snackTime.${time}`)}
                      </button>
                    ))}
                  </div>
                ) : snack ? (
                  <button
                    type="button"
                    className="filter-pill"
                    style={{ marginTop: 8 }}
                    onClick={() => setEditingTimeKey(key)}
                  >
                    <Icon name="clock" size={13} style={{ marginRight: 5, verticalAlign: -2 }} />
                    {t(`settings.snackTime.${snack.time}`)}
                  </button>
                ) : null}
              </div>
            );
          })}
        </div>

        <button
          type="button"
          className="recurring-feature-row"
          style={{ justifyContent: 'center', width: '100%', marginTop: 16, font: 'inherit', cursor: 'pointer' }}
          onClick={addSnack}
        >
          <Icon name="plus" size={18} color="var(--acc)" />
          <span className="recurring-feature-title" style={{ color: 'var(--acc)' }}>{t('settings.addSnack')}</span>
        </button>

        <div
          style={{
            display: 'flex',
            alignItems: 'center',
            justifyContent: 'space-between',
            background: 'var(--surface-card)',
            border: '1px solid var(--border-subtle)',
            borderRadius: 18,
            padding: '16px 18px',
            marginTop: 20,
          }}
        >
          <div>
            <div className="hint" style={{ margin: 0 }}>{t('settings.totalMeals')}</div>
            <div className="weight-value" style={{ fontSize: 22 }}>
              {mealKcalTotal} <span style={{ fontSize: 12, color: 'var(--text-muted)', fontWeight: 400 }}>/ {Math.round(target)} kcal</span>
            </div>
          </div>
          <span style={{ display: 'inline-flex', alignItems: 'center', gap: 6, fontSize: 12.5, fontWeight: 700, color: onTarget ? 'var(--success)' : 'var(--warning)' }}>
            <Icon name="circle-check" size={16} />
            {target > 0 ? Math.round((mealKcalTotal / target) * 100) : 0}%
          </span>
        </div>

        <button
          type="button"
          className="meal-add-cta"
          style={{ marginTop: 20, marginBottom: 20 }}
          onClick={handleSaveMeals}
          disabled={saving}
        >
          <Icon name="check" size={20} />
          {saving ? t('addFood.saving') : t('meal.save')}
        </button>
        {mealsSaved && <p className="hint success" style={{ textAlign: 'center', marginTop: -12 }}>{t('settings.mealsSaved')}</p>}
      </div>
    );
  }

  // --- Goal edit screen ---
  if (screen === 'goal') {
    return (
      <div>
        <SubHeader title={t('settings.goal')} onBack={() => setScreen('home')} t={t} />

        <h4 className="section-label" style={{ marginTop: 0 }}>{t('settings.goalType')}</h4>
        <div className="type-list-row">
          {GOAL_KEYS.map((g) => (
            <button key={g} type="button" className={goalType === g ? 'type-pill active' : 'type-pill'} onClick={() => selectGoalType(g)}>
              {t(`settings.goalType.${g}`)}
            </button>
          ))}
        </div>

        {goalType === 'gain' && (
          <>
            <h4 className="section-label">{t('settings.surplus')}</h4>
            <div className="settings-goal-card">
              <div className="qty-stepper-row">
                <button
                  type="button"
                  className="weight-minus-btn"
                  onClick={() => setPace((v) => clampGain(v - GAIN_STEP))}
                  disabled={pace <= GAIN_MIN}
                  aria-label="-25 kcal"
                >
                  <Icon name="minus" size={18} />
                </button>
                <div className="qty-stepper-value">
                  <span className="weight-value">+{pace}</span> <span className="rate">kcal / {t('settings.perDay')}</span>
                </div>
                <button
                  type="button"
                  className="weight-plus-btn qty-stepper-plus"
                  onClick={() => setPace((v) => clampGain(v + GAIN_STEP))}
                  disabled={pace >= GAIN_MAX}
                  aria-label="+25 kcal"
                >
                  <Icon name="plus" size={18} />
                </button>
              </div>
              <p className="hint" style={{ marginTop: 10, marginBottom: 0 }}>{t('settings.surplusHint')}</p>
            </div>
            <div className="settings-goal-card" style={{ marginTop: 10 }}>
              <div className="settings-list-row" style={{ padding: '2px 0 8px', margin: 0 }} onClick={() => setRebalance((v) => !v)}>
                <span className="settings-list-label">{t('settings.rebalance')}</span>
                <button
                  type="button"
                  className={rebalance ? 'toggle-switch on' : 'toggle-switch'}
                  onClick={(e) => {
                    e.stopPropagation();
                    setRebalance((v) => !v);
                  }}
                  aria-pressed={rebalance}
                >
                  <span className="toggle-switch-thumb" />
                </button>
              </div>
              {rebalance && (
                <div className="type-pills" style={{ display: 'flex', gap: 6, flexWrap: 'wrap', margin: '4px 0 8px' }}>
                  {['spread', 'next_day'].map((m) => (
                    <button
                      key={m}
                      type="button"
                      className={rebalanceMode === m ? 'type-pill active' : 'type-pill'}
                      onClick={() => setRebalanceMode(m)}
                    >
                      {t(`settings.rebalanceMode.${m}`)}
                    </button>
                  ))}
                </div>
              )}
              <p className="hint" style={{ margin: 0 }}>
                {t(rebalance && rebalanceMode === 'next_day' ? 'settings.rebalanceNextDayHint' : 'settings.rebalanceHint').replace('{kcal}', pace)}
              </p>
            </div>
          </>
        )}

        {goalType === 'lose' && (
          <>
            <h4 className="section-label">{t('settings.pace')}</h4>
            <div className="settings-goal-card">
              <div className="settings-goal-row">
                <b className="weight-value" style={{ fontSize: 20 }}>
                  {(pace / 1000).toFixed(2).replace(/\.?0+$/, '')} kg <span style={{ fontSize: 13, color: 'var(--text-muted)', fontWeight: 400 }}>/ {t('settings.perWeek')}</span>
                </b>
              </div>
              <div className="type-list-row" style={{ marginTop: 10 }}>
                {PACE_OPTIONS.map((p) => (
                  <button key={p} type="button" className={pace === p ? 'type-pill active' : 'type-pill'} onClick={() => setPace(p)}>
                    {p} kcal
                  </button>
                ))}
              </div>
            </div>
          </>
        )}

        <h4 className="section-label">{t('settings.dailyTarget')}</h4>
        <div className="settings-goal-card">
          <div
            className="settings-list-row"
            style={{ padding: '2px 0 14px', margin: 0 }}
            onClick={() => setAutoTarget((v) => !v)}
          >
            <span className="settings-list-label">{t('settings.autoTarget')}</span>
            <button
              type="button"
              className={autoTarget ? 'toggle-switch on' : 'toggle-switch'}
              onClick={(e) => {
                e.stopPropagation();
                setAutoTarget((v) => !v);
              }}
              aria-pressed={autoTarget}
            >
              <span className="toggle-switch-thumb" />
            </button>
          </div>
          {autoTarget ? (
            <div className="portion-tile-row" style={{ margin: 0 }}>
              <div className="portion-tile">
                <b>{targetIntake != null ? Math.round(targetIntake) : '—'}</b>
                <span>kcal</span>
              </div>
            </div>
          ) : (
            <div className="search-input-row" style={{ marginTop: 0 }}>
              <input
                type="number"
                min="0"
                step="10"
                className="search-input"
                value={manualKcal}
                onChange={(e) => setManualKcal(e.target.value)}
              />
              <span className="unit">kcal</span>
            </div>
          )}
        </div>

        <button
          type="button"
          className="meal-add-cta"
          style={{ marginTop: 20, marginBottom: 20 }}
          onClick={handleSaveGoalScreen}
          disabled={savingGoal}
        >
          <Icon name="check" size={20} />
          {savingGoal ? t('addFood.saving') : t('meal.save')}
        </button>
      </div>
    );
  }

  if (screen === 'water') {
    return (
      <div>
        <SubHeader title={t('settings.water')} onBack={() => setScreen('home')} t={t} />

        <h4 className="section-label" style={{ marginTop: 0 }}>{t('settings.waterDefault')}</h4>
        <div className="type-list-row">
          {WATER_ML_PRESETS.map((ml) => (
            <button
              key={ml}
              type="button"
              className={defaultWaterMl === ml ? 'type-pill active' : 'type-pill'}
              onClick={() => setDefaultWaterMl(ml)}
            >
              {ml >= 1000 ? `${ml / 1000}L` : `${ml}ml`}
            </button>
          ))}
        </div>

        <h4 className="section-label">{t('settings.waterGoal')}</h4>
        <div className="type-list-row">
          {WATER_GOAL_PRESETS.map((ml) => (
            <button
              key={ml}
              type="button"
              className={waterGoalMl === ml ? 'type-pill active' : 'type-pill'}
              onClick={() => setWaterGoalMl(ml)}
            >
              {ml / 1000}L
            </button>
          ))}
        </div>

        <button
          type="button"
          className="meal-add-cta"
          style={{ marginTop: 20, marginBottom: 20 }}
          onClick={handleSaveWaterScreen}
          disabled={savingWater}
        >
          <Icon name="check" size={20} />
          {savingWater ? t('addFood.saving') : t('meal.save')}
        </button>
      </div>
    );
  }

  if (screen === 'duplicates') {
    return (
      <div>
        <SubHeader title={t('settings.duplicates')} onBack={() => setScreen('home')} t={t} />
        <FoodDuplicates />
      </div>
    );
  }

  if (screen === 'notifications') {
    return (
      <div>
        <SubHeader title={t('settings.notifications')} onBack={() => setScreen('home')} t={t} />
        <NotificationSettings profile={profile} onSaveProfile={onSaveProfile} />
      </div>
    );
  }

  // --- Rest-between-sets screen ---
  if (screen === 'rest') {
    return (
      <div>
        <SubHeader title={t('settings.rest')} onBack={() => setScreen('home')} t={t} />

        <p className="hint">{t('settings.restHint')}</p>

        <h4 className="section-label">{t('settings.restPerRepRange')}</h4>
        <div className="settings-list-card">
          {REP_RANGE_OPTIONS.map((range) => (
            <div className="settings-list-row" key={range} style={{ cursor: 'default' }}>
              <span className="settings-list-icon">
                <Icon name="repeat-2" size={19} />
              </span>
              <span className="settings-list-label">
                {range === 'Max' ? t('settings.restRangeMax') : t('settings.restRangeReps').replace('{range}', range)}
              </span>
              <div style={{ display: 'flex', alignItems: 'center', gap: 8 }}>
                <button
                  type="button"
                  className="weight-minus-btn"
                  style={{ width: 32, height: 32 }}
                  onClick={() => stepRest(range, -REST_STEP_SECONDS)}
                  aria-label={t('meal.decrease')}
                >
                  <Icon name="minus" size={15} />
                </button>
                <span style={{ minWidth: 62, textAlign: 'center', fontWeight: 700, fontSize: 13.5 }}>
                  {formatRestLabel(restByReps[range])}
                </span>
                <button
                  type="button"
                  className="weight-plus-btn"
                  style={{ width: 32, height: 32 }}
                  onClick={() => stepRest(range, REST_STEP_SECONDS)}
                  aria-label={t('meal.increase')}
                >
                  <Icon name="plus" size={15} />
                </button>
              </div>
            </div>
          ))}
        </div>

        <button
          type="button"
          className="meal-add-cta"
          style={{ marginTop: 20, marginBottom: 20 }}
          onClick={handleSaveRestScreen}
          disabled={savingRest}
        >
          <Icon name="check" size={20} />
          {savingRest ? t('addFood.saving') : t('meal.save')}
        </button>
      </div>
    );
  }

  // --- Custom activities screen ---
  if (screen === 'activities') {
    const filtered = activityTypes.filter((a) =>
      t(`activityType.${a.type}`).toLowerCase().includes(activitySearch.trim().toLowerCase())
    );
    return (
      <div>
        <SubHeader title={t('activitySettings.title')} onBack={() => setScreen('home')} t={t} />

        <p className="hint">{t('activitySettings.hint')}</p>

        <div className="search-input-row">
          <Icon name="search" size={18} color="var(--text-muted)" />
          <input
            type="text"
            className="search-input"
            placeholder={t('activityLog.searchActivity')}
            value={activitySearch}
            onChange={(e) => setActivitySearch(e.target.value)}
          />
        </div>

        <h4 className="section-label">{t('settings.allActivities')}</h4>
        <div className="settings-list-card">
          {filtered.map((a) => (
            <div className="settings-list-row" key={a.type} style={{ cursor: 'default' }}>
              <span className="settings-list-icon">
                <Icon name={iconForActivity(a.type)} size={19} />
              </span>
              <span className="settings-list-label">{t(`activityType.${a.type}`)}</span>
              <span className="settings-list-value">
                {a.net_kcal_per_hour} <span style={{ fontSize: 12, color: 'var(--text-muted)' }}>kcal/h</span>
              </span>
            </div>
          ))}
        </div>

        {activityTypes[0]?.resting_kcal_per_hour != null && (
          <p className="hint">
            {t('activitySettings.restingNote').replace('{value}', activityTypes[0].resting_kcal_per_hour)}
          </p>
        )}
      </div>
    );
  }

  // --- Macros screen ---
  // Protéines et lipides se règlent en grammes et ne bougent plus ; les glucides prennent ce qui
  // reste de la cible. Un jour de grosse séance, seuls les glucides montent.
  if (screen === 'macros') {
    // Sans grammes enregistrés, l'écran part de ce que donnait l'ancienne répartition en %, pour
    // qu'on ajuste à partir de ses chiffres actuels plutôt que de cases vides.
    const proteinValue = proteinG !== '' ? Number(proteinG) || 0 : Math.round((targetIntake * proteinPct) / 100 / 4);
    const fatValue = fatG !== '' ? Number(fatG) || 0 : Math.round((targetIntake * fatPct) / 100 / 9);
    const carbsKcal = targetIntake - proteinValue * 4 - fatValue * 9;
    const carbsG = Math.max(0, Math.round(carbsKcal / 4));
    const fits = carbsKcal >= 0;
    const rows = [
      { key: 'protein', label: t('nutrient.protein'), color: 'var(--macro-protein)', input: proteinG !== '' ? proteinG : proteinValue, kcal: proteinValue * 4, onChange: setProteinG },
      { key: 'fat', label: t('nutrient.fat'), color: 'var(--macro-fat)', input: fatG !== '' ? fatG : fatValue, kcal: fatValue * 9, onChange: setFatG },
      { key: 'carbs', label: t('nutrient.carbs'), color: 'var(--macro-carb)', kcal: Math.max(0, carbsKcal) },
    ];
    return (
      <div>
        <SubHeader title={t('settings.macros')} onBack={() => setScreen('home')} t={t} />

        <p className="hint">{t('settings.macrosGramsHint')}</p>

        <div style={{ display: 'flex', flexDirection: 'column', gap: 14, marginTop: 12 }}>
          {rows.map((m) => (
            <div key={m.key}>
              <div style={{ display: 'flex', alignItems: 'center', justifyContent: 'space-between', marginBottom: 8 }}>
                <span style={{ display: 'inline-flex', alignItems: 'center', gap: 8, fontSize: 14.5, fontWeight: 600 }}>
                  <i style={{ width: 10, height: 10, borderRadius: 3, background: m.color, display: 'inline-block' }} />
                  {m.label}
                </span>
                <span style={{ fontSize: 13, color: 'var(--text-secondary)' }}>
                  {Math.round(m.kcal)} kcal{targetIntake > 0 ? ` · ${Math.round((m.kcal / targetIntake) * 100)}%` : ''}
                </span>
              </div>
              <div className="search-input-row" style={{ marginTop: 0 }}>
                {m.onChange ? (
                  <input
                    type="number"
                    min="0"
                    max="600"
                    step="1"
                    inputMode="numeric"
                    className="search-input"
                    value={m.input}
                    onChange={(e) => m.onChange(e.target.value)}
                  />
                ) : (
                  // Les glucides ne se saisissent pas : ils sont le reste, et se recalculent à
                  // chaque frappe au-dessus.
                  <span className="search-input" style={{ display: 'flex', alignItems: 'center', fontWeight: 700 }}>
                    {carbsG}
                  </span>
                )}
                <span className="unit">g</span>
              </div>
            </div>
          ))}
        </div>

        <div
          style={{
            display: 'flex',
            alignItems: 'center',
            justifyContent: 'space-between',
            background: 'var(--surface-card)',
            border: '1px solid var(--border-subtle)',
            borderRadius: 18,
            padding: '16px 18px',
            marginTop: 22,
          }}
        >
          <div>
            <div className="hint" style={{ margin: 0 }}>{t('onboarding.totalMacros')}</div>
            <div className="weight-value" style={{ fontSize: 22 }}>
              {Math.round(targetIntake)} <span style={{ fontSize: 12, color: 'var(--text-muted)', fontWeight: 400 }}>kcal</span>
            </div>
          </div>
          <span style={{ display: 'inline-flex', alignItems: 'center', gap: 6, fontSize: 12.5, fontWeight: 700, color: fits ? 'var(--success)' : 'var(--danger)' }}>
            <Icon name="circle-check" size={16} />
            {fits ? t('settings.macrosFit') : t('settings.macrosTooMuch')}
          </span>
        </div>

        <button type="button" className="meal-add-cta" style={{ marginTop: 20, marginBottom: 12 }} onClick={saveMacros} disabled={savingMacros}>
          <Icon name="check" size={20} />
          {savingMacros ? t('addFood.saving') : t('meal.save')}
        </button>
      </div>
    );
  }

  // --- Password screen ---
  if (screen === 'password') {
    return (
      <div>
        <SubHeader title={t('account.changePassword')} onBack={() => setScreen('home')} t={t} />

        {mustChangePassword && <p className="hint error">{t('account.mustChangePassword')}</p>}

        <h4 className="section-label" style={{ marginTop: 0 }}>{t('account.currentPassword')}</h4>
        <input type="password" className="wide" value={currentPassword} onChange={(e) => setCurrentPassword(e.target.value)} autoComplete="current-password" />
        <h4 className="section-label">{t('account.newPassword')}</h4>
        <input type="password" className="wide" value={newPassword} onChange={(e) => setNewPassword(e.target.value)} autoComplete="new-password" />

        <button type="button" className="meal-add-cta" style={{ marginTop: 20, marginBottom: 12 }} onClick={handleChangePassword} disabled={pwLoading}>
          <Icon name="check" size={20} />
          {pwLoading ? t('common.saving') : t('account.changePassword')}
        </button>
        {pwStatus && <p className={pwStatus.error ? 'hint error' : 'hint success'}>{pwStatus.text}</p>}
      </div>
    );
  }

  // --- Home screen ---
  return (
    <div>
      <h1>{t('nav.settings')}</h1>

      <h4 className="section-label" style={{ marginTop: 4 }}>{t('settings.profileGroupLabel')}</h4>
      <div className="settings-list-card">
        <button type="button" className="settings-list-row" onClick={() => setScreen('info')}>
          <span className="settings-list-icon">
            <Icon name="user" size={19} />
          </span>
          <span className="settings-list-label">{t('settings.info')}</span>
          <Icon name="chevron-right" size={18} color="var(--text-muted)" />
        </button>
        <button type="button" className="settings-list-row" onClick={() => setScreen('measurements')}>
          <span className="settings-list-icon">
            <Icon name="scale" size={19} />
          </span>
          <span className="settings-list-label">{t('settings.measurements')}</span>
          <Icon name="chevron-right" size={18} color="var(--text-muted)" />
        </button>
        <button type="button" className="settings-list-row" onClick={() => setScreen('goal')}>
          <span className="settings-list-icon">
            <Icon name="target" size={19} />
          </span>
          <span className="settings-list-label">{t('settings.goal')}</span>
          <Icon name="chevron-right" size={18} color="var(--text-muted)" />
        </button>
        <button type="button" className="settings-list-row" onClick={() => setScreen('metabolism')}>
          <span className="settings-list-icon">
            <Icon name="flame" size={19} />
          </span>
          <span className="settings-list-label">{t('settings.metabolism')}</span>
          {summary?.tdeeBreakdown && (
            <span className="settings-list-value">{summary.tdeeBreakdown.total} kcal</span>
          )}
          <Icon name="chevron-right" size={18} color="var(--text-muted)" />
        </button>
        <button type="button" className="settings-list-row" onClick={() => setScreen('meals')}>
          <span className="settings-list-icon">
            <Icon name="utensils" size={19} />
          </span>
          <span className="settings-list-label">{t('settings.meals')}</span>
          <Icon name="chevron-right" size={18} color="var(--text-muted)" />
        </button>
        <button type="button" className="settings-list-row" onClick={() => setScreen('macros')}>
          <span className="settings-list-icon">
            <Icon name="chart-pie" size={19} />
          </span>
          <span className="settings-list-label">{t('settings.macros')}</span>
          <Icon name="chevron-right" size={18} color="var(--text-muted)" />
        </button>
        <button type="button" className="settings-list-row" onClick={() => setScreen('water')}>
          <span className="settings-list-icon">
            <Icon name="droplet" size={19} />
          </span>
          <span className="settings-list-label">{t('settings.water')}</span>
          <Icon name="chevron-right" size={18} color="var(--text-muted)" />
        </button>
      </div>

      <h4 className="section-label" style={{ marginTop: 18 }}>{t('settings.preferences')}</h4>
      <div className="settings-list-card">
        <button type="button" className="settings-list-row" onClick={() => setScreen('duplicates')}>
          <span className="settings-list-icon">
            <Icon name="copy" size={19} />
          </span>
          <span className="settings-list-label">{t('settings.duplicates')}</span>
          <Icon name="chevron-right" size={18} color="var(--text-muted)" />
        </button>
        <button type="button" className="settings-list-row" onClick={() => setScreen('notifications')}>
          <span className="settings-list-icon">
            <Icon name="bell" size={19} />
          </span>
          <span className="settings-list-label">{t('settings.notifications')}</span>
          <Icon name="chevron-right" size={18} color="var(--text-muted)" />
        </button>
        <div className="settings-list-row" style={{ cursor: 'default' }}>
          <span className="settings-list-icon">
            <Icon name="languages" size={19} />
          </span>
          <span className="settings-list-label">{t('account.language')}</span>
          <select value={lang} onChange={(e) => setLang(e.target.value)} style={{ background: 'none', border: 0, color: 'var(--text-muted)', fontSize: 13.5 }}>
            <option value="fr">Français</option>
            <option value="en">English</option>
          </select>
        </div>
        <div className="settings-list-row" style={{ cursor: 'default' }}>
          <span className="settings-list-icon">
            <Icon name="ruler" size={19} />
          </span>
          <span className="settings-list-label">{t('settings.units')}</span>
          <span className="settings-list-value">{t('settings.unitsValue')}</span>
        </div>
      </div>

      <button
        type="button"
        className="settings-list-row"
        style={{ marginTop: 14, background: 'var(--surface-card)', border: '1px solid var(--border-subtle)', borderRadius: 18 }}
        onClick={() => setScreen('activities')}
      >
        <span className="settings-list-icon" style={{ background: 'rgba(245,194,107,0.15)', color: 'var(--warning)' }}>
          <Icon name="activity" size={19} />
        </span>
        <span className="settings-list-label">{t('activitySettings.title')}</span>
        <span className="settings-list-value">{activityTypes.length}</span>
        <Icon name="chevron-right" size={18} color="var(--text-muted)" />
      </button>

      <button
        type="button"
        className="settings-list-row"
        style={{ marginTop: 10, background: 'var(--surface-card)', border: '1px solid var(--border-subtle)', borderRadius: 18 }}
        onClick={() => setScreen('rest')}
      >
        <span className="settings-list-icon" style={{ background: 'rgba(245,194,107,0.15)', color: 'var(--warning)' }}>
          <Icon name="timer" size={19} />
        </span>
        <span className="settings-list-label">{t('settings.rest')}</span>
        <Icon name="chevron-right" size={18} color="var(--text-muted)" />
      </button>

      <div className="settings-profile-card" style={{ marginTop: 14 }}>
        <span className="settings-avatar">{initials}</span>
        <div className="settings-profile-body">
          <div className="settings-profile-name">{email.split('@')[0]}</div>
          <div className="settings-profile-email">{email}</div>
        </div>
        <button type="button" className="entry-icon-btn" onClick={() => setScreen('info')} aria-label={t('recipeList.edit')}>
          <Icon name="pencil" size={19} />
        </button>
      </div>

      <h4 className="section-label" style={{ marginTop: 18 }}>{t('account.title')}</h4>
      <div className="settings-list-card">
        <button type="button" className="settings-list-row" onClick={() => setScreen('password')}>
          <span className="settings-list-icon">
            <Icon name="key" size={19} />
          </span>
          <span className="settings-list-label">{t('account.changePassword')}</span>
          {mustChangePassword && <span className="settings-list-value" style={{ color: 'var(--danger)' }}>!</span>}
          <Icon name="chevron-right" size={18} color="var(--text-muted)" />
        </button>
      </div>

      <button type="button" className="settings-logout-btn" style={{ marginTop: 18, marginBottom: 20 }} onClick={onLogout}>
        <Icon name="log-out" size={19} />
        {t('account.logout')}
      </button>
    </div>
  );
}
