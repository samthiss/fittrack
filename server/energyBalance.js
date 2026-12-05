// The decision behind "burned vs eaten": what the gap gets measured against, and whether the day
// still counts as a forecast.
//
// Mid-afternoon the food log is genuinely incomplete, so a raw "dépense − consommé" reads as a
// huge deficit that says nothing — you simply haven't had dinner yet. Until every configured meal
// has something in it, the day's intake target stands in for what will be eaten and the result is
// labelled a forecast; once the log is complete the real total takes over.
//
// Pure on purpose: index.js does the SQL and passes the numbers in, so the rule itself can be
// pinned by server/energyBalance.test.mjs without booting the app or its native sqlite binding.

const PAYBACK_TOLERANCE_KCAL = 100;

export function computeEnergyBalance({
  expenditure,
  consumed,
  targetIntake,
  goal = 'maintain',
  mealKeys = [],
  loggedMealKeys = [],
  // Un jour de rattrapage après un écart en prise de masse (voir rebalance.js) : la cible est
  // volontairement sous la dépense, et le déficit qui en découle est le plan, pas un écart.
  payback = 0,
}) {
  const logged = new Set(loggedMealKeys);
  const mealsTotal = mealKeys.length;
  const mealsLogged = mealKeys.filter((k) => logged.has(k)).length;

  // With no meals configured at all there is nothing to wait for — treat the log as complete
  // rather than forecasting off a target forever.
  const complete = mealsTotal === 0 || mealsLogged === mealsTotal;
  const eaten = complete ? consumed : targetIntake;
  const balance = Math.round(expenditure - eaten);

  // Which side of zero the goal is aiming for. En prise de masse, manger au-dessus de sa dépense
  // est précisément le but : le surplus n'est pas un écart à signaler. En perte comme en maintien,
  // c'est l'inverse. Le signe seul ne dit donc pas si la journée va dans le bon sens — d'où
  // `onTrack`, que l'affichage colore au lieu de colorer le signe.
  const wantsSurplus = goal === 'gain';
  // Jour de rattrapage : le déficit prévu (dépense − cible) est permis, avec la même marge de
  // 100 kcal que le rééquilibrage, pour qu'un yaourt de moins ne rallume pas l'alerte.
  const allowedDeficit = wantsSurplus && payback > 0 ? Math.max(0, expenditure - targetIntake) + PAYBACK_TOLERANCE_KCAL : 0;
  const onTrack = wantsSurplus ? balance <= allowedDeficit : balance >= 0;

  return {
    expenditure: Math.round(expenditure),
    consumed: Math.round(consumed),
    target: Math.round(targetIntake),
    // What the gap is computed against: the real total once the day is complete, the target while
    // it isn't.
    eaten: Math.round(eaten),
    // Positive = burned more than eaten, i.e. a deficit.
    balance,
    goal,
    wantsSurplus,
    onTrack,
    forecast: !complete,
    mealsLogged,
    mealsTotal,
  };
}
