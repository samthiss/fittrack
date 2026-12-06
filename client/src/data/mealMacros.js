// Les macros de chaque repas, pour l'écran Repas du jour — le même calcul que le serveur
// (server/macros.js et server/mealBudget.js), refait ici pour suivre les curseurs en direct.

const KCAL_PER_G = { protein: 4, carbs: 4, fat: 9 };

export function usesGrams(profile) {
  return profile?.protein_g != null && profile?.fat_g != null;
}

/** Les protéines de l'en-cas post-séance : jamais plus que ce que la séance paie. */
export function workoutSnackProtein(grams, eatKcal) {
  return Math.max(0, Math.min(Number(grams) || 0, (Number(eatKcal) || 0) / 4));
}

/** Les macros du jour pour une cible en kcal, selon le profil (grammes fixes ou pourcentages). */
export function dayMacros(targetIntake, profile, extraProtein = 0) {
  if (usesGrams(profile)) {
    const protein = (Number(profile.protein_g) || 0) + extraProtein;
    const fat = Number(profile.fat_g) || 0;
    const carbs = Math.max(0, (targetIntake - protein * KCAL_PER_G.protein - fat * KCAL_PER_G.fat) / KCAL_PER_G.carbs);
    return { protein, carbs, fat };
  }
  const proteinPct = profile?.protein_pct ?? 30;
  const carbsPct = profile?.carbs_pct ?? 35;
  const fatPct = Math.max(0, 100 - proteinPct - carbsPct);
  return {
    protein: (targetIntake * proteinPct) / 100 / KCAL_PER_G.protein,
    carbs: (targetIntake * carbsPct) / 100 / KCAL_PER_G.carbs,
    fat: (targetIntake * fatPct) / 100 / KCAL_PER_G.fat,
  };
}

/**
 * Les macros d'un repas : sa part (`share`, sur la base) des macros de la base, plus — pour un
 * en-cas qui reçoit l'activité — sa part de ce que l'EAT ajoute aux macros du jour.
 */
export function mealMacros({ share, base, eat = 0, snackCount = 0, isSnack = false, profile, workoutProtein = 0 }) {
  const own = dayMacros(base, profile);
  const out = { protein: own.protein * share, carbs: own.carbs * share, fat: own.fat * share };
  if (isSnack && eat > 0 && snackCount > 0) {
    const extra = usesGrams(profile) ? workoutSnackProtein(workoutProtein, eat) : 0;
    const full = dayMacros(base + eat, profile, extra);
    for (const k of ['protein', 'carbs', 'fat']) out[k] += (full[k] - own[k]) / snackCount;
  }
  return out;
}
