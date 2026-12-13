// Le budget de chaque repas.
//
// Par défaut, chaque repas reçoit sa part de la cible du jour, activité comprise : un jour de
// séance gonfle le petit-déjeuner comme le dîner. Option « l'activité va dans l'en-cas » : les
// trois repas principaux se règlent sur la cible sans l'EAT — ils ne bougent plus d'un jour à
// l'autre — et les kcal des séances du jour vont toutes dans l'en-cas, là où on mange autour de
// l'entraînement.

export const MAIN_MEAL_KEYS = ['breakfast', 'lunch', 'dinner'];

const FIBER_PER_DAY_G = 30;

/**
 * Les repas d'un jour donné. Un jour sans activité n'a pas d'en-cas : il disparaît du journal et
 * sa part est redistribuée aux trois repas principaux, au prorata de leur propre part. Il suffit
 * d'ajouter une activité au jour pour que l'en-cas revienne.
 */
export function mealsForDay(meals, hasActivity) {
  if (hasActivity) return meals;
  const main = meals.filter((m) => MAIN_MEAL_KEYS.includes(m.key));
  const total = main.reduce((s, m) => s + (Number(m.share) || 0), 0);
  if (!(total > 0)) return main.map((m) => ({ ...m, share: 1 / main.length }));
  return main.map((m) => ({ ...m, share: (Number(m.share) || 0) / total }));
}
const scale = (m, f) => ({ protein: m.protein * f, carbs: m.carbs * f, fat: m.fat * f });

/**
 * Les repas avec leur budget en kcal, leur part effective de la cible (budget / cible) et leurs
 * macros.
 *
 * `macrosFor(kcal)` donne les macros du jour pour une cible (server/macros.js). Les repas en
 * prennent leur part ; quand l'activité va dans l'en-cas, les repas se partagent les macros de la
 * cible sans l'EAT, et l'en-cas reçoit en plus ce que l'EAT ajoute aux macros du jour. En grammes
 * (protéines et lipides fixes), cet ajout n'est que des glucides : la séance se recharge en
 * glucides dans l'en-cas, protéines et lipides restent étalés sur les repas comme prévu.
 * `workoutProtein` ajoute des protéines à l'en-cas (30 g par exemple), prises sur ces glucides.
 */
/** Les protéines ajoutées à l'en-cas un jour de séance : jamais plus que ce que la séance paie. */
export function workoutSnackProtein(grams, eatKcal) {
  return Math.max(0, Math.min(Number(grams) || 0, (Number(eatKcal) || 0) / 4));
}

export function mealBudgets(meals, targetIntake, { eatKcal = 0, eatToSnack = false, macrosFor = null, workoutProtein = 0 } = {}) {
  const snacks = meals.filter((m) => !MAIN_MEAL_KEYS.includes(m.key));
  const eat = Math.max(0, Number(eatKcal) || 0);
  const withMacros = (m, baseMacros, extra) => {
    if (!macrosFor) return m;
    const own = scale(baseMacros, m.baseShare);
    return {
      ...m,
      macroTargets: {
        protein: own.protein + (extra?.protein || 0),
        carbs: own.carbs + (extra?.carbs || 0),
        fat: own.fat + (extra?.fat || 0),
        fiber: FIBER_PER_DAY_G * m.share,
      },
    };
  };

  if (!eatToSnack || eat === 0 || snacks.length === 0 || !(targetIntake > 0)) {
    const dayMacros = macrosFor ? macrosFor(targetIntake) : null;
    return meals.map((m) => withMacros({ ...m, baseShare: m.share, budgetKcal: targetIntake * m.share }, dayMacros));
  }
  const base = Math.max(0, targetIntake - eat);
  const perSnack = eat / snacks.length;
  const baseMacros = macrosFor ? macrosFor(base) : null;
  let snackExtra = null;
  if (macrosFor) {
    // Le jour entier, avec les protéines de l'en-cas post-séance : elles arrivent dans l'en-cas,
    // prises sur les glucides que la séance y aurait mis.
    const full = macrosFor(targetIntake, workoutProtein);
    snackExtra = scale(
      { protein: full.protein - baseMacros.protein, carbs: full.carbs - baseMacros.carbs, fat: full.fat - baseMacros.fat },
      1 / snacks.length
    );
  }
  return meals.map((m) => {
    const isSnack = !MAIN_MEAL_KEYS.includes(m.key);
    const budgetKcal = base * m.share + (isSnack ? perSnack : 0);
    return withMacros({ ...m, baseShare: m.share, budgetKcal, share: budgetKcal / targetIntake }, baseMacros, isSnack ? snackExtra : null);
  });
}
