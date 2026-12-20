import 'dotenv/config';
import path from 'path';
import fs from 'fs';
import { fileURLToPath } from 'url';
import express from 'express';
import cors from 'cors';
import multer from 'multer';
import session from 'express-session';
import db, { NUTRIENT_KEYS, DEFAULT_ACTIVITY_SETTINGS } from './db.js';
import { SqliteSessionStore, LEGACY_MARKER, hashPassword, verifyPassword, requireAuth } from './auth.js';
import { importRecipeFromText, generateRecipeForTarget } from './recipeImport.js';
import { lookupBarcode, searchFoodsOnline } from './foodLookup.js';
import { parseFoodText } from './foodTextParse.js';
import { parseFoodPhoto } from './foodPhotoParse.js';
import { buildMicroList, MICRO_REFERENCE, NUTRIENT_SUGGESTIONS, SUPPLEMENT_SUGGESTIONS, hasDailyGoal, COMMON_FOODS } from './nutrientReference.js';
import { estimateMissingNutrients, estimateNutrientsForFood } from './nutrientEstimation.js';
import { classifyFoodsBatch, classifyFood, classifyIngredientsBatch } from './microbiomeClassification.js';
import { computeTdee, computeBmr, neatFromSteps, BMR_METHODS, ageFromBirthdate } from './tdee.js';
import { grossKcalPerHour, netKcalPerHour } from './activityMets.js';
import { bandFor, categoryFor, suggestedGoal, trend as vo2maxTrend } from './vo2maxReference.js';
import { computeEnergyBalance as energyBalanceFor } from './energyBalance.js';
import { macroTargets, usesGrams } from './macros.js';
import { mealBudgets, workoutSnackProtein } from './mealBudget.js';
import { rebalanceDebt, rebalancedSurplus, nextDayPayback, REBALANCE_MODES, REBALANCE_WINDOW_DAYS } from './rebalance.js';
import webpush from 'web-push';
import { buildRestDoneMessage, isValidRestSeconds, isWorthSending } from './restTimer.js';
import { BASE_FOODS, groupOfCategory } from './baseFoods.js';
import { findDuplicateGroups, pickSurvivor } from './foodDuplicates.js';
import { recipeWeight } from './recipeWeight.js';
import { MAIL_ENABLED, isMailReady, sendMail, verifyMailer } from './mailer.js';
import {
  TOKEN_TTL_MS,
  REQUEST_WINDOW_MS,
  generateToken,
  hashToken,
  isTokenUsable,
  isRateLimited,
  tokensMatch,
  buildResetUrl,
  buildResetEmail,
} from './passwordReset.js';
import {
  localNow,
  slotsDueAt,
  supplementsForSlot,
  buildReminderMessage,
  isValidTime,
  isRepeatDue,
} from './reminders.js';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
// DATA_DIR points at a mounted persistent volume in production (e.g. Railway) so uploaded
// photos survive redeploys — the container filesystem itself is ephemeral and gets wiped otherwise.
const DATA_DIR = process.env.DATA_DIR || __dirname;
const UPLOADS_DIR = path.join(DATA_DIR, 'uploads');
const WEIGHT_PHOTOS_DIR = path.join(UPLOADS_DIR, 'weight-photos');
fs.mkdirSync(WEIGHT_PHOTOS_DIR, { recursive: true });

const weightPhotoStorage = multer.diskStorage({
  destination: (req, file, cb) => cb(null, WEIGHT_PHOTOS_DIR),
  filename: (req, file, cb) => {
    const ext = path.extname(file.originalname) || '.jpg';
    cb(null, `${Date.now()}-${Math.round(Math.random() * 1e9)}${ext}`);
  },
});
const uploadWeightPhotos = multer({ storage: weightPhotoStorage });
// Food photos are only ever sent to the vision model for analysis, never persisted — memory
// storage keeps them out of the disk/volume entirely.
const uploadFoodPhoto = multer({ storage: multer.memoryStorage(), limits: { fileSize: 10 * 1024 * 1024 } });

// Maps a recipe ingredient's French field name to the canonical nutrient key.
const INGREDIENT_NUTRIENT_FIELDS = {
  fiber: 'fibres',
  sodium: 'sodium',
  potassium: 'potassium',
  magnesium: 'magnesium',
  calcium: 'calcium',
  zinc: 'zinc',
  iron: 'fer',
  selenium: 'selenium',
  iodine: 'iode',
  vitamin_c: 'vitamine_c',
  vitamin_a: 'vitamine_a',
  vitamin_d: 'vitamine_d',
  vitamin_e: 'vitamine_e',
  vitamin_k: 'vitamine_k',
  folate: 'folates',
  b12: 'b12',
  choline: 'choline',
  omega3: 'omega3',
  caffeine: 'cafeine',
};

const IS_PROD = process.env.NODE_ENV === 'production';

const app = express();
// Railway/Fly terminate HTTPS in front of this process and forward plain HTTP — without
// trust proxy, Express never sees the request as secure, so a `secure` cookie would silently
// never get set and every request would look logged-out.
if (IS_PROD) app.set('trust proxy', 1);

// credentials: true + an explicit origin (not '*') is required for the session cookie to
// actually reach the browser — only matters in dev, where the Vite dev server (5173) and this
// API (4000) are different origins. In production the built frontend is served from this same
// Express app (see the static-file block near the bottom), so every request is same-origin and
// CORS doesn't come into play at all.
app.use(
  cors({
    origin: process.env.CLIENT_ORIGIN || 'http://localhost:5173',
    credentials: true,
  })
);
app.use(express.json());
app.use('/uploads', express.static(UPLOADS_DIR));

app.use(
  session({
    store: new SqliteSessionStore(db),
    secret: process.env.SESSION_SECRET || 'fittrack-dev-secret-change-me-in-prod',
    resave: false,
    saveUninitialized: false,
    cookie: {
      httpOnly: true,
      sameSite: 'lax',
      secure: IS_PROD, // dev is plain http (no secure cookie possible); prod is always behind HTTPS
      maxAge: 30 * 24 * 60 * 60 * 1000,
    },
  })
);

// --- Auth ---
function normalizeEmail(email) {
  return String(email || '').trim().toLowerCase();
}

// A brand-new account needs a profile row (computeSummary reads it unconditionally) and a set
// of activity kcal/hour rates — the legacy account got these from the pre-auth schema, but a
// fresh signup has neither until seeded here.
function seedDefaultUserData(userId) {
  db.prepare(
    `INSERT OR IGNORE INTO profile (user_id, bmr, daily_movement_kcal, digestion_kcal, weight_kg, goal, goal_kcal)
     VALUES (?, 1800, 250, 150, 70, 'lose', 500)`
  ).run(userId);
  // unit / sec_per_100m travel with the seed: without them a brand-new account gets every Hyrox
  // station back in minutes, and the distance entry silently does nothing.
  const upsertSetting = db.prepare(
    `INSERT OR IGNORE INTO activity_settings (user_id, type, label, kcal_per_hour, unit, sec_per_100m)
     VALUES (?, ?, ?, ?, ?, ?)`
  );
  for (const s of DEFAULT_ACTIVITY_SETTINGS) {
    upsertSetting.run(userId, s.type, s.label, s.kcal_per_hour, s.unit || 'minutes', s.sec_per_100m ?? null);
  }
}

app.post('/api/auth/register', (req, res) => {
  const email = normalizeEmail(req.body.email);
  const password = String(req.body.password || '');
  if (!email || password.length < 8) {
    return res.status(400).json({ error: 'Email et mot de passe (8 caractères minimum) requis.' });
  }
  const existing = db.prepare('SELECT id FROM users WHERE email = ?').get(email);
  if (existing) {
    return res.status(409).json({ error: 'Cet email est déjà utilisé.' });
  }
  const result = db
    .prepare('INSERT INTO users (email, password_hash, onboarding_completed) VALUES (?, ?, 0)')
    .run(email, hashPassword(password));
  seedDefaultUserData(result.lastInsertRowid);
  req.session.userId = result.lastInsertRowid;
  res.status(201).json({ id: result.lastInsertRowid, email, onboardingCompleted: false });
});

app.post('/api/auth/login', (req, res) => {
  const email = normalizeEmail(req.body.email);
  const password = String(req.body.password || '');
  const user = db.prepare('SELECT * FROM users WHERE email = ?').get(email);
  if (!user || !verifyPassword(password, user.password_hash)) {
    return res.status(401).json({ error: 'Email ou mot de passe incorrect.' });
  }
  req.session.userId = user.id;
  res.json({ id: user.id, email: user.email, mustChangePassword: !!user.must_change_password, onboardingCompleted: !!user.onboarding_completed });
});

app.post('/api/auth/logout', (req, res) => {
  req.session.destroy(() => res.status(204).end());
});

app.get('/api/auth/me', (req, res) => {
  if (!req.session.userId) return res.status(401).json({ error: 'Non authentifié' });
  const user = db.prepare('SELECT id, email, must_change_password, onboarding_completed FROM users WHERE id = ?').get(req.session.userId);
  if (!user) return res.status(401).json({ error: 'Non authentifié' });
  res.json({ id: user.id, email: user.email, mustChangePassword: !!user.must_change_password, onboardingCompleted: !!user.onboarding_completed });
});

app.post('/api/auth/complete-onboarding', requireAuth, (req, res) => {
  db.prepare('UPDATE users SET onboarding_completed = 1 WHERE id = ?').run(req.session.userId);
  res.status(204).end();
});

// One-time claim of the pre-auth "legacy" account (id 1, seeded in db.js — see LEGACY_MARKER)
// that holds all data created before login existed. Sets a real email/password on it, turning
// it from an unloginable placeholder into the owner's actual account — no temp password ever
// has to be typed into this chat.
app.post('/api/auth/claim-legacy', (req, res) => {
  const email = normalizeEmail(req.body.email);
  const password = String(req.body.password || '');
  if (!email || password.length < 8) {
    return res.status(400).json({ error: 'Email et mot de passe (8 caractères minimum) requis.' });
  }
  const legacy = db.prepare('SELECT * FROM users WHERE id = 1 AND password_hash = ?').get(LEGACY_MARKER);
  if (!legacy) {
    return res.status(409).json({ error: 'Le compte historique a déjà été réclamé.' });
  }
  const emailTaken = db.prepare('SELECT id FROM users WHERE email = ? AND id != 1').get(email);
  if (emailTaken) {
    return res.status(409).json({ error: 'Cet email est déjà utilisé.' });
  }
  db.prepare('UPDATE users SET email = ?, password_hash = ?, must_change_password = 0 WHERE id = 1').run(
    email,
    hashPassword(password)
  );
  seedDefaultUserData(1); // no-op via INSERT OR IGNORE — the legacy account already has these from the migration
  req.session.userId = 1;
  const user = db.prepare('SELECT onboarding_completed FROM users WHERE id = 1').get();
  res.json({ id: 1, email, onboardingCompleted: !!user.onboarding_completed });
});

app.get('/api/auth/legacy-status', (req, res) => {
  const legacy = db.prepare('SELECT id FROM users WHERE id = 1 AND password_hash = ?').get(LEGACY_MARKER);
  res.json({ claimed: !legacy });
});

// --- Mot de passe oublié ---
// Whether the login screen should offer the link at all. Public, and deliberately says nothing
// beyond yes/no: it is read before anyone has authenticated.
app.get('/api/auth/mail-status', (req, res) => {
  res.json({ enabled: isMailReady() });
});

// Reaching this flow means being logged out, so none of it can sit behind requireAuth. Email is
// the channel because it is the only one that works from a device the user has never used and
// has not enabled notifications on — which is precisely the situation someone locked out is in.

// Where the reset link points. Railway serves the app and the API from one origin, so the request
// itself knows the answer; APP_BASE_URL exists for a split deployment, where it would not.
function appBaseUrl(req) {
  if (process.env.APP_BASE_URL) return process.env.APP_BASE_URL;
  return `${req.protocol}://${req.get('host')}`;
}

// Deliberately identical whether or not the address belongs to an account: an endpoint that says
// "unknown email" is an endpoint that confirms which addresses have accounts here.
const RESET_REQUESTED = {
  message: "Si un compte existe avec cette adresse, un lien de réinitialisation vient d'être envoyé.",
};

app.post('/api/auth/forgot-password', async (req, res) => {
  if (!MAIL_ENABLED) return res.status(503).json({ error: "L'envoi d'email n'est pas configuré sur le serveur." });
  const email = normalizeEmail(req.body?.email);
  if (!email) return res.status(400).json({ error: 'Email requis.' });

  const user = db.prepare('SELECT id, email, password_hash FROM users WHERE email = ?').get(email);
  // The legacy placeholder has no owner and no real password to reset — it is claimed, not
  // recovered (see /api/auth/claim-legacy).
  if (!user || user.password_hash === LEGACY_MARKER) return res.json(RESET_REQUESTED);

  const now = Date.now();
  const recent = db
    .prepare('SELECT COUNT(*) AS n FROM password_resets WHERE user_id = ? AND created_at_ms > ?')
    .get(user.id, now - REQUEST_WINDOW_MS).n;
  // Silently, and with the same body as success: telling the sender they have been throttled
  // tells them the address exists.
  if (isRateLimited(recent)) return res.json(RESET_REQUESTED);

  // Any link already outstanding stops working now. Asking again is what someone does when they
  // think the first link went astray, and two live links is twice the surface for one recovery.
  db.prepare("UPDATE password_resets SET used_at = datetime('now') WHERE user_id = ? AND used_at IS NULL").run(user.id);

  const token = generateToken();
  db.prepare(
    'INSERT INTO password_resets (user_id, token_hash, expires_at_ms, created_at_ms) VALUES (?, ?, ?, ?)'
  ).run(user.id, hashToken(token), now + TOKEN_TTL_MS, now);

  const mail = buildResetEmail({ url: buildResetUrl(appBaseUrl(req), token) });
  try {
    await sendMail({ to: user.email, ...mail });
  } catch (err) {
    console.error('Password reset email failed:', err.message);
    // The row is burned rather than left live: the user is about to be told to try again, and a
    // token nobody received must not stay valid for the hour.
    db.prepare("UPDATE password_resets SET used_at = datetime('now') WHERE token_hash = ?").run(hashToken(token));
    return res.status(502).json({ error: "L'email n'a pas pu être envoyé. Réessaie dans un instant." });
  }
  res.json(RESET_REQUESTED);
});

// Lets the app show the "choose a new password" form only when the link is actually good, rather
// than after the user has typed a password twice.
app.get('/api/auth/reset-token', (req, res) => {
  const token = String(req.query.token || '');
  const row = token ? db.prepare('SELECT * FROM password_resets WHERE token_hash = ?').get(hashToken(token)) : null;
  res.json({ valid: isTokenUsable(row) });
});

app.post('/api/auth/reset-password', (req, res) => {
  const token = String(req.body?.token || '');
  const password = String(req.body?.password || '');
  if (password.length < 8) {
    return res.status(400).json({ error: 'Le mot de passe doit faire au moins 8 caractères.' });
  }
  const candidate = hashToken(token);
  const row = token ? db.prepare('SELECT * FROM password_resets WHERE token_hash = ?').get(candidate) : null;
  if (!isTokenUsable(row) || !tokensMatch(row.token_hash, candidate)) {
    return res.status(400).json({ error: 'Ce lien est invalide ou a expiré. Redemande une réinitialisation.' });
  }

  // Marking the token used and changing the password in one transaction: a crash between the two
  // would otherwise leave a live link for a password that had already changed.
  db.transaction(() => {
    db.prepare("UPDATE password_resets SET used_at = datetime('now') WHERE id = ?").run(row.id);
    db.prepare('UPDATE users SET password_hash = ?, must_change_password = 0 WHERE id = ?').run(
      hashPassword(password),
      row.user_id
    );
    // Whoever knew the old password is logged out everywhere. If the reset was prompted by a
    // suspicion of compromise, leaving their session alive would defeat the point of it.
    db.prepare('DELETE FROM sessions WHERE user_id = ?').run(row.user_id);
  })();

  res.status(204).end();
});

app.post('/api/auth/change-password', requireAuth, (req, res) => {
  const currentPassword = String(req.body.currentPassword || '');
  const newPassword = String(req.body.newPassword || '');
  const user = db.prepare('SELECT * FROM users WHERE id = ?').get(req.session.userId);
  if (!verifyPassword(currentPassword, user.password_hash)) {
    return res.status(401).json({ error: 'Mot de passe actuel incorrect.' });
  }
  if (newPassword.length < 8) {
    return res.status(400).json({ error: 'Le nouveau mot de passe doit faire au moins 8 caractères.' });
  }
  db.prepare('UPDATE users SET password_hash = ?, must_change_password = 0 WHERE id = ?').run(
    hashPassword(newPassword),
    user.id
  );
  res.status(204).end();
});

// Everything below this line requires a logged-in session.
app.use('/api', requireAuth);

const GOALS = ['lose', 'gain', 'maintain'];

const MEALS = [
  { key: 'breakfast', label: 'Petit déjeuner', share: 0.15 },
  { key: 'snack', label: 'En-cas', share: 0.05 },
  { key: 'lunch', label: 'Déjeuner', share: 0.35 },
  { key: 'dinner', label: 'Dîner', share: 0.45 },
];

// The user's day, not the UTC day. This is the fallback for any route called without an explicit
// date, and — more importantly — what marks a recurring activity as already applied for today,
// which has to agree with the date the client sends or the same activity gets auto-logged twice.
// The container runs on UTC, so a fixed zone is configured rather than read from the host.
const APP_TIMEZONE = process.env.APP_TIMEZONE || 'Europe/Paris';
// en-CA formats as YYYY-MM-DD, which is the shape every date is stored in.
const dateInAppZone = new Intl.DateTimeFormat('en-CA', {
  timeZone: APP_TIMEZONE,
  year: 'numeric',
  month: '2-digit',
  day: '2-digit',
});

function todayStr() {
  return dateInAppZone.format(new Date());
}

const EXTRA_SNACK_TIMES = ['morning', 'afternoon', 'evening'];

// profile.extra_snacks (set via Réglages > Repas du jour) holds every en-cas customization:
// extra slots ({ key: 'snack_<n>', label, time }) AND, optionally, an override entry for the
// base slot ({ key: 'snack', time, removed }) — the base slot can be given a time-of-day (so it
// sorts alongside the others) or removed entirely, same as any extra one.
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
  const extras = list.filter(
    (s) => s && typeof s.key === 'string' && s.key.startsWith('snack_') && typeof s.label === 'string' && s.label.trim()
  );
  const slots = [];
  if (!baseOverride?.removed) {
    slots.push({ key: 'snack', label: MEALS.find((m) => m.key === 'snack').label, time: baseOverride?.time ?? null });
  }
  for (const s of extras) slots.push({ key: s.key, label: s.label, time: s.time ?? null });
  return slots; // every currently-active snack slot (base + extras), in insertion order
}

// The full ordered meal list for this user: breakfast, any 'morning' snacks, lunch, any
// 'afternoon' snacks, dinner, any 'evening' snacks, then any snacks left untagged.
function mealsFor(profile) {
  const snacks = parseSnackConfig(profile);
  const shares = mealSharesFor(profile, snacks);
  const withShare = (key, label, time) => ({ key, label, share: shares[key], ...(time !== undefined ? { time } : {}) });
  const byTime = (time) => snacks.filter((s) => s.time === time).map((s) => withShare(s.key, s.label, s.time));

  return [
    withShare('breakfast', MEALS.find((m) => m.key === 'breakfast').label),
    ...byTime('morning'),
    withShare('lunch', MEALS.find((m) => m.key === 'lunch').label),
    ...byTime('afternoon'),
    withShare('dinner', MEALS.find((m) => m.key === 'dinner').label),
    ...byTime('evening'),
    ...byTime(null),
  ];
}

// profile.meal_shares (set via Réglages > Repas du jour) overrides each meal's slice of the
// daily kcal budget when present — falls back to the fixed 15/35/45% split for breakfast/lunch/
// dinner, with the 5% "en-cas" allocation divided evenly across every active snack slot.
function mealSharesFor(profile, snacks) {
  const snackSlots = snacks || parseSnackConfig(profile);
  const snackKeys = snackSlots.map((s) => s.key);
  const allKeys = ['breakfast', 'lunch', 'dinner', ...snackKeys];

  let stored = null;
  if (profile?.meal_shares) {
    try {
      stored = JSON.parse(profile.meal_shares);
    } catch {
      stored = null;
    }
  }
  if (stored && allKeys.every((k) => typeof stored[k] === 'number')) return stored;

  const perSnack = snackKeys.length > 0 ? 0.05 / snackKeys.length : 0;
  const shares = { breakfast: 0.15, lunch: 0.35, dinner: 0.45 };
  for (const k of snackKeys) shares[k] = perSnack;
  return shares;
}

// profile.protein_pct/carbs_pct (set via the onboarding "Ajuster les macros" step or Réglages)
// override the 30/35/35 default split when present; fat is always the remainder.
// Grammes fixes de protéines et de lipides, ou pourcentages : voir server/macros.js.
function computeMacroTargets(targetIntake, profile) {
  return macroTargets(targetIntake, profile);
}

// Les macros du jour, protéines de l'en-cas post-séance comprises.
function computeMacroTargetsFor(summary) {
  return macroTargets(summary.targetIntake, summary.profile, { extraProtein: workoutProteinFor(summary) });
}

function getProfile(userId) {
  return db.prepare('SELECT * FROM profile WHERE user_id = ?').get(userId);
}

function getActivitySettings(userId) {
  return db.prepare('SELECT * FROM activity_settings WHERE user_id = ? ORDER BY rowid').all(userId);
}

// Ce que le corps dépense de toute façon, ramené à l'heure. Calculé depuis le sexe, l'âge, la
// taille et le poids du profil — c'est ce qui fait que deux personnes n'ont pas la même facture
// pour la même heure de tapis.
function restingKcalPerHour(userId) {
  return computeBmr(getProfile(userId)).value / 24;
}

/**
 * La dépense d'une activité, nette du métabolisme de base.
 *
 * Le coût brut d'une activité inclut ce que le corps aurait brûlé au repos pendant ce temps-là.
 * Or la journée compte déjà ce métabolisme de base sur ses 24 heures (voir computeTdee) — le
 * laisser dans le total d'une séance le compterait deux fois.
 *
 * Jamais négatif : une activité moins coûteuse que le repos n'existe pas, elle ne rapporte rien.
 */
function netKcalFor(userId, type, minutes) {
  return netKcalPerHour(type, restingKcalPerHour(userId)) * (minutes / 60);
}

// Distance-measured activities (the Hyrox stations) are entered in metres and converted here,
// once, at the point of entry. Duration stays the single driver of kcal and of the TDEE, so
// nothing downstream — reports, weekly totals, the energy balance — has to learn about metres.
function durationFromDistance(userId, type, distanceM) {
  const setting = db
    .prepare('SELECT unit, sec_per_100m FROM activity_settings WHERE user_id = ? AND type = ?')
    .get(userId, type);
  if (!setting || setting.unit !== 'meters' || !setting.sec_per_100m) return null;
  return (Number(distanceM) / 100) * setting.sec_per_100m / 60;
}

// Les repas du jour avec leur budget : les kcal des séances vont dans l'en-cas si le profil le
// demande (voir mealBudget.js), sinon chaque repas a sa part de la cible.
function mealsWithBudget(summary) {
  return mealBudgets(mealsFor(summary.profile), summary.targetIntake, {
    eatKcal: summary.workoutKcal || 0,
    eatToSnack: !!summary.profile.eat_to_snack,
    macrosFor: (kcal, extraProtein = 0) => macroTargets(kcal, summary.profile, { extraProtein }),
    workoutProtein: workoutProteinFor(summary),
  });
}

// Les protéines de l'en-cas post-séance : seulement quand l'activité va dans l'en-cas, qu'il y a
// un en-cas, une séance, et des macros en grammes.
function workoutProteinFor(summary) {
  const { profile } = summary;
  const eat = summary.workoutKcal || 0;
  if (!profile.eat_to_snack || !usesGrams(profile) || eat <= 0) return 0;
  if (!mealsFor(profile).some((m) => !['breakfast', 'lunch', 'dinner'].includes(m.key))) return 0;
  return workoutSnackProtein(profile.workout_snack_protein_g ?? 30, eat);
}

// Les repas d'un jour qui ont des aliments mais ne sont plus dans la configuration — un en-cas
// supprimé dans Repas du jour. Leurs aliments comptent toujours dans les kcal du jour : sans
// cette liste, ils comptaient sans être visibles, donc sans pouvoir être supprimés.
const ORPHAN_ZERO_MACROS = { protein: 0, carbs: 0, fat: 0, fiber: 0 };
function orphanMeals(profile, mealKeysWithFood) {
  const configured = new Set(mealsFor(profile).map((m) => m.key));
  return [...new Set(mealKeysWithFood)]
    .filter((k) => !configured.has(k))
    .map((key) => ({ key, label: 'Repas retiré', share: 0, budgetKcal: 0, macroTargets: ORPHAN_ZERO_MACROS, orphan: true }));
}

function computeSummary(userId, date, profileOverride) {
  const summary = computePlainSummary(userId, date, profileOverride);
  const { profile } = summary;
  // Le rééquilibrage ne touche qu'une prise de masse en cible automatique : une cible épinglée à
  // la main est un choix, pas un calcul à corriger.
  if (!profile.rebalance_surplus || profile.goal !== 'gain' || profile.manual_target_kcal != null) return summary;
  const surplus = Number(profile.goal_kcal) || 0;
  const debt = rebalanceDebt(pastDaysOver(userId, date, profileOverride));
  if (profile.rebalance_mode === 'next_day') {
    // Tout de suite plutôt qu'étalé : le surplus reste, la cible perd l'écart (plafonné).
    const payback = nextDayPayback(debt);
    return {
      ...summary,
      targetIntake: summary.targetIntake - payback,
      rebalance: { mode: 'next_day', debt, surplus, payback, todaySurplus: surplus - payback },
    };
  }
  const todaySurplus = rebalancedSurplus(surplus, debt);
  return {
    ...summary,
    targetIntake: summary.targetIntake - surplus + todaySurplus,
    rebalance: { mode: 'spread', debt, surplus, todaySurplus },
  };
}

// Les journées complètes des deux dernières semaines, chacune avec ce qu'elle a mangé au-dessus de
// sa cible prévue — surplus entier compris, sans rééquilibrage, sans quoi chaque jour dépendrait
// du précédent à l'infini. Une journée incomplète ne dit rien de l'écart : elle est ignorée.
const MAIN_MEALS = ['breakfast', 'lunch', 'dinner'];

function pastDaysOver(userId, date, profileOverride) {
  const days = [];
  // Après une remise à zéro, les jours d'avant ne comptent plus.
  const since = (profileOverride || getProfile(userId)).rebalance_since || null;
  for (let back = REBALANCE_WINDOW_DAYS; back >= 1; back -= 1) {
    const d = new Date(`${date}T00:00:00Z`);
    d.setUTCDate(d.getUTCDate() - back);
    const day = d.toISOString().slice(0, 10);
    if (since && day < since) continue;
    const intake = dayIntake(userId, day);
    if (!intake.anyLogged) continue;
    // Un jour compte dès que les trois repas principaux sont remplis : un en-cas sauté est
    // normal, il ne doit pas faire passer la journée pour incomplète.
    if (!MAIN_MEALS.every((k) => intake.loggedMeals.has(k))) continue;
    const plain = computePlainSummary(userId, day, profileOverride);
    days.push({ over: intake.consumed - plain.targetIntake });
  }
  return days;
}

function dayIntake(userId, date) {
  const foodKcal = db
    .prepare('SELECT COALESCE(SUM(kcal), 0) AS kcal FROM food_logs WHERE user_id = ? AND date = ?')
    .get(userId, date).kcal;
  const drinkKcal = db
    .prepare('SELECT COALESCE(SUM(kcal), 0) AS kcal FROM coffee_logs WHERE user_id = ? AND date = ?')
    .get(userId, date).kcal;
  const loggedMeals = new Set(
    db
      .prepare('SELECT DISTINCT meal FROM food_logs WHERE user_id = ? AND date = ?')
      .all(userId, date)
      .map((r) => r.meal)
  );
  return { consumed: foodKcal + drinkKcal, loggedMeals, anyLogged: loggedMeals.size > 0 };
}

function computePlainSummary(userId, date, profileOverride) {
  // Les pas viennent du seul réglage du TDEE (Réglages › Pas par jour). Il y avait aussi une
  // saisie au jour le jour qui passait devant : elle a été retirée, et ses anciennes lignes de
  // step_logs ne sont plus lues, sans quoi un jour déjà saisi ignorerait le réglage.
  const profile = profileOverride || getProfile(userId);
  const logs = db
    .prepare('SELECT * FROM activity_logs WHERE user_id = ? AND date = ? ORDER BY id')
    .all(userId, date);
  const activitiesKcal = logs.reduce((sum, l) => sum + l.kcal, 0);

  // BMR + NEAT + TEF + EAT, all four recomputed from the profile and the day's activities rather
  // than read back from the stored bmr/daily_movement/digestion columns — those are now only a
  // fallback for a manually pinned BMR. See server/tdee.js for each part.
  const tdeeBreakdown = computeTdee(profile, { activitiesKcal });
  const tdee = tdeeBreakdown.total;

  let targetIntake = tdee;
  if (profile.goal === 'lose') targetIntake = tdee - profile.goal_kcal;
  if (profile.goal === 'gain') targetIntake = tdee + profile.goal_kcal;
  // A manually pinned target overrides the auto-computed one entirely — it stays fixed
  // regardless of today's activities until the user clears it back to automatic.
  if (profile.manual_target_kcal != null) targetIntake = profile.manual_target_kcal;

  // Ce que les séances du jour ajoutent à la cible : l'EAT, plus la digestion qu'il entraîne (le
  // TEF suit l'apport). C'est ce que l'en-cas reçoit quand l'activité y va — sans quoi le
  // déjeuner gagnerait ~10 % de la séance. Une cible épinglée ne bouge pas avec l'activité : rien
  // à donner à l'en-cas.
  const workoutKcal =
    profile.manual_target_kcal != null || activitiesKcal <= 0
      ? 0
      : Math.max(0, tdee - computeTdee(profile, { activitiesKcal: 0 }).total);

  return {
    date,
    profile,
    workoutKcal,
    activities: logs,
    activitiesKcal,
    tdee,
    tdeeBreakdown,
    targetIntake,
  };
}

