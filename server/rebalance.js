// Le rééquilibrage d'une prise de masse après un écart.
//
// Un restaurant à +1000 au lieu de +200, c'est 800 kcal de surplus en trop : de quoi faire du
// gras, pas du muscle en plus. Plutôt que de le laisser courir, les jours suivants retirent leur
// surplus — ils passent en maintien — jusqu'à ce que l'excédent soit absorbé, puis le surplus
// prévu reprend. Jamais en dessous du maintien : une prise de masse ne se rattrape pas par un
// déficit.
//
// Pur à dessein : index.js fait les requêtes et passe les journées, la règle se teste seule.

// Ce qui dépasse la cible de si peu ne compte pas comme un écart : sans cette marge, chaque
// journée à +30 déplacerait la cible du lendemain, qui ne serait jamais la même deux jours de suite.
export const REBALANCE_TOLERANCE_KCAL = 100;

// Jusqu'où on regarde en arrière. Au-delà, un écart est trop ancien pour qu'on le corrige encore.
export const REBALANCE_WINDOW_DAYS = 14;

/**
 * L'excédent qui reste à absorber, au matin du jour suivant le dernier de la liste.
 *
 * `days` : les journées complètes (tous les repas saisis), de la plus ancienne à la plus récente,
 * chacune avec `over` = consommé − cible prévue (surplus compris). Une journée en maintien voulu
 * a donc un `over` de −surplus, et c'est ce qui fait baisser l'excédent.
 */
export function rebalanceDebt(days, tolerance = REBALANCE_TOLERANCE_KCAL) {
  let debt = 0;
  for (const { over } of days) {
    if (debt === 0 && over <= tolerance) continue;
    debt = Math.max(0, debt + over);
  }
  return Math.round(debt);
}

/** Le surplus du jour : le surplus prévu, moins ce qui reste à absorber, jamais négatif. */
// L'autre façon de rembourser : tout d'un coup le lendemain, en mangeant moins ou en ajoutant du
// cardio (l'activité enregistrée relève la dépense, donc la cible). Plafonné pour qu'un très gros
// écart ne devienne pas une journée à jeun : le reste passe au jour suivant.
export const REBALANCE_ONE_DAY_CAP_KCAL = 1000;
export const REBALANCE_MODES = ['spread', 'next_day'];

/** Ce que la cible du jour perd en mode « tout rattraper le lendemain ». */
export function nextDayPayback(debt, cap = REBALANCE_ONE_DAY_CAP_KCAL) {
  return Math.min(Math.max(0, debt), cap);
}

export function rebalancedSurplus(surplus, debt) {
  return Math.max(0, surplus - Math.max(0, debt));
}
