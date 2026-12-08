import assert from "node:assert/strict";
import { test } from "node:test";
import { calculateFee } from "../src/server.js";

test("calculateFee enforces minimum and percentage fee", () => {
  assert.equal(calculateFee(0), 0);
  assert.equal(calculateFee(500), 30);
  assert.equal(calculateFee(10000), 290);
});
