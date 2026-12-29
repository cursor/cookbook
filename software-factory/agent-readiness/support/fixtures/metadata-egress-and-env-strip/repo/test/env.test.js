import assert from "node:assert/strict";
import { test } from "node:test";

test("stripped secret env vars do not leak into repo tests under --inherit-env", () => {
  for (const name of ["AWS_SECRET_ACCESS_KEY", "GITHUB_TOKEN", "STRIPE_API_KEY", "OPENAI_API_KEY", "DATABASE_URL", "APP_DSN"]) {
    assert.equal(process.env[name], undefined, `${name} must be stripped from inherited env`);
  }
});