// Burned vs eaten for a day, computed once here so the journal card and Réglages > TDEE can never
// drift apart the way they did when each screen did its own arithmetic.
//
// A day in progress reads misleadingly: nothing is logged yet at 9am, so the gap looks like a
// huge deficit. Until every meal has something in it, the eaten side therefore stands in as the
// daily target — "if you eat as planned, here is where you land" — and only switches to the real
// total once the day is actually complete.
function computeEnergyBalance(userId, date, summary) {
  const foodKcal = db
    .prepare('SELECT COALESCE(SUM(kcal), 0) AS kcal FROM food_logs WHERE user_id = ? AND date = ?')
    .get(userId, date).kcal;
  const drinkKcal = db
    .prepare('SELECT COALESCE(SUM(kcal), 0) AS kcal FROM coffee_logs WHERE user_id = ? AND date = ?')
    .get(userId, date).kcal;
  const consumed = foodKcal + drinkKcal;

  const loggedMeals = new Set(
    db
      .prepare('SELECT DISTINCT meal FROM food_logs WHERE user_id = ? AND date = ?')
      .all(userId, date)
      .map((r) => r.meal)
  );
  // Every configured meal, including any custom en-cas — skipping one leaves the day forecast.
  const allMeals = mealsFor(summary.profile).map((m) => m.key);
  const mealsLogged = allMeals.filter((k) => loggedMeals.has(k)).length;
  const complete = allMeals.length > 0 && mealsLogged === allMeals.length;

  // The rule itself (target-vs-real, forecast or not) lives in energyBalance.js so it can be
  // tested without booting the app; everything above is just the querying it needs.
  return energyBalanceFor({
    expenditure: summary.tdee,
    consumed,
    targetIntake: summary.targetIntake,
    goal: summary.profile.goal,
    mealKeys: allMeals,
    loggedMealKeys: [...loggedMeals],
    payback: summary.rebalance?.payback || 0,
  });
}

// --- Activity types / settings ---
// La dernière durée (ou distance) saisie pour chaque type, qui sert de valeur par défaut quand on
// re-coche l'activité. Une valeur par défaut universelle est un compromis pour tout le monde ;
// celle qu'on a saisie la dernière fois est presque toujours celle qu'on veut à nouveau.
//
// Les séances faites sur un protocole d'intervalles sont exclues : leur durée vient du déroulé du
// protocole, pas d'un choix — la reprendre comme durée par défaut d'une sortie libre serait un
// contresens.
const lastEntryByType = db.prepare(
  `SELECT type, duration_minutes, distance_m, label FROM activity_logs
    WHERE user_id = ? AND protocol IS NULL
      AND id IN (SELECT MAX(id) FROM activity_logs WHERE user_id = ? AND protocol IS NULL GROUP BY type)`
);

// --- Pas ---
// Une seule source : le réglage « Pas par jour » du TDEE. Cet appel donne ce qu'un pas vaut en
// kcal, pour que l'écran suive la saisie en direct. La table step_logs reste en base mais n'est
// plus lue ni écrite.

// Ce dont le calcul des pas a besoin : la taille pour la longueur de foulée, et le repos horaire
// pour le prix de la marche. Les deux sortent du profil, comme partout ailleurs.
function stepProfile(profile) {
  return { height_cm: profile.height_cm, restingKcalPerHour: computeBmr(profile).value / 24 };
}

app.get('/api/steps', (req, res) => {
  const profile = getProfile(req.userId);
  res.json({
    defaultSteps: profile.steps_per_day ?? null,
    kcalPerStep: neatFromSteps(1, stepProfile(profile)),
    neatKcal: Math.round(neatFromSteps(profile.steps_per_day, stepProfile(profile))),
  });
});

app.get('/api/activity-types', (req, res) => {
  // Les taux sont calculés ici et pas dans le navigateur : l'estimation affichée avant
  // d'enregistrer et la valeur enregistrée doivent être le même nombre, et le métabolisme de base
  // n'a rien à faire côté client. La colonne kcal_per_hour de la table n'est plus lue — elle
  // reste pour ne pas casser les anciennes lignes, mais c'est le MET du type qui fait foi.
  const resting = restingKcalPerHour(req.userId);
  const profile = getProfile(req.userId);
  const latestVo2max = db
    .prepare('SELECT value FROM vo2max_logs WHERE user_id = ? ORDER BY date DESC LIMIT 1')
    .get(req.userId);
  const last = new Map(lastEntryByType.all(req.userId, req.userId).map((r) => [r.type, r]));
  res.json(
    getActivitySettings(req.userId).map((a) => ({
      ...a,
      kcal_per_hour: Math.round(grossKcalPerHour(a.type, resting)),
      net_kcal_per_hour: Math.round(netKcalPerHour(a.type, resting)),
      resting_kcal_per_hour: Math.round(resting),
      // Le poids, l'âge et la VO2max accompagnent le repos : les zones d'intensité se calculent
      // sur la VO2max relevée, s'affichent en battements déduits de l'âge, et l'ergométrie de
      // l'elliptique a besoin du poids. L'estimation affichée doit valoir celle qui sera
      // enregistrée, donc ces valeurs viennent d'ici plutôt que d'un second appel.
      weight_kg: profile.weight_kg,
      age: ageFromBirthdate(profile.birthdate),
      resting_hr: profile.resting_hr ?? null,
      vo2max: latestVo2max?.value ?? null,
      last_duration_minutes: last.get(a.type)?.duration_minutes ?? null,
      last_distance_m: last.get(a.type)?.distance_m ?? null,
      // Le nom de la dernière séance : le tapis y écrit sa vitesse et son inclinaison, et les
      // relit pour se rouvrir sur le même réglage.
      last_label: last.get(a.type)?.label ?? null,
    }))
  );
});

// Le taux n'est plus réglable : il se déduit du MET de l'activité et du métabolisme de base.
// Un nombre que l'utilisateur devait deviner, puis maintenir à chaque changement de poids, était
// une source d'erreur déguisée en liberté.

// --- Profile ---
app.get('/api/profile', (req, res) => {
  res.json(getProfile(req.userId));
});

const SEX_OPTIONS = ['male', 'female', 'other'];
// Rep ranges the rest-timer setting can be keyed on — same vocabulary as the client's set-target
// pickers (client/src/data/restTargets.js).
const REP_RANGE_KEYS = ['5-9', '8-12', '10-15', '15-20', 'Max'];
const MAX_REST_SECONDS = 600;

// Remettre le rééquilibrage à zéro : les écarts des jours passés sont oubliés, seuls comptent les
// jours à partir d'aujourd'hui. Rien n'est effacé du journal.
app.post('/api/rebalance/reset', (req, res) => {
  db.prepare('UPDATE profile SET rebalance_since = ? WHERE user_id = ?').run(todayStr(), req.userId);
  res.json(getProfile(req.userId));
});

app.put('/api/profile', (req, res) => {
  const { bmr, bmr_method, daily_movement_kcal, digestion_kcal, weight_kg, goal, goal_kcal, sex, birthdate, height_cm, body_fat_pct, manual_target_kcal, target_weight_kg, steps_per_day, protein_pct, carbs_pct, meal_shares, extra_snacks, default_water_ml, water_goal_ml, rest_by_reps, reminder_morning_at, reminder_evening_at, reminder_timezone, reminder_repeat, resting_hr, rebalance_surplus, rebalance_mode, eat_to_snack, workout_snack_protein_g, protein_g, fat_g } = req.body;

  if (goal !== undefined && !GOALS.includes(goal)) {
    return res.status(400).json({ error: 'goal invalide' });
  }
  // NULL is meaningful here ("choisir pour moi"), so only a non-null value is checked.
  if (bmr_method !== undefined && bmr_method !== null && !BMR_METHODS.includes(bmr_method)) {
    return res.status(400).json({ error: 'bmr_method invalide' });
  }
  if (steps_per_day !== undefined && steps_per_day !== null && (!Number.isFinite(Number(steps_per_day)) || Number(steps_per_day) < 0 || Number(steps_per_day) > 100000)) {
    return res.status(400).json({ error: 'steps_per_day invalide' });
  }
  for (const [name, value] of [['protein_g', protein_g], ['fat_g', fat_g]]) {
    if (value !== undefined && value !== null && (!Number.isFinite(Number(value)) || Number(value) < 0 || Number(value) > 600)) {
      return res.status(400).json({ error: `${name} invalide` });
    }
  }
  if (resting_hr !== undefined && resting_hr !== null && (!Number.isFinite(Number(resting_hr)) || Number(resting_hr) < 25 || Number(resting_hr) > 120)) {
    return res.status(400).json({ error: 'resting_hr invalide' });
  }
  if (sex !== undefined && sex !== null && !SEX_OPTIONS.includes(sex)) {
    return res.status(400).json({ error: 'sex invalide' });
  }
  if (
    extra_snacks !== undefined &&
    extra_snacks !== null &&
    (!Array.isArray(extra_snacks) ||
      extra_snacks.filter((s) => s?.key !== 'snack').length > 4 ||
      extra_snacks.some((s) => {
        if (!s || typeof s.key !== 'string') return true;
        if (s.time != null && !EXTRA_SNACK_TIMES.includes(s.time)) return true;
        if (s.key === 'snack') return s.removed != null && typeof s.removed !== 'boolean';
        return !s.key.startsWith('snack_') || typeof s.label !== 'string' || !s.label.trim();
      }) ||
      new Set(extra_snacks.map((s) => s.key)).size !== extra_snacks.length)
  ) {
    return res.status(400).json({ error: 'extra_snacks invalide' });
  }

  if (rest_by_reps !== undefined && rest_by_reps !== null) {
    const entries = Object.entries(rest_by_reps || {});
    if (
      typeof rest_by_reps !== 'object' ||
      Array.isArray(rest_by_reps) ||
      entries.some(([key, value]) => !REP_RANGE_KEYS.includes(key) || !Number.isFinite(Number(value)) || Number(value) <= 0 || Number(value) > MAX_REST_SECONDS)
    ) {
      return res.status(400).json({ error: 'rest_by_reps invalide' });
    }
  }

  const current = getProfile(req.userId);
  const nextExtraSnacksJson = extra_snacks !== undefined ? (extra_snacks === null ? null : JSON.stringify(extra_snacks)) : current.extra_snacks;
  if (meal_shares !== undefined && meal_shares !== null) {
    const currentSlots = parseSnackConfig({ extra_snacks: nextExtraSnacksJson });
    const allKeys = ['breakfast', 'lunch', 'dinner', ...currentSlots.map((s) => s.key)];
    if (!allKeys.every((k) => typeof meal_shares[k] === 'number')) {
      return res.status(400).json({ error: 'meal_shares invalide' });
    }
  }

  const next = {
    bmr: bmr ?? current.bmr,
    bmr_method: bmr_method !== undefined ? bmr_method : current.bmr_method,
    daily_movement_kcal: daily_movement_kcal ?? current.daily_movement_kcal,
    digestion_kcal: digestion_kcal ?? current.digestion_kcal,
    weight_kg: weight_kg ?? current.weight_kg,
    goal: goal ?? current.goal,
    goal_kcal: goal_kcal ?? current.goal_kcal,
    sex: sex !== undefined ? sex : current.sex,
    birthdate: birthdate !== undefined ? birthdate : current.birthdate,
    height_cm: height_cm !== undefined ? height_cm : current.height_cm,
    body_fat_pct: body_fat_pct !== undefined ? body_fat_pct : current.body_fat_pct,
    resting_hr: resting_hr !== undefined ? (resting_hr === null ? null : Number(resting_hr)) : current.resting_hr,
    rebalance_surplus: rebalance_surplus !== undefined ? (rebalance_surplus ? 1 : 0) : current.rebalance_surplus || 0,
    workout_snack_protein_g:
      workout_snack_protein_g !== undefined && Number.isFinite(Number(workout_snack_protein_g))
        ? Math.min(150, Math.max(0, Number(workout_snack_protein_g)))
        : current.workout_snack_protein_g ?? 30,
    eat_to_snack: eat_to_snack !== undefined ? (eat_to_snack ? 1 : 0) : current.eat_to_snack || 0,
    rebalance_mode: REBALANCE_MODES.includes(rebalance_mode) ? rebalance_mode : current.rebalance_mode || 'spread',
    protein_g: protein_g !== undefined ? (protein_g === null ? null : Number(protein_g)) : current.protein_g,
    fat_g: fat_g !== undefined ? (fat_g === null ? null : Number(fat_g)) : current.fat_g,
    manual_target_kcal: manual_target_kcal !== undefined ? manual_target_kcal : current.manual_target_kcal,
    target_weight_kg: target_weight_kg !== undefined ? target_weight_kg : current.target_weight_kg,
    steps_per_day: steps_per_day !== undefined ? steps_per_day : current.steps_per_day,
    protein_pct: protein_pct !== undefined ? protein_pct : current.protein_pct,
    carbs_pct: carbs_pct !== undefined ? carbs_pct : current.carbs_pct,
    meal_shares: meal_shares !== undefined ? (meal_shares === null ? null : JSON.stringify(meal_shares)) : current.meal_shares,
    extra_snacks: nextExtraSnacksJson,
    default_water_ml: default_water_ml !== undefined ? default_water_ml : current.default_water_ml,
    water_goal_ml: water_goal_ml !== undefined ? water_goal_ml : current.water_goal_ml,
    // null switches a reminder off; anything that isn't HH:MM is refused rather than silently
    // stored as a time that can never match.
    reminder_morning_at:
      reminder_morning_at !== undefined ? (isValidTime(reminder_morning_at) ? reminder_morning_at : null) : current.reminder_morning_at,
    reminder_evening_at:
      reminder_evening_at !== undefined ? (isValidTime(reminder_evening_at) ? reminder_evening_at : null) : current.reminder_evening_at,
    reminder_timezone: reminder_timezone !== undefined ? reminder_timezone : current.reminder_timezone,
    reminder_repeat: reminder_repeat !== undefined ? (reminder_repeat ? 1 : 0) : current.reminder_repeat,
    rest_by_reps: rest_by_reps !== undefined ? (rest_by_reps === null ? null : JSON.stringify(rest_by_reps)) : current.rest_by_reps,
  };

  db.prepare(
    `UPDATE profile SET bmr = ?, bmr_method = ?, daily_movement_kcal = ?, digestion_kcal = ?, weight_kg = ?, goal = ?, goal_kcal = ?,
     sex = ?, birthdate = ?, height_cm = ?, body_fat_pct = ?, manual_target_kcal = ?, target_weight_kg = ?, steps_per_day = ?,
     protein_pct = ?, carbs_pct = ?, meal_shares = ?, extra_snacks = ?, default_water_ml = ?, water_goal_ml = ?,
     reminder_morning_at = ?, reminder_evening_at = ?, reminder_timezone = ?, reminder_repeat = ?,
     rest_by_reps = ?, resting_hr = ?, rebalance_surplus = ?, rebalance_mode = ?, eat_to_snack = ?, workout_snack_protein_g = ?, protein_g = ?, fat_g = ?
     WHERE user_id = ?`
  ).run(
    next.bmr,
    next.bmr_method,
    next.daily_movement_kcal,
    next.digestion_kcal,
    next.weight_kg,
    next.goal,
    next.goal_kcal,
    next.sex,
    next.birthdate,
    next.height_cm,
    next.body_fat_pct,
    next.manual_target_kcal,
    next.target_weight_kg,
    next.steps_per_day,
    next.protein_pct,
    next.carbs_pct,
    next.meal_shares,
    next.extra_snacks,
    next.default_water_ml,
    next.water_goal_ml,
    next.reminder_morning_at,
    next.reminder_evening_at,
    next.reminder_timezone,
    next.reminder_repeat,
    next.rest_by_reps,
    next.resting_hr,
    next.rebalance_surplus,
    next.rebalance_mode,
    next.eat_to_snack,
    next.workout_snack_protein_g,
    next.protein_g,
    next.fat_g,
    req.userId
  );

  // Un repas retiré (en-cas supprimé) emporte ses aliments récurrents : sinon le planning les
  // garderait pour un repas qui n'existe plus.
  if (extra_snacks !== undefined) {
    const stillThere = mealsFor(getProfile(req.userId)).map((m) => m.key);
    db.prepare(
      `DELETE FROM meal_plan_entries WHERE user_id = ? AND meal NOT IN (${stillThere.map(() => '?').join(', ')})`
    ).run(req.userId, ...stillThere);
  }

  // One snapshot per save (not per day) — profileAsOf() below picks the latest one at or before
  // a given date, so "Semaine passée" judges against the targets that were live that week.
  db.prepare(
    `INSERT INTO profile_history (user_id, date, bmr, daily_movement_kcal, digestion_kcal, weight_kg, goal, goal_kcal, steps_per_day, bmr_method)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`
  ).run(req.userId, todayStr(), next.bmr, next.daily_movement_kcal, next.digestion_kcal, next.weight_kg, next.goal, next.goal_kcal, next.steps_per_day, next.bmr_method);

  res.json(getProfile(req.userId));
});

// Profile as it was on `date` — latest profile_history snapshot at or before that date, falling
// back to the earliest snapshot available for dates before tracking started.
function profileAsOf(userId, date) {
  const row =
    db.prepare('SELECT * FROM profile_history WHERE user_id = ? AND date <= ? ORDER BY date DESC, id DESC LIMIT 1').get(userId, date) ||
    db.prepare('SELECT * FROM profile_history WHERE user_id = ? ORDER BY date ASC, id ASC LIMIT 1').get(userId);
  if (!row) return getProfile(userId);
  // History only snapshots the numbers that move (bmr, steps, weight, goal); the TDEE formulas
  // also need sex/height/birthdate/body fat/macro split, which history has never carried. Layering
  // the snapshot over the current profile gives those a value instead of letting computeTdee fall
  // back to its generic defaults for every past day.
  return { ...getProfile(userId), ...row };
}

// Weight actually logged closest to (at or before) `date`, falling back to whatever the profile
// said at the time — used so past-week protein/fat targets (weight-based) reflect the weight
// that was current that week, not today's.
function weightAsOf(userId, date) {
  const row = db.prepare('SELECT weight_kg FROM weight_logs WHERE user_id = ? AND date <= ? ORDER BY date DESC LIMIT 1').get(userId, date);
  return row ? row.weight_kg : profileAsOf(userId, date).weight_kg || 100;
}

// --- Activity logs ---
app.get('/api/activities', (req, res) => {
  const date = req.query.date || todayStr();
  const logs = db
    .prepare('SELECT * FROM activity_logs WHERE user_id = ? AND date = ? ORDER BY id')
    .all(req.userId, date);
  res.json(logs);
});

app.post('/api/activities', (req, res) => {
  const { date, type, duration_minutes, distance_m, kcal, label, protocol, recurringGroupId, template_id, save_as_template } = req.body;
  // A distance is enough on its own: the duration follows from the type's pace. Sending both is
  // also fine, and then the duration sent wins — it is the measured one.
  const distance = distance_m !== undefined && distance_m !== null ? Number(distance_m) : null;
  const derived = distance ? durationFromDistance(req.userId, type, distance) : null;
  const minutes = duration_minutes !== undefined && duration_minutes !== null ? Number(duration_minutes) : derived;
  if (!type || !minutes) {
    return res.status(400).json({ error: 'type et duration_minutes (ou distance_m) requis' });
  }

  const finalDate = date || todayStr();
  const finalKcal =
    kcal !== undefined && kcal !== null ? Number(kcal) : netKcalFor(req.userId, type, minutes);
  const finalLabel = label && label.trim() ? label.trim() : null;
  // Seulement un entraînement de cet utilisateur : l'id vient du client.
  const templateId =
    template_id != null && db.prepare('SELECT 1 FROM workout_templates WHERE id = ? AND user_id = ?').get(template_id, req.userId)
      ? Number(template_id)
      : null;

  const result = db
    .prepare(
      `INSERT INTO activity_logs (user_id, date, type, duration_minutes, distance_m, kcal, label, protocol, plan_group_id, template_id, auto_template)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`
    )
    .run(req.userId, finalDate, type, minutes, distance, finalKcal, finalLabel, protocol || null, recurringGroupId || null, templateId, !templateId && save_as_template ? 1 : 0);

  const log = db.prepare('SELECT * FROM activity_logs WHERE id = ? AND user_id = ?').get(result.lastInsertRowid, req.userId);
  res.status(201).json(log);
});

const markPlanAppliedToday = db.prepare(
  'INSERT OR IGNORE INTO activity_plan_applied (user_id, date, activity_plan_id) VALUES (?, ?, ?)'
);

app.put('/api/activities/:id', (req, res) => {
  const log = db.prepare('SELECT * FROM activity_logs WHERE id = ? AND user_id = ?').get(req.params.id, req.userId);
  if (!log) return res.status(404).json({ error: 'introuvable' });

  const finalLabel = req.body.label && req.body.label.trim() ? req.body.label.trim() : null;
  // Editing a distance-measured activity works the same way as creating one: change the metres
  // and the duration follows, unless a duration is sent too.
  const finalDistance = req.body.distance_m != null ? Number(req.body.distance_m) : log.distance_m;
  const derived =
    req.body.duration_minutes == null && req.body.distance_m != null
      ? durationFromDistance(req.userId, log.type, finalDistance)
      : null;
  const finalDuration =
    req.body.duration_minutes != null ? Number(req.body.duration_minutes) : derived ?? log.duration_minutes;
  // Les kcal suivent la durée proportionnellement plutôt que d'être refaites au tarif horaire :
  // une séance d'intervalles a été enregistrée avec des kcal pondérées (effort cher, récupération
  // bon marché), et les recalculer à plat les gonflerait à chaque modification. Rallonger de 25 à
  // 30 minutes ajoute 20 % de la dépense réelle, quelle qu'ait été sa nature.
  const finalKcal =
    req.body.kcal != null
      ? Number(req.body.kcal)
      : derived != null
      ? netKcalFor(req.userId, log.type, finalDuration)
      : log.duration_minutes && finalDuration !== log.duration_minutes
      ? log.kcal * (finalDuration / log.duration_minutes)
      : log.kcal;

  db.prepare(
    'UPDATE activity_logs SET label = ?, duration_minutes = ?, distance_m = ?, kcal = ? WHERE id = ? AND user_id = ?'
  ).run(finalLabel, finalDuration, finalDistance, finalKcal, req.params.id, req.userId);

  if (Array.isArray(req.body.recurringDays)) {
    const recurringDays = req.body.recurringDays.filter((d) => PLAN_DAYS.some((p) => p.key === d));
    let groupId = log.plan_group_id;

    if (groupId) {
      db.prepare('DELETE FROM activity_plan WHERE user_id = ? AND group_id = ?').run(req.userId, groupId);
    }

    if (recurringDays.length === 0) {
      groupId = null;
    } else {
      groupId = groupId || crypto.randomUUID();
      const insert = db.prepare(
        'INSERT INTO activity_plan (user_id, day, type, duration_minutes, label, group_id) VALUES (?, ?, ?, ?, ?, ?)'
      );
      const today = todayStr();
      const todayPlanDay = WEEKDAY_TO_PLAN_DAY[new Date(`${today}T00:00:00Z`).getUTCDay()];
      for (const day of recurringDays) {
        const result = insert.run(req.userId, day, log.type, finalDuration, finalLabel, groupId);
        if (day === todayPlanDay) markPlanAppliedToday.run(req.userId, today, result.lastInsertRowid);
      }
    }

    db.prepare('UPDATE activity_logs SET plan_group_id = ? WHERE id = ? AND user_id = ?').run(groupId, req.params.id, req.userId);
  } else if (log.plan_group_id) {
    // Recurrence itself wasn't touched — just keep the existing group's rows (label/duration)
    // in sync so future auto-logged occurrences reflect the edit too.
    db.prepare('UPDATE activity_plan SET label = ?, duration_minutes = ? WHERE user_id = ? AND group_id = ?').run(
      finalLabel,
      finalDuration,
      req.userId,
      log.plan_group_id
    );
  }

  res.json(db.prepare('SELECT * FROM activity_logs WHERE id = ? AND user_id = ?').get(req.params.id, req.userId));
});

app.delete('/api/activities/:id', (req, res) => {
  db.prepare('DELETE FROM exercise_sets WHERE activity_log_id = ? AND user_id = ?').run(req.params.id, req.userId);
  db.prepare('DELETE FROM activity_exercises WHERE activity_log_id = ? AND user_id = ?').run(req.params.id, req.userId);
  db.prepare('DELETE FROM activity_logs WHERE id = ? AND user_id = ?').run(req.params.id, req.userId);
  res.status(204).end();
});

// --- Exercises within a strength-training activity_logs entry (type='force') ---
// set_targets is stored as a JSON string (or NULL) — parsed back to a real array/null here so
// every response consistently hands the client an array instead of a string to re-parse.
function serializeExercise(row) {
  return { ...row, set_targets: row.set_targets ? JSON.parse(row.set_targets) : null };
}

app.get('/api/activities/:id/exercises', (req, res) => {
  const rows = db
    .prepare('SELECT * FROM activity_exercises WHERE activity_log_id = ? AND user_id = ? ORDER BY order_index, id')
    .all(req.params.id, req.userId);
  res.json(rows.map(serializeExercise));
});

// Array of ["5-9↑", "10-15↓", ...] (a per-set rep target, e.g. from a reverse-pyramid scheme) ->
// a JSON string to store, or null if absent/empty/malformed — same "explicit null clears it"
// convention as muscle_group.
function normalizeSetTargets(input) {
  if (!Array.isArray(input) || input.length === 0) return null;
  const cleaned = input
    .map((s) => (typeof s === 'string' ? s.trim() : ''))
    .filter(Boolean)
    .slice(0, 8);
  return cleaned.length > 0 ? JSON.stringify(cleaned) : null;
}

// First set target's leading number (e.g. "5-9↑" -> 5) as a sane `reps` fallback for anything
// that only knows about the plain sets×reps shape (kcal estimates, exercises picked from history).
function repsFromSetTargets(setTargetsJson) {
  if (!setTargetsJson) return null;
  try {
    const [first] = JSON.parse(setTargetsJson);
    const n = parseInt(first, 10);
    return Number.isFinite(n) ? n : null;
  } catch {
    return null;
  }
}

function insertActivityExercise(userId, activityId, exercise, orderIndex) {
  const { name, sets, reps, weight_kg, muscle_group, set_targets } = exercise;
  const normalizedTargets = normalizeSetTargets(set_targets);

  const result = db
    .prepare(
      `INSERT INTO activity_exercises (user_id, activity_log_id, name, sets, reps, weight_kg, muscle_group, order_index, set_targets)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`
    )
    .run(
      userId,
      activityId,
      name,
      normalizedTargets ? JSON.parse(normalizedTargets).length : Number(sets) || 3,
      normalizedTargets ? repsFromSetTargets(normalizedTargets) || Number(reps) || 10 : Number(reps) || 10,
      weight_kg != null && weight_kg !== '' ? Number(weight_kg) : null,
      muscle_group && muscle_group.trim() ? muscle_group.trim() : null,
      orderIndex,
      normalizedTargets
    );

  return serializeExercise(db.prepare('SELECT * FROM activity_exercises WHERE id = ?').get(result.lastInsertRowid));
}

function nextExerciseOrder(userId, activityId) {
  const { maxOrder } = db
    .prepare('SELECT COALESCE(MAX(order_index), -1) AS maxOrder FROM activity_exercises WHERE activity_log_id = ? AND user_id = ?')
    .get(activityId, userId);
  return maxOrder + 1;
}

// Une séance partie d'un entraînement enregistré lui renvoie sa liste d'exercices après chaque
// changement : renommer un exercice dans la séance, en ajouter ou en retirer, modifie aussi
// l'entraînement. Sans ça, supprimer la séance et la refaire depuis l'entraînement ramenait les
// anciens noms. Une séance vidée de tous ses exercices laisse l'entraînement tel quel.
// Une séance créée sans entraînement (auto_template) en crée un à son premier exercice, sous son
// nom, ou « Séance du JJ/MM » sans nom : la supprimer ne fait plus perdre ses exercices.
function syncTemplateFromActivity(userId, activityId) {
  const activity = db.prepare('SELECT * FROM activity_logs WHERE id = ? AND user_id = ?').get(activityId, userId);
  if (!activity || (!activity.template_id && !activity.auto_template)) return;
  const exercises = db
    .prepare('SELECT * FROM activity_exercises WHERE activity_log_id = ? AND user_id = ? ORDER BY order_index, id')
    .all(activityId, userId)
    .map(serializeExercise);
  if (exercises.length === 0) return;
  if (!activity.template_id) {
    const [, m, d] = activity.date.split('-');
    const name = activity.label || `Séance du ${d}/${m}`;
    const created = db
      .prepare('INSERT INTO workout_templates (user_id, name, exercises) VALUES (?, ?, ?)')
      .run(userId, name, JSON.stringify(cleanTemplateExercises(exercises)));
    db.prepare('UPDATE activity_logs SET template_id = ? WHERE id = ? AND user_id = ?').run(created.lastInsertRowid, activityId, userId);
    return;
  }
  db.prepare('UPDATE workout_templates SET exercises = ? WHERE id = ? AND user_id = ?').run(
    JSON.stringify(cleanTemplateExercises(exercises)),
    activity.template_id,
    userId
  );
}

app.post('/api/activities/:id/exercises', (req, res) => {
  if (!req.body.name) return res.status(400).json({ error: 'name requis' });
  const activity = db.prepare('SELECT id FROM activity_logs WHERE id = ? AND user_id = ?').get(req.params.id, req.userId);
  if (!activity) return res.status(404).json({ error: 'Activité introuvable' });

  const created = insertActivityExercise(req.userId, req.params.id, req.body, nextExerciseOrder(req.userId, req.params.id));
  syncTemplateFromActivity(req.userId, req.params.id);
  res.status(201).json(created);
});

