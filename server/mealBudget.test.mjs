import test from 'node:test';
import assert from 'node:assert/strict';
import { mealBudgets, mealsForDay, workoutSnackProtein } from './mealBudget.js';
import { macroTargets } from './macros.js';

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

const GRAMS = { protein_g: 160, fat_g: 80 };
const macrosFor = (kcal, extraProtein = 0) => macroTargets(kcal, GRAMS, { extraProtein });
const round = (m) => ({ protein: Math.round(m.protein), carbs: Math.round(m.carbs), fat: Math.round(m.fat) });

test('les macros du jour se répartissent selon la part de chaque repas', () => {
  const meals = mealBudgets(MEALS, 3000, { macrosFor });
  const dinner = meals.find((m) => m.key === 'dinner');
  // 3000 kcal → 160 P / 410 G / 80 L ; le dîner en prend 35 %.
  assert.deepEqual(round(dinner.macroTargets), { protein: 56, carbs: 144, fat: 28 });
  const total = meals.reduce((s, m) => s + m.macroTargets.protein, 0);
  assert.equal(Math.round(total), 160);
});

test('avec l’activité dans l’en-cas, la séance n’y ajoute que des glucides', () => {
  // Cible 3500 dont 500 de séance : base 3000 → 160 P / 410 G / 80 L ; la séance = +125 g G.
  const meals = mealBudgets(MEALS, 3500, { eatKcal: 500, eatToSnack: true, macrosFor });
  const by = Object.fromEntries(meals.map((m) => [m.key, round(m.macroTargets)]));
  assert.deepEqual(by.dinner, { protein: 56, carbs: 144, fat: 28 }); // comme un jour de repos
  assert.deepEqual(by.snack, { protein: 16, carbs: 41 + 125, fat: 8 });
  const sum = (k) => Math.round(meals.reduce((s, m) => s + m.macroTargets[k], 0));
  assert.deepEqual({ protein: sum('protein'), carbs: sum('carbs'), fat: sum('fat') }, round(macrosFor(3500)));
});

test('30 g de protéines en plus dans l’en-cas, pris sur les glucides de la séance', () => {
  // Séance 500 kcal : 30 g P (120 kcal) + 95 g G (380 kcal) dans l'en-cas.
  const meals = mealBudgets(MEALS, 3500, { eatKcal: 500, eatToSnack: true, macrosFor, workoutProtein: 30 });
  const by = Object.fromEntries(meals.map((m) => [m.key, round(m.macroTargets)]));
  assert.deepEqual(by.snack, { protein: 16 + 30, carbs: 41 + 95, fat: 8 });
  assert.deepEqual(by.dinner, { protein: 56, carbs: 144, fat: 28 });
  const sum = (k) => Math.round(meals.reduce((s, m) => s + m.macroTargets[k], 0));
  assert.equal(sum('protein'), 190);
  // Les kcal ne bougent pas : 30 g de protéines remplacent 30 g de glucides.
  assert.equal(Math.round(meals.find((m) => m.key === 'snack').budgetKcal), 800);
});

test('une petite séance ne paie pas plus de protéines qu’elle n’apporte de kcal', () => {
  assert.equal(workoutSnackProtein(30, 80), 20);
  assert.equal(workoutSnackProtein(30, 500), 30);
  assert.equal(workoutSnackProtein(30, 0), 0);
});

test('un jour sans activité, l’en-cas disparaît et sa part va aux trois repas', () => {
  const day = mealsForDay(MEALS, false);
  assert.deepEqual(day.map((m) => m.key), ['breakfast', 'lunch', 'dinner']);
  assert.ok(Math.abs(day.reduce((s, m) => s + m.share, 0) - 1) < 1e-9);
  assert.deepEqual(byKey(mealBudgets(day, 3000)), { breakfast: 667, lunch: 1167, dinner: 1167 });
});

test('un jour avec activité garde l’en-cas', () => {
  assert.deepEqual(mealsForDay(MEALS, true), MEALS);
});
