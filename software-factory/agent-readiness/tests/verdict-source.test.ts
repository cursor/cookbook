import assert from "node:assert/strict";
import { readdirSync, readFileSync, statSync } from "node:fs";
import { join, relative } from "node:path";
import { describe, test } from "node:test";
import { SKILL } from "../support/tools/fixture.ts";

// One module decides whether a failure is the repo's: lib/verdict.ts reads lib/attribute.ts's
// attribution. Anywhere else, an accusation or a comparison of a raw result with "fail" is a place
// that could decide by its own rules. Each one left is listed here with why it isn't a verdict, and
// a new one fails this test until it goes through verdictOf or is listed with its reason.
const SCRIPTS = join(SKILL, "scripts");

const RULES: { name: string; re: RegExp; allowed: Record<string, { count: number; why: string }> }[] = [
  {
    name: 'a raw result compared with "fail"',
    re: /\b(result|status|staticResult)\s*[!=]==\s*"fail"/g,
    allowed: {
      "lib/verdict.ts": { count: 1, why: "the verdict itself" },
      "lib/attribute.ts": { count: 1, why: "only a failed step is attributed" },
      "lib/replay.ts": { count: 8, why: "the runner deciding which experiments a failed step gets, and the row's own summary, before any verdict; an offline confirmation run that failed again and wasn't blocked, the only one that gets the experiment's attribution" },
      "lib/score.ts": { count: 8, why: "instruction items, whose result is their verdict; a repo-wide row's failing files; the evidence a ground cites; the offline experiment's first run with the network cut and a failed rerun with it on, which make it flaky (the confirmation run is read through verdictOf)" },
      "readiness.ts": { count: 4, why: "instruction items, whose result is their verdict" },
      "lib/model.ts": { count: 4, why: "instruction items; the evidence log's summary text; a superseded failure for the confidence cap" },
      "lib/roadmap.ts": { count: 3, why: "instruction items; the offline step quoting its first run's diagnosis" },
      "lib/explain.ts": { count: 2, why: "instruction items" },
      "lib/static.ts": { count: 2, why: "static lookups, which are static facts" },
      "lib/instructions.ts": { count: 1, why: "the wording of a skipped item" },
      "lib/render-html.ts": { count: 1, why: "report.json's evidence word, which is already the verdict" },
      "lib/waivers.ts": { count: 1, why: "instruction items" },
      "lib/assets.ts": { count: 1, why: "instruction items" },
      "lib/skill.ts": { count: 1, why: "remediation drafts read every failure's diagnosis; they set no result" },
      "lib/check.ts": { count: 5, why: "unsealed local check: instruction items, whose result is their verdict, and Layer 1 command status in formatCheckReport" },
    },
  },
  {
    name: 'an attribution written as the repo\'s ("verdict: "repo"")',
    re: /verdict: "repo"/g,
    allowed: {
      "lib/attribute.ts": { count: 8, why: "the attribution, each with its ground, including offline-network confirmation, and the rules a row recorded before grounds was attributed by" },
      "lib/replay.ts": { count: 1, why: "a declared image whose Dockerfile step failed, a static fact" },
      "lib/types.ts": { count: 1, why: "the type" },
    },
  },
  {
    name: 'a condition written as not met ("state: "not_met"")',
    re: /state: "not_met"/g,
    allowed: {
      "lib/score.ts": { count: 10, why: "the conditions (plus the shared failCond helper for security/service conditions), each typed to carry its grounds" },
      "lib/levels.ts": { count: 2, why: "outcome targets missed, measured from agent PR counts, which the schema exempts from grounds" },
    },
  },
  {
    name: 'a safety finding written as blocking ("blocking: true")',
    re: /blocking: true/g,
    allowed: { "lib/secrets.ts": { count: 1, why: "a secret in a file shown to be shipped, after every listing rule" } },
  },
];

function tsFiles(dir: string): string[] {
  return readdirSync(dir).flatMap((n) => {
    const p = join(dir, n);
    return statSync(p).isDirectory() ? tsFiles(p) : p.endsWith(".ts") ? [p] : [];
  });
}

describe("one module decides a verdict", () => {
  for (const rule of RULES) {
    test(`no new place writes ${rule.name}`, () => {
      const found: Record<string, number> = {};
      for (const f of tsFiles(SCRIPTS)) {
        const n = [...readFileSync(f, "utf8").matchAll(rule.re)].length;
        if (n) found[relative(SCRIPTS, f)] = n;
      }
      const extra = Object.entries(found).filter(([f, n]) => n > (rule.allowed[f]?.count ?? 0)).map(([f, n]) => `${f}: ${n}, allowed ${rule.allowed[f]?.count ?? 0}`);
      assert.deepEqual(extra, [], `go through verdictOf in lib/verdict.ts, or list the place with its reason`);
      const stale = Object.entries(rule.allowed).filter(([f, a]) => (found[f] ?? 0) < a.count).map(([f, a]) => `${f}: ${found[f] ?? 0}, listed ${a.count}`);
      assert.deepEqual(stale, [], "lower the listed count when a place goes");
    });
  }
});