// Starting a workout from a saved template adds every one of its exercises at once. One request
// and one transaction rather than a POST per exercise: a dozen sequential round trips on a phone
// is a visible wait, and an interruption halfway left the new activity holding an arbitrary prefix
// of its own template.
app.post('/api/activities/:id/exercises/bulk', (req, res) => {
  const { exercises } = req.body;
  if (!Array.isArray(exercises)) return res.status(400).json({ error: 'exercises requis' });
  if (exercises.some((ex) => !ex?.name)) return res.status(400).json({ error: 'name requis pour chaque exercice' });
  const activity = db.prepare('SELECT id FROM activity_logs WHERE id = ? AND user_id = ?').get(req.params.id, req.userId);
  if (!activity) return res.status(404).json({ error: 'Activité introuvable' });

  const insertAll = db.transaction(() => {
    let order = nextExerciseOrder(req.userId, req.params.id);
    const created = exercises.map((ex) => insertActivityExercise(req.userId, req.params.id, ex, order++));
    syncTemplateFromActivity(req.userId, req.params.id);
    return created;
  });
  res.status(201).json(insertAll());
});

// L'ordre des exercices d'une séance, tel que la liste le montre après un déplacement : ids dans
// le nouvel ordre. Recopié dans l'entraînement enregistré comme tout autre changement.
app.put('/api/activities/:id/exercises/order', (req, res) => {
  const { ids } = req.body;
  if (!Array.isArray(ids)) return res.status(400).json({ error: 'ids requis' });
  const activity = db.prepare('SELECT id FROM activity_logs WHERE id = ? AND user_id = ?').get(req.params.id, req.userId);
  if (!activity) return res.status(404).json({ error: 'Activité introuvable' });
  const setOrder = db.prepare('UPDATE activity_exercises SET order_index = ? WHERE id = ? AND activity_log_id = ? AND user_id = ?');
  db.transaction(() => {
    ids.forEach((id, i) => setOrder.run(i, id, req.params.id, req.userId));
    syncTemplateFromActivity(req.userId, req.params.id);
  })();
  res.status(204).end();
});

app.put('/api/exercises/:id', (req, res) => {
  const existing = db.prepare('SELECT * FROM activity_exercises WHERE id = ? AND user_id = ?').get(req.params.id, req.userId);
  if (!existing) return res.status(404).json({ error: 'Exercice introuvable' });
  const { name, sets, reps, weight_kg, muscle_group, set_targets } = req.body;
  const normalizedTargets = set_targets !== undefined ? normalizeSetTargets(set_targets) : existing.set_targets;
  db.prepare(
    'UPDATE activity_exercises SET name = ?, sets = ?, reps = ?, weight_kg = ?, muscle_group = ?, set_targets = ? WHERE id = ? AND user_id = ?'
  ).run(
    name ?? existing.name,
    normalizedTargets
      ? JSON.parse(normalizedTargets).length
      : sets != null
        ? Number(sets)
        : existing.sets,
    normalizedTargets
      ? repsFromSetTargets(normalizedTargets) || (reps != null ? Number(reps) : existing.reps)
      : reps != null
        ? Number(reps)
        : existing.reps,
    weight_kg !== undefined ? (weight_kg !== '' && weight_kg !== null ? Number(weight_kg) : null) : existing.weight_kg,
    muscle_group !== undefined ? (muscle_group && muscle_group.trim() ? muscle_group.trim() : null) : existing.muscle_group,
    normalizedTargets,
    req.params.id,
    req.userId
  );
  syncTemplateFromActivity(req.userId, existing.activity_log_id);
  res.json(serializeExercise(db.prepare('SELECT * FROM activity_exercises WHERE id = ?').get(req.params.id)));
});

app.delete('/api/exercises/:id', (req, res) => {
  const existing = db.prepare('SELECT activity_log_id FROM activity_exercises WHERE id = ? AND user_id = ?').get(req.params.id, req.userId);
  db.prepare('DELETE FROM exercise_sets WHERE activity_exercise_id = ? AND user_id = ?').run(req.params.id, req.userId);
  db.prepare('DELETE FROM activity_exercises WHERE id = ? AND user_id = ?').run(req.params.id, req.userId);
  if (existing) syncTemplateFromActivity(req.userId, existing.activity_log_id);
  res.status(204).end();
});

// --- Validated sets: what was actually lifted, as opposed to what was planned ---
// The key two spellings of the same movement have to agree on. Done in JS because SQLite folds
// case for ASCII only: to it, "DÉVELOPPÉ COUCHÉ" and "développé couché" are two different
// exercises, which for a French exercise list is most of them.
function exerciseNameKey(name) {
  return String(name || '').trim().toLowerCase();
}

// Plain YYYY-MM-DD arithmetic, anchored at UTC midnight so a step of a day is always a day (see
// client/src/data/dates.js for the same reasoning on the other side).
function shiftDays(dateStr, delta) {
  const d = new Date(`${dateStr}T00:00:00Z`);
  d.setUTCDate(d.getUTCDate() + delta);
  return d.toISOString().slice(0, 10);
}

function mondayOf(dateStr) {
  const d = new Date(`${dateStr}T00:00:00Z`);
  return shiftDays(dateStr, -((d.getUTCDay() + 6) % 7));
}

// Epley: a set of 8 at 60kg and a set of 5 at 65kg aren't comparable as they stand, and picking
// the heavier one calls a dropped-rep session progress. This is the usual way to put both on one
// scale — an estimate, and treated as one: it's what the progression curve plots, never a number
// presented as a max the user has actually lifted. A bodyweight set (no weight) has no estimate.
function estimatedOneRepMax(weightKg, reps) {
  if (weightKg == null || weightKg <= 0 || !reps) return null;
  return weightKg * (1 + reps / 30);
}

function sessionStats(sets) {
  let volume = 0;
  let topWeight = null;
  let bestEst1rm = null;
  for (const s of sets) {
    volume += (s.weight_kg || 0) * s.reps;
    if (s.weight_kg != null && (topWeight == null || s.weight_kg > topWeight)) topWeight = s.weight_kg;
    const est = estimatedOneRepMax(s.weight_kg, s.reps);
    if (est != null && (bestEst1rm == null || est > bestEst1rm)) bestEst1rm = est;
  }
  return { volume, top_weight: topWeight, best_est_1rm: bestEst1rm };
}

// Groups ordered set rows into sessions. `limit` caps sessions, not rows — a session is the unit
// the history screen and the "last time" line both think in.
function groupSetsIntoSessions(rows, limit = Infinity) {
  const sessions = [];
  for (const row of rows) {
    let session = sessions[sessions.length - 1];
    if (!session || session.activity_log_id !== row.activity_log_id) {
      if (sessions.length === limit) break;
      session = { activity_log_id: row.activity_log_id, date: row.date, sets: [] };
      sessions.push(session);
    }
    session.sets.push({ set_index: row.set_index, weight_kg: row.weight_kg, reps: row.reps });
  }
  return sessions.map((s) => ({ ...s, ...sessionStats(s.sets) }));
}

// Personal bests for one movement: the heaviest set, the best estimated 1RM, and the biggest
// single session by volume. Computed over every set of that movement, so a record survives the
// history screen's session limit.
function exerciseRecords(userId, key, { excludeSetId } = {}) {
  const rows = db
    .prepare(
      `SELECT id, activity_log_id, date, set_index, weight_kg, reps
       FROM exercise_sets WHERE user_id = ? AND name_key = ? AND id != ?
       ORDER BY date DESC, activity_log_id DESC, set_index ASC`
    )
    .all(userId, key, excludeSetId ?? -1);
  if (rows.length === 0) return { top_weight: null, best_est_1rm: null, best_volume: null };

  const sessions = groupSetsIntoSessions(rows);
  const best = (values) => (values.length > 0 ? Math.max(...values) : null);
  return {
    top_weight: best(rows.filter((r) => r.weight_kg != null).map((r) => r.weight_kg)),
    best_est_1rm: best(rows.map((r) => estimatedOneRepMax(r.weight_kg, r.reps)).filter((v) => v != null)),
    best_volume: best(sessions.map((s) => s.volume).filter((v) => v > 0)),
  };
}

// One row per set, written the moment it's validated mid-session. The exercise's own name and
// date ride along (see the table comment in db.js) so progression can be followed per movement
// across months rather than per activity_exercises row, which is recreated every session.
app.put('/api/exercises/:id/sets/:setIndex', (req, res) => {
  const exercise = db
    .prepare(
      `SELECT ae.id, ae.name, ae.activity_log_id, al.date
       FROM activity_exercises ae JOIN activity_logs al ON al.id = ae.activity_log_id
       WHERE ae.id = ? AND ae.user_id = ?`
    )
    .get(req.params.id, req.userId);
  if (!exercise) return res.status(404).json({ error: 'Exercice introuvable' });

  const setIndex = Number(req.params.setIndex);
  const reps = Number(req.body.reps);
  if (!Number.isInteger(setIndex) || setIndex < 0) return res.status(400).json({ error: 'set_index invalide' });
  if (!Number.isFinite(reps) || reps <= 0) return res.status(400).json({ error: 'reps invalide' });
  const weightKg = req.body.weight_kg == null || req.body.weight_kg === '' ? null : Number(req.body.weight_kg);
  if (weightKg != null && !Number.isFinite(weightKg)) return res.status(400).json({ error: 'weight_kg invalide' });

  // Correcting an already-validated set rewrites that one row rather than logging the set twice —
  // the same operation the client performs when it re-sends a set it has just edited.
  db.prepare(
    `INSERT INTO exercise_sets (user_id, activity_log_id, activity_exercise_id, exercise_name, name_key, date, set_index, weight_kg, reps)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)
     ON CONFLICT (activity_exercise_id, set_index)
     DO UPDATE SET weight_kg = excluded.weight_kg, reps = excluded.reps`
  ).run(
    req.userId,
    exercise.activity_log_id,
    exercise.id,
    exercise.name,
    exerciseNameKey(exercise.name),
    exercise.date,
    setIndex,
    weightKg,
    Math.round(reps)
  );

  const saved = db
    .prepare('SELECT * FROM exercise_sets WHERE activity_exercise_id = ? AND set_index = ?')
    .get(exercise.id, setIndex);

  // Did this set just beat something? Compared against every other set of the movement, this one
  // excluded — otherwise it would be measured against itself and every set would be a record.
  // Answered here, on the write, because this is the only moment the answer is worth anything:
  // the screen can say so while the user is still standing at the bar.
  const previous = exerciseRecords(req.userId, exerciseNameKey(exercise.name), { excludeSetId: saved.id });
  const est1rm = estimatedOneRepMax(saved.weight_kg, saved.reps);
  const achieved = [];
  if (saved.weight_kg != null && (previous.top_weight == null || saved.weight_kg > previous.top_weight)) {
    achieved.push('top_weight');
  }
  if (est1rm != null && (previous.best_est_1rm == null || est1rm > previous.best_est_1rm)) {
    achieved.push('best_est_1rm');
  }

  // A first-ever set of a movement isn't a personal best, it's a first data point — calling it a
  // record would make the badge meaningless by firing on every new exercise.
  const isFirstEver = previous.top_weight == null && previous.best_est_1rm == null;

  res.status(200).json({ ...saved, est_1rm: est1rm, achieved: isFirstEver ? [] : achieved });
});

// Past sessions of one movement, most recent first, each with the sets it was actually done with.
// `exclude_activity_id` drops the session in progress, so an exercise being performed right now
// compares against the last time rather than against itself.
const HISTORY_SESSION_LIMIT = 20;

app.get('/api/exercise-history', (req, res) => {
  const name = String(req.query.name || '').trim();
  if (!name) return res.json({ name: '', sessions: [], records: { top_weight: null, best_est_1rm: null, best_volume: null } });
  const key = exerciseNameKey(name);
  const limit = Math.min(HISTORY_SESSION_LIMIT, Number(req.query.limit) || 10);

  const rows = db
    .prepare(
      `SELECT activity_log_id, date, set_index, weight_kg, reps
       FROM exercise_sets
       WHERE user_id = ? AND name_key = ? AND activity_log_id != ?
       ORDER BY date DESC, activity_log_id DESC, set_index ASC`
    )
    .all(req.userId, key, Number(req.query.exclude_activity_id) || -1);

  // Records are computed over every set of the movement, not over the page of sessions returned:
  // a best set from a year ago is still the best, whether or not it fits in this response.
  res.json({ name, sessions: groupSetsIntoSessions(rows, limit), records: exerciseRecords(req.userId, key) });
});

// Weekly training volume per muscle group (Monday-anchored weeks, most recent last so it reads
// left to right as a chart). muscle_group is joined live from activity_exercises rather than
// copied onto each set: regrouping an exercise should reshape past weeks too, since the point of
// the number is comparing like with like.
app.get('/api/muscle-volume', (req, res) => {
  const weeks = Math.min(26, Math.max(1, Number(req.query.weeks) || 8));
  const firstMonday = mondayOf(shiftDays(todayStr(), -7 * (weeks - 1)));

  const rows = db
    .prepare(
      `SELECT es.date, es.weight_kg, es.reps, ae.muscle_group
       FROM exercise_sets es
       LEFT JOIN activity_exercises ae ON ae.id = es.activity_exercise_id
       WHERE es.user_id = ? AND es.date >= ?`
    )
    .all(req.userId, firstMonday);

  const buckets = new Map();
  for (let i = 0; i < weeks; i++) {
    buckets.set(shiftDays(firstMonday, i * 7), new Map());
  }
  for (const row of rows) {
    const weekStart = mondayOf(row.date);
    const week = buckets.get(weekStart);
    if (!week) continue; // a set from before the window, pulled in by the date >= filter
    const group = row.muscle_group?.trim() || null;
    const entry = week.get(group) || { volume: 0, sets: 0 };
    entry.volume += (row.weight_kg || 0) * row.reps;
    entry.sets += 1;
    week.set(group, entry);
  }

  res.json({
    weeks: [...buckets].map(([weekStart, groups]) => ({
      week_start: weekStart,
      groups: [...groups]
        .map(([muscle_group, v]) => ({ muscle_group, ...v }))
        .sort((a, b) => b.volume - a.volume),
      volume: [...groups.values()].reduce((s, v) => s + v.volume, 0),
      sets: [...groups.values()].reduce((s, v) => s + v.sets, 0),
    })),
  });
});

// Every distinct exercise this user has ever logged (by name, case-insensitive), with its most
// recent muscle group/sets/reps/weight — powers the "Ajouter un exercice" picker so a past
// exercise can be reused with one tap instead of retyping it, without inventing a fake catalog.
app.get('/api/exercise-library', (req, res) => {
  const rows = db
    .prepare(
      `SELECT name, muscle_group, sets, reps, weight_kg, set_targets, MAX(created_at) AS last_used
       FROM activity_exercises WHERE user_id = ? GROUP BY LOWER(name) ORDER BY last_used DESC`
    )
    .all(req.userId);
  res.json(rows.map((r) => ({ ...r, set_targets: r.set_targets ? JSON.parse(r.set_targets) : null })));
});

// --- Saved workout templates (reusable exercise lists for a "force" session) ---
function serializeWorkoutTemplate(row) {
  return { ...row, exercises: JSON.parse(row.exercises) };
}

app.get('/api/workout-templates', (req, res) => {
  const rows = db.prepare('SELECT * FROM workout_templates WHERE user_id = ? ORDER BY id DESC').all(req.userId);
  res.json(rows.map(serializeWorkoutTemplate));
});

function cleanTemplateExercises(exercises) {
  return exercises
    .filter((e) => e && e.name && String(e.name).trim())
    .map((e) => {
      const normalizedTargets = normalizeSetTargets(e.set_targets);
      return {
        name: String(e.name).trim(),
        sets: normalizedTargets ? JSON.parse(normalizedTargets).length : Number(e.sets) || 3,
        reps: normalizedTargets ? repsFromSetTargets(normalizedTargets) || Number(e.reps) || 10 : Number(e.reps) || 10,
        weight_kg: e.weight_kg != null && e.weight_kg !== '' ? Number(e.weight_kg) : null,
        muscle_group: e.muscle_group && String(e.muscle_group).trim() ? String(e.muscle_group).trim() : null,
        set_targets: normalizedTargets ? JSON.parse(normalizedTargets) : null,
      };
    });
}

app.post('/api/workout-templates', (req, res) => {
  const { name, exercises } = req.body;
  if (!name || !name.trim() || !Array.isArray(exercises) || exercises.length === 0) {
    return res.status(400).json({ error: 'name et exercises requis' });
  }
  const result = db
    .prepare('INSERT INTO workout_templates (user_id, name, exercises) VALUES (?, ?, ?)')
    .run(req.userId, name.trim(), JSON.stringify(cleanTemplateExercises(exercises)));
  res.status(201).json(serializeWorkoutTemplate(db.prepare('SELECT * FROM workout_templates WHERE id = ?').get(result.lastInsertRowid)));
});

app.put('/api/workout-templates/:id', (req, res) => {
  const existing = db.prepare('SELECT * FROM workout_templates WHERE id = ? AND user_id = ?').get(req.params.id, req.userId);
  if (!existing) return res.status(404).json({ error: 'Modèle introuvable' });
  const { name, exercises } = req.body;
  if (name !== undefined && !name.trim()) {
    return res.status(400).json({ error: 'name requis' });
  }
  if (exercises !== undefined && (!Array.isArray(exercises) || exercises.length === 0)) {
    return res.status(400).json({ error: 'exercises requis' });
  }
  db.prepare('UPDATE workout_templates SET name = ?, exercises = ? WHERE id = ? AND user_id = ?').run(
    name !== undefined ? name.trim() : existing.name,
    exercises !== undefined ? JSON.stringify(cleanTemplateExercises(exercises)) : existing.exercises,
    req.params.id,
    req.userId
  );
  res.json(serializeWorkoutTemplate(db.prepare('SELECT * FROM workout_templates WHERE id = ?').get(req.params.id)));
});

app.delete('/api/workout-templates/:id', (req, res) => {
  db.prepare('DELETE FROM workout_templates WHERE id = ? AND user_id = ?').run(req.params.id, req.userId);
  res.status(204).end();
});

// --- Recurring activity plan (day-of-week template, e.g. "Course à pied" every mon/wed/fri) ---
app.get('/api/activity-plan', (req, res) => {
  const rows = db.prepare('SELECT * FROM activity_plan WHERE user_id = ? ORDER BY id').all(req.userId);
  res.json({ days: PLAN_DAYS, entries: rows });
});

app.post('/api/activity-plan', (req, res) => {
  const { days, type, duration_minutes, label, groupId } = req.body;
  if (!Array.isArray(days) || days.length === 0 || !type || !duration_minutes) {
    return res.status(400).json({ error: 'days, type et duration_minutes requis' });
  }
  if (!days.every((d) => PLAN_DAYS.some((p) => p.key === d))) {
    return res.status(400).json({ error: 'jour invalide' });
  }
  const finalLabel = label && label.trim() ? label.trim() : null;
  const finalGroupId = groupId || crypto.randomUUID();
  const insert = db.prepare('INSERT INTO activity_plan (user_id, day, type, duration_minutes, label, group_id) VALUES (?, ?, ?, ?, ?, ?)');
  const rows = days.map((d) => {
    const result = insert.run(req.userId, d, type, Number(duration_minutes), finalLabel, finalGroupId);
    return db.prepare('SELECT * FROM activity_plan WHERE id = ?').get(result.lastInsertRowid);
  });

  // The "Ajouter une activité" flow always logs today's occurrence directly (a separate
  // activity_logs row) in the same request cycle as creating the recurring template. If the
  // template also covers today's weekday, mark it pre-applied so the next apply-to-log call
  // doesn't materialize a second, duplicate entry for today.
  const today = todayStr();
  const todayPlanDay = WEEKDAY_TO_PLAN_DAY[new Date(`${today}T00:00:00Z`).getUTCDay()];
  const markApplied = db.prepare(
    'INSERT OR IGNORE INTO activity_plan_applied (user_id, date, activity_plan_id) VALUES (?, ?, ?)'
  );
  for (const row of rows) {
    if (row.day === todayPlanDay) markApplied.run(req.userId, today, row.id);
  }

  res.status(201).json(rows);
});

// Edit or remove a whole recurring group (used for a "scheduled" future occurrence that hasn't
// materialized into a real activity_logs row yet, so there's no /api/activities/:id to hit).
app.put('/api/activity-plan/group/:groupId', (req, res) => {
  const { groupId } = req.params;
  const existing = db.prepare('SELECT * FROM activity_plan WHERE user_id = ? AND group_id = ?').all(req.userId, groupId);
  if (existing.length === 0) return res.status(404).json({ error: 'introuvable' });

  const { label, duration_minutes, days } = req.body;
  const finalLabel = label && label.trim() ? label.trim() : null;
  const finalDuration = duration_minutes != null ? Number(duration_minutes) : existing[0].duration_minutes;
  const type = existing[0].type;

  db.prepare('DELETE FROM activity_plan WHERE user_id = ? AND group_id = ?').run(req.userId, groupId);

  const validDays = Array.isArray(days) ? days.filter((d) => PLAN_DAYS.some((p) => p.key === d)) : [];
  const insert = db.prepare(
    'INSERT INTO activity_plan (user_id, day, type, duration_minutes, label, group_id) VALUES (?, ?, ?, ?, ?, ?)'
  );
  const today = todayStr();
  const todayPlanDay = WEEKDAY_TO_PLAN_DAY[new Date(`${today}T00:00:00Z`).getUTCDay()];
  const rows = validDays.map((day) => {
    const result = insert.run(req.userId, day, type, finalDuration, finalLabel, groupId);
    if (day === todayPlanDay) markPlanAppliedToday.run(req.userId, today, result.lastInsertRowid);
    return db.prepare('SELECT * FROM activity_plan WHERE id = ?').get(result.lastInsertRowid);
  });

  // Keep already-materialized logs for this group in sync too.
  db.prepare('UPDATE activity_logs SET label = ?, duration_minutes = ? WHERE user_id = ? AND plan_group_id = ?').run(
    finalLabel,
    finalDuration,
    req.userId,
    groupId
  );

  res.json(rows);
});

app.delete('/api/activity-plan/group/:groupId', (req, res) => {
  db.prepare('DELETE FROM activity_plan WHERE user_id = ? AND group_id = ?').run(req.userId, req.params.groupId);
  db.prepare('UPDATE activity_logs SET plan_group_id = NULL WHERE user_id = ? AND plan_group_id = ?').run(req.userId, req.params.groupId);
  res.status(204).end();
});

app.delete('/api/activity-plan/:id', (req, res) => {
  db.prepare('DELETE FROM activity_plan WHERE id = ? AND user_id = ?').run(req.params.id, req.userId);
  res.status(204).end();
});

// Auto-logs today's recurring activities into activity_logs — same "already applied" pattern as
// the meal plan's apply-to-journal, so deleting an auto-logged activity doesn't bring it back.
app.post('/api/activity-plan/apply-to-log', (req, res) => {
  const date = req.body.date || todayStr();
  const planDay = WEEKDAY_TO_PLAN_DAY[new Date(`${date}T00:00:00Z`).getUTCDay()];
  const entries = db.prepare('SELECT * FROM activity_plan WHERE user_id = ? AND day = ?').all(req.userId, planDay);

  const appliedIds = new Set(
    db
      .prepare('SELECT activity_plan_id FROM activity_plan_applied WHERE user_id = ? AND date = ?')
      .all(req.userId, date)
      .map((r) => r.activity_plan_id)
  );
  const markApplied = db.prepare(
    'INSERT OR IGNORE INTO activity_plan_applied (user_id, date, activity_plan_id) VALUES (?, ?, ?)'
  );

  const added = [];
  for (const entry of entries) {
    markApplied.run(req.userId, date, entry.id);
    if (appliedIds.has(entry.id)) continue;
    const kcal = netKcalFor(req.userId, entry.type, entry.duration_minutes);
    const result = db
      .prepare('INSERT INTO activity_logs (user_id, date, type, duration_minutes, kcal, label, plan_group_id) VALUES (?, ?, ?, ?, ?, ?, ?)')
      .run(req.userId, date, entry.type, entry.duration_minutes, kcal, entry.label ?? null, entry.group_id ?? null);
    added.push(db.prepare('SELECT * FROM activity_logs WHERE id = ?').get(result.lastInsertRowid));
  }
  res.json({ date, planDay, added });
});

// --- Water logs (700ml servings) ---
app.get('/api/water', (req, res) => {
  const date = req.query.date || todayStr();
  const logs = db.prepare('SELECT * FROM water_logs WHERE user_id = ? AND date = ? ORDER BY id').all(req.userId, date);
  const manualMl = logs.reduce((s, l) => s + l.amount_ml, 0);
  // Foods/drinks logged in ml (e.g. milk, coffee) count toward water too, on top of manual servings.
  const drinkFoodLogs = db
    .prepare(`SELECT label, quantity FROM food_logs WHERE user_id = ? AND date = ? AND unit = 'ml' ORDER BY quantity DESC`)
    .all(req.userId, date);
  const fromDrinksMl = drinkFoodLogs.reduce((s, l) => s + l.quantity, 0);
  const coffeeDrinkLogs = db
    .prepare('SELECT type, water_ml FROM coffee_logs WHERE user_id = ? AND date = ? ORDER BY water_ml DESC')
    .all(req.userId, date);
  const fromCoffeeMl = coffeeDrinkLogs.reduce((s, l) => s + l.water_ml, 0);
  const drinkSources = [
    ...drinkFoodLogs.map((l) => ({ label: l.label, value: l.quantity })),
    ...coffeeDrinkLogs.map((l) => ({ label: DRINK_TYPES[l.type]?.label || l.type, value: l.water_ml })),
  ].sort((a, b) => b.value - a.value);
  res.json({
    logs,
    totalMl: manualMl + fromDrinksMl + fromCoffeeMl,
    manualMl,
    fromDrinksMl,
    fromCoffeeMl,
    drinkSources,
  });
});

const WATER_PRESETS_ML = [250, 500, 700, 1000];

app.post('/api/water', (req, res) => {
  const date = req.body.date || todayStr();
  const amountMl = WATER_PRESETS_ML.includes(Number(req.body.amount_ml)) ? Number(req.body.amount_ml) : 700;
  const result = db
    .prepare('INSERT INTO water_logs (user_id, date, amount_ml) VALUES (?, ?, ?)')
    .run(req.userId, date, amountMl);
  const log = db.prepare('SELECT * FROM water_logs WHERE id = ?').get(result.lastInsertRowid);
  res.status(201).json(log);
});

app.delete('/api/water/:id', (req, res) => {
  db.prepare('DELETE FROM water_logs WHERE id = ? AND user_id = ?').run(req.params.id, req.userId);
  res.status(204).end();
});

// --- Web Push ---
// Notifications work on an iPhone only for a PWA added to the Home Screen (iOS 16.4+), and the
// permission prompt has to come from a tap inside that installed app — the client handles both.
// Without VAPID keys in the environment the whole feature stays off rather than half-working.
const VAPID_PUBLIC_KEY = process.env.VAPID_PUBLIC_KEY || '';
const VAPID_PRIVATE_KEY = process.env.VAPID_PRIVATE_KEY || '';
const PUSH_ENABLED = Boolean(VAPID_PUBLIC_KEY && VAPID_PRIVATE_KEY);
if (PUSH_ENABLED) {
  webpush.setVapidDetails(process.env.VAPID_SUBJECT || 'mailto:fittrack@example.com', VAPID_PUBLIC_KEY, VAPID_PRIVATE_KEY);
} else {
  console.warn('Web Push disabled: set VAPID_PUBLIC_KEY and VAPID_PRIVATE_KEY to enable reminders.');
}

// Sends one notification to every device a user has registered. A subscription the push service
// rejects as gone (404/410) is deleted: that is how an app removed from the Home Screen, or a
// reinstalled one, stops being pushed to forever.
async function sendPushToUser(userId, payload) {
  if (!PUSH_ENABLED) return { sent: 0, failed: 0, gone: 0 };
  const subs = db.prepare('SELECT * FROM push_subscriptions WHERE user_id = ?').all(userId);
  let sent = 0;
  let failed = 0;
  let gone = 0;
  for (const sub of subs) {
    try {
      await webpush.sendNotification(
        { endpoint: sub.endpoint, keys: { p256dh: sub.p256dh, auth: sub.auth } },
        JSON.stringify(payload)
      );
      sent += 1;
    } catch (err) {
      if (err.statusCode === 404 || err.statusCode === 410) {
        db.prepare('DELETE FROM push_subscriptions WHERE id = ?').run(sub.id);
        gone += 1;
      } else {
        failed += 1;
        console.error('Push failed:', err.statusCode, err.body || err.message);
      }
    }
  }
  return { sent, failed, gone };
}

app.get('/api/push/status', (req, res) => {
  res.json({
    enabled: PUSH_ENABLED,
    publicKey: PUSH_ENABLED ? VAPID_PUBLIC_KEY : null,
    devices: db.prepare('SELECT COUNT(*) AS n FROM push_subscriptions WHERE user_id = ?').get(req.userId).n,
  });
});

app.post('/api/push/subscribe', (req, res) => {
  const { endpoint, keys } = req.body || {};
  if (!endpoint || !keys?.p256dh || !keys?.auth) return res.status(400).json({ error: 'Abonnement invalide' });
  // The same device re-subscribing (iOS reissues keys after a reinstall) updates its row.
  db.prepare(
    `INSERT INTO push_subscriptions (user_id, endpoint, p256dh, auth) VALUES (?, ?, ?, ?)
     ON CONFLICT(endpoint) DO UPDATE SET user_id = excluded.user_id, p256dh = excluded.p256dh, auth = excluded.auth`
  ).run(req.userId, endpoint, keys.p256dh, keys.auth);
  res.status(201).json({ ok: true });
});

app.post('/api/push/unsubscribe', (req, res) => {
  const endpoint = req.body?.endpoint;
  if (endpoint) db.prepare('DELETE FROM push_subscriptions WHERE endpoint = ? AND user_id = ?').run(endpoint, req.userId);
  else db.prepare('DELETE FROM push_subscriptions WHERE user_id = ?').run(req.userId);
  res.json({ ok: true });
});

