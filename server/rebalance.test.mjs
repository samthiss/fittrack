import test from 'node:test';
import assert from 'node:assert/strict';
import { rebalanceDebt, rebalancedSurplus, nextDayPayback } from './rebalance.js';

test('un restaurant à +1000 au lieu de +200 laisse 800 kcal à absorber', () => {
  assert.equal(rebalanceDebt([{ over: 800 }]), 800);
});

test('chaque jour en maintien absorbe le surplus prévu, puis le surplus reprend', () => {
  // Surplus de 200 : quatre jours en maintien (over = −200) effacent les 800.
  const days = [{ over: 800 }];
  assert.equal(rebalancedSurplus(200, rebalanceDebt(days)), 0);
  days.push({ over: -200 }, { over: -200 }, { over: -200 });
  assert.equal(rebalanceDebt(days), 200);
  assert.equal(rebalancedSurplus(200, rebalanceDebt(days)), 0);
  days.push({ over: -200 });
  assert.equal(rebalanceDebt(days), 0);
  assert.equal(rebalancedSurplus(200, rebalanceDebt(days)), 200);
});

test('un reste plus petit que le surplus ne retire que ce reste', () => {
  assert.equal(rebalancedSurplus(200, 50), 150);
});

test('un petit dépassement ne déclenche rien', () => {
  assert.equal(rebalanceDebt([{ over: 60 }, { over: 90 }, { over: 40 }]), 0);
});

test('manger sous la cible ne met rien de côté pour plus tard', () => {
  // Pas de crédit : un jour à −300 ne permet pas un écart gratuit le lendemain.
  assert.equal(rebalanceDebt([{ over: -300 }, { over: 400 }]), 400);
});

test('un nouvel écart pendant le rééquilibrage s\'ajoute à ce qui reste', () => {
  assert.equal(rebalanceDebt([{ over: 800 }, { over: -200 }, { over: 500 }]), 1100);
});

test('jamais sous le maintien', () => {
  assert.equal(rebalancedSurplus(200, 5000), 0);
});

test('tout rattraper le lendemain : la cible perd tout l\'écart, puis repart normale', () => {
  // Surplus 200, resto à +1000 : 800 de trop, retirés le lendemain d'un coup.
  const days = [{ over: 800 }];
  assert.equal(nextDayPayback(rebalanceDebt(days)), 800);
  // Le lendemain : mangé normal (+200) mais 800 kcal de cardio — la cible montée de 800 n'est pas
  // atteinte, l'écart du jour vaut −800, la dette est effacée.
  days.push({ over: -800 });
  assert.equal(nextDayPayback(rebalanceDebt(days)), 0);
});

test('un très gros écart est remboursé en plusieurs jours, 1000 kcal au plus par jour', () => {
  const days = [{ over: 1500 }];
  assert.equal(nextDayPayback(rebalanceDebt(days)), 1000);
  days.push({ over: -1000 });
  assert.equal(nextDayPayback(rebalanceDebt(days)), 500);
});
