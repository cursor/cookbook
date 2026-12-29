import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, test } from "node:test";
import { changeCounts } from "../skill/agent-readiness/scripts/lib/discover/ownership.ts";
import { loadRubric } from "../skill/agent-readiness/scripts/lib/rubric.ts";
import { windowStart } from "../skill/agent-readiness/scripts/lib/util.ts";
import { readiness } from "../support/tools/fixture.ts";

// The 90-day window is read the same whatever the hour on the machine running the audit. Git reads
// GIT_TEST_DATE_NOW as its wall clock, which is what it fills a bare --since date's time of day from.
const NOW = "2026-11-14T12:00:00Z";
const EDGE = "2026-08-16";
const HOURS = ["00:00:00", "01:27:00", "12:00:00", "23:59:00"];

function wallClock(time: string): string {
  return String(Date.parse(`2026-11-29T${time}Z`) / 1000);
}

// Commits in date order, each touching its own file, with author and committer dates set.
function repoWith(commits: { at: string; file: string; message?: string }[]): string {
  const repo = mkdtempSync(join(tmpdir(), "ownership-clock-"));
  const run = (args: string[], env: Record<string, string> = {}) => execFileSync("git", args, { cwd: repo, env: { ...process.env, ...env }, stdio: "pipe" });
  run(["init", "-q", "-b", "main"]);
  writeFileSync(join(repo, "package.json"), JSON.stringify({ name: "clock", version: "1.0.0", scripts: { test: "node -e 0" } }));
  run(["add", "-A"]);
  run(["-c", "user.name=Contributor A", "-c", "user.email=a@example.com", "commit", "-q", "-m", "start"], { GIT_AUTHOR_DATE: "2026-06-01T00:00:00Z", GIT_COMMITTER_DATE: "2026-06-01T00:00:00Z" });
  for (const c of commits) {
    writeFileSync(join(repo, c.file), c.at);
    run(["add", "-A"]);
    run(["-c", "user.name=Contributor A", "-c", "user.email=a@example.com", "commit", "-q", "-m", c.message ?? c.file], { GIT_AUTHOR_DATE: c.at, GIT_COMMITTER_DATE: c.at });
  }
  return repo;
}

function withEnv<T>(env: Record<string, string>, fn: () => T): T {
  const saved = Object.fromEntries(Object.keys(env).map((k) => [k, process.env[k]]));
  Object.assign(process.env, env);
  try {
    return fn();
  } finally {
    for (const [k, v] of Object.entries(saved)) {
      if (v === undefined) delete process.env[k];
      else process.env[k] = v;
    }
  }
}

describe("the change window starts at UTC midnight 90 days back, whatever the wall clock", () => {
  test("windowStart names the time and zone, from SA_READINESS_NOW's date", () => {
    assert.equal(withEnv({ SA_READINESS_NOW: NOW }, () => windowStart(90)), `${EDGE}T00:00:00Z`);
    assert.equal(withEnv({ SA_READINESS_NOW: "2026-11-14T23:59:59Z" }, () => windowStart(90)), `${EDGE}T00:00:00Z`);
  });

  test("changeCounts counts the same commits near the edge at every hour of the day", () => {
    const repo = repoWith([
      { at: "2026-08-15T23:30:00Z", file: "before.txt" },
      { at: `${EDGE}T00:00:00Z`, file: "midnight.txt" },
      { at: `${EDGE}T01:00:00Z`, file: "one.txt" },
      { at: `${EDGE}T23:30:00Z`, file: "late.txt" },
      { at: "2026-11-01T00:00:00Z", file: "recent.txt" },
    ]);
    const rubric = loadRubric("2026-12-beta");
    for (const hour of HOURS) {
      const counts = withEnv({ SA_READINESS_NOW: NOW, GIT_TEST_DATE_NOW: wallClock(hour) }, () => changeCounts(repo, rubric));
      assert.equal(counts.failed, undefined, hour);
      assert.deepEqual([...counts.byFile.keys()].sort(), ["late.txt", "midnight.txt", "one.txt", "recent.txt"], `wall clock ${hour}`);
      assert.equal(counts.total, 4, `wall clock ${hour}`);
    }
  });

  test("the scan's agent-history hint reads the same window", () => {
    const repo = repoWith([
      { at: "2026-08-15T23:30:00Z", file: "before.txt", message: "Merge branch 'cursor/old-work'" },
      { at: `${EDGE}T00:30:00Z`, file: "edge.txt", message: "Merge branch 'cursor/edge-work'" },
    ]);
    const init = readiness(repo, ["init", "--tier", "local-exec"], { SA_READINESS_NOW: NOW });
    assert.equal(init.code, 0, init.out);
    for (const hour of ["01:27:00", "23:59:00"]) {
      const r = readiness(repo, ["scan"], { SA_READINESS_NOW: NOW, GIT_TEST_DATE_NOW: wallClock(hour) });
      assert.equal(r.code, 0, r.out);
      assert.match(r.out, /Agent work in the history \(1 agent branch merge\)/, `wall clock ${hour}`);
    }
  });
});