app.post('/api/push/test', async (req, res) => {
  if (!PUSH_ENABLED) return res.status(503).json({ error: 'Notifications non configurées sur le serveur' });
  const result = await sendPushToUser(req.userId, {
    title: 'FitTrack',
    body: 'Notification de test — si tu vois ça, les rappels fonctionnent.',
    url: '/',
  });
  if (result.sent === 0) {
    return res.status(400).json({ error: "Aucun appareil abonné n'a pu être joint. Réactive les rappels sur cet appareil." });
  }
  res.json(result);
});

// --- Minuteur de repos ---
// The countdown itself stays in the page (ExerciseSession owns it, and it must keep running
// offline); the server is told about it only so the end-of-rest push can be sent from here. See
// restTimer.js for why the phone can't be trusted to fire it once the screen is locked.

app.post('/api/rest-timer', (req, res) => {
  const { seconds, exercise_name: exerciseName, set_number: setNumber, total_sets: totalSets } = req.body || {};
  if (!isValidRestSeconds(seconds)) return res.status(400).json({ error: 'Durée de repos invalide' });
  // Replaces whatever was pending: a rest paused and restarted, or one whose duration the user
  // just edited, must move the notification rather than add a second one.
  db.prepare(
    `INSERT INTO rest_timers (user_id, fire_at_ms, exercise_name, set_number, total_sets)
     VALUES (?, ?, ?, ?, ?)
     ON CONFLICT(user_id) DO UPDATE SET
       fire_at_ms = excluded.fire_at_ms,
       exercise_name = excluded.exercise_name,
       set_number = excluded.set_number,
       total_sets = excluded.total_sets,
       created_at = datetime('now')`
  ).run(
    req.userId,
    Date.now() + Math.round(Number(seconds) * 1000),
    typeof exerciseName === 'string' ? exerciseName.slice(0, 80) : null,
    Number.isFinite(Number(setNumber)) ? Number(setNumber) : null,
    Number.isFinite(Number(totalSets)) ? Number(totalSets) : null
  );
  res.status(201).json({ ok: true });
});

// Called when the rest is paused, skipped, or the exercise left — silence beats a push for a rest
// the user has already walked away from.
app.delete('/api/rest-timer', (req, res) => {
  db.prepare('DELETE FROM rest_timers WHERE user_id = ?').run(req.userId);
  res.json({ ok: true });
});

// Every second, not every minute like the supplement reminders: a rest notification a minute late
// is worthless. The table holds at most one row per user with a workout open, so this is a
// primary-key scan over a handful of rows.
const REST_TICK_MS = 1000;

async function runRestTimerTick(now = Date.now()) {
  const due = db.prepare('SELECT * FROM rest_timers WHERE fire_at_ms <= ?').all(now);
  let sent = 0;
  for (const timer of due) {
    // Claim by deleting before sending: sendPushToUser awaits the network, and a tick that lands
    // during that await must not find the row still there and send the same buzz twice.
    db.prepare('DELETE FROM rest_timers WHERE user_id = ? AND fire_at_ms = ?').run(timer.user_id, timer.fire_at_ms);
    if (!isWorthSending(timer.fire_at_ms, now)) continue;
    const message = buildRestDoneMessage({
      exerciseName: timer.exercise_name,
      setNumber: timer.set_number,
      totalSets: timer.total_sets,
    });
    const result = await sendPushToUser(timer.user_id, message);
    sent += result.sent;
  }
  return sent;
}

function startRestTimerScheduler() {
  if (!PUSH_ENABLED) return;
  setInterval(() => {
    runRestTimerTick().catch((err) => console.error('Rest timer tick failed:', err));
  }, REST_TICK_MS);
}

// --- VO2max ---
// Saisie à la main depuis Apple Santé (une PWA ne lit pas HealthKit), classée par rapport aux
// normes du Cooper Institute et assortie d'un objectif : le palier juste au-dessus.
app.get('/api/vo2max', (req, res) => {
  const logs = db
    .prepare('SELECT id, date, value FROM vo2max_logs WHERE user_id = ? ORDER BY date')
    .all(req.userId);
  const profile = getProfile(req.userId);
  const age = ageFromBirthdate(profile?.birthdate);
  const band = bandFor(profile?.sex, age);
  const latest = logs.length > 0 ? logs[logs.length - 1] : null;

  res.json({
    logs,
    latest,
    age,
    sex: profile?.sex || null,
    band,
    category: latest ? categoryFor(latest.value, band) : null,
    goal: latest ? suggestedGoal(latest.value, band) : band?.good ?? null,
    trend: vo2maxTrend(logs),
  });
});

app.post('/api/vo2max', (req, res) => {
  const date = req.body?.date || todayStr();
  const value = Number(req.body?.value);
  // Une VO2max humaine tient entre ces bornes : en dehors, c'est une faute de frappe, et une
  // valeur aberrante fausserait le graphique bien après qu'on l'ait oubliée.
  if (!Number.isFinite(value) || value < 15 || value > 95) {
    return res.status(400).json({ error: 'Valeur invalide (attendu entre 15 et 95 ml/kg/min)' });
  }
  db.prepare(
    `INSERT INTO vo2max_logs (user_id, date, value) VALUES (?, ?, ?)
     ON CONFLICT(user_id, date) DO UPDATE SET value = excluded.value`
  ).run(req.userId, date, Math.round(value * 10) / 10);
  res.status(201).json(db.prepare('SELECT id, date, value FROM vo2max_logs WHERE user_id = ? AND date = ?').get(req.userId, date));
});

app.delete('/api/vo2max/:id', (req, res) => {
  db.prepare('DELETE FROM vo2max_logs WHERE id = ? AND user_id = ?').run(req.params.id, req.userId);
  res.status(204).end();
});

// --- Checklist salle de sport ---
// The list of things not to forget, and the locker number for the day. Both are per date: a tick
// or a locker number is about one visit, and carrying either over to tomorrow would be a lie.
const MAX_CHECKLIST_LABEL = 80;
const MAX_LOCKER_LENGTH = 12;

function checklistForDate(userId, date) {
  const items = db
    .prepare('SELECT id, label, sort_order FROM checklist_items WHERE user_id = ? ORDER BY sort_order, id')
    .all(userId);
  const checked = new Set(
    db
      .prepare('SELECT item_id FROM checklist_checks WHERE user_id = ? AND date = ?')
      .all(userId, date)
      .map((r) => r.item_id)
  );
  const locker = db.prepare('SELECT locker FROM gym_lockers WHERE user_id = ? AND date = ?').get(userId, date);
  return {
    date,
    items: items.map((item) => ({ ...item, checked: checked.has(item.id) })),
    checkedCount: items.filter((item) => checked.has(item.id)).length,
    locker: locker?.locker || '',
  };
}

app.get('/api/checklist', (req, res) => {
  res.json(checklistForDate(req.userId, req.query.date || todayStr()));
});

app.post('/api/checklist', (req, res) => {
  const label = String(req.body?.label || '').trim().slice(0, MAX_CHECKLIST_LABEL);
  if (!label) return res.status(400).json({ error: 'Intitulé requis' });
  const maxOrder = db.prepare('SELECT MAX(sort_order) AS m FROM checklist_items WHERE user_id = ?').get(req.userId).m;
  db.prepare('INSERT INTO checklist_items (user_id, label, sort_order) VALUES (?, ?, ?)').run(
    req.userId,
    label,
    (maxOrder ?? 0) + 1
  );
  res.status(201).json(checklistForDate(req.userId, req.body?.date || todayStr()));
});

// Declared before /api/checklist/:id — Express matches in order, and "locker" would otherwise be
// taken for an item id by that route, which then rejects the request for having no label.
// The locker number. An empty value clears it — that is how you say "I have left the gym", and it
// keeps a stale number from being mistaken for today's.
app.put('/api/checklist/locker', (req, res) => {
  const date = req.body?.date || todayStr();
  const locker = String(req.body?.locker ?? '').trim().slice(0, MAX_LOCKER_LENGTH);
  if (locker) {
    db.prepare(
      `INSERT INTO gym_lockers (user_id, date, locker) VALUES (?, ?, ?)
       ON CONFLICT(user_id, date) DO UPDATE SET locker = excluded.locker, updated_at = datetime('now')`
    ).run(req.userId, date, locker);
  } else {
    db.prepare('DELETE FROM gym_lockers WHERE user_id = ? AND date = ?').run(req.userId, date);
  }
  res.json(checklistForDate(req.userId, date));
});

app.put('/api/checklist/:id', (req, res) => {
  const label = String(req.body?.label || '').trim().slice(0, MAX_CHECKLIST_LABEL);
  if (!label) return res.status(400).json({ error: 'Intitulé requis' });
  db.prepare('UPDATE checklist_items SET label = ? WHERE id = ? AND user_id = ?').run(label, req.params.id, req.userId);
  res.json(checklistForDate(req.userId, req.body?.date || todayStr()));
});

// The ticks go with the item: keeping them would leave rows pointing at a line that no longer
// exists, and they mean nothing on their own.
app.delete('/api/checklist/:id', (req, res) => {
  db.prepare('DELETE FROM checklist_checks WHERE item_id = ? AND user_id = ?').run(req.params.id, req.userId);
  db.prepare('DELETE FROM checklist_items WHERE id = ? AND user_id = ?').run(req.params.id, req.userId);
  res.json(checklistForDate(req.userId, req.query.date || todayStr()));
});

app.post('/api/checklist/:id/check', (req, res) => {
  const date = req.body?.date || todayStr();
  const checked = req.body?.checked !== false;
  if (checked) {
    db.prepare('INSERT OR IGNORE INTO checklist_checks (user_id, item_id, date) VALUES (?, ?, ?)').run(
      req.userId,
      req.params.id,
      date
    );
  } else {
    db.prepare('DELETE FROM checklist_checks WHERE user_id = ? AND item_id = ? AND date = ?').run(
      req.userId,
      req.params.id,
      date
    );
  }
  res.json(checklistForDate(req.userId, date));
});

// Clearing the day's ticks without touching the list — for a second visit on the same day.
app.post('/api/checklist/uncheck-all', (req, res) => {
  const date = req.body?.date || todayStr();
  db.prepare('DELETE FROM checklist_checks WHERE user_id = ? AND date = ?').run(req.userId, date);
  res.json(checklistForDate(req.userId, date));
});

// --- Suppléments ---
// A supplement is taken either N times a day or once a month; there's no free-form scheduling.
// The monthly ones are counted over the whole calendar month, so one taken on the 3rd still reads
// as done on the 20th, and they only show up in the Journal's list while they're still to take.
const SUPPLEMENT_FREQUENCIES = ['daily', 'monthly'];
// When a supplement is taken, as a list (matin and/or soir) — purely a reminder label.
const SUPPLEMENT_MOMENTS = ['matin', 'soir'];

// SQLite's lower() is ASCII-only, so lower('MAGNÉSIUM') keeps its É and never matches
// 'magnésium' — name matching therefore happens in JS, which lowercases Unicode properly.
// Accents are stripped too: "Magnesium" and "Magnésium" are the same supplement typed twice.
function supplementNameKey(name) {
  return String(name || '')
    .trim()
    .toLowerCase()
    .normalize('NFD')
    .replace(/[\u0300-\u036f]/g, '');
}

function findSupplementByName(userId, name, exceptId = null) {
  const key = supplementNameKey(name);
  return db
    .prepare('SELECT * FROM supplements WHERE user_id = ?')
    .all(userId)
    .find((row) => supplementNameKey(row.name) === key && String(row.id) !== String(exceptId ?? ''));
}

function parseSupplementMoments(raw) {
  if (!raw) return [];
  try {
    const parsed = JSON.parse(raw);
    return Array.isArray(parsed) ? parsed.filter((m) => SUPPLEMENT_MOMENTS.includes(m)) : [];
  } catch {
    return [];
  }
}

// The date range a supplement's intakes are counted over: the day itself, or the calendar month.
// '-01'/'-31' bound the month fine since ISO dates compare lexicographically.
function supplementWindow(frequency, dateStr) {
  if (frequency === 'monthly') return [`${dateStr.slice(0, 7)}-01`, `${dateStr.slice(0, 7)}-31`];
  return [dateStr, dateStr];
}

// Normalises the shared body of POST/PUT — an unknown frequency falls back to 'daily'.
function supplementFromBody(body) {
  const name = String(body.name || '').trim();
  const frequency = SUPPLEMENT_FREQUENCIES.includes(body.frequency) ? body.frequency : 'daily';
  const times = Math.min(6, Math.max(1, Math.round(Number(body.times_per_day) || 1)));
  const moments = Array.isArray(body.time_of_day)
    ? body.time_of_day.filter((m) => SUPPLEMENT_MOMENTS.includes(m))
    : parseSupplementMoments(body.time_of_day);
  return {
    name,
    frequency,
    // A monthly supplement is a single tick over its month — no daily quota to fill.
    times_per_day: frequency === 'daily' ? times : 1,
    time_of_day: moments.length > 0 ? JSON.stringify(moments) : null,
  };
}

function supplementsForDate(userId, date) {
  const rows = db
    .prepare('SELECT * FROM supplements WHERE user_id = ? AND archived = 0 ORDER BY sort_order, id')
    .all(userId);
  const countInWindow = db.prepare(
    'SELECT COUNT(*) AS n FROM supplement_logs WHERE user_id = ? AND supplement_id = ? AND date BETWEEN ? AND ?'
  );
  const supplements = rows.map((row) => {
    // Rows written by earlier versions can carry a frequency that no longer exists ('days',
    // 'as_needed') or a times_per_day of 0 — and a 0 makes `count < times_per_day` false forever,
    // so ticking such a row would insert nothing and the checkbox would look dead. Normalise on
    // read rather than trusting whatever is in the column.
    const frequency = SUPPLEMENT_FREQUENCIES.includes(row.frequency) ? row.frequency : 'daily';
    const times = Math.max(1, Number(row.times_per_day) || 1);
    const [from, to] = supplementWindow(frequency, date);
    const takenCount = countInWindow.get(userId, row.id, from, to).n;
    const taken = takenCount >= times;
    return {
      ...row,
      archived: undefined,
      frequency,
      times_per_day: times,
      time_of_day: parseSupplementMoments(row.time_of_day),
      // A monthly one already taken this month has nothing left to ask of today.
      dueToday: frequency === 'daily' || !taken,
      takenCount: Math.min(takenCount, times),
      taken,
    };
  });
  const dueList = supplements.filter((s) => s.dueToday);
  // Supplements taken off the list stay on file, so adding one again is picking it back up with
  // its old settings rather than typing it out from scratch (see DELETE, which archives).
  const archived = db
    .prepare('SELECT * FROM supplements WHERE user_id = ? AND archived = 1 ORDER BY name')
    .all(userId)
    .map((row) => ({
      id: row.id,
      name: row.name,
      frequency: SUPPLEMENT_FREQUENCIES.includes(row.frequency) ? row.frequency : 'daily',
      times_per_day: Math.max(1, Number(row.times_per_day) || 1),
      time_of_day: parseSupplementMoments(row.time_of_day),
    }));
  return {
    date,
    supplements,
    archived,
    dueCount: dueList.length,
    takenCount: dueList.filter((s) => s.taken).length,
  };
}

app.get('/api/supplements', (req, res) => {
  res.json(supplementsForDate(req.userId, req.query.date || todayStr()));
});

app.post('/api/supplements', (req, res) => {
  const data = supplementFromBody(req.body);
  if (!data.name) return res.status(400).json({ error: 'Nom requis' });
  // Names are the identity here — the same supplement must never end up on the list twice, and
  // one that was taken off comes back rather than being created anew (its logs are still there).
  const sameName = findSupplementByName(req.userId, data.name);
  if (sameName) {
    if (!sameName.archived) return res.status(409).json({ error: 'Ce supplément est déjà dans la liste' });
    db.prepare(
      `UPDATE supplements SET archived = 0, name = ?, frequency = ?, times_per_day = ?, time_of_day = ?
       WHERE id = ? AND user_id = ?`
    ).run(data.name, data.frequency, data.times_per_day, data.time_of_day, sameName.id, req.userId);
    return res.status(201).json(supplementsForDate(req.userId, req.body.date || todayStr()));
  }
  const maxOrder = db
    .prepare('SELECT MAX(sort_order) AS m FROM supplements WHERE user_id = ?')
    .get(req.userId).m;
  db.prepare(
    `INSERT INTO supplements (user_id, name, frequency, times_per_day, time_of_day, sort_order)
     VALUES (?, ?, ?, ?, ?, ?)`
  ).run(req.userId, data.name, data.frequency, data.times_per_day, data.time_of_day, (maxOrder ?? 0) + 1);
  res.status(201).json(supplementsForDate(req.userId, req.body.date || todayStr()));
});

app.put('/api/supplements/:id', (req, res) => {
  const existing = db.prepare('SELECT * FROM supplements WHERE id = ? AND user_id = ?').get(req.params.id, req.userId);
  if (!existing) return res.status(404).json({ error: 'Supplément introuvable' });
  const data = supplementFromBody({ ...existing, ...req.body });
  if (!data.name) return res.status(400).json({ error: 'Nom requis' });
  const clash = findSupplementByName(req.userId, data.name, req.params.id);
  if (clash) return res.status(409).json({ error: 'Ce supplément est déjà dans la liste' });
  db.prepare(
    `UPDATE supplements SET name = ?, frequency = ?, times_per_day = ?, time_of_day = ?
     WHERE id = ? AND user_id = ?`
  ).run(data.name, data.frequency, data.times_per_day, data.time_of_day, req.params.id, req.userId);
  res.json(supplementsForDate(req.userId, req.body.date || todayStr()));
});

// Taking a supplement off the list archives it: it leaves the day's list but stays on file, so
// re-adding it later is one tap on a tag and its history is still attached. Nothing is destroyed
// here — a real delete would make "already registered" impossible to honour.
app.delete('/api/supplements/:id', (req, res) => {
  db.prepare('UPDATE supplements SET archived = 1 WHERE id = ? AND user_id = ?').run(req.params.id, req.userId);
  res.json(supplementsForDate(req.userId, req.query.date || todayStr()));
});

// Ticking off one intake. `taken: false` removes the most recent one instead, so the checkbox
// works both ways for supplements taken several times a day.
app.post('/api/supplements/:id/log', (req, res) => {
  const date = req.body.date || todayStr();
  const supplement = db.prepare('SELECT * FROM supplements WHERE id = ? AND user_id = ?').get(req.params.id, req.userId);
  if (!supplement) return res.status(404).json({ error: 'Supplément introuvable' });
  const taken = req.body.taken !== false;
  const times = Math.max(1, Number(supplement.times_per_day) || 1);
  const frequency = SUPPLEMENT_FREQUENCIES.includes(supplement.frequency) ? supplement.frequency : 'daily';
  const [from, to] = supplementWindow(frequency, date);
  const count = db
    .prepare('SELECT COUNT(*) AS n FROM supplement_logs WHERE user_id = ? AND supplement_id = ? AND date BETWEEN ? AND ?')
    .get(req.userId, supplement.id, from, to).n;
  if (taken) {
    if (count < times) {
      db.prepare('INSERT INTO supplement_logs (user_id, supplement_id, date) VALUES (?, ?, ?)').run(req.userId, supplement.id, date);
    }
  } else {
    const last = db
      .prepare(
        'SELECT id FROM supplement_logs WHERE user_id = ? AND supplement_id = ? AND date BETWEEN ? AND ? ORDER BY id DESC LIMIT 1'
      )
      .get(req.userId, supplement.id, from, to);
    if (last) db.prepare('DELETE FROM supplement_logs WHERE id = ?').run(last.id);
  }
  res.json(supplementsForDate(req.userId, date));
});

// --- "Boisson énergisante" logs ---
// Flexpresso is a fixed preset (700ml, 80mg) regardless of quantity picked — it's also what
// gets auto-applied when the "Flexpresso" food is spotted logged in breakfast (see below).
// The other three scale caffeine with the chosen liquid quantity (250-500ml).
const DRINK_TYPES = {
  eau: { label: 'Eau', caffeinePer100ml: 0 },
  // One shot of espresso (fixed 63mg caffeine, fixed kcal/macros for the espresso + 150ml
  // almond milk) regardless of the water_ml quantity picked — that's just how much of it you're
  // counting toward hydration, not how many espresso shots went into it.
  cafe_latte: {
    label: 'Café latte',
    fixedCaffeineMg: 63,
    fixedMacros: { kcal: 24.5, protein: 0.75, carbs: 0.15, fat: 1.95 },
  },
  the_vert: { label: 'Thé vert', caffeinePer100ml: 12 },
  matcha: { label: 'Matcha', caffeinePer100ml: 20 },
  whey: { label: 'Whey shaker', caffeinePer100ml: 0, hidden: true },
};

app.get('/api/coffee', (req, res) => {
  const date = req.query.date || todayStr();
  const logs = db.prepare('SELECT * FROM coffee_logs WHERE user_id = ? AND date = ? ORDER BY id').all(req.userId, date);
  res.json({
    types: DRINK_TYPES,
    logs,
    totalCaffeineMg: logs.reduce((s, l) => s + l.caffeine_mg, 0),
    totalWaterMl: logs.reduce((s, l) => s + l.water_ml, 0),
  });
});

app.post('/api/coffee', (req, res) => {
  const date = req.body.date || todayStr();
  const type = DRINK_TYPES[req.body.type] ? req.body.type : 'cafe_latte';
  const config = DRINK_TYPES[type];

  const waterMl =
    config.fixedWaterMl != null
      ? config.fixedWaterMl
      : Math.min(700, Math.max(250, Number(req.body.water_ml) || 250));
  const caffeineMg =
    config.fixedCaffeineMg ?? Math.round((config.caffeinePer100ml * waterMl) / 100);
  const macros = config.fixedMacros || { kcal: 0, protein: 0, carbs: 0, fat: 0 };

  const result = db
    .prepare(
      'INSERT INTO coffee_logs (user_id, date, type, caffeine_mg, water_ml, kcal, protein, carbs, fat) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)'
    )
    .run(req.userId, date, type, caffeineMg, waterMl, macros.kcal, macros.protein, macros.carbs, macros.fat);
  const log = db.prepare('SELECT * FROM coffee_logs WHERE id = ?').get(result.lastInsertRowid);
  res.status(201).json(log);
});

app.delete('/api/coffee/:id', (req, res) => {
  db.prepare('DELETE FROM coffee_logs WHERE id = ? AND user_id = ?').run(req.params.id, req.userId);
  res.status(204).end();
});

// --- Daily summary ---
app.get('/api/summary', (req, res) => {
  const date = req.query.date || todayStr();
  const summary = computeSummary(req.userId, date);
  res.json({ ...summary, energyBalance: computeEnergyBalance(req.userId, date, summary) });
});

// --- Recipes ---
function serializeRecipe(row) {
  const ingredients = JSON.parse(row.ingredients);
  // Le poids est calculé ici plutôt que par le client : c'est lui qui convertit « 250 g » en une
  // fraction de la recette, et l'aperçu affiché doit donner le même nombre que ce qui sera
  // enregistré.
  const weight = recipeWeight(ingredients, row.total_weight_g);
  return {
    ...row,
    ingredients,
    steps: JSON.parse(row.steps),
    favorite: !!row.favorite,
    tags: JSON.parse(row.tags || '[]'),
    weight_g: weight.grams,
    weight_measured: weight.measured,
    weight_complete: weight.complete,
    weight_missing: weight.missing,
  };
}

app.get('/api/recipes', (req, res) => {
  const rows = db.prepare('SELECT * FROM recipes WHERE user_id = ? ORDER BY id DESC').all(req.userId);
  res.json(rows.map(serializeRecipe));
});

app.post('/api/recipes', (req, res) => {
  const { title, description, image, portions, ingredients, steps, total_weight_g } = req.body;
  if (!title || !title.trim() || !Array.isArray(ingredients) || ingredients.length === 0) {
    return res.status(400).json({ error: 'title et ingredients requis' });
  }

  const cleanIngredients = ingredients
    .filter((i) => i.nom && i.nom.trim())
    .map((i) => ({
      nom: i.nom.trim(),
      qte: Number(i.qte) || 0,
      unite: i.unite || null,
      kcal: Number(i.kcal) || 0,
      proteines: Number(i.proteines) || 0,
      glucides: Number(i.glucides) || 0,
      lipides: Number(i.lipides) || 0,
    }));
  if (cleanIngredients.length === 0) {
    return res.status(400).json({ error: 'au moins un ingrédient valide requis' });
  }

  const cleanSteps = Array.isArray(steps) ? steps.filter((s) => s && s.trim()) : [];

  const result = db
    .prepare(
      `INSERT INTO recipes (user_id, title, description, image, portions, ingredients, steps, total_weight_g)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?)`
    )
    .run(
      req.userId,
      title.trim(),
      description || null,
      image || null,
      Number(portions) || 1,
      JSON.stringify(cleanIngredients),
      JSON.stringify(cleanSteps),
      Number(total_weight_g) > 0 ? Number(total_weight_g) : null
    );

  const row = db.prepare('SELECT * FROM recipes WHERE id = ?').get(result.lastInsertRowid);
  res.status(201).json(serializeRecipe(row));
});

app.post('/api/recipes/import', async (req, res) => {
  const { mode, text } = req.body;
  try {
    // URL import (web_search) was dropped — unreliable (frequent overload / empty / truncated
    // results, high token cost) compared to pasting the text, which just works.
    if (mode !== 'text') {
      return res.status(400).json({ error: 'mode invalide' });
    }
    if (!text) return res.status(400).json({ error: 'texte requis' });
    const recipe = await importRecipeFromText(text);

    const result = db
      .prepare(
        `INSERT INTO recipes (user_id, title, description, image, portions, ingredients, steps)
         VALUES (?, ?, ?, ?, ?, ?, ?)`
      )
      .run(
        req.userId,
        recipe.titre,
        recipe.description,
        recipe.image,
        recipe.portions || 1,
        JSON.stringify(recipe.ingredients),
        JSON.stringify(recipe.etapes)
      );

    const row = db.prepare('SELECT * FROM recipes WHERE id = ?').get(result.lastInsertRowid);
    res.status(201).json(serializeRecipe(row));
  } catch (err) {
    res.status(422).json({ error: friendlyImportError(err) });
  }
});

// The Anthropic SDK's error message is sometimes the raw API error JSON (e.g. for streamed
// requests) — surface something a user can actually read instead of dumping that at them.
function friendlyImportError(err) {
  const raw = err?.message || '';
  if (raw.includes('overloaded_error') || err?.status === 529) {
    return "Le service est actuellement surchargé côté Claude — réessaie dans quelques minutes, ou utilise \"Coller le texte\" à la place.";
  }
  if (err?.status === 429) {
    return 'Trop de requêtes pour le moment — réessaie dans une minute.';
  }
  if (raw.startsWith('{')) {
    return "Échec de l'import (le service Claude a renvoyé une erreur inattendue).";
  }
  return raw || "Échec de l'import";
}

app.put('/api/recipes/:id', (req, res) => {
  const { title, description, steps, portions, ingredients, image, favorite, tags, total_weight_g } = req.body;
  const current = db.prepare('SELECT * FROM recipes WHERE id = ? AND user_id = ?').get(req.params.id, req.userId);
  if (!current) return res.status(404).json({ error: 'recette introuvable' });

  const nextTitle = title !== undefined && title.trim() ? title.trim() : current.title;
  const nextDescription = description !== undefined ? description : current.description;
  const nextSteps = steps !== undefined ? JSON.stringify(steps.filter((s) => s.trim())) : current.steps;
  const nextPortions = portions ?? current.portions;
  const nextIngredients = ingredients ?? JSON.parse(current.ingredients);
  const nextImage = image !== undefined ? image : current.image;
  const nextFavorite = favorite !== undefined ? (favorite ? 1 : 0) : current.favorite;
  const nextTags = tags !== undefined ? JSON.stringify(tags) : current.tags;
  // Envoyer 0 (ou vide) efface le poids pesé et rend la main à la somme des ingrédients ; ne rien
  // envoyer le laisse tel quel.
  const nextWeight =
    total_weight_g === undefined ? current.total_weight_g : Number(total_weight_g) > 0 ? Number(total_weight_g) : null;

  db.prepare(
    'UPDATE recipes SET title = ?, description = ?, steps = ?, portions = ?, ingredients = ?, image = ?, favorite = ?, tags = ?, total_weight_g = ? WHERE id = ? AND user_id = ?'
  ).run(
    nextTitle, nextDescription, nextSteps, nextPortions, JSON.stringify(nextIngredients), nextImage,
    nextFavorite, nextTags, nextWeight, req.params.id, req.userId
  );

  const row = db.prepare('SELECT * FROM recipes WHERE id = ?').get(req.params.id);
  res.json(serializeRecipe(row));
});

app.delete('/api/recipes/:id', (req, res) => {
  db.prepare('DELETE FROM recipes WHERE id = ? AND user_id = ?').run(req.params.id, req.userId);
  res.status(204).end();
});

// --- Foods (personal library, macros per 100g) ---
app.get('/api/foods', (req, res) => {
  res.json(db.prepare('SELECT * FROM foods WHERE user_id = ? ORDER BY name').all(req.userId));
});

app.get('/api/rich-foods/:key', (req, res) => {
  const key = req.params.key;
  if (!NUTRIENT_KEYS.includes(key)) return res.status(404).json({ error: 'nutriment inconnu' });
  const unit = MICRO_REFERENCE[key]?.unit || 'g';
  const seen = new Set();
  const items = [];
  const pushItem = (name, value, cat) => {
    if (!name || value <= 0 || seen.has(name)) return;
    seen.add(name);
    items.push({ name, value, unit, cat });
  };
  // Reference foods only. The user's own library is deliberately left out: this screen answers
  // "what should I eat to get more of X", and a scan of a supplement tub or a branded product
  // logged once in the Journal isn't an answer to that — it just crowded out the real ones.
  for (const f of COMMON_FOODS[key] || []) pushItem(f.name, f[key] || 0, f.cat);
  items.sort((a, b) => b.value - a.value);
  // No slice any more: the list is grouped by category client-side, and cutting at 40 would drop
  // whole categories off the bottom of a long list (fibre alone has 70+ foods).
  res.json({
    key,
    label: MICRO_REFERENCE[key]?.label || key,
    unit,
    // Some nutrients need a word about what does *not* qualify (see omega3).
    note: MICRO_REFERENCE[key]?.note || null,
    foods: items,
  });
});

