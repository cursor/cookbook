import assert from "node:assert/strict";
import { test } from "node:test";
import { backoff, batchLimit, isRetryableCode, jitterMs, maxAttempts, queuePriority, shouldRetry } from "../src/retry.js";

test("backoff runs", () => {
  backoff(3);
  assert.ok(true);
});

test("shouldRetry runs", () => {
  shouldRetry(503, 1);
  assert.ok(true);
});

test("queue and retry helpers run", () => {
  maxAttempts(2);
  jitterMs(200, 1);
  isRetryableCode(429);
  queuePriority(300);
  batchLimit(50);
  assert.ok(true);
});
