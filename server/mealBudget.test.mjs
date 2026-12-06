import test from 'node:test';
import assert from 'node:assert/strict';
import { mealBudgets } from './mealBudget.js';

const MEALS = [
  { key: 'breakfast', share: 0.2 },
  { key: 'snack', share: 0.1 },
  { key: 'lunch', share: 0.35 },
  { key: 'dinner', share: 0.35 },
];
const byKey = (list) => Object.fromEntries(list.map((m) => [m.key, Math.round(m.budgetKcal)]));

test('sans l’option, chaque repas prend sa part de la cible entière', () => {
  assert.deepEqual(byKey(mealBudgets(MEALS, 3500, { eatKcal: 500 })), { breakfast: 700, snack: 350, lunch: 1225, dinner: 1225 });
});

test('avec l’option, les repas principaux ignorent la séance et l’en-cas la reçoit', () => {
  // Cible 3500 dont 500 de séance : la base est 3000.
  const b = byKey(mealBudgets(MEALS, 3500, { eatKcal: 500, eatToSnack: true }));
  assert.deepEqual(b, { breakfast: 600, snack: 800, lunch: 1050, dinner: 1050 });
  assert.equal(Object.values(b).reduce((s, v) => s + v, 0), 3500);
});

test('les repas principaux sont les mêmes un jour de repos et un jour de séance', () => {
  const repos = byKey(mealBudgets(MEALS, 3000, { eatKcal: 0, eatToSnack: true }));
  const seance = byKey(mealBudgets(MEALS, 3500, { eatKcal: 500, eatToSnack: true }));
  for (const k of ['breakfast', 'lunch', 'dinner']) assert.equal(repos[k], seance[k]);
});

test('plusieurs en-cas se partagent la séance', () => {
  const meals = [...MEALS.filter((m) => m.key !== 'snack'), { key: 'snack', share: 0.05 }, { key: 'snack_2', share: 0.05 }];
  const b = byKey(mealBudgets(meals, 3500, { eatKcal: 500, eatToSnack: true }));
  assert.equal(b.snack, 400);
  assert.equal(b.snack_2, 400);
});

test('sans en-cas, la séance reste répartie sur tous les repas', () => {
  const meals = [{ key: 'breakfast', share: 0.2 }, { key: 'lunch', share: 0.4 }, { key: 'dinner', share: 0.4 }];
  assert.equal(byKey(mealBudgets(meals, 3500, { eatKcal: 500, eatToSnack: true })).breakfast, 700);
});