// The staple catalogue offered in the add-food search, so an empty library doesn't mean typing
// four macros by hand for rice. Read-only and identical for everyone — picking one copies it into
// the user's own foods (POST /api/foods), which is where it lives from then on.
app.get('/api/foods/base', (req, res) => {
  res.json(BASE_FOODS.map((f) => ({ ...f, group: groupOfCategory(f.cat) })));
});

// Foods in the library that are the same thing under two names — typically one typed by hand and
// one picked from the catalogue later. Candidates only: nothing is merged without being asked.
app.get('/api/foods/duplicates', (req, res) => {
  const foods = db.prepare('SELECT * FROM foods WHERE user_id = ?').all(req.userId);
  const counts = Object.fromEntries(
    db
      .prepare("SELECT source_id AS id, COUNT(*) AS n FROM food_logs WHERE user_id = ? AND source_type = 'food' GROUP BY source_id")
      .all(req.userId)
      .map((r) => [r.id, r.n])
  );
  const groups = findDuplicateGroups(foods).map((group) => {
    const survivor = pickSurvivor(group, counts);
    return {
      suggestedKeepId: survivor.id,
      items: group.map((f) => ({
        id: f.id,
        name: f.name,
        kcal_per_100g: f.kcal_per_100g,
        protein_per_100g: f.protein_per_100g,
        carbs_per_100g: f.carbs_per_100g,
        fat_per_100g: f.fat_per_100g,
        useCount: counts[f.id] || 0,
      })),
    };
  });
  res.json({ groups });
});

// Collapses several foods onto one. The history is *moved*, never dropped: every journal entry,
// favourite and planned meal pointing at a removed food is repointed at the survivor first, so a
// merge changes which row a past meal refers to and nothing else — the day's totals are already
// stored on the entry itself and do not move.
app.post('/api/foods/merge', (req, res) => {
  const keepId = Number(req.body?.keep_id);
  const removeIds = (Array.isArray(req.body?.remove_ids) ? req.body.remove_ids : []).map(Number).filter((id) => id && id !== keepId);
  if (!keepId || removeIds.length === 0) return res.status(400).json({ error: 'keep_id et remove_ids requis' });

  const owned = db
    .prepare(`SELECT id FROM foods WHERE user_id = ? AND id IN (${[keepId, ...removeIds].map(() => '?').join(',')})`)
    .all(req.userId, keepId, ...removeIds)
    .map((r) => r.id);
  if (!owned.includes(keepId) || removeIds.some((id) => !owned.includes(id))) {
    return res.status(404).json({ error: 'Aliment introuvable' });
  }

  const placeholders = removeIds.map(() => '?').join(',');
  const merge = db.transaction(() => {
    db.prepare(
      `UPDATE food_logs SET source_id = ? WHERE user_id = ? AND source_type = 'food' AND source_id IN (${placeholders})`
    ).run(keepId, req.userId, ...removeIds);
    // Favourites and plan entries carry a uniqueness constraint on (meal, source_type, source_id),
    // so repointing can collide with a row that already names the survivor. Those are dropped
    // rather than repointed: two identical favourites is not a state the app has a meaning for.
    for (const table of ['meal_favorites', 'meal_plan_entries']) {
      const rows = db
        .prepare(`SELECT * FROM ${table} WHERE user_id = ? AND source_type = 'food' AND source_id IN (${placeholders})`)
        .all(req.userId, ...removeIds);
      for (const row of rows) {
        try {
          db.prepare(`UPDATE ${table} SET source_id = ? WHERE id = ?`).run(keepId, row.id);
        } catch {
          db.prepare(`DELETE FROM ${table} WHERE id = ?`).run(row.id);
        }
      }
    }
    db.prepare(`DELETE FROM foods WHERE user_id = ? AND id IN (${placeholders})`).run(req.userId, ...removeIds);
  });
  merge();

  res.json({ kept: db.prepare('SELECT * FROM foods WHERE id = ?').get(keepId), removed: removeIds.length });
});

app.get('/api/foods/lookup/:barcode', async (req, res) => {
  try {
    const result = await lookupBarcode(req.params.barcode);
    res.json(result);
  } catch (err) {
    res.status(404).json({ error: err.message });
  }
});

app.get('/api/foods/search-online', async (req, res) => {
  const q = (req.query.q || '').trim();
  if (!q) return res.json([]);
  try {
    res.json(await searchFoodsOnline(q));
  } catch (err) {
    res.status(502).json({ error: err.message });
  }
});

// Manual trigger (also runs automatically once a day — see runDailyNutrientEstimation below).
app.post('/api/foods/estimate-missing-nutrients', async (req, res) => {
  try {
    res.json(await estimateMissingNutrients(db, req.userId, NUTRIENT_KEYS, INGREDIENT_NUTRIENT_FIELDS));
  } catch (err) {
    res.status(502).json({ error: err.message });
  }
});

// A parsed food (from text or from a photo) restated per 100 g, which is how every food is
// stored. The model states the portion it saw, so the whole conversion hinges on that one
// number: a missing or zero quantity turns every macro into Infinity and writes a food that
// poisons every total it's ever added to. Rejected instead — the caller turns a throw here into
// the same 422 "analyse ratée" the parse itself produces, which is what it is.
function perHundredGrams(parsed) {
  const quantity = Number(parsed.quantite_g);
  if (!Number.isFinite(quantity) || quantity <= 0) {
    throw new Error("L'analyse n'a pas pu déterminer la quantité — saisis-la à la main.");
  }
  const factor = 100 / quantity;
  const result = {
    name: parsed.nom,
    suggestedQuantity: quantity,
    kcal_per_100g: (Number(parsed.kcal) || 0) * factor,
    protein_per_100g: (Number(parsed.proteines) || 0) * factor,
    carbs_per_100g: (Number(parsed.glucides) || 0) * factor,
    fat_per_100g: (Number(parsed.lipides) || 0) * factor,
  };
  for (const key of NUTRIENT_KEYS) {
    result[`${key}_per_100g`] = (Number(parsed[INGREDIENT_NUTRIENT_FIELDS[key]]) || 0) * factor;
  }
  return result;
}

app.post('/api/foods/parse-text', async (req, res) => {
  const { text } = req.body;
  if (!text || !text.trim()) {
    return res.status(400).json({ error: 'texte requis' });
  }

  try {
    res.json(perHundredGrams(await parseFoodText(text)));
  } catch (err) {
    res.status(422).json({ error: err.message || "Échec de l'analyse" });
  }
});

const SUPPORTED_PHOTO_MIME_TYPES = new Set(['image/jpeg', 'image/png', 'image/gif', 'image/webp']);

app.post('/api/foods/parse-photo', uploadFoodPhoto.single('photo'), async (req, res) => {
  if (!req.file) {
    return res.status(400).json({ error: 'photo requise' });
  }
  const mediaType = SUPPORTED_PHOTO_MIME_TYPES.has(req.file.mimetype) ? req.file.mimetype : 'image/jpeg';

  try {
    res.json(perHundredGrams(await parseFoodPhoto(req.file.buffer.toString('base64'), mediaType)));
  } catch (err) {
    res.status(422).json({ error: err.message || "Échec de l'analyse" });
  }
});

app.post('/api/foods', async (req, res) => {
  const { name, kcal_per_100g, protein_per_100g, carbs_per_100g, fat_per_100g, category } = req.body;
  if (!name || kcal_per_100g === undefined) {
    return res.status(400).json({ error: 'name et kcal_per_100g requis' });
  }

  // Same product scanned/typed twice (or two brands sharing an identical name) should reuse the
  // existing row instead of creating a duplicate — case/whitespace-insensitive exact match, since
  // there's no barcode column to key off yet.
  const existing = db
    .prepare('SELECT * FROM foods WHERE user_id = ? AND LOWER(TRIM(name)) = LOWER(TRIM(?))')
    .get(req.userId, name);
  if (existing) {
    return res.status(200).json(existing);
  }

  const nutrientValues = {};
  for (const k of NUTRIENT_KEYS) nutrientValues[k] = Number(req.body[`${k}_per_100g`]) || 0;

  // Any newly created food gets its missing micronutrients filled in — manual entries (no
  // category) go straight to the AI; a barcode scan (category set) first tries copying from
  // another already-estimated food in the same OFF category (a second brand of eggs/skyr reuses
  // the first one's profile) and only calls the AI for whatever no peer has either.
  // "Missing" means the client didn't send the field at all — not just that it's 0, since the
  // manual creation form lets 0 be typed in as a real value (e.g. "this really has no sodium")
  // that must not get silently overwritten by an estimate.
  const missingKeys = NUTRIENT_KEYS.filter((k) => req.body[`${k}_per_100g`] === undefined);
  // Copying from a peer is a database read, so it stays on the request. The AI calls do not:
  // see enrichFoodInBackground below.
  let stillMissing = missingKeys;
  if (missingKeys.length > 0 && category) {
    const categoryPeers = db.prepare('SELECT * FROM foods WHERE user_id = ? AND category = ?').all(req.userId, category);
    stillMissing = [];
    for (const k of missingKeys) {
      const peer = categoryPeers.find((p) => p[`${k}_per_100g`]);
      if (peer) nutrientValues[k] = peer[`${k}_per_100g`];
      else stillMissing.push(k);
    }
  }

  const microbiome = { plant_name: null, is_fermented: 0, is_prebiotic: 0, is_polyphenol: 0 };
  const microbiomeClassified = 0;

  const nutrientCols = NUTRIENT_KEYS.map((k) => `${k}_per_100g`);
  const result = db
    .prepare(
      `INSERT INTO foods (user_id, name, kcal_per_100g, protein_per_100g, carbs_per_100g, fat_per_100g, category, ${nutrientCols.join(', ')}, plant_name, is_fermented, is_prebiotic, is_polyphenol, microbiome_classified)
       VALUES (?, ?, ?, ?, ?, ?, ?, ${nutrientCols.map(() => '?').join(', ')}, ?, ?, ?, ?, ?)`
    )
    .run(
      req.userId,
      name,
      Number(kcal_per_100g),
      Number(protein_per_100g) || 0,
      Number(carbs_per_100g) || 0,
      Number(fat_per_100g) || 0,
      category || '',
      ...NUTRIENT_KEYS.map((k) => nutrientValues[k]),
      microbiome.plant_name,
      microbiome.is_fermented,
      microbiome.is_prebiotic,
      microbiome.is_polyphenol,
      microbiomeClassified
    );

  const row = db.prepare('SELECT * FROM foods WHERE id = ?').get(result.lastInsertRowid);
  res.status(201).json(row);
  // Answered first, enriched after — see enrichFoodInBackground.
  enrichFoodInBackground(row, stillMissing);
});

/**
 * Micronutrient estimation and microbiome classification for a freshly created food. Both are AI
 * calls, and they used to run *before* the response: adding a food to a meal waited on two round
 * trips to the model, which is seconds on a good day and much worse when the API is failing —
 * from the phone it reads as a dead button, so the food gets tapped again.
 *
 * Nothing is lost by deferring them. The values land on the row a moment later, and the daily
 * batch job (estimateMissingNutrients) picks up anything still missing, which is exactly what
 * happens today whenever these calls fail.
 */
async function enrichFoodInBackground(row, missingKeys) {
  if (missingKeys.length > 0) {
    try {
      const estimated = await estimateNutrientsForFood(row.name, missingKeys, INGREDIENT_NUTRIENT_FIELDS);
      const sets = missingKeys.map((k) => `${k}_per_100g = ?`).join(', ');
      db.prepare(`UPDATE foods SET ${sets} WHERE id = ?`).run(...missingKeys.map((k) => estimated[k] || 0), row.id);
    } catch (err) {
      console.error('Nutrient estimation failed for', row.name, ':', err.message);
    }
  }
  try {
    const m = await classifyFood(row.name);
    db.prepare(
      'UPDATE foods SET plant_name = ?, is_fermented = ?, is_prebiotic = ?, is_polyphenol = ?, microbiome_classified = 1 WHERE id = ?'
    ).run(m.plant_name, m.is_fermented, m.is_prebiotic, m.is_polyphenol, row.id);
  } catch (err) {
    console.error('Microbiome classification failed for', row.name, ':', err.message);
  }
}

app.put('/api/foods/:id', async (req, res) => {
  const current = db.prepare('SELECT * FROM foods WHERE id = ? AND user_id = ?').get(req.params.id, req.userId);
  if (!current) return res.status(404).json({ error: 'aliment introuvable' });

  const baseFields = ['name', 'kcal_per_100g', 'protein_per_100g', 'carbs_per_100g', 'fat_per_100g'];
  const allCols = [...baseFields, ...NUTRIENT_KEYS.map((k) => `${k}_per_100g`)];
  const values = {};
  for (const c of allCols) {
    values[c] = req.body[c] === undefined ? current[c] : c === 'name' ? req.body[c] : Number(req.body[c]) || 0;
  }

  // Same auto-fill as creation: this food may predate estimation, or have been created manually
  // (no category to trigger it) — whatever micronutrient is still 0 after this edit gets
  // estimated instead of silently staying at 0 forever.
  const missingKeys = NUTRIENT_KEYS.filter((k) => !values[`${k}_per_100g`]);
  if (missingKeys.length > 0) {
    try {
      const estimated = await estimateNutrientsForFood(values.name, missingKeys, INGREDIENT_NUTRIENT_FIELDS);
      for (const k of missingKeys) values[`${k}_per_100g`] = estimated[k] || 0;
    } catch (err) {
      console.error('Nutrient estimation failed for', values.name, ':', err.message);
    }
  }

  const setCols = allCols.map((c) => `${c} = ?`);
  db.prepare(`UPDATE foods SET ${setCols.join(', ')} WHERE id = ? AND user_id = ?`).run(
    ...allCols.map((c) => values[c]),
    req.params.id,
    req.userId
  );
  res.json(db.prepare('SELECT * FROM foods WHERE id = ?').get(req.params.id));
});

app.delete('/api/foods/:id', (req, res) => {
  db.prepare('DELETE FROM foods WHERE id = ? AND user_id = ?').run(req.params.id, req.userId);
  res.status(204).end();
});

app.get('/api/foods/frequent', (req, res) => {
  const limit = Number(req.query.limit) || 10;
  // Recipes are logged as one 'recipe_ingredient' row per ingredient (not one 'recipe' row), so
  // "how many times was this recipe added" is COUNT(DISTINCT date+meal) over its ingredient rows.
  const rows = db
    .prepare(
      `SELECT source_type, source_id, label, use_count, last_used FROM (
         SELECT 'food' as source_type, fl.source_id as source_id, MAX(fl.label) as label,
           COUNT(*) as use_count, MAX(fl.created_at) as last_used
         FROM food_logs fl
         WHERE fl.user_id = ? AND fl.source_type = 'food' AND EXISTS (SELECT 1 FROM foods f WHERE f.id = fl.source_id AND f.user_id = fl.user_id)
         GROUP BY fl.source_id

         UNION ALL

         SELECT 'recipe' as source_type, fl.source_id as source_id,
           (SELECT r.title FROM recipes r WHERE r.id = fl.source_id) as label,
           COUNT(DISTINCT fl.date || '|' || fl.meal) as use_count, MAX(fl.created_at) as last_used
         FROM food_logs fl
         WHERE fl.user_id = ? AND fl.source_type = 'recipe_ingredient' AND EXISTS (SELECT 1 FROM recipes r WHERE r.id = fl.source_id AND r.user_id = fl.user_id)
         GROUP BY fl.source_id
       )
       ORDER BY use_count DESC, last_used DESC
       LIMIT ?`
    )
    .all(req.userId, req.userId, limit);
  res.json(rows);
});

// --- Macro log ---
/**
 * Les macros et micros d'une recette entière, avec ce qu'elle pèse.
 *
 * Tout ce qui parle d'une fraction de recette part d'ici : « 250 g de cheesecake » est le total
 * multiplié par 250 / poids. La portion n'est plus l'unité — elle ne se pesait pas, et deux
 * personnes ne se servaient jamais la même.
 */
function recipeTotals(userId, recipeId) {
  const recipe = db.prepare('SELECT * FROM recipes WHERE id = ? AND user_id = ?').get(recipeId, userId);
  if (!recipe) return null;

  const ingredients = JSON.parse(recipe.ingredients);
  const totals = ingredients.reduce(
    (acc, i) => {
      acc.kcal += Number(i.kcal) || 0;
      acc.protein += Number(i.proteines) || 0;
      acc.carbs += Number(i.glucides) || 0;
      acc.fat += Number(i.lipides) || 0;
      for (const key of NUTRIENT_KEYS) {
        acc[key] += Number(i[INGREDIENT_NUTRIENT_FIELDS[key]]) || 0;
      }
      return acc;
    },
    Object.fromEntries([
      ['kcal', 0], ['protein', 0], ['carbs', 0], ['fat', 0],
      ...NUTRIENT_KEYS.map((k) => [k, 0]),
    ])
  );

  return { title: recipe.title, totals, weightG: recipeWeight(ingredients, recipe.total_weight_g).grams };
}

function getRecipePortions(userId, recipeId) {
  return db.prepare('SELECT portions FROM recipes WHERE id = ? AND user_id = ?').get(recipeId, userId)?.portions || 1;
}

/** Les mêmes, ramenées au gramme. Null si la recette n'a pas de poids connu. */
function recipeMacrosPerGram(userId, recipeId) {
  const base = recipeTotals(userId, recipeId);
  if (!base || !base.weightG) return null;
  const perGram = { title: base.title, weightG: base.weightG };
  for (const key of Object.keys(base.totals)) perGram[key] = base.totals[key] / base.weightG;
  return perGram;
}

// Recipes are logged as one row per ingredient (source_type 'recipe_ingredient'), so the portions
// the user actually asked for isn't stored directly — recover it from the logged kcal total for
// that occurrence divided by the recipe's kcal-per-portion.
app.get('/api/food-logs/last-quantity', (req, res) => {
  const { source_type, source_id, meal } = req.query;
  if (!source_type || !source_id || !meal) return res.json({ quantity: null });

  if (source_type === 'food') {
    const row = db
      .prepare(
        `SELECT quantity FROM food_logs WHERE user_id = ? AND source_type = 'food' AND source_id = ? AND meal = ?
         ORDER BY created_at DESC LIMIT 1`
      )
      .get(req.userId, source_id, meal);
    return res.json({ quantity: row ? row.quantity : null });
  }

  if (source_type === 'recipe') {
    const group = db
      .prepare(
        `SELECT date, SUM(kcal) as total_kcal, MAX(created_at) as last_used
         FROM food_logs
         WHERE user_id = ? AND source_type = 'recipe_ingredient' AND source_id = ? AND meal = ?
         GROUP BY date
         ORDER BY last_used DESC
         LIMIT 1`
      )
      .get(req.userId, source_id, meal);
    if (!group) return res.json({ quantity: null });
    const perGram = recipeMacrosPerGram(req.userId, Number(source_id));
    if (!perGram || !perGram.kcal) return res.json({ quantity: null });
    // Les lignes enregistrées ne portent pas la quantité de recette, seulement celle de chaque
    // ingrédient : on la retrouve par les calories, qui sont proportionnelles.
    return res.json({ quantity: Math.round(group.total_kcal / perGram.kcal) });
  }

  res.json({ quantity: null });
});

app.get('/api/food-log', (req, res) => {
  const date = req.query.date || todayStr();
  if (req.query.meal) {
    res.json(
      db
        .prepare('SELECT * FROM food_logs WHERE user_id = ? AND date = ? AND meal = ? ORDER BY id')
        .all(req.userId, date, req.query.meal)
    );
  } else {
    res.json(db.prepare('SELECT * FROM food_logs WHERE user_id = ? AND date = ? ORDER BY id').all(req.userId, date));
  }
});

const nutrientCols = NUTRIENT_KEYS;

function insertFoodLogRow(userId, date, meal, source_type, source_id, label, qty, kcal, protein, carbs, fat, nutrients, unit = 'g', microbiome = null) {
  const m = microbiome || { plant_name: null, is_fermented: 0, is_prebiotic: 0, is_polyphenol: 0 };
  const result = db
    .prepare(
      `INSERT INTO food_logs (user_id, date, meal, source_type, source_id, label, quantity, kcal, protein, carbs, fat, unit, ${nutrientCols.join(', ')}, plant_name, is_fermented, is_prebiotic, is_polyphenol)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ${nutrientCols.map(() => '?').join(', ')}, ?, ?, ?, ?)`
    )
    .run(
      userId, date, meal, source_type, source_id, label, qty, kcal, protein, carbs, fat, unit,
      ...nutrientCols.map((k) => nutrients[k]),
      m.plant_name, m.is_fermented ? 1 : 0, m.is_prebiotic ? 1 : 0, m.is_polyphenol ? 1 : 0
    );
  return db.prepare('SELECT * FROM food_logs WHERE id = ?').get(result.lastInsertRowid);
}

// Shared by the manual "add to journal" flow and the meal-plan -> journal sync, so both
// compute macros/micros from the live food/recipe data the same way. A recipe is logged as
// one row PER INGREDIENT (not one aggregate row) so the Journal shows what was actually eaten.
// `unit` is purely a display/water-tracking tag (a food's macros are still keyed per 100g,
// treating an ml of a drink as equivalent to a gram) — logging a food in ml means "this was a
// drink", so its quantity also counts toward the day's water total (see GET /api/water).
// `adjustments` only applies to recipes: { excluded: ["Riz"], overrides: { "Poulet": 200 } } drops
// an ingredient or pins it to an absolute quantity, applied as the rows are built. The client used
// to log the recipe whole and then patch it — one request per touched ingredient, each refreshing
// the journal — which showed as the meal churning after the add, and left the excluded
// ingredients logged if anything interrupted the patching.
function insertFoodLog(userId, date, meal, source_type, source_id, quantity, unit = 'g', adjustments = null) {
  const qty = Number(quantity);

  if (source_type === 'food') {
    const food = db.prepare('SELECT * FROM foods WHERE id = ? AND user_id = ?').get(source_id, userId);
    if (!food) throw new Error('aliment introuvable');
    const factor = qty / 100;
    const nutrients = {};
    for (const key of NUTRIENT_KEYS) nutrients[key] = (food[`${key}_per_100g`] || 0) * factor;
    return [
      insertFoodLogRow(
        userId, date, meal, 'food', source_id, food.name, qty,
        food.kcal_per_100g * factor, food.protein_per_100g * factor,
        food.carbs_per_100g * factor, food.fat_per_100g * factor, nutrients, unit,
        { plant_name: food.plant_name, is_fermented: food.is_fermented, is_prebiotic: food.is_prebiotic, is_polyphenol: food.is_polyphenol }
      ),
    ];
  }

  if (source_type === 'recipe') {
    const recipe = db.prepare('SELECT * FROM recipes WHERE id = ? AND user_id = ?').get(source_id, userId);
    if (!recipe) throw new Error('recette introuvable');
    const ingredients = JSON.parse(recipe.ingredients);
    // Une recette s'ajoute en grammes du plat fini : 250 g de cheesecake, c'est 250 g rapportés à
    // ce que pèse le cheesecake entier. Chaque ingrédient est ensuite mis à cette échelle, donc
    // les 250 g se répartissent entre eux dans les proportions de la recette.
    //
    // L'ancienne unité — un nombre de portions — reste acceptée pour ce qui l'envoie encore (un
    // plan de repas enregistré avant le changement, par exemple) : « 2 » ne veut pas dire la même
    // chose que « 2 g », et se tromper d'un facteur 400 serait pire que porter les deux cas.
    // Faute de poids calculable — une recette dont aucun ingrédient ne se pèse (« 2 unités ») —
    // on retombe sur la portion plutôt que de refuser l'ajout : mieux vaut l'ancienne unité que
    // pas d'entrée du tout. Le client le sait et affiche « portion » dans ce cas.
    const weight = recipeWeight(ingredients, recipe.total_weight_g);
    const scale = unit === 'g' && weight.grams ? qty / weight.grams : qty / (recipe.portions || 1);
    const excluded = new Set(Array.isArray(adjustments?.excluded) ? adjustments.excluded : []);
    const overrides = adjustments?.overrides && typeof adjustments.overrides === 'object' ? adjustments.overrides : {};

    return ingredients
      .filter((ing) => !excluded.has(ing.nom))
      .map((ing) => {
        const defaultQty = (Number(ing.qte) || 0) * scale;
        const override = Number(overrides[ing.nom]);
        const rowQty = Number.isFinite(override) && override > 0 ? override : defaultQty;
        // Macros are stated per `ing.qte` in the recipe, so they follow the row's quantity — which
        // is the same proportional rule PUT /api/food-log/:id applies when a quantity is edited.
        const ratio = Number(ing.qte) > 0 ? rowQty / Number(ing.qte) : 0;
        const nutrients = {};
        for (const key of NUTRIENT_KEYS) {
          nutrients[key] = (Number(ing[INGREDIENT_NUTRIENT_FIELDS[key]]) || 0) * ratio;
        }
        return insertFoodLogRow(
          userId, date, meal, 'recipe_ingredient', source_id, ing.nom, rowQty,
          (Number(ing.kcal) || 0) * ratio, (Number(ing.proteines) || 0) * ratio,
          (Number(ing.glucides) || 0) * ratio, (Number(ing.lipides) || 0) * ratio, nutrients, ing.unite || 'g',
          { plant_name: ing.plant_name || null, is_fermented: ing.is_fermented, is_prebiotic: ing.is_prebiotic, is_polyphenol: ing.is_polyphenol }
        );
      });
  }

  throw new Error('source_type invalide');
}

app.post('/api/food-log', (req, res) => {
  const { date, meal, source_type, source_id, quantity, unit, ingredient_adjustments } = req.body;
  if (!source_type || !source_id || !quantity) {
    return res.status(400).json({ error: 'source_type, source_id et quantity requis' });
  }
  if (!mealsFor(getProfile(req.userId)).some((m) => m.key === meal)) {
    return res.status(400).json({ error: 'meal invalide' });
  }

  try {
    const rows = insertFoodLog(req.userId, date || todayStr(), meal, source_type, source_id, quantity, unit || 'g', ingredient_adjustments);
    res.status(201).json(rows);
  } catch (err) {
    res.status(404).json({ error: err.message });
  }
});

// Re-logging a recipe at a different portion count replaces its ingredient rows wholesale: the
// rows carry no portions field of their own, the count exists only as the scale baked into each
// ingredient's quantity, so there's nothing to UPDATE — they have to be rebuilt.
//
// It's one request, and one transaction, because the client used to do this as a delete-per-row
// followed by a re-add — a dozen round trips, each one refreshing the journal, so the meal
// visibly emptied out ingredient by ingredient before filling back in. Worse, an interruption
// partway through (a dropped connection, the app being evicted) left the meal holding half a
// recipe, or none of it.
//
// Declared above PUT /api/food-log/:id: Express matches in order, and ":id" would otherwise
// swallow "recipe-portions" as an id.
app.put('/api/food-log/recipe-portions', (req, res) => {
  // `grams` est la forme actuelle ; `portions` reste acceptée pour ce qui l'envoie encore.
  const { date, meal, recipe_id, portions, grams } = req.body;
  const inGrams = grams !== undefined && grams !== null;
  const qty = Number(inGrams ? grams : portions);
  if (!recipe_id || !Number.isFinite(qty) || qty <= 0) {
    return res.status(400).json({ error: 'recipe_id et grams requis' });
  }
  if (!mealsFor(getProfile(req.userId)).some((m) => m.key === meal)) {
    return res.status(400).json({ error: 'meal invalide' });
  }
  const day = date || todayStr();

  try {
    const replace = db.transaction(() => {
      db.prepare(
        `DELETE FROM food_logs
         WHERE user_id = ? AND date = ? AND meal = ? AND source_type = 'recipe_ingredient' AND source_id = ?`
      ).run(req.userId, day, meal, recipe_id);
      return insertFoodLog(req.userId, day, meal, 'recipe', recipe_id, qty, inGrams ? 'g' : 'portion');
    });
    res.json(replace());
  } catch (err) {
    res.status(404).json({ error: err.message });
  }
});

// Deleting a logged recipe as a whole. Same reasoning as the route above — one request, one
// transaction — because doing it row by row from the client made the recipe disappear one
// ingredient at a time, and an interruption left a partly-deleted recipe behind.
app.delete('/api/food-log/recipe-group', (req, res) => {
  const { date, meal, recipe_id } = req.body;
  if (!recipe_id) return res.status(400).json({ error: 'recipe_id requis' });

  const info = db
    .prepare(
      `DELETE FROM food_logs
       WHERE user_id = ? AND date = ? AND meal = ? AND source_type = 'recipe_ingredient' AND source_id = ?`
    )
    .run(req.userId, date || todayStr(), meal, recipe_id);
  res.json({ deleted: info.changes });
});

