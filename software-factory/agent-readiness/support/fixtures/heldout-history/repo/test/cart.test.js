import assert from "node:assert/strict";
import { test } from "node:test";
import { discount, isAdult, isValidCode, nextPage, parsePercent, tax, total } from "../src/cart.js";

test("discount takes 10 off large orders", () => {
  assert.equal(discount(99), 99);
  assert.equal(discount(150), 140);
});

test("isValidCode wants a 6-character string", () => {
  assert.equal(isValidCode("123456"), true);
  assert.equal(isValidCode("12345"), false);
  assert.equal(isValidCode("1234567"), false);
  assert.equal(isValidCode(123456), false);
});

test("total adds the prices", () => {
  assert.equal(total([]), 0);
  assert.equal(total([1, 2, 3]), 6);
});

test("isAdult is true from 18", () => {
  assert.equal(isAdult(17), false);
  assert.equal(isAdult(18), true);
});

test("nextPage moves forward", () => {
  assert.equal(nextPage(1, 3), 2);
});

test("parsePercent divides by 100 and rejects text", () => {
  assert.equal(parsePercent("50"), 0.5);
  assert.throws(() => parsePercent("abc"), TypeError);
});

test("tax is a fifth", () => {
  assert.equal(tax(100), 20);
});
