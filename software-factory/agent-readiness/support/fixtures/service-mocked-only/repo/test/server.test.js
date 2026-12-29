import assert from "node:assert/strict";
import { test } from "node:test";
import { formatOrderTotal, isValidOrderId, routeStatus, shippingFee } from "../src/server.js";

test("formatOrderTotal applies item and subtotal discounts", () => {
  assert.equal(formatOrderTotal(50, 1), 50);
  assert.equal(formatOrderTotal(99, 4), 99);
  assert.equal(formatOrderTotal(100, 1), 90);
  assert.equal(formatOrderTotal(150, 4), 140);
  assert.equal(formatOrderTotal(100, 5), 80);
  assert.equal(formatOrderTotal(80, 6), 60);
});

test("isValidOrderId checks string length 6..20", () => {
  assert.equal(isValidOrderId(123456), false);
  assert.equal(isValidOrderId("12345"), false);
  assert.equal(isValidOrderId("123456"), true);
  assert.equal(isValidOrderId("12345678901234567890"), true);
  assert.equal(isValidOrderId("123456789012345678901"), false);
});

test("routeStatus maps known routes", () => {
  assert.equal(routeStatus("/health"), 200);
  assert.equal(routeStatus("/orders"), 200);
  assert.equal(routeStatus("/unknown"), 404);
});

test("shippingFee computes standard and express thresholds", () => {
  assert.equal(shippingFee(50, false), 8);
  assert.equal(shippingFee(74, false), 8);
  assert.equal(shippingFee(75, false), 0);
  assert.equal(shippingFee(100, true), 15);
  assert.equal(shippingFee(149, true), 15);
  assert.equal(shippingFee(150, true), 5);
});