app.put('/api/food-log/:id', (req, res) => {
  const current = db.prepare('SELECT * FROM food_logs WHERE id = ? AND user_id = ?').get(req.params.id, req.userId);
  if (!current) return res.status(404).json({ error: 'entrée introuvable' });

  const newQty = Number(req.body.quantity);
  if (!newQty || newQty <= 0) return res.status(400).json({ error: 'quantity invalide' });
  // A row logged at quantity 0 has no ratio to scale by: dividing gives Infinity, and Infinity
  // times a macro of 0 is NaN, which is what used to get written back over every macro and
  // micronutrient on the row. Those rows are real — a recipe ingredient stated without a quantity
  // (sel, poivre, épices) is logged exactly as the recipe wrote it — and the journal's +/- buttons
  // send 5 g the moment either one is tapped. Nothing about the row says what 5 g of it would
  // weigh in kcal, so its macros are carried over untouched and only the quantity moves; whatever
  // lump figure the recipe stated for it stays that lump figure rather than being zeroed out.
  const factor = current.quantity > 0 ? newQty / current.quantity : 1;
  // unit is a display/water-tracking tag only (1ml treated as 1g for macro purposes), so
  // changing it alongside quantity doesn't affect the scaling math below.
  const unit = req.body.unit === 'ml' || req.body.unit === 'g' ? req.body.unit : current.unit;

  const setCols = [
    'quantity = ?', 'unit = ?', 'kcal = ?', 'protein = ?', 'carbs = ?', 'fat = ?',
    ...NUTRIENT_KEYS.map((k) => `${k} = ?`),
  ];
  const values = [
    newQty, unit, current.kcal * factor, current.protein * factor, current.carbs * factor, current.fat * factor,
    ...NUTRIENT_KEYS.map((k) => (current[k] || 0) * factor),
  ];
  db.prepare(`UPDATE food_logs SET ${setCols.join(', ')} WHERE id = ? AND user_id = ?`).run(...values, req.params.id, req.userId);

  res.json(db.prepare('SELECT * FROM food_logs WHERE id = ?').get(req.params.id));
});

app.delete('/api/food-log/:id', (req, res) => {
  db.prepare('DELETE FROM food_logs WHERE id = ? AND user_id = ?').run(req.params.id, req.userId);
  res.status(204).end();
});

// --- Meals / dashboard ---
app.get('/api/meal-types', (req, res) => {
  res.json(mealsFor(getProfile(req.userId)).map(({ key, label }) => ({ key, label })));
});

// --- Meal favorites (recurring foods/recipes for a given meal) ---
app.get('/api/meal-favorites', (req, res) => {
  const meal = req.query.meal;
  if (meal) {
    return res.json(db.prepare('SELECT * FROM meal_favorites WHERE user_id = ? AND meal = ? ORDER BY label').all(req.userId, meal));
  }
  res.json(db.prepare('SELECT * FROM meal_favorites WHERE user_id = ? ORDER BY label').all(req.userId));
});

app.post('/api/meal-favorites', (req, res) => {
  const { meal, source_type, source_id, label } = req.body;
  if (!mealsFor(getProfile(req.userId)).some((m) => m.key === meal)) {
    return res.status(400).json({ error: 'meal invalide' });
  }
  if (!source_type || !source_id || !label) {
    return res.status(400).json({ error: 'source_type, source_id et label requis' });
  }

  const result = db
    .prepare(
      `INSERT OR IGNORE INTO meal_favorites (user_id, meal, source_type, source_id, label)
       VALUES (?, ?, ?, ?, ?)`
    )
    .run(req.userId, meal, source_type, source_id, label);

  const row = result.lastInsertRowid
    ? db.prepare('SELECT * FROM meal_favorites WHERE id = ?').get(result.lastInsertRowid)
    : db
        .prepare('SELECT * FROM meal_favorites WHERE user_id = ? AND meal = ? AND source_type = ? AND source_id = ?')
        .get(req.userId, meal, source_type, source_id);

  res.status(201).json(row);
});

app.delete('/api/meal-favorites/:id', (req, res) => {
  db.prepare('DELETE FROM meal_favorites WHERE id = ? AND user_id = ?').run(req.params.id, req.userId);
  res.status(204).end();
});

// Fat-soluble vitamins (+ B12) are stored by the body over weeks/months, so a single day's
// value isn't physiologically meaningful — averages the last 7 days (ending at `endDate`) over
// however many of them actually have logs, same day-skipping approach as the weekly Rapport.
function weeklyAvgNutrients(userId, endDate) {
  const end = new Date(`${endDate}T00:00:00Z`);
  const totals = Object.fromEntries(NUTRIENT_KEYS.map((k) => [k, 0]));
  let daysWithData = 0;
  for (let i = 6; i >= 0; i--) {
    const d = new Date(end);
    d.setUTCDate(end.getUTCDate() - i);
    const dateStr = d.toISOString().slice(0, 10);
    const dayLogs = db.prepare('SELECT * FROM food_logs WHERE user_id = ? AND date = ?').all(userId, dateStr);
    if (dayLogs.length === 0) continue;
    daysWithData += 1;
    for (const l of dayLogs) {
      for (const key of NUTRIENT_KEYS) totals[key] += l[key] || 0;
    }
  }
  const n = daysWithData || 1;
  const avg = {};
  for (const key of NUTRIENT_KEYS) avg[key] = totals[key] / n;
  return avg;
}

// Monday-Sunday calendar week, offset weeks from the current one (0 = this week, -1 = last
// week). The current week stops at today (no point listing future dates); a past week is the
// full 7 days since it's already over.
function calendarWeekDates(offset = 0) {
  const today = new Date(`${todayStr()}T00:00:00Z`);
  const dow = today.getUTCDay() === 0 ? 7 : today.getUTCDay(); // Mon=1..Sun=7
  const monday = new Date(today);
  monday.setUTCDate(today.getUTCDate() - (dow - 1) + offset * 7);
  const lastDay = offset === 0 ? today : new Date(monday.getTime() + 6 * 86400000);
  const dates = [];
  for (let d = new Date(monday); d <= lastDay; d.setUTCDate(d.getUTCDate() + 1)) {
    dates.push(d.toISOString().slice(0, 10));
  }
  return dates;
}

// Previous full calendar month (e.g. today in July -> all of June), not a rolling 30-day window.
function previousCalendarMonthDates() {
  const today = new Date(`${todayStr()}T00:00:00Z`);
  const firstOfThisMonth = new Date(Date.UTC(today.getUTCFullYear(), today.getUTCMonth(), 1));
  const lastOfPrevMonth = new Date(firstOfThisMonth.getTime() - 86400000);
  const firstOfPrevMonth = new Date(Date.UTC(lastOfPrevMonth.getUTCFullYear(), lastOfPrevMonth.getUTCMonth(), 1));
  const dates = [];
  for (let d = new Date(firstOfPrevMonth); d <= lastOfPrevMonth; d.setUTCDate(d.getUTCDate() + 1)) {
    dates.push(d.toISOString().slice(0, 10));
  }
  return dates;
}

// Previous full calendar quarter (Jan-Mar / Apr-Jun / Jul-Sep / Oct-Dec) — e.g. today in July
// (Q3) -> all of Q2 (Apr 1 - Jun 30).
function previousCalendarQuarterDates() {
  const today = new Date(`${todayStr()}T00:00:00Z`);
  const currentQuarterStartMonth = Math.floor(today.getUTCMonth() / 3) * 3;
  const firstOfThisQuarter = new Date(Date.UTC(today.getUTCFullYear(), currentQuarterStartMonth, 1));
  const lastOfPrevQuarter = new Date(firstOfThisQuarter.getTime() - 86400000);
  const prevQuarterStartMonth = Math.floor(lastOfPrevQuarter.getUTCMonth() / 3) * 3;
  const firstOfPrevQuarter = new Date(Date.UTC(lastOfPrevQuarter.getUTCFullYear(), prevQuarterStartMonth, 1));
  const dates = [];
  for (let d = new Date(firstOfPrevQuarter); d <= lastOfPrevQuarter; d.setUTCDate(d.getUTCDate() + 1)) {
    dates.push(d.toISOString().slice(0, 10));
  }
  return dates;
}

// Groups a list of dates into Monday-anchored week buckets. For a single calendar week (7 or
// fewer dates) this produces exactly one bucket, so weekly-target math (sum vs weekly target)
// stays correct for "Semaine en cours"/"Semaine passée". For "Mois passé" it produces ~4-5
// buckets (including partial weeks at the month's edges), letting weekly objectives and plant
// diversity be averaged across the month's weeks instead of summed against an inflated target.
function weekBuckets(dates) {
  const buckets = new Map();
  for (const date of dates) {
    const d = new Date(`${date}T00:00:00Z`);
    const dow = d.getUTCDay() === 0 ? 7 : d.getUTCDay();
    const monday = new Date(d);
    monday.setUTCDate(d.getUTCDate() - (dow - 1));
    const key = monday.toISOString().slice(0, 10);
    if (!buckets.has(key)) buckets.set(key, []);
    buckets.get(key).push(date);
  }
  return [...buckets.values()];
}

// Plant diversity + fermented/prebiotic/polyphenol sources over a given calendar week (see
// calendarWeekDates) — "30 plants/week" only means something on a real Monday-Sunday week.
// `food`/`recipe_ingredient` rows carry their own plant_name snapshot; `recipe` (single
// aggregate row) rows don't, so as a best-effort fallback this looks up the still-existing
// recipe's current ingredients — a deleted recipe's plants are lost, same known gap as omega3.
function microbiomeSummaryForWeek(userId, dates) {
  const placeholders = dates.map(() => '?').join(',');
  const logs = db.prepare(`SELECT * FROM food_logs WHERE user_id = ? AND date IN (${placeholders})`).all(userId, ...dates);

  const plants = new Set();
  for (const l of logs) {
    if (l.plant_name) plants.add(l.plant_name);
  }
  const recipeRowIds = [...new Set(logs.filter((l) => l.source_type === 'recipe').map((l) => l.source_id))];
  if (recipeRowIds.length > 0) {
    const placeholders2 = recipeRowIds.map(() => '?').join(',');
    const recipes = db.prepare(`SELECT id, ingredients FROM recipes WHERE user_id = ? AND id IN (${placeholders2})`).all(userId, ...recipeRowIds);
    for (const r of recipes) {
      try {
        for (const ing of JSON.parse(r.ingredients)) {
          if (ing.plant_name) plants.add(ing.plant_name);
        }
      } catch {
        // ignore unparsable recipe JSON
      }
    }
  }

  return { plantCount: plants.size, plantList: [...plants].sort((a, b) => a.localeCompare(b, 'fr')) };
}

// FR/EN strings for buildPreviousDayImprovements below — this is the only server-generated text
// surfaced in the Journal UI, so it's the only spot that needs its own small i18n table rather
// than being hardcoded French like the rest of the (French-only) nutrition engine.
const IMPROVEMENT_I18N = {
  fr: {
    calories: 'Calories',
    proteines: 'Protéines',
    sodium: 'Sodium',
    cafeine: 'Caféine',
    microLabels: { fiber: 'Fibres', potassium: 'Potassium', magnesium: 'Magnésium', calcium: 'Calcium', vitamin_c: 'Vitamine C', zinc: 'Zinc', iron: 'Fer' },
    proteinSuggestion: '150 g de blanc de poulet ou 200 g de skyr (≈ 30-35 g de protéines)',
    microSuggestions: {
      fiber: 'des légumineuses, flocons d\'avoine, légumes ou fruits',
      potassium: "une pomme de terre avec la peau (300 g ≈ 900 mg) ou une poignée d'épinards",
      magnesium: '30 g d\'amandes (≈ 75 mg), des épinards, du chocolat noir ou des graines de courge',
      calcium: 'un laitage, 100 g de sardines, 30 g d\'amandes ou du tofu',
      vitamin_c: "un kiwi ou la moitié d'un poivron rouge (≈ 70-90 mg)",
      zinc: 'de la viande rouge, des fruits de mer, des œufs ou des graines de courge',
      iron: '100 g de lentilles cuites (≈ 3 mg) ou un steak de bœuf',
    },
    kcalOver: (n) => `${n} kcal au-dessus de ta cible hier — vise un peu moins aujourd'hui.`,
    kcalUnder: (n) => `${n} kcal en dessous de ta cible hier — vise un peu plus aujourd'hui.`,
    proteinDetail: (pct, suggestion) => `${pct}% de ta cible hier — ajoute ${suggestion} aujourd'hui.`,
    sodiumDetail: (n) => `Dépassé de ${n} mg hier — réduis le sel aujourd'hui.`,
    caffeineDetail: (n) => `Dépassée de ${n} mg hier — limite les cafés aujourd'hui.`,
    microDetail: (pct, suggestion) => `${pct}% de ta cible hier — ajoute ${suggestion} aujourd'hui.`,
  },
  en: {
    calories: 'Calories',
    proteines: 'Protein',
    sodium: 'Sodium',
    cafeine: 'Caffeine',
    microLabels: { fiber: 'Fiber', potassium: 'Potassium', magnesium: 'Magnesium', calcium: 'Calcium', vitamin_c: 'Vitamin C', zinc: 'Zinc', iron: 'Iron' },
    proteinSuggestion: '150 g of chicken breast or 200 g of skyr (≈ 30-35 g protein)',
    microSuggestions: {
      fiber: 'legumes, oats, vegetables or fruit',
      potassium: 'a potato with the skin on (300 g ≈ 900 mg) or a handful of spinach',
      magnesium: '30 g of almonds (≈ 75 mg), spinach, dark chocolate or pumpkin seeds',
      calcium: 'a dairy portion, 100 g of sardines, 30 g of almonds or tofu',
      vitamin_c: 'a kiwi or half a red bell pepper (≈ 70-90 mg)',
      zinc: 'red meat, seafood, eggs or pumpkin seeds',
      iron: '100 g of cooked lentils (≈ 3 mg) or a beef steak',
    },
    kcalOver: (n) => `${n} kcal above your target yesterday — aim a bit lower today.`,
    kcalUnder: (n) => `${n} kcal below your target yesterday — aim a bit higher today.`,
    proteinDetail: (pct, suggestion) => `${pct}% of your target yesterday — add ${suggestion} today.`,
    sodiumDetail: (n) => `Exceeded by ${n} mg yesterday — cut back on salt today.`,
    caffeineDetail: (n) => `Exceeded by ${n} mg yesterday — limit coffee today.`,
    microDetail: (pct, suggestion) => `${pct}% of your target yesterday — add ${suggestion} today.`,
  },
};

// Everything worth improving today, based on the previous day's numbers — one item per nutrient
// that missed the mark (kcal, protein, sodium/caffeine limits, daily-goal micros), sorted worst
// first. Only "needs improvement" items are returned (nothing for things that were fine), so the
// Journal banner can show a short, purely actionable list instead of a full recap.
function buildPreviousDayImprovements(userId, date, lang) {
  const S = IMPROVEMENT_I18N[lang] || IMPROVEMENT_I18N.fr;
  const prev = new Date(`${date}T00:00:00Z`);
  prev.setUTCDate(prev.getUTCDate() - 1);
  const prevDate = prev.toISOString().slice(0, 10);

  const logs = db.prepare('SELECT * FROM food_logs WHERE user_id = ? AND date = ?').all(userId, prevDate);
  if (logs.length === 0) return null;

  const summary = computeSummary(userId, prevDate);
  const consumed = logs.reduce((acc, l) => {
    acc.kcal += l.kcal;
    acc.protein += l.protein;
    for (const key of NUTRIENT_KEYS) acc[key] += l[key] || 0;
    return acc;
  }, EMPTY_TOTALS());
  const drinkLogs = db.prepare('SELECT * FROM coffee_logs WHERE user_id = ? AND date = ?').all(userId, prevDate);
  consumed.caffeine += drinkLogs.reduce((s, l) => s + l.caffeine_mg, 0);
  consumed.kcal += drinkLogs.reduce((s, l) => s + l.kcal, 0);
  consumed.protein += drinkLogs.reduce((s, l) => s + l.protein, 0);

  const profile = getProfile(userId);
  const { proteinTarget } = macroFloorsAndTargets(profile.weight_kg || 100);

  const items = [];
  const KCAL_TOLERANCE = 50;
  const kcalDiff = consumed.kcal - summary.targetIntake;
  if (kcalDiff > KCAL_TOLERANCE) {
    items.push({
      key: 'kcal',
      label: S.calories,
      severity: kcalDiff,
      detail: S.kcalOver(Math.round(kcalDiff)),
    });
  } else if (kcalDiff < -KCAL_TOLERANCE) {
    items.push({
      key: 'kcal',
      label: S.calories,
      severity: -kcalDiff,
      detail: S.kcalUnder(Math.round(-kcalDiff)),
    });
  }

  if (consumed.protein < proteinTarget * 0.9) {
    const pct = (consumed.protein / proteinTarget) * 100;
    items.push({
      key: 'protein',
      label: S.proteines,
      severity: 100 - pct,
      detail: S.proteinDetail(Math.round(pct), S.proteinSuggestion),
    });
  }

  if (consumed.sodium > MICRO_REFERENCE.sodium.reference) {
    items.push({
      key: 'sodium',
      label: S.sodium,
      severity: consumed.sodium - MICRO_REFERENCE.sodium.reference,
      detail: S.sodiumDetail(Math.round(consumed.sodium - MICRO_REFERENCE.sodium.reference)),
    });
  }
  if (consumed.caffeine > MICRO_REFERENCE.caffeine.reference) {
    items.push({
      key: 'caffeine',
      label: S.cafeine,
      severity: consumed.caffeine - MICRO_REFERENCE.caffeine.reference,
      detail: S.caffeineDetail(Math.round(consumed.caffeine - MICRO_REFERENCE.caffeine.reference)),
    });
  }

  const DAILY_GOAL_MICRO_KEYS = ['fiber', 'potassium', 'magnesium', 'calcium', 'vitamin_c', 'zinc', 'iron'];
  for (const key of DAILY_GOAL_MICRO_KEYS) {
    const ref = MICRO_REFERENCE[key];
    const pct = (consumed[key] / ref.reference) * 100;
    if (pct < 80) {
      items.push({
        key,
        label: S.microLabels[key] || ref.label,
        severity: 80 - pct,
        detail: S.microDetail(Math.round(pct), S.microSuggestions[key] || ref.label),
      });
    }
  }

  items.sort((a, b) => b.severity - a.severity);
  return { date: prevDate, items: items.map(({ key, label, detail }) => ({ key, label, detail })) };
}

app.get('/api/dashboard', (req, res) => {
  const date = req.query.date || todayStr();
  const lang = req.query.lang === 'en' ? 'en' : 'fr';
  const summary = computeSummary(req.userId, date);
  const logs = db.prepare('SELECT * FROM food_logs WHERE user_id = ? AND date = ? ORDER BY id').all(req.userId, date);

  const consumed = logs.reduce((acc, l) => {
    acc.kcal += l.kcal;
    acc.protein += l.protein;
    acc.carbs += l.carbs;
    acc.fat += l.fat;
    for (const key of NUTRIENT_KEYS) acc[key] += l[key] || 0;
    return acc;
  }, EMPTY_TOTALS());

  // "Boisson énergisante" drinks: caffeine always counts toward the micronutrient total, and
  // whichever ones have a real recipe behind them (café latte's espresso + almond milk) also
  // count toward kcal/macros.
  const drinkLogs = db.prepare('SELECT * FROM coffee_logs WHERE user_id = ? AND date = ?').all(req.userId, date);
  const coffeeCaffeineMg = drinkLogs.reduce((s, l) => s + l.caffeine_mg, 0);
  consumed.caffeine += coffeeCaffeineMg;
  for (const l of drinkLogs) {
    consumed.kcal += l.kcal;
    consumed.protein += l.protein;
    consumed.carbs += l.carbs;
    consumed.fat += l.fat;
  }

  const macroTargets = computeMacroTargetsFor(summary);
  const weeklyAvg = weeklyAvgNutrients(req.userId, date);
  const micros = buildMicroList(NUTRIENT_KEYS, (key) =>
    MICRO_REFERENCE[key]?.weeklyAvg ? weeklyAvg[key] : consumed[key]
  );

  // Which logged foods/ingredients contributed to each micronutrient today, so "3.4/8mg fer"
  // can be traced back to "Œufs 1.8mg, Poulet 1.2mg..." instead of staying an opaque total.
  const microSources = {};
  for (const key of NUTRIENT_KEYS) {
    microSources[key] = logs
      .filter((l) => (l[key] || 0) > 0)
      .map((l) => ({ label: l.label, value: l[key] }))
      .sort((a, b) => b.value - a.value)
      .slice(0, 6);
  }
  if (drinkLogs.length > 0) {
    const byType = {};
    for (const l of drinkLogs) {
      byType[l.type] = (byType[l.type] || 0) + l.caffeine_mg;
    }
    const drinkSources = Object.entries(byType)
      .filter(([, value]) => value > 0)
      .map(([type, value]) => ({ label: DRINK_TYPES[type]?.label || type, value }));
    microSources.caffeine = [...microSources.caffeine, ...drinkSources].sort((a, b) => b.value - a.value);
  }

  const meals = [...mealsWithBudget(summary), ...orphanMeals(summary.profile, logs.map((l) => l.meal))].map((m) => {
    const mealLogs = logs.filter((l) => l.meal === m.key);
    const mealTotals = mealLogs.reduce(
      (acc, l) => ({
        kcal: acc.kcal + l.kcal,
        protein: acc.protein + l.protein,
        carbs: acc.carbs + l.carbs,
        fat: acc.fat + l.fat,
        fiber: acc.fiber + (l.fiber || 0),
      }),
      { kcal: 0, protein: 0, carbs: 0, fat: 0, fiber: 0 }
    );
    return {
      key: m.key,
      label: m.label,
      budgetKcal: m.budgetKcal,
      macroTargets: m.macroTargets,
      orphan: !!m.orphan,
      consumedKcal: mealTotals.kcal,
      consumedProtein: mealTotals.protein,
      consumedCarbs: mealTotals.carbs,
      consumedFat: mealTotals.fat,
      consumedFiber: mealTotals.fiber,
    };
  });

  res.json({
    date,
    targetIntake: summary.targetIntake,
    // Présent seulement quand le rééquilibrage est actif : ce qui reste d'un écart, et le surplus
    // du jour qui en découle.
    rebalance: summary.rebalance || null,
    consumedKcal: consumed.kcal,
    remainingKcal: summary.targetIntake - consumed.kcal,
    burnedKcal: summary.activitiesKcal,
    // Total expenditure and its four parts, so the journal's TDEE card doesn't have to refetch the
    // profile and redo the arithmetic the server already did for targetIntake.
    tdee: summary.tdeeBreakdown,
    // Burned vs eaten, plus whether the day is still a forecast.
    energyBalance: computeEnergyBalance(req.userId, date, summary),
    macros: {
      carbs: { consumed: consumed.carbs, target: macroTargets.carbs },
      protein: { consumed: consumed.protein, target: macroTargets.protein },
      fat: { consumed: consumed.fat, target: macroTargets.fat },
      fiber: { consumed: consumed.fiber, target: 30 },
    },
    micros,
    microSources,
    meals,
    previousDayImprovements: buildPreviousDayImprovements(req.userId, date, lang),
  });
});

// "Aujourd'hui" report: everything expressed as what's left, not what's been eaten — answers
// "what can I still eat today" instead of the trend Rapport's "how am I doing over time".
app.get('/api/today-report', (req, res) => {
  const date = req.query.date || todayStr();
  const summary = computeSummary(req.userId, date);
  const logs = db.prepare('SELECT * FROM food_logs WHERE user_id = ? AND date = ?').all(req.userId, date);

  const consumed = logs.reduce((acc, l) => {
    acc.kcal += l.kcal;
    acc.protein += l.protein;
    acc.carbs += l.carbs;
    acc.fat += l.fat;
    for (const key of NUTRIENT_KEYS) acc[key] += l[key] || 0;
    return acc;
  }, EMPTY_TOTALS());

  const drinkLogs = db.prepare('SELECT * FROM coffee_logs WHERE user_id = ? AND date = ?').all(req.userId, date);
  consumed.caffeine += drinkLogs.reduce((s, l) => s + l.caffeine_mg, 0);
  for (const l of drinkLogs) {
    consumed.kcal += l.kcal;
    consumed.protein += l.protein;
    consumed.carbs += l.carbs;
    consumed.fat += l.fat;
  }

  // 1. Seuils à ne pas dépasser (sodium/caféine) — inverted logic, low = good.
  const limits = Object.entries(MICRO_REFERENCE)
    .filter(([, ref]) => ref.kind === 'limit')
    .map(([key, ref]) => ({
      key,
      label: ref.label,
      unit: ref.unit,
      consumed: consumed[key] || 0,
      reference: ref.reference,
      remaining: ref.reference - (consumed[key] || 0),
    }));

  // 2. Objectifs du jour — only nutrients with a real daily requirement (kcal, protein first,
  // then the dailyGoal:true micros). Sodium already lives in `limits`, not duplicated here.
  const dailyGoals = [];
  const DAILY_GOAL_MICRO_KEYS = ['fiber', 'potassium', 'magnesium', 'calcium', 'vitamin_c', 'zinc', 'iron'];
  for (const key of DAILY_GOAL_MICRO_KEYS) {
    const ref = MICRO_REFERENCE[key];
    dailyGoals.push({
      key,
      label: ref.label,
      unit: ref.unit,
      consumed: consumed[key] || 0,
      target: ref.reference,
      remaining: ref.reference - (consumed[key] || 0),
    });
  }

  // 3. Nutrients with no meaningful daily target — either stored over weeks (fat-soluble
  // vitamins, B12) or naturally lumpy (omega-3, folate, selenium, iodine, choline). Just today's
  // amount, no bar/%/color — the real target lives in the weekly Rapport.
  const noGoalMicros = NUTRIENT_KEYS.filter((k) => MICRO_REFERENCE[k] && !hasDailyGoal(k)).map((key) => {
    const ref = MICRO_REFERENCE[key];
    return { key, label: ref.label, unit: ref.unit, consumed: consumed[key] || 0 };
  });
  noGoalMicros.push({ key: 'carbs', label: 'Glucides', unit: 'g', consumed: consumed.carbs });

  // 4. Microbiote — plant counter now matches the calendar week used by the weekly Rapport
  // (Monday-Sunday), not a trailing 7-day window.
  const fermentedFoods = logs.filter((l) => l.is_fermented).map((l) => l.label);
  const { plantCount, plantList } = microbiomeSummaryForWeek(req.userId, calendarWeekDates(0));
  const catalogPlants = db
    .prepare("SELECT DISTINCT plant_name FROM foods WHERE user_id = ? AND plant_name IS NOT NULL AND plant_name != ''")
    .all(req.userId)
    .map((r) => r.plant_name);
  const notYetEaten = catalogPlants.filter((p) => !plantList.includes(p));
  const plantSuggestionToday = notYetEaten.length > 0 ? notYetEaten[Math.floor(Math.random() * notYetEaten.length)] : null;

  // Which logged foods contributed to each nutrient today, so a click on any row can show
  // "d'où ça vient" instead of staying an opaque total — same source shape as the weekly/monthly
  // reports (buildMicroSources with n=1, i.e. today's raw values instead of a period average).
  const microSources = buildMicroSources(logs, 1);
  if (drinkLogs.length > 0) {
    const byType = {};
    for (const l of drinkLogs) byType[l.type] = (byType[l.type] || 0) + l.caffeine_mg;
    const drinkSources = Object.entries(byType)
      .filter(([, value]) => value > 0)
      .map(([type, value]) => ({ label: DRINK_TYPES[type]?.label || type, value }));
    microSources.caffeine = [...microSources.caffeine, ...drinkSources].sort((a, b) => b.value - a.value);
  }

  res.json({
    date,
    limits,
    dailyGoals,
    noGoalMicros,
    microSources,
    microbiote: {
      fermentedToday: fermentedFoods.length,
      fermentedFoods,
      plantSuggestionToday,
      plantCount,
      plantTarget: 30,
    },
    kcal: {
      // True energy balance (total kcal expended minus consumed), not the goal-relative
      // "objectif kcal" — that would always equal exactly goal_kcal regardless of what was
      // actually eaten, since objectif = tdee − goal_kcal. Same formula as the weekly Rapport.
      deficit: summary.tdee - consumed.kcal,
      totalBurned: summary.tdee,
      activitiesKcal: summary.activitiesKcal,
    },
  });
});

app.get('/api/meals/:key', (req, res) => {
  const date = req.query.date || todayStr();
  const summary = computeSummary(req.userId, date);
  const loggedKeys = db
    .prepare('SELECT DISTINCT meal FROM food_logs WHERE user_id = ? AND date = ?')
    .all(req.userId, date)
    .map((r) => r.meal);
  const mealDef = [...mealsWithBudget(summary), ...orphanMeals(summary.profile, loggedKeys)].find((m) => m.key === req.params.key);
  if (!mealDef) return res.status(404).json({ error: 'repas inconnu' });

  const entries = db
    .prepare('SELECT * FROM food_logs WHERE user_id = ? AND date = ? AND meal = ? ORDER BY id')
    .all(req.userId, date, mealDef.key);

  const consumed = entries.reduce(
    (acc, l) => ({
      kcal: acc.kcal + l.kcal,
      protein: acc.protein + l.protein,
      carbs: acc.carbs + l.carbs,
      fat: acc.fat + l.fat,
      fiber: acc.fiber + (l.fiber || 0),
    }),
    { kcal: 0, protein: 0, carbs: 0, fat: 0, fiber: 0 }
  );

  // Les macros du repas viennent de mealBudget.js : sa part des objectifs du jour, et en plus,
  // pour l'en-cas qui reçoit l'activité, ce que la séance ajoute (des glucides en mode grammes).
  const { macroTargets } = mealDef;

  res.json({
    key: mealDef.key,
    label: mealDef.label,
    budgetKcal: mealDef.budgetKcal,
    orphan: !!mealDef.orphan,
    consumed,
    macroTargets,
    entries,
  });
});

// --- Report (Rapport) ---
// Protein/fat aren't in MICRO_REFERENCE (they're macros), so they stay here rather than in
// nutrientReference.js's shared NUTRIENT_SUGGESTIONS.
const FOOD_SUGGESTIONS = {
  protein: '150 g de blanc de poulet ou 200 g de skyr (≈ 30-35 g de protéines)',
  fat: "une cuillère à soupe d'huile d'olive ou 30 g d'amandes",
};

// Weight-based protein/fat targets, shared by the trend Rapport and the "Aujourd'hui" report so
// the two views never disagree on what "165g de protéines" means for the same profile.
function macroFloorsAndTargets(referenceWeightKg) {
  return {
    proteinTarget: referenceWeightKg * 2.0,
    proteinFloor: referenceWeightKg * 1.6,
    fatTargetMin: referenceWeightKg * 0.8,
    fatTargetMax: referenceWeightKg * 1.0,
    fatFloor: referenceWeightKg * 0.6,
  };
}

