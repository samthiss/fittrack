import test from 'node:test';
import assert from 'node:assert/strict';
import { macroTargets, usesGrams } from './macros.js';

const GRAMS = { protein_g: 160, fat_g: 80 };

test('protéines et lipides fixes, les glucides prennent le reste', () => {
  // 3000 − 160×4 − 80×9 = 3000 − 640 − 720 = 1640 kcal, soit 410 g de glucides.
  assert.deepEqual(macroTargets(3000, GRAMS), { protein: 160, carbs: 410, fat: 80 });
});

test('une dépense qui monte ne fait monter que les glucides', () => {
  const normal = macroTargets(3000, GRAMS);
  const grosseSeance = macroTargets(3400, GRAMS);
  assert.equal(grosseSeance.protein, normal.protein);
  assert.equal(grosseSeance.fat, normal.fat);
  assert.equal(grosseSeance.carbs - normal.carbs, 100); // 400 kcal de plus = 100 g de glucides
});

test('une cible trop basse laisse zéro glucide, pas un nombre négatif', () => {
  assert.equal(macroTargets(1200, GRAMS).carbs, 0);
});

test('sans grammes, les pourcentages continuent de valoir', () => {
  assert.equal(usesGrams({ protein_pct: 30 }), false);
  const m = macroTargets(2000, { protein_pct: 30, carbs_pct: 40 });
  assert.equal(m.protein, 150);
  assert.equal(m.carbs, 200);
  assert.ok(Math.abs(m.fat - 600 / 9) < 1e-9);
});
