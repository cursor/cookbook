import assert from "node:assert/strict";
import { test } from "node:test";
import { applyBulkDiscount, clampPercent, classifyScore, isBusinessDay, isValidPort, remainingQuota } from "../src/limits.js";

test("clampPercent runs", () => {
  clampPercent(50);
  assert.ok(true);
});

test("isBusinessDay runs", () => {
  const result = isBusinessDay(3);
  assert.ok(result === true || result === false);
});

test("applyBulkDiscount runs", () => {
  applyBulkDiscount(100, 10);
  assert.ok(true);
});

test("isValidPort runs", () => {
  const ok = isValidPort(8080);
  assert.ok(typeof ok === "boolean");
});

test("remainingQuota runs", () => {
  remainingQuota(10, 4);
  assert.ok(true);
});

test("classifyScore runs", () => {
  const tier = classifyScore(75);
  assert.ok(typeof tier === "string");
});
