import test from 'node:test';
import assert from 'node:assert/strict';
import { mealMacros } from './mealMacros.js';

const profile = { protein_g: 160, fat_g: 80 };
const r = (m) => ({ protein: Math.round(m.protein), carbs: Math.round(m.carbs), fat: Math.round(m.fat) });

test('un repas prend sa part des macros du jour', () => {
  assert.deepEqual(r(mealMacros({ share: 0.35, base: 3000, profile })), { protein: 56, carbs: 144, fat: 28 });
});

test('l’en-cas qui reçoit la séance ne gagne que des glucides', () => {
  const m = mealMacros({ share: 0.1, base: 3000, eat: 500, snackCount: 1, isSnack: true, profile });
  assert.deepEqual(r(m), { protein: 16, carbs: 166, fat: 8 });
});

test('30 g de protéines post-séance prennent la place de glucides dans l’en-cas', () => {
  const m = mealMacros({ share: 0.1, base: 3000, eat: 500, snackCount: 1, isSnack: true, profile, workoutProtein: 30 });
  assert.deepEqual(r(m), { protein: 46, carbs: 136, fat: 8 });
});
