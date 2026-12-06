import assert from "node:assert/strict";
import { test } from "node:test";
import { calculateInvoiceTotal, createServiceServer } from "../src/server.js";
import { isAllowedScope, isValidTokenLength, tokenExpiresIn } from "../src/auth/token.js";

test("calculateInvoiceTotal applies bounded percentage discounts", () => {
  assert.equal(calculateInvoiceTotal(100, -5), 100);
  assert.equal(calculateInvoiceTotal(100, 0), 100);
  assert.equal(calculateInvoiceTotal(200, 1), 198);
  assert.equal(calculateInvoiceTotal(100, 10), 90);
  assert.equal(calculateInvoiceTotal(200, 25), 150);
  assert.equal(calculateInvoiceTotal(200, 49), 102);
  assert.equal(calculateInvoiceTotal(200, 50), 100);
  assert.equal(calculateInvoiceTotal(200, 51), 100);
  assert.equal(calculateInvoiceTotal(200, 80), 100);
});

test("isAllowedScope accepts only billing scopes", () => {
  assert.equal(isAllowedScope("read:billing"), true);
  assert.equal(isAllowedScope("write:billing"), true);
  assert.equal(isAllowedScope("admin:all"), false);
});

test("tokenExpiresIn returns role-specific TTLs", () => {
  assert.equal(tokenExpiresIn("service"), 300);
  assert.equal(tokenExpiresIn("user"), 900);
  assert.equal(tokenExpiresIn("guest"), 60);
});

test("isValidTokenLength enforces 16..64 character bounds", () => {
  assert.equal(isValidTokenLength(1234567890123456), false);
  assert.equal(isValidTokenLength("a".repeat(15)), false);
  assert.equal(isValidTokenLength("a".repeat(16)), true);
  assert.equal(isValidTokenLength("a".repeat(64)), true);
  assert.equal(isValidTokenLength("a".repeat(65)), false);
});

test("createServiceServer serves /health, /items, and 404 for unknown routes", async () => {
  const srv = createServiceServer();
  await new Promise((resolve) => srv.listen(0, "127.0.0.1", resolve));
  const addr = srv.address();
  const base = `http://127.0.0.1:${addr.port}`;
  try {
    const health = await fetch(`${base}/health`);
    assert.equal(health.status, 200);
    assert.equal(health.headers.get("content-type"), "application/json");
    assert.deepEqual(await health.json(), { ok: true, service: "service-compose-contracts" });

    const items = await fetch(`${base}/items`);
    assert.equal(items.status, 200);
    assert.equal(items.headers.get("content-type"), "application/json");
    assert.deepEqual(await items.json(), { items: [{ id: "inv-1", total: 180 }] });

    const missing = await fetch(`${base}/missing`);
    assert.equal(missing.status, 404);
  } finally {
    await new Promise((resolve) => srv.close(resolve));
  }
});
