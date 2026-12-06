// Le budget de chaque repas.
//
// Par défaut, chaque repas reçoit sa part de la cible du jour, activité comprise : un jour de
// séance gonfle le petit-déjeuner comme le dîner. Option « l'activité va dans l'en-cas » : les
// trois repas principaux se règlent sur la cible sans l'EAT — ils ne bougent plus d'un jour à
// l'autre — et les kcal des séances du jour vont toutes dans l'en-cas, là où on mange autour de
// l'entraînement.

export const MAIN_MEAL_KEYS = ['breakfast', 'lunch', 'dinner'];

/**
 * Les repas avec leur budget en kcal et leur part effective de la cible (budget / cible), pour
 * que les macros du repas suivent la même proportion.
 */
export function mealBudgets(meals, targetIntake, { eatKcal = 0, eatToSnack = false } = {}) {
  const snacks = meals.filter((m) => !MAIN_MEAL_KEYS.includes(m.key));
  const eat = Math.max(0, Number(eatKcal) || 0);
  if (!eatToSnack || eat === 0 || snacks.length === 0 || !(targetIntake > 0)) {
    return meals.map((m) => ({ ...m, budgetKcal: targetIntake * m.share }));
  }
  const base = Math.max(0, targetIntake - eat);
  const perSnack = eat / snacks.length;
  return meals.map((m) => {
    const budgetKcal = base * m.share + (MAIN_MEAL_KEYS.includes(m.key) ? 0 : perSnack);
    return { ...m, budgetKcal, share: budgetKcal / targetIntake };
  });
}
