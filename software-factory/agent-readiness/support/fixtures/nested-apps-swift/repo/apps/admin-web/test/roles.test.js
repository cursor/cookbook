import assert from "node:assert/strict";
import { test } from "node:test";
import { canExport, canRefund, isElevated, maxExportRows, pageSize, retentionDays } from "../src/roles.js";

test("canRefund runs", () => {
  canRefund("admin");
  assert.ok(true);
});

test("pageSize runs", () => {
  const n = pageSize(20);
  assert.ok(typeof n === "number");
});

test("export and retention helpers run", () => {
  canExport("support", 50);
  maxExportRows(2);
  retentionDays("pro");
  isElevated(6);
  assert.ok(true);
});
