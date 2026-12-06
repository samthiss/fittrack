// Les cibles de macros du jour.
//
// Deux façons de les régler. La plus ancienne répartit la cible en pourcentages — 30 % de
// protéines, 35 % de glucides — et tout bouge avec la cible. Mais les protéines et les lipides se
// règlent sur le corps, pas sur la journée : ~1,6-2 g/kg de protéines, assez de lipides pour les
// hormones. Un jour de grosse séance ne demande pas plus de protéines, il demande plus de
// carburant.
//
// D'où la seconde : protéines et lipides en grammes, fixes, et les glucides prennent le reste.
// Quand la dépense monte, seuls les glucides montent ; quand elle baisse, seuls eux baissent.

export const KCAL_PER_G = { protein: 4, carbs: 4, fat: 9 };
const DEFAULT_SPLIT = { protein: 30, carbs: 35 };

/** Vrai quand le profil règle ses macros en grammes plutôt qu'en pourcentages. */
export function usesGrams(profile) {
  return profile?.protein_g != null && profile?.fat_g != null;
}

// `extraProtein` : des protéines en plus des grammes fixés, un jour de séance (l'en-cas
// post-entraînement, voir mealBudget.js). Elles se prennent sur les glucides, pas en plus de la
// cible. Sans effet en pourcentages, où tout suit déjà la cible.
export function macroTargets(targetIntake, profile, { extraProtein = 0 } = {}) {
  if (usesGrams(profile)) {
    const protein = (Number(profile.protein_g) || 0) + Math.max(0, Number(extraProtein) || 0);
    const fat = Number(profile.fat_g) || 0;
    // Jamais négatif : une cible trop basse pour les protéines et les lipides demandés laisse
    // simplement zéro glucide, l'écran dit alors que ça ne tient pas.
    const carbs = Math.max(0, (targetIntake - protein * KCAL_PER_G.protein - fat * KCAL_PER_G.fat) / KCAL_PER_G.carbs);
    return { protein, carbs, fat };
  }
  const proteinPct = profile?.protein_pct ?? DEFAULT_SPLIT.protein;
  const carbsPct = profile?.carbs_pct ?? DEFAULT_SPLIT.carbs;
  const fatPct = Math.max(0, 100 - proteinPct - carbsPct);
  return {
    carbs: (targetIntake * carbsPct) / 100 / KCAL_PER_G.carbs,
    protein: (targetIntake * proteinPct) / 100 / KCAL_PER_G.protein,
    fat: (targetIntake * fatPct) / 100 / KCAL_PER_G.fat,
  };
}

/** La part de chaque macro dans les kcal, pour un apport donné — ce dont la thermogenèse a besoin. */
export function macroPercents(intakeKcal, profile) {
  if (!usesGrams(profile) || !(intakeKcal > 0)) return null;
  const m = macroTargets(intakeKcal, profile);
  const pct = (g, k) => ((g * k) / intakeKcal) * 100;
  return { protein: pct(m.protein, KCAL_PER_G.protein), carbs: pct(m.carbs, KCAL_PER_G.carbs), fat: pct(m.fat, KCAL_PER_G.fat) };
}
