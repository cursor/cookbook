import assert from "node:assert/strict";
import { test } from "node:test";
import { calculateInvoiceTotal } from "../src/server.js";
import { isAllowedScope } from "../src/auth/token.js";

test("calculateInvoiceTotal applies bounded percentage discounts", () => {
  assert.equal(calculateInvoiceTotal(100, 0), 100);
  assert.equal(calculateInvoiceTotal(100, -5), 100);
  assert.equal(calculateInvoiceTotal(100, 10), 90);
  assert.equal(calculateInvoiceTotal(200, 25), 150);
  assert.equal(calculateInvoiceTotal(200, 50), 100);
  assert.equal(calculateInvoiceTotal(200, 80), 100);
});

test("isAllowedScope accepts only billing scopes", () => {
  assert.equal(isAllowedScope("read:billing"), true);
  assert.equal(isAllowedScope("write:billing"), true);
  assert.equal(isAllowedScope("admin:all"), false);
});
