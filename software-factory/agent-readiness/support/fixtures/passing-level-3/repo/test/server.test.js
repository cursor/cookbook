import assert from "node:assert/strict";
import { test } from "node:test";
import { calculateOrderTotal } from "../src/server.js";

test("calculateOrderTotal applies tiered discounts", () => {
  assert.equal(calculateOrderTotal(100, 1), 100);
  assert.equal(calculateOrderTotal(100, 5), 95);
  assert.equal(calculateOrderTotal(100, 10), 85);
});
