import assert from "node:assert/strict";
import { test } from "node:test";
import { applyDiscount, clampCents, formatCents, isFree, splitEvenly, taxCents, toCents } from "../src/money.js";

test("toCents rounds to whole cents", () => {
  assert.equal(toCents(1.5), 150);
  assert.equal(toCents(0.015), 2);
  assert.throws(() => toCents("1.50"), TypeError);
});

test("formatCents prints dollars and cents", () => {
  assert.equal(formatCents(0), "$0.00");
  assert.equal(formatCents(1999), "$19.99");
  assert.equal(formatCents(-250), "-$2.50");
});

test("isFree is true at or below zero", () => {
  assert.equal(isFree(0), true);
  assert.equal(isFree(-1), true);
  assert.equal(isFree(1), false);
});

test("applyDiscount reduces cents by percentage", () => {
  assert.equal(applyDiscount(1000, -5), 1000);
  assert.equal(applyDiscount(1000, 0), 1000);
  assert.equal(applyDiscount(1000, 10), 900);
  assert.equal(applyDiscount(1000, 25), 750);
  assert.equal(applyDiscount(1000, 100), 0);
  assert.equal(applyDiscount(1000, 120), 0);
});

test("taxCents computes tax on positive amounts", () => {
  assert.equal(taxCents(-100, 10), 0);
  assert.equal(taxCents(0, 10), 0);
  assert.equal(taxCents(1000, 8), 80);
  assert.equal(taxCents(250, 10), 25);
});

test("splitEvenly divides cents across positive counts", () => {
  assert.equal(splitEvenly(1000, 4), 250);
  assert.equal(splitEvenly(1000, 3), 333);
  assert.equal(splitEvenly(100, 1), 100);
  assert.throws(() => splitEvenly(100, 0), RangeError);
  assert.throws(() => splitEvenly(100, -2), RangeError);
});

test("clampCents caps at maximum", () => {
  assert.equal(clampCents(50, 100), 50);
  assert.equal(clampCents(100, 100), 100);
  assert.equal(clampCents(150, 100), 100);
});