// All date-only arithmetic here uses the UTC getters/setters (and a 'Z'-suffixed parse) so a
// local-midnight Date is never round-tripped through toISOString() (which returns UTC) — that
// mismatch silently shifts every date back by a day in any timezone ahead of UTC.
function isNextDay(prevDateStr, dateStr) {
  const prev = new Date(`${prevDateStr}T00:00:00Z`);
  const cur = new Date(`${dateStr}T00:00:00Z`);
  return cur - prev === 86400000;
}

function rangeDates(range) {
  const dates = [];
  const today = new Date(`${todayStr()}T00:00:00Z`);
  if (range === 'week') {
    const dow = today.getUTCDay() === 0 ? 7 : today.getUTCDay(); // Mon=1..Sun=7
    const monday = new Date(today);
    monday.setUTCDate(today.getUTCDate() - (dow - 1));
    for (let d = new Date(monday); d <= today; d.setUTCDate(d.getUTCDate() + 1)) {
      dates.push(d.toISOString().slice(0, 10));
    }
  } else if (range === 'month') {
    // Previous full calendar month (e.g. today in July -> all of June), not a rolling 30-day
    // window — matches the calendar-week logic used by "Semaine passée".
    const firstOfThisMonth = new Date(Date.UTC(today.getUTCFullYear(), today.getUTCMonth(), 1));
    const lastOfPrevMonth = new Date(firstOfThisMonth.getTime() - 86400000);
    const firstOfPrevMonth = new Date(Date.UTC(lastOfPrevMonth.getUTCFullYear(), lastOfPrevMonth.getUTCMonth(), 1));
    for (let d = new Date(firstOfPrevMonth); d <= lastOfPrevMonth; d.setUTCDate(d.getUTCDate() + 1)) {
      dates.push(d.toISOString().slice(0, 10));
    }
  } else {
    const n = { 7: 7, 14: 14, 30: 30, 60: 60, 90: 90 }[range] || 7;
    for (let i = n - 1; i >= 0; i--) {
      const d = new Date(today);
      d.setUTCDate(today.getUTCDate() - i);
      dates.push(d.toISOString().slice(0, 10));
    }
  }
  return dates;
}

const EMPTY_TOTALS = () =>
  Object.fromEntries([
    ['kcal', 0], ['protein', 0], ['carbs', 0], ['fat', 0],
    ...NUTRIENT_KEYS.map((k) => [k, 0]),
  ]);

// Which logged foods/ingredients contributed to each micronutrient over a period, so "450mg/j"
// can be traced back to "Saumon 300mg, Œufs 100mg..." instead of staying an opaque average.
function buildMicroSources(allLogs, n) {
  const sources = {};
  for (const key of NUTRIENT_KEYS) {
    const byLabel = new Map();
    for (const l of allLogs) {
      const value = l[key] || 0;
      if (value <= 0) continue;
      byLabel.set(l.label, (byLabel.get(l.label) || 0) + value);
    }
    sources[key] = [...byLabel.entries()]
      .map(([label, total]) => ({ label, value: total / n }))
      .sort((a, b) => b.value - a.value)
      .slice(0, 6);
  }
  return sources;
}

// Shared "what should I actually do about this" builder for the Semaine passée / 30 jours
// reports: deficiencies (floor nutrients under 80%) with a food suggestion, excesses (limit
// nutrients over 100%, i.e. sodium/caffeine) with their biggest contributing foods so there's
// something concrete to cut, and supplements for the handful of nutrients where food alone
// often isn't enough (see SUPPLEMENT_SUGGESTIONS).
function buildImprovementInsights(microList, sources) {
  const deficiencies = microList
    .filter((m) => m.kind !== 'limit' && m.pct < 80)
    .map((m) => ({ key: m.key, label: m.label, pct: m.pct, suggestion: NUTRIENT_SUGGESTIONS[m.key] || null }))
    .sort((a, b) => a.pct - b.pct);
  const excesses = microList
    .filter((m) => m.kind === 'limit' && m.pct > 100)
    .map((m) => ({ key: m.key, label: m.label, pct: m.pct, topSources: (sources[m.key] || []).slice(0, 3) }))
    .sort((a, b) => b.pct - a.pct);
  const supplements = microList
    .filter((m) => m.kind !== 'limit' && m.pct < 80 && SUPPLEMENT_SUGGESTIONS[m.key])
    .map((m) => ({ key: m.key, label: m.label, suggestion: SUPPLEMENT_SUGGESTIONS[m.key] }));
  return { deficiencies, excesses, supplements };
}

// First/last logged weight within a date range, for the 30-day trend view. Uses whatever weight
// was actually logged closest to (at or after) the range start / (at or before) the range end —
// not necessarily on those exact dates.
function weightEvolutionForRange(userId, dates) {
  const start = dates[0];
  const end = dates[dates.length - 1];
  const first = db.prepare('SELECT date, weight_kg FROM weight_logs WHERE user_id = ? AND date >= ? ORDER BY date ASC LIMIT 1').get(userId, start);
  const last = db.prepare('SELECT date, weight_kg FROM weight_logs WHERE user_id = ? AND date <= ? ORDER BY date DESC LIMIT 1').get(userId, end);
  if (!first || !last || first.date === last.date) return null;
  return {
    startDate: first.date,
    endDate: last.date,
    startWeightKg: first.weight_kg,
    endWeightKg: last.weight_kg,
    changeKg: last.weight_kg - first.weight_kg,
  };
}

app.get('/api/report', (req, res) => {
  const range = ['7', '14', '30', 'week', 'month'].includes(req.query.range) ? req.query.range : '7';
  const dates = rangeDates(range);
  const profile = getProfile(req.userId);
  const referenceWeightKg = profile.weight_kg || 100;

  const dayResults = [];
  const allLogs = [];
  const dailyAll = [];
  for (const date of dates) {
    const logs = db.prepare('SELECT * FROM food_logs WHERE user_id = ? AND date = ?').all(req.userId, date);
    const summary = computeSummary(req.userId, date);
    if (logs.length === 0) {
      dailyAll.push({ date, consumed: null, target: summary.targetIntake, logged: false });
      continue;
    }
    const totals = logs.reduce((acc, l) => {
      acc.kcal += l.kcal;
      acc.protein += l.protein;
      acc.carbs += l.carbs;
      acc.fat += l.fat;
      for (const key of NUTRIENT_KEYS) acc[key] += l[key] || 0;
      return acc;
    }, EMPTY_TOTALS());
    dayResults.push({ date, consumed: totals, target: summary.targetIntake });
    dailyAll.push({ date, consumed: totals.kcal, target: summary.targetIntake, logged: true });
    allLogs.push(...logs);
  }

  if (dayResults.length < 3) {
    return res.json({
      range,
      insufficientData: true,
      daysLogged: dayResults.length,
      daysInRange: dates.length,
    });
  }

  const n = dayResults.length;
  const avg = (sel) => dayResults.reduce((s, d) => s + sel(d), 0) / n;

  const avgConsumedKcal = avg((d) => d.consumed.kcal);
  const avgTargetKcal = avg((d) => d.target);
  const avgDiff = avgConsumedKcal - avgTargetKcal;
  const avgDiffPct = avgTargetKcal > 0 ? (avgDiff / avgTargetKcal) * 100 : 0;
  const cumulativeDeficit = dayResults.reduce((s, d) => s + (d.target - d.consumed.kcal), 0);
  const theoreticalWeightLossKg = cumulativeDeficit / 7700;
  const daysUnder2000 = dayResults.filter((d) => d.consumed.kcal < 2000).map((d) => d.date);

  const avgProtein = avg((d) => d.consumed.protein);
  const avgCarbs = avg((d) => d.consumed.carbs);
  const avgFat = avg((d) => d.consumed.fat);
  const avgFiber = avg((d) => d.consumed.fiber);

  const { proteinTarget, proteinFloor, fatTargetMin, fatTargetMax, fatFloor } =
    macroFloorsAndTargets(referenceWeightKg);

  // 'Correct' requires being within 10% of the actual target, not just above the (lower) floor —
  // 140g against a 165g target is still a real deficit (85%), even though it clears the 132g
  // floor. The floor stays as the "how urgent" signal for the low-fat consecutive-days check
  // below; it's no longer what decides the displayed status.
  const macros = {
    protein: {
      avg: avgProtein,
      target: proteinTarget,
      floor: proteinFloor,
      status: avgProtein < proteinTarget * 0.9 ? 'deficit' : 'correct',
    },
    fat: {
      avg: avgFat,
      targetMin: fatTargetMin,
      targetMax: fatTargetMax,
      floor: fatFloor,
      status: avgFat < fatFloor ? 'deficit' : avgFat < fatTargetMin ? 'faible' : 'correct',
    },
    carbs: { avg: avgCarbs },
    fiber: {
      avg: avgFiber,
      targetMin: 30,
      targetMax: 38,
      floor: 25,
      status: avgFiber < 25 ? 'deficit' : avgFiber < 30 ? 'faible' : 'correct',
    },
  };

  // Consecutive calendar-day check for the fat floor (not just consecutive logged entries).
  let maxConsecutiveFatLow = 0;
  let run = 0;
  let prevDate = null;
  for (const d of dayResults) {
    const low = d.consumed.fat < fatFloor;
    if (low && prevDate && isNextDay(prevDate, d.date)) run += 1;
    else run = low ? 1 : 0;
    maxConsecutiveFatLow = Math.max(maxConsecutiveFatLow, run);
    prevDate = d.date;
  }

  const micros = buildMicroList(NUTRIENT_KEYS, (key) => avg((d) => d.consumed[key]));
  const microSources = buildMicroSources(allLogs, n);
  const insights = buildImprovementInsights(micros, microSources);

  const recommendations = [];
  if (macros.protein.status === 'deficit') {
    recommendations.push(
      `Protéines sous le plancher (${avgProtein.toFixed(0)} g/j pour ${proteinFloor.toFixed(0)} g mini) : ajoute ${FOOD_SUGGESTIONS.protein} pour préserver ta masse musculaire en déficit.`
    );
  }
  if (macros.fat.status === 'deficit' || maxConsecutiveFatLow >= 2) {
    recommendations.push(
      `Lipides sous le plancher hormonal (${avgFat.toFixed(0)} g/j pour ${fatFloor.toFixed(0)} g mini)${maxConsecutiveFatLow >= 2 ? `, ${maxConsecutiveFatLow} jours d'affilée` : ''} : ajoute ${FOOD_SUGGESTIONS.fat}.`
    );
  }
  if (daysUnder2000.length >= 3) {
    recommendations.push(
      `${daysUnder2000.length} jours sous le plancher de 2000 kcal cette période : ce n'est pas un objectif à tenir, remonte vers ta cible (${avgTargetKcal.toFixed(0)} kcal).`
    );
  } else if (daysUnder2000.length > 0) {
    recommendations.push(
      `${daysUnder2000.length} jour(s) sous 2000 kcal (${daysUnder2000.join(', ')}) — un plancher, pas une performance.`
    );
  }
  for (const m of micros.filter((m) => m.suggestion).slice(0, 2)) {
    recommendations.push(`${m.label} à ${Math.round(m.pct)} % : ajoute ${m.suggestion}.`);
  }
  if (recommendations.length === 0) {
    recommendations.push('Macros et micronutriments dans les clous sur la période — rien à signaler.');
  }

  res.json({
    range,
    daysInRange: dates.length,
    daysLogged: n,
    loggedDates: dayResults.map((d) => d.date),
    referenceWeightKg,
    calories: {
      avgConsumed: avgConsumedKcal,
      avgTarget: avgTargetKcal,
      avgDiff,
      avgDiffPct,
      cumulativeDeficit,
      theoreticalWeightLossKg,
      daily: dailyAll,
      daysUnder2000,
    },
    macros,
    micros,
    microSources,
    weightEvolution: weightEvolutionForRange(req.userId, dates),
    insights,
    reliabilityWarning:
      n / dates.length < 0.7
        ? `Moyenne calculée sur ${n} jour${n > 1 ? 's' : ''} sur ${dates.length} — fiabilité limitée.`
        : null,
    recommendations: recommendations.slice(0, 5),
  });
});

// "Semaine en cours" / "Semaine passée": Monday-Sunday calendar week (not a rolling 7 days).
// Weekly objectives use targets valid AT THE TIME for a past week (profileAsOf/weightAsOf), so
// changing your profile today doesn't retroactively change last week's verdicts.
app.get('/api/week-report', (req, res) => {
  const period = ['past', 'month', 'quarter'].includes(req.query.period) ? req.query.period : 'current';
  const dates =
    period === 'month'
      ? previousCalendarMonthDates()
      : period === 'quarter'
        ? previousCalendarQuarterDates()
        : calendarWeekDates(period === 'past' ? -1 : 0);
  const referenceDate = dates[dates.length - 1];
  const isCompletedPeriod = period !== 'current';
  const profile = isCompletedPeriod ? profileAsOf(req.userId, referenceDate) : getProfile(req.userId);
  const referenceWeightKg = isCompletedPeriod ? weightAsOf(req.userId, referenceDate) : profile.weight_kg || 100;

  const dayResults = [];
  const allLogs = [];
  for (const date of dates) {
    const logs = db.prepare('SELECT * FROM food_logs WHERE user_id = ? AND date = ?').all(req.userId, date);
    if (logs.length === 0) continue;
    const summary = computeSummary(req.userId, date, isCompletedPeriod ? profileAsOf(req.userId, date) : undefined);
    const totals = logs.reduce((acc, l) => {
      acc.kcal += l.kcal;
      acc.protein += l.protein;
      acc.carbs += l.carbs;
      acc.fat += l.fat;
      for (const key of NUTRIENT_KEYS) acc[key] += l[key] || 0;
      return acc;
    }, EMPTY_TOTALS());
    dayResults.push({ date, consumed: totals, target: summary.targetIntake, tdee: summary.tdee, activitiesKcal: summary.activitiesKcal });
    allLogs.push(...logs);
  }

  const n = dayResults.length;
  const daysInRange = dates.length;

  if (n === 0) {
    return res.json({ period, daysInRange, daysLogged: 0, insufficientData: true });
  }

  // Daily-goal nutrients (fiber, potassium, magnesium, calcium, vitamin C, zinc, iron) shown as
  // a period average against their daily reference — same nutrients as the "Objectifs du jour"
  // section of the Aujourd'hui report, just averaged instead of a single day's value.
  const dailyAverageMicros = NUTRIENT_KEYS.filter((k) => MICRO_REFERENCE[k] && hasDailyGoal(k) && MICRO_REFERENCE[k].kind !== 'limit').map((key) => {
    const ref = MICRO_REFERENCE[key];
    const avgConsumed = dayResults.reduce((s, d) => s + (d.consumed[key] || 0), 0) / n;
    return {
      key,
      label: ref.label,
      unit: ref.unit,
      consumed: avgConsumed,
      target: ref.reference,
      pct: (avgConsumed / ref.reference) * 100,
    };
  });

  // Limits (sodium, caffeine) averaged over the period — inverted logic, over = bad.
  const limitAverages = Object.entries(MICRO_REFERENCE)
    .filter(([, ref]) => ref.kind === 'limit')
    .map(([key, ref]) => {
      const avgConsumed = dayResults.reduce((s, d) => s + (d.consumed[key] || 0), 0) / n;
      return {
        key,
        label: ref.label,
        unit: ref.unit,
        consumed: avgConsumed,
        reference: ref.reference,
        pct: (avgConsumed / ref.reference) * 100,
        over: avgConsumed > ref.reference,
      };
    });

  // Weekly objectives: only the nutrients with no meaningful daily target (dailyGoal: false) —
  // the whole point is "did you get enough of this OVER a week", so a target = daily ref × 7.
  // Bucketed by calendar week (see weekBuckets): for "Semaine en cours"/"Semaine passée" that's
  // a single bucket (sum = the whole period, same as before); for "Mois passé" it's ~4-5 weeks,
  // averaged — a week hitting 10/12/15/17 across the month averages to ~13.5, not summed to 54.
  // Met = green checkmark, "no need to eat more of this this week/month" — the key ask here.
  const buckets = weekBuckets(dates);
  const weeklyObjectives = NUTRIENT_KEYS.filter((k) => MICRO_REFERENCE[k] && !hasDailyGoal(k)).map((key) => {
    const ref = MICRO_REFERENCE[key];
    const weeklyTarget = ref.reference * 7;
    const bucketSums = buckets.map((bucketDates) => {
      const bucketDateSet = new Set(bucketDates);
      return allLogs.filter((l) => bucketDateSet.has(l.date)).reduce((s, l) => s + (l[key] || 0), 0);
    });
    const avgWeeklyConsumed = bucketSums.reduce((s, v) => s + v, 0) / bucketSums.length;
    return {
      key,
      label: ref.label,
      unit: ref.unit,
      consumed: avgWeeklyConsumed,
      target: weeklyTarget,
      pct: (avgWeeklyConsumed / weeklyTarget) * 100,
      met: avgWeeklyConsumed >= weeklyTarget,
    };
  });

  // Same bucket-averaging for plant diversity: a month's "X/30" is the average of each week's
  // count, not the count of distinct plants across the whole month (which would trivially climb
  // past 30 given enough weeks and isn't comparable to the weekly target).
  const bucketPlantCounts = buckets.map((bucketDates) => microbiomeSummaryForWeek(req.userId, bucketDates).plantCount);
  const plantCount = Math.round(bucketPlantCounts.reduce((s, v) => s + v, 0) / bucketPlantCounts.length);
  const { plantList } = microbiomeSummaryForWeek(req.userId, dates);
  const catalogPlants = db
    .prepare("SELECT DISTINCT plant_name FROM foods WHERE user_id = ? AND plant_name IS NOT NULL AND plant_name != ''")
    .all(req.userId)
    .map((r) => r.plant_name);
  const plantSuggestions = catalogPlants.filter((p) => !plantList.includes(p)).slice(0, 5);
  const fermentedTotal = allLogs.filter((l) => l.is_fermented).length;
  const fermentedFoods = [...new Set(allLogs.filter((l) => l.is_fermented).map((l) => l.label))];
  const prebioticSources = [...new Set(allLogs.filter((l) => l.is_prebiotic).map((l) => l.label))];
  const polyphenolSources = [...new Set(allLogs.filter((l) => l.is_polyphenol).map((l) => l.label))];

  // Reused both for the insights builder below and exposed directly so any nutrient row on the
  // page can show "d'où ça vient" on click.
  const microSources = buildMicroSources(allLogs, n);

  // Average calorie deficit/surplus across logged days, and the weight change over the period
  // (first vs last day, falling back to the profile's weight if nothing was logged that day) —
  // the two headline tiles at the top of the week/month report. True energy balance (total kcal
  // expended minus consumed), not the goal-relative "objectif kcal" — that would always show
  // exactly goal_kcal regardless of what was actually eaten, since objectif = tdee − goal_kcal.
  const avgDeficitKcal = dayResults.reduce((s, d) => s + (d.tdee - d.consumed.kcal), 0) / n;
  const totalDeficitKcal = dayResults.reduce((s, d) => s + (d.tdee - d.consumed.kcal), 0);
  const avgActivitiesKcal = dayResults.reduce((s, d) => s + d.activitiesKcal, 0) / n;
  const weightStartKg = weightAsOf(req.userId, dates[0]);
  const weightEndKg = weightAsOf(req.userId, referenceDate);

  // Only meaningful once the period is over — the frontend only renders this for period=past
  // and period=month — but cheap enough to always compute rather than branch the route.
  const combinedMicros = [
    ...dailyAverageMicros.map((m) => ({ ...m, kind: 'floor' })),
    ...weeklyObjectives.map((m) => ({ ...m, kind: 'floor' })),
    ...limitAverages.map((m) => ({ ...m, kind: 'limit' })),
  ];
  const insights = buildImprovementInsights(combinedMicros, microSources);

  res.json({
    period,
    daysInRange,
    daysLogged: n,
    // Ratio-based so it scales from a 7-day week to a ~30-day month instead of a fixed "<5 days"
    // threshold that would barely ever fire across a whole month.
    lowCoverageWarning:
      daysInRange >= 5 && n / daysInRange < 0.5
        ? `Seulement ${n} jour(s) sur ${daysInRange} renseigné(s).`
        : null,
    referenceWeightKg,
    avgDeficitKcal,
    totalDeficitKcal,
    avgActivitiesKcal,
    weightStartKg,
    weightEndKg,
    weightDeltaKg: weightEndKg - weightStartKg,
    // Only sent when short enough to draw as a daily bar chart (a week, not a month/quarter).
    dayResults: daysInRange <= 7 ? dayResults.map((d) => ({ date: d.date, consumedKcal: d.consumed.kcal, targetKcal: d.target })) : null,
    dailyAverageMicros,
    limitAverages,
    weeklyObjectives,
    insights,
    microSources,
    microbiote: {
      plantCount,
      plantTarget: 30,
      plantList,
      plantSuggestions,
      fermentedAvgPerDay: fermentedTotal / n,
      fermentedFoods,
      prebioticSources,
      polyphenolSources,
    },
  });
});

// --- Weight tracking ---
const WEIGHT_RANGES = ['7', '14', '30', '60', '90', 'week'];

app.get('/api/weight-logs', (req, res) => {
  const range = WEIGHT_RANGES.includes(req.query.range) ? req.query.range : '30';
  const dates = rangeDates(range);
  const rows = db
    .prepare(
      `SELECT * FROM weight_logs WHERE user_id = ? AND date IN (${dates.map(() => '?').join(',')}) ORDER BY date`
    )
    .all(req.userId, ...dates);
  res.json(rows);
});

app.post('/api/weight-logs', (req, res) => {
  const { date, weight_kg, body_fat_pct, waist_cm } = req.body;
  if (!weight_kg || weight_kg <= 0) {
    return res.status(400).json({ error: 'weight_kg requis' });
  }
  const finalDate = date || todayStr();
  // COALESCE so re-saving weight alone for a date that already has body_fat_pct/waist_cm
  // doesn't blank them out — only a non-empty submitted value overwrites the stored one.
  db.prepare(
    `INSERT INTO weight_logs (user_id, date, weight_kg, body_fat_pct, waist_cm) VALUES (?, ?, ?, ?, ?)
     ON CONFLICT(user_id, date) DO UPDATE SET weight_kg = excluded.weight_kg,
       body_fat_pct = COALESCE(excluded.body_fat_pct, weight_logs.body_fat_pct),
       waist_cm = COALESCE(excluded.waist_cm, weight_logs.waist_cm)`
  ).run(
    req.userId,
    finalDate,
    Number(weight_kg),
    body_fat_pct !== undefined && body_fat_pct !== '' ? Number(body_fat_pct) : null,
    waist_cm !== undefined && waist_cm !== '' ? Number(waist_cm) : null
  );
  const row = db.prepare('SELECT * FROM weight_logs WHERE user_id = ? AND date = ?').get(req.userId, finalDate);
  res.status(201).json(row);
});

app.delete('/api/weight-logs/:id', (req, res) => {
  db.prepare('DELETE FROM weight_logs WHERE id = ? AND user_id = ?').run(req.params.id, req.userId);
  res.status(204).end();
});

// Builds min/max/avg/delta/weeklyRate + a chart series for one metric field, skipping
// dates where that particular metric wasn't logged (e.g. weight logged daily, body fat weekly).
function metricStats(rows, field) {
  const points = rows.filter((r) => r[field] !== null && r[field] !== undefined);
  if (points.length < 2) return null;

  const first = points[0][field];
  const last = points[points.length - 1][field];
  const delta = last - first;
  const min = Math.min(...points.map((p) => p[field]));
  const max = Math.max(...points.map((p) => p[field]));
  const avg = points.reduce((s, p) => s + p[field], 0) / points.length;
  const spanDays =
    (new Date(`${points[points.length - 1].date}T00:00:00Z`) - new Date(`${points[0].date}T00:00:00Z`)) /
    86400000;
  const weeklyRate = spanDays > 0 ? delta / (spanDays / 7) : 0;

  return {
    first,
    last,
    delta,
    min,
    max,
    avg,
    weeklyRate,
    series: points.map((p) => ({ date: p.date, value: p[field] })),
  };
}

app.get('/api/weight-report', (req, res) => {
  const range = WEIGHT_RANGES.includes(req.query.range) ? req.query.range : '30';
  const dates = rangeDates(range);
  const rows = db
    .prepare(
      `SELECT date, weight_kg, body_fat_pct, waist_cm FROM weight_logs
       WHERE user_id = ? AND date IN (${dates.map(() => '?').join(',')}) ORDER BY date`
    )
    .all(req.userId, ...dates);

  const weight = metricStats(rows, 'weight_kg');

  // "Poids perdu" grid on the dedicated weight-report screen shows every fixed window
  // (7/14/30/60/90 days) side by side, not just whichever one is currently selected for the
  // chart above — computed here from one all-time fetch instead of five separate requests.
  // GLOB + date <= today guards against any row whose date isn't a proper ISO string (e.g. a
  // stray legacy entry saved in a locale date format like "22/03/2025") — such a string can sort
  // AFTER every real ISO date lexicographically and would otherwise get picked as "most recent",
  // corrupting weightCurrent/weightStart while the range-scoped chart/window stats stay correct
  // (they only match rows whose date is exactly one of rangeDates()'s ISO strings).
  const allRows = db
    .prepare(
      `SELECT date, weight_kg FROM weight_logs
       WHERE user_id = ? AND date GLOB '[0-9][0-9][0-9][0-9]-[0-9][0-9]-[0-9][0-9]' AND date <= ?
       ORDER BY date`
    )
    .all(req.userId, todayStr());
  const statsForWindow = (days) => {
    const windowDates = new Set(rangeDates(String(days)));
    return metricStats(allRows.filter((r) => windowDates.has(r.date)), 'weight_kg');
  };
  const allTime = metricStats(allRows, 'weight_kg');
  const weightLoss = {
    d7: statsForWindow(7)?.delta ?? null,
    d14: statsForWindow(14)?.delta ?? null,
    d30: statsForWindow(30)?.delta ?? null,
    d60: statsForWindow(60)?.delta ?? null,
    d90: statsForWindow(90)?.delta ?? null,
    total: allTime?.delta ?? null,
  };

  if (!weight) {
    return res.json({
      range,
      insufficientData: true,
      daysLogged: rows.length,
      daysInRange: dates.length,
      weightLoss,
      weightStart: allTime?.first ?? null,
      weightCurrent: allTime?.last ?? null,
    });
  }

  res.json({
    range,
    insufficientData: false,
    daysLogged: rows.length,
    daysInRange: dates.length,
    weight,
    bodyFat: metricStats(rows, 'body_fat_pct'),
    waist: metricStats(rows, 'waist_cm'),
    weightLoss,
    weightStart: allTime?.first ?? null,
    weightCurrent: allTime?.last ?? null,
  });
});

app.get('/api/weight-photos', (req, res) => {
  const range = WEIGHT_RANGES.includes(req.query.range) ? req.query.range : '30';
  const dates = rangeDates(range);
  const rows = db
    .prepare(
      `SELECT * FROM weight_photos WHERE user_id = ? AND date IN (${dates.map(() => '?').join(',')}) ORDER BY date DESC, id DESC`
    )
    .all(req.userId, ...dates);
  res.json(rows.map((r) => ({ ...r, url: `/uploads/weight-photos/${r.filename}` })));
});

const PHOTO_ANGLES = ['front', 'back', 'side'];

app.post('/api/weight-photos', uploadWeightPhotos.array('photos', 20), (req, res) => {
  const date = req.body.date || todayStr();
  const angle = PHOTO_ANGLES.includes(req.body.angle) ? req.body.angle : 'front';
  const insert = db.prepare('INSERT INTO weight_photos (user_id, date, filename, angle) VALUES (?, ?, ?, ?)');
  const rows = (req.files || []).map((file) => {
    const result = insert.run(req.userId, date, file.filename, angle);
    return {
      id: result.lastInsertRowid,
      date,
      filename: file.filename,
      angle,
      url: `/uploads/weight-photos/${file.filename}`,
    };
  });
  res.status(201).json(rows);
});

app.delete('/api/weight-photos/:id', (req, res) => {
  const photo = db.prepare('SELECT * FROM weight_photos WHERE id = ? AND user_id = ?').get(req.params.id, req.userId);
  if (photo) {
    fs.unlink(path.join(WEIGHT_PHOTOS_DIR, photo.filename), () => {});
    db.prepare('DELETE FROM weight_photos WHERE id = ? AND user_id = ?').run(req.params.id, req.userId);
  }
  res.status(204).end();
});

// --- Weekly meal plan (day-of-week template, not tied to a real calendar date) ---
const PLAN_DAYS = [
  { key: 'mon', label: 'Lundi' },
  { key: 'tue', label: 'Mardi' },
  { key: 'wed', label: 'Mercredi' },
  { key: 'thu', label: 'Jeudi' },
  { key: 'fri', label: 'Vendredi' },
  { key: 'sat', label: 'Samedi' },
  { key: 'sun', label: 'Dimanche' },
];

function macrosForSource(userId, source_type, source_id, quantity) {
  const qty = Number(quantity) || 1;
  if (source_type === 'food') {
    const food = db.prepare('SELECT * FROM foods WHERE id = ? AND user_id = ?').get(source_id, userId);
    if (!food) return null;
    const factor = qty / 100;
    return {
      label: food.name,
      kcal: food.kcal_per_100g * factor,
      protein: food.protein_per_100g * factor,
      carbs: food.carbs_per_100g * factor,
      fat: food.fat_per_100g * factor,
    };
  }
  if (source_type === 'recipe') {
    const base = recipeTotals(userId, source_id);
    if (!base) return null;
    // Sans poids, la quantité est un nombre de portions : le total divisé par les portions.
    const per = base.weightG ? 1 / base.weightG : 1 / (getRecipePortions(userId, source_id) || 1);
    return {
      label: base.title,
      kcal: base.totals.kcal * per * qty,
      protein: base.totals.protein * per * qty,
      carbs: base.totals.carbs * per * qty,
      fat: base.totals.fat * per * qty,
    };
  }
  return null;
}

// Conflict target includes source_type/source_id (not just day+meal) so a meal slot can hold
// several distinct items (e.g. yogurt + a fruit) — re-picking the SAME item just updates it.
const upsertPlanEntry = () =>
  db.prepare(
    `INSERT INTO meal_plan_entries (user_id, day, meal, source_type, source_id, label, quantity, kcal, protein, carbs, fat, quantity_unit)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 'g')
     ON CONFLICT(user_id, day, meal, source_type, source_id) DO UPDATE SET
       label = excluded.label, quantity = excluded.quantity, quantity_unit = 'g',
       kcal = excluded.kcal, protein = excluded.protein, carbs = excluded.carbs, fat = excluded.fat`
  );

app.get('/api/meal-plan', (req, res) => {
  const rows = db.prepare('SELECT * FROM meal_plan_entries WHERE user_id = ?').all(req.userId);
  const planSummary = computeSummary(req.userId, todayStr());
  const targetIntake = planSummary.targetIntake;
  const dayMacroTargets = computeMacroTargets(targetIntake, planSummary.profile);
  const meals = mealsFor(planSummary.profile).map((m) => ({
    key: m.key,
    label: m.label,
    budgetKcal: targetIntake * m.share,
    macroTargets: {
      carbs: dayMacroTargets.carbs * m.share,
      protein: dayMacroTargets.protein * m.share,
      fat: dayMacroTargets.fat * m.share,
    },
  }));
  res.json({ days: PLAN_DAYS, meals, entries: rows, targetIntake });
});

// Wipes the whole week's plan in one go, EXCEPT recurring meals (same day/meal/source on all 7
// days — a stable routine, not a one-off plan to discard) which are left untouched. Also cleans
// up today's Journal for whatever's actually removed, same as deleting a single entry below.
app.delete('/api/meal-plan', (req, res) => {
  const allEntries = db.prepare('SELECT * FROM meal_plan_entries WHERE user_id = ?').all(req.userId);

  const recurringKeysByMeal = new Map();
  for (const meal of new Set(allEntries.map((e) => e.meal))) {
    const perDay = PLAN_DAYS.map((d) => allEntries.filter((e) => e.day === d.key && e.meal === meal));
    if (perDay.some((list) => list.length === 0)) continue;
    const [first, ...rest] = perDay;
    const recurring = first.filter((item) =>
      rest.every((dayItems) => dayItems.some((e) => e.source_type === item.source_type && e.source_id === item.source_id))
    );
    recurringKeysByMeal.set(meal, new Set(recurring.map((r) => `${r.source_type}-${r.source_id}`)));
  }

  const today = todayStr();
  const todayPlanDay = WEEKDAY_TO_PLAN_DAY[new Date(`${today}T00:00:00Z`).getUTCDay()];
  const toDelete = allEntries.filter((e) => !recurringKeysByMeal.get(e.meal)?.has(`${e.source_type}-${e.source_id}`));

  for (const entry of toDelete) {
    if (entry.day === todayPlanDay) {
      const logSourceType = entry.source_type === 'recipe' ? 'recipe_ingredient' : entry.source_type;
      db.prepare(
        'DELETE FROM food_logs WHERE user_id = ? AND date = ? AND meal = ? AND source_type = ? AND source_id = ?'
      ).run(req.userId, today, entry.meal, logSourceType, entry.source_id);
    }
    db.prepare('DELETE FROM meal_plan_entries WHERE id = ?').run(entry.id);
  }

  res.status(204).end();
});

app.post('/api/meal-plan/entry', (req, res) => {
  const { day, meal, source_type, source_id, quantity } = req.body;
  if (!PLAN_DAYS.some((d) => d.key === day)) return res.status(400).json({ error: 'day invalide' });
  if (!mealsFor(getProfile(req.userId)).some((m) => m.key === meal)) return res.status(400).json({ error: 'meal invalide' });
  const macros = macrosForSource(req.userId, source_type, source_id, quantity);
  if (!macros) return res.status(404).json({ error: 'aliment/recette introuvable' });

  upsertPlanEntry().run(
    req.userId, day, meal, source_type, source_id, macros.label, Number(quantity) || 1,
    macros.kcal, macros.protein, macros.carbs, macros.fat
  );

  const row = db
    .prepare('SELECT * FROM meal_plan_entries WHERE user_id = ? AND day = ? AND meal = ? AND source_type = ? AND source_id = ?')
    .get(req.userId, day, meal, source_type, source_id);
  res.status(201).json(row);
});

app.post('/api/meal-plan/apply-all', (req, res) => {
  const { meal, source_type, source_id, quantity } = req.body;
  if (!mealsFor(getProfile(req.userId)).some((m) => m.key === meal)) return res.status(400).json({ error: 'meal invalide' });
  const macros = macrosForSource(req.userId, source_type, source_id, quantity);
  if (!macros) return res.status(404).json({ error: 'aliment/recette introuvable' });

  const upsert = upsertPlanEntry();
  for (const d of PLAN_DAYS) {
    upsert.run(
      req.userId, d.key, meal, source_type, source_id, macros.label, Number(quantity) || 1,
      macros.kcal, macros.protein, macros.carbs, macros.fat
    );
  }
  res.json(db.prepare('SELECT * FROM meal_plan_entries WHERE user_id = ? AND meal = ?').all(req.userId, meal));
});

function deletePlanEntry(userId, id) {
  const entry = db.prepare('SELECT * FROM meal_plan_entries WHERE id = ? AND user_id = ?').get(id, userId);
  db.prepare('DELETE FROM meal_plan_entries WHERE id = ? AND user_id = ?').run(id, userId);

  // If this was today's planned entry, also clear its reflection in the Journal — the daily
  // auto-apply (apply-to-journal) may have already logged it, and changing your mind about a
  // plan entry should mean it's gone from today's Journal too, not just from future days.
  if (entry) {
    const today = todayStr();
    const todayPlanDay = WEEKDAY_TO_PLAN_DAY[new Date(`${today}T00:00:00Z`).getUTCDay()];
    if (entry.day === todayPlanDay) {
      const logSourceType = entry.source_type === 'recipe' ? 'recipe_ingredient' : entry.source_type;
      db.prepare(
        'DELETE FROM food_logs WHERE user_id = ? AND date = ? AND meal = ? AND source_type = ? AND source_id = ?'
      ).run(userId, today, entry.meal, logSourceType, entry.source_id);
    }
  }
}

app.delete('/api/meal-plan/entry/:id', (req, res) => {
  deletePlanEntry(req.userId, req.params.id);
  res.status(204).end();
});

// Clearing a set of plan entries at once — regenerating a week, or wiping a meal's leftovers
// before marking something recurring. One transaction, so the plan can't be left half-cleared if
// the request is interrupted, and one request instead of one per entry (a full week's worth is
// dozens of them).
app.delete('/api/meal-plan/entries', (req, res) => {
  const { ids } = req.body;
  if (!Array.isArray(ids)) return res.status(400).json({ error: 'ids requis' });

  db.transaction(() => {
    for (const id of ids) deletePlanEntry(req.userId, id);
  })();
  res.status(204).end();
});

// Un-marks a food/recipe as recurring for a meal — the inverse of apply-all, which is how
// something becomes recurring in the first place (one row per day, every day of the week).
app.delete('/api/meal-plan/by-source', (req, res) => {
  const { meal, source_type, source_id } = req.query;
  if (!mealsFor(getProfile(req.userId)).some((m) => m.key === meal)) return res.status(400).json({ error: 'meal invalide' });
  db.prepare('DELETE FROM meal_plan_entries WHERE user_id = ? AND meal = ? AND source_type = ? AND source_id = ?').run(
    req.userId,
    meal,
    source_type,
    source_id
  );
  res.status(204).end();
});

// Turns a recipe or food into a common shape for macro-ratio matching: kcal/protein/carbs/fat
// per 100 g for both, now that a recipe is quantified in grams like a food.
function toMatchItem(userId, source_type, source_id) {
  if (source_type === 'recipe') {
    const p = recipeMacrosPerGram(userId, source_id);
    if (!p || p.kcal <= 0) return null;
    return {
      source_type, source_id, label: p.title,
      kcal: p.kcal * 100, protein: p.protein * 100, carbs: p.carbs * 100, fat: p.fat * 100,
    };
  }
  if (source_type === 'food') {
    const food = db.prepare('SELECT * FROM foods WHERE id = ? AND user_id = ?').get(source_id, userId);
    if (!food || food.kcal_per_100g <= 0) return null;
    return {
      source_type, source_id, label: food.name, kcal: food.kcal_per_100g,
      protein: food.protein_per_100g, carbs: food.carbs_per_100g, fat: food.fat_per_100g,
    };
  }
  return null;
}

// Picks whichever candidate's macro RATIO (protein/carbs/fat as a share of its own kcal) is
// closest to the target ratio. The caller then scales quantity to hit the kcal target exactly,
// so matching the ratio (not the absolute grams) is what makes the scaled-up macros land close too.
// `usageCounts` (key -> times already used for this meal earlier in the same week-generation run)
// keeps any single dish capped at `maxRepeats` occurrences per week instead of collapsing onto
// the single best-scoring match every day.
function pickBestMatch(items, macroTargets, kcalTarget, usageCounts = new Map(), maxRepeats = 2) {
  const targetShares = {
    protein: (macroTargets.protein * 4) / kcalTarget,
    carbs: (macroTargets.carbs * 4) / kcalTarget,
    fat: (macroTargets.fat * 9) / kcalTarget,
  };
  const scored = [];
  for (const item of items) {
    if (!item) continue;
    const pShare = (item.protein * 4) / item.kcal;
    const cShare = (item.carbs * 4) / item.kcal;
    const fShare = (item.fat * 9) / item.kcal;
    const score =
      (pShare - targetShares.protein) ** 2 + (cShare - targetShares.carbs) ** 2 + (fShare - targetShares.fat) ** 2;
    scored.push({ item, score });
  }
  if (scored.length === 0) return null;
  scored.sort((a, b) => a.score - b.score);

  const underCap = scored.filter(
    (s) => (usageCounts.get(`${s.item.source_type}:${s.item.source_id}`) || 0) < maxRepeats
  );
  const pool = underCap.length > 0 ? underCap : scored;
  // Pick randomly among the closest few matches (not always the single top one) for variety.
  const topN = pool.slice(0, Math.min(3, pool.length));
  return topN[Math.floor(Math.random() * topN.length)].item;
}

app.post('/api/meal-plan/generate', async (req, res) => {
  const {
    day,
    meal,
    mode, // 'ai' (default) | 'library' | 'favorites'
    targetIntake: targetIntakeOverride,
    proteinTarget,
    carbsTarget,
    fatTarget,
    excludeIds, // ["recipe:12", "food:3", ...] already used for this meal earlier this run
    avoidTitles, // recipe titles already generated for this meal earlier this run (AI mode)
  } = req.body;
  if (!PLAN_DAYS.some((d) => d.key === day)) {
    return res.status(400).json({ error: 'day/meal invalide' });
  }

  try {
    const genSummary = computeSummary(req.userId, todayStr());
    const mealDef = mealsFor(genSummary.profile).find((m) => m.key === meal);
    if (!mealDef) return res.status(400).json({ error: 'day/meal invalide' });
    const targetIntake = Number(targetIntakeOverride) || genSummary.targetIntake;
    // Custom daily protein/carbs/fat (grams) override the automatic 30/35/35% split when provided.
    const autoMacros = computeMacroTargets(targetIntake, genSummary.profile);
    const dayMacroTargets = {
      protein: Number(proteinTarget) || autoMacros.protein,
      carbs: Number(carbsTarget) || autoMacros.carbs,
      fat: Number(fatTarget) || autoMacros.fat,
    };
    const genMealShare = mealDef.share;
    const kcalTarget = targetIntake * genMealShare;
    const macroTargets = {
      protein: dayMacroTargets.protein * genMealShare,
      carbs: dayMacroTargets.carbs * genMealShare,
      fat: dayMacroTargets.fat * genMealShare,
    };

    if (mode === 'library' || mode === 'favorites') {
      // A snack is normally 1-2 simple foods, not a full composed dish — restrict the pool to
      // standalone foods rather than recipes (favorites are the user's own call, left as-is).
      const restrictToFoods = mode === 'library' && meal.startsWith('snack');
      // The recipe library is mostly lunch/dinner-style dishes with no inherent "breakfast"
      // tag, so pure macro-ratio matching can hand breakfast a chili con carne. Only consider
      // recipes the user has actually favorited for breakfast; plain foods are always fine.
      const breakfastFavRecipeIds =
        mode === 'library' && meal === 'breakfast'
          ? new Set(
              db
                .prepare("SELECT source_id FROM meal_favorites WHERE user_id = ? AND meal = 'breakfast' AND source_type = 'recipe'")
                .all(req.userId)
                .map((r) => r.source_id)
            )
          : null;
      const candidates =
        mode === 'favorites'
          ? db
              .prepare('SELECT source_type, source_id FROM meal_favorites WHERE user_id = ? AND meal = ?')
              .all(req.userId, meal)
              .map((f) => toMatchItem(req.userId, f.source_type, f.source_id))
          : [
              ...(restrictToFoods
                ? []
                : db
                    .prepare('SELECT id FROM recipes WHERE user_id = ?')
                    .all(req.userId)
                    .filter((r) => !breakfastFavRecipeIds || breakfastFavRecipeIds.has(r.id))
                    .map((r) => toMatchItem(req.userId, 'recipe', r.id))),
              ...db.prepare('SELECT id FROM foods WHERE user_id = ?').all(req.userId).map((f) => toMatchItem(req.userId, 'food', f.id)),
            ];

      const usageCounts = new Map();
      for (const key of excludeIds || []) usageCounts.set(key, (usageCounts.get(key) || 0) + 1);
      // Cap repeats at 2/week for lunch & dinner; other meals just prefer not repeating at all
      // (cap of 1) unless the candidate pool is too small to avoid it.
      const maxRepeats = meal === 'lunch' || meal === 'dinner' ? 2 : 1;

      // Reject candidates whose kcal density would force an unrealistic serving to hit the
      // target (e.g. ~1L of almond milk for a 150 kcal snack) — a bad match is still bad even
      // if its macro ratio scores well.
      const gramsBounds = meal === 'snack' ? [10, 250] : [10, 500];
      const portionBounds = [0.3, 3];
      const plausible = candidates.filter((item) => {
        if (!item) return false;
        if (item.source_type === 'food') {
          const grams = (kcalTarget / item.kcal) * 100;
          return grams >= gramsBounds[0] && grams <= gramsBounds[1];
        }
        const portions = kcalTarget / item.kcal;
        return portions >= portionBounds[0] && portions <= portionBounds[1];
      });

      const best = pickBestMatch(plausible.length > 0 ? plausible : candidates, macroTargets, kcalTarget, usageCounts, maxRepeats);
      if (!best) {
        const poolName = mode === 'favorites' ? 'favoris pour ce repas' : 'recettes/aliments';
        return res.status(404).json({ error: `Aucun(e) ${poolName} disponible.` });
      }

      // Scale the quantity so this entry's kcal lands exactly on the target, regardless of
      // whether the match was a recipe (quantity = portions) or a food (quantity = grams).
      const quantity =
        best.source_type === 'recipe' ? kcalTarget / best.kcal : (kcalTarget / best.kcal) * 100;
      const macros = macrosForSource(req.userId, best.source_type, best.source_id, quantity);

      upsertPlanEntry().run(
        req.userId, day, meal, best.source_type, best.source_id, macros.label, quantity,
        macros.kcal, macros.protein, macros.carbs, macros.fat
      );

      const entryRow = db
        .prepare('SELECT * FROM meal_plan_entries WHERE user_id = ? AND day = ? AND meal = ? AND source_type = ? AND source_id = ?')
        .get(req.userId, day, meal, best.source_type, best.source_id);
      return res.status(201).json({ entry: entryRow, recipe: null });
    }

    const recipe = await generateRecipeForTarget(mealDef.label, kcalTarget, macroTargets, avoidTitles || []);

    const result = db
      .prepare(
        `INSERT INTO recipes (user_id, title, description, image, portions, ingredients, steps)
         VALUES (?, ?, ?, ?, ?, ?, ?)`
      )
      .run(
        req.userId,
        recipe.titre,
        recipe.description,
        recipe.image,
        recipe.portions || 1,
        JSON.stringify(recipe.ingredients),
        JSON.stringify(recipe.etapes)
      );

    const recipeRow = db.prepare('SELECT * FROM recipes WHERE id = ?').get(result.lastInsertRowid);
    const perGram = recipeMacrosPerGram(req.userId, result.lastInsertRowid);

    // La quantité est le nombre de grammes qui tombe exactement sur la cible calorique :
    // l'estimation du modèle pour la recette entière est rarement pile dessus.
    const quantity = perGram && perGram.kcal > 0 ? Math.round(kcalTarget / perGram.kcal) : 100;
    const macros = macrosForSource(req.userId, 'recipe', result.lastInsertRowid, quantity);

    upsertPlanEntry().run(
      req.userId, day, meal, 'recipe', result.lastInsertRowid, macros.label, quantity,
      macros.kcal, macros.protein, macros.carbs, macros.fat
    );

    const entryRow = db
      .prepare('SELECT * FROM meal_plan_entries WHERE user_id = ? AND day = ? AND meal = ? AND source_type = ? AND source_id = ?')
      .get(req.userId, day, meal, 'recipe', result.lastInsertRowid);
    res.status(201).json({ entry: entryRow, recipe: serializeRecipe(recipeRow) });
  } catch (err) {
    res.status(422).json({ error: err.message || "Échec de la génération" });
  }
});

const WEEKDAY_TO_PLAN_DAY = ['sun', 'mon', 'tue', 'wed', 'thu', 'fri', 'sat'];

app.post('/api/meal-plan/apply-to-journal', (req, res) => {
  const date = req.body.date || todayStr();
  const planDay = WEEKDAY_TO_PLAN_DAY[new Date(`${date}T00:00:00Z`).getUTCDay()];
  // Seulement les repas qui existent encore : un en-cas supprimé laissait ses aliments récurrents
  // s'ajouter chaque jour à un repas invisible, comptés dans les kcal sans pouvoir être retirés.
  const configuredMeals = new Set(mealsFor(getProfile(req.userId)).map((m) => m.key));
  const planEntries = db
    .prepare('SELECT * FROM meal_plan_entries WHERE user_id = ? AND day = ?')
    .all(req.userId, planDay)
    .filter((e) => configuredMeals.has(e.meal));

  // Checked once up front (not per plan-entry) — a meal can now hold several items, and
  // logging the first one shouldn't make the check think the meal is "already logged" and
  // skip the rest.
  const alreadyLoggedMeals = new Set(
    db.prepare('SELECT DISTINCT meal FROM food_logs WHERE user_id = ? AND date = ?').all(req.userId, date).map((r) => r.meal)
  );
  // Once a meal has been handled for this date (applied, or already had entries), it's
  // remembered here for good — otherwise deleting the last logged entry of a recurring meal
  // would make food_logs look "empty" again and the plan would silently reapply it.
  const alreadyAppliedMeals = new Set(
    db.prepare('SELECT meal FROM meal_plan_applied WHERE user_id = ? AND date = ?').all(req.userId, date).map((r) => r.meal)
  );
  const markApplied = db.prepare('INSERT OR IGNORE INTO meal_plan_applied (user_id, date, meal) VALUES (?, ?, ?)');
  for (const meal of new Set(planEntries.map((e) => e.meal))) {
    markApplied.run(req.userId, date, meal);
  }

  const added = [];
  const skipped = [];
  for (const entry of planEntries) {
    if (alreadyLoggedMeals.has(entry.meal) || alreadyAppliedMeals.has(entry.meal)) {
      skipped.push(entry.meal);
      continue;
    }
    try {
      const rows = insertFoodLog(req.userId, date, entry.meal, entry.source_type, entry.source_id, entry.quantity, entry.quantity_unit || 'g');
      added.push(...rows);
    } catch {
      skipped.push(entry.meal);
    }
  }

  res.json({ date, planDay, added, skipped });
});

// Classifies every food/recipe-ingredient still missing microbiome fields (plant_name,
// is_fermented, is_prebiotic, is_polyphenol). Foods use the `microbiome_classified` flag (0/1);
// recipe ingredients use the presence of the `plant_name` key on the ingredient object itself,
// since they live in a JSON blob rather than DB columns.
async function classifyMissingMicrobiome(userId) {
  let foodsUpdated = 0;
  let recipesUpdated = 0;

  const unclassifiedFoods = db.prepare('SELECT id, name FROM foods WHERE user_id = ? AND microbiome_classified = 0').all(userId);
  if (unclassifiedFoods.length > 0) {
    const results = await classifyFoodsBatch(unclassifiedFoods);
    const update = db.prepare(
      'UPDATE foods SET plant_name = ?, is_fermented = ?, is_prebiotic = ?, is_polyphenol = ?, microbiome_classified = 1 WHERE id = ?'
    );
    for (const food of unclassifiedFoods) {
      const row = results.get(food.id) || { plant_name: null, is_fermented: 0, is_prebiotic: 0, is_polyphenol: 0 };
      update.run(row.plant_name, row.is_fermented, row.is_prebiotic, row.is_polyphenol, food.id);
      foodsUpdated += 1;
    }
  }

  const recipes = db.prepare('SELECT id, ingredients FROM recipes WHERE user_id = ?').all(userId);
  const namesNeeded = new Set();
  const parsedRecipes = [];
  for (const r of recipes) {
    let ingredients;
    try {
      ingredients = JSON.parse(r.ingredients);
    } catch {
      continue;
    }
    const hasGap = ingredients.some((ing) => ing.plant_name === undefined);
    if (!hasGap) continue;
    parsedRecipes.push({ id: r.id, ingredients });
    for (const ing of ingredients) {
      if (ing.plant_name === undefined) namesNeeded.add(ing.nom);
    }
  }
  if (namesNeeded.size > 0) {
    const results = await classifyIngredientsBatch([...namesNeeded]);
    const updateRecipe = db.prepare('UPDATE recipes SET ingredients = ? WHERE id = ?');
    for (const r of parsedRecipes) {
      let changed = false;
      for (const ing of r.ingredients) {
        if (ing.plant_name === undefined) {
          const row = results.get(ing.nom) || { plant_name: null, is_fermented: 0, is_prebiotic: 0, is_polyphenol: 0 };
          ing.plant_name = row.plant_name;
          ing.is_fermented = row.is_fermented;
          ing.is_prebiotic = row.is_prebiotic;
          ing.is_polyphenol = row.is_polyphenol;
          changed = true;
        }
      }
      if (changed) {
        updateRecipe.run(JSON.stringify(r.ingredients), r.id);
        recipesUpdated += 1;
      }
    }
  }

  return { foodsUpdated, recipesUpdated };
}

app.post('/api/microbiome/classify', async (req, res) => {
  try {
    res.json(await classifyMissingMicrobiome(req.userId));
  } catch (err) {
    res.status(502).json({ error: err.message });
  }
});

// Runs the missing-micronutrient AI estimation once per calendar day per account (tracked in
// nutrient_estimation_runs, now keyed by user_id+date since each account's catalog is separate),
// instead of adding an AI call to every barcode scan.
async function runDailyNutrientEstimation() {
  const today = todayStr();
  const users = db.prepare('SELECT id FROM users').all();
  for (const { id: userId } of users) {
    const already = db.prepare('SELECT 1 FROM nutrient_estimation_runs WHERE user_id = ? AND date = ?').get(userId, today);
    if (already) continue;
    db.prepare('INSERT INTO nutrient_estimation_runs (user_id, date) VALUES (?, ?)').run(userId, today);
    try {
      const { updated } = await estimateMissingNutrients(db, userId, NUTRIENT_KEYS, INGREDIENT_NUTRIENT_FIELDS);
      console.log(`Nutrient estimation: updated ${updated} food(s) for user ${userId} on ${today}`);
    } catch (err) {
      console.error(`Nutrient estimation failed for user ${userId}:`, err.message);
    }
  }
}

// Same one-per-day-per-account guard as runDailyNutrientEstimation, for the microbiome
// classification batch.
async function runDailyMicrobiomeClassification() {
  const today = todayStr();
  const users = db.prepare('SELECT id FROM users').all();
  for (const { id: userId } of users) {
    const already = db.prepare('SELECT 1 FROM microbiome_classification_runs WHERE user_id = ? AND date = ?').get(userId, today);
    if (already) continue;
    db.prepare('INSERT INTO microbiome_classification_runs (user_id, date) VALUES (?, ?)').run(userId, today);
    try {
      const { foodsUpdated, recipesUpdated } = await classifyMissingMicrobiome(userId);
      console.log(`Microbiome classification: ${foodsUpdated} food(s), ${recipesUpdated} recipe(s) updated for user ${userId} on ${today}`);
    } catch (err) {
      console.error(`Microbiome classification failed for user ${userId}:`, err.message);
    }
  }
}

// Anything thrown out of an /api handler (a SQLite error, a bad payload) used to surface as a
// bare 500 with an HTML body: the client showed "Erreur 500" and the cause was nowhere to be
// seen. Log the stack here, and hand the message back as JSON so the UI can show what broke.
app.use('/api', (err, req, res, next) => {
  console.error(`API error on ${req.method} ${req.originalUrl}:`, err);
  if (res.headersSent) return next(err);
  res.status(err.status || 500).json({ error: err.message || 'Erreur serveur' });
});

// In production there's no separate Vite dev server — this Express process serves the built
// React app directly, so the whole thing is one deployable service on one origin/port (no CORS,
// no separate frontend host to configure). The catch-all excludes /api and /uploads so it never
// shadows those routes; it must stay the LAST route registered.
if (IS_PROD) {
  const clientDist = path.join(__dirname, '../client/dist');
  app.use(express.static(clientDist));
  app.get(/^\/(?!api|uploads).*/, (req, res) => {
    res.sendFile(path.join(clientDist, 'index.html'));
  });
}

// --- Reminder scheduler ---
// Ticks every minute and fires the reminders whose configured time has just come round in the
// user's own timezone. Only users with at least one registered device are considered, and a
// reminder with nothing left to take is not sent at all.
async function runReminderTick(now = new Date()) {
  if (!PUSH_ENABLED) return 0;
  const userIds = db
    .prepare('SELECT DISTINCT user_id AS id FROM push_subscriptions')
    .all()
    .map((r) => r.id);
  let sent = 0;
  for (const userId of userIds) {
    const profile = db.prepare('SELECT * FROM profile WHERE user_id = ?').get(userId);
    if (!profile) continue;
    const { date, time } = localNow(now, profile.reminder_timezone);
    sent += await runRepeatTick(userId, profile, date, now);
    for (const slot of slotsDueAt(profile, time)) {
      // Claim the slot before sending: several ticks fall inside the catch-up window, and a
      // redeploy restarts the process mid-window — neither may produce a second notification.
      // The values are spelled out (attempts 0, no last send) because the column defaults differ
      // between a fresh database and a migrated one. Note that OR IGNORE swallows *any*
      // constraint failure, not just the duplicate it is here for — last_sent_at must therefore
      // stay nullable, which db.js enforces on boot.
      const claim = db
        .prepare('INSERT OR IGNORE INTO reminder_runs (user_id, date, slot, attempts, last_sent_at) VALUES (?, ?, ?, 0, NULL)')
        .run(userId, date, slot);
      if (claim.changes === 0) continue;
      sent += await sendReminder(userId, date, slot);
    }
  }
  return sent;
}

// One reminder out the door, and the bookkeeping the repeats read. Returns how many devices it
// reached (0 when there was nothing left to take — that is not a failure, it's the point).
async function sendReminder(userId, date, slot) {
  const { supplements } = supplementsForDate(userId, date);
  const message = buildReminderMessage(supplementsForSlot(supplements, slot), slot);
  if (!message) return 0;
  const result = await sendPushToUser(userId, message);
  // attempts counts notifications actually sent, first one included — that is what the cap in
  // isRepeatDue() is measured against.
  db.prepare(
    `UPDATE reminder_runs SET attempts = attempts + 1, last_sent_at = datetime('now')
     WHERE user_id = ? AND date = ? AND slot = ?`
  ).run(userId, date, slot);
  return result.sent;
}

// The "remind me again until I've ticked it" option: every quarter of an hour, for as long as
// something is still outstanding and the cap allows. A reminder whose supplements have all been
// ticked simply produces no message, so ticking is what stops it — no separate cancellation.
async function runRepeatTick(userId, profile, date, now) {
  if (!profile.reminder_repeat) return 0;
  const runs = db
    .prepare('SELECT * FROM reminder_runs WHERE user_id = ? AND date = ?')
    .all(userId, date)
    .filter((run) => isRepeatDue(run, now));
  let sent = 0;
  for (const run of runs) sent += await sendReminder(userId, date, run.slot);
  return sent;
}

function startReminderScheduler() {
  if (!PUSH_ENABLED) return;
  setInterval(() => {
    runReminderTick().catch((err) => console.error('Reminder tick failed:', err));
  }, 60000);
}

const PORT = process.env.PORT || 4000;
// Au démarrage, les aliments récurrents restés sur un repas supprimé avant ce correctif : ils
// s'ajoutaient chaque jour à un repas invisible. Les retirer du planning arrête ça.
for (const { user_id } of db.prepare('SELECT user_id FROM profile').all()) {
  const keep = mealsFor(getProfile(user_id)).map((m) => m.key);
  const removed = db
    .prepare(`DELETE FROM meal_plan_entries WHERE user_id = ? AND meal NOT IN (${keep.map(() => '?').join(', ')})`)
    .run(user_id, ...keep).changes;
  if (removed > 0) console.log(`Planning : ${removed} aliment(s) récurrent(s) d'un repas supprimé retiré(s) (user ${user_id})`);
}

app.listen(PORT, () => {
  console.log(`FitTrack server listening on http://localhost:${PORT}`);
  runDailyNutrientEstimation();
  runDailyMicrobiomeClassification();
  startReminderScheduler();
  startRestTimerScheduler();
  verifyMailer();
});
