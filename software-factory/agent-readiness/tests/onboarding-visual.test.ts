import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { existsSync, mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, test } from "node:test";
import { DEFAULT_FOOTER, DEFAULT_PROMISE, escapeHtml, renderOnboardingHtml } from "../skill/agent-readiness/scripts/render-onboarding.ts";
import { EMOJI } from "../skill/agent-readiness/scripts/lib/util.ts";

const SCRIPT = join(import.meta.dirname, "..", "skill/agent-readiness/scripts/render-onboarding.ts");

describe("onboarding HTML renderer (scripts/render-onboarding.ts)", () => {
  test("renders a host-compliant bare fragment with public tokens, scoped classes, Lucide icons, and no dark/light or host-class overrides (B1, N9, N13)", () => {
    const html = renderOnboardingHtml({
      step: 2,
      rootId: "ar-step-2-preview",
      chips: ["acme-mono", "84,200 files", "Scope suggested"],
      stateOverrides: { 1: "done", 2: "now", 3: "skipped", 4: "upcoming" },
      detailOverrides: { 1: "Scoped to apps/web and services/api", 2: "Running clean replay" },
    });

    // Must be a bare fragment with zero full-document, host-breaking, or host-class-redefining CSS rules.
    assert.doesNotMatch(html, /<!DOCTYPE/i);
    assert.doesNotMatch(html, /<html\b/i);
    assert.doesNotMatch(html, /<head\b/i);
    assert.doesNotMatch(html, /<body\b/i);
    assert.doesNotMatch(html, /:root\b/);
    assert.doesNotMatch(html, /color-scheme\s*:/i);
    assert.doesNotMatch(html, /light-dark\(/i);
    assert.doesNotMatch(html, /--font-sans\b/);
    assert.doesNotMatch(html, /font-weight:\s*[6789]\d\d/);
    assert.doesNotMatch(html, /text-transform:\s*uppercase/i);
    assert.doesNotMatch(html, /box-shadow\s*:/i);
    assert.doesNotMatch(html, /\bopacity\s*:/i);
    assert.doesNotMatch(html, /\bvis-card\b/);
    assert.doesNotMatch(html, /\bvis-category-surface\b/);

    // Must use public Cursor host tokens, component-scoped classes, Lucide icons, and ~700px responsive stack.
    assert.match(html, /id="ar-step-2-preview"/);
    assert.match(html, /class="vis-section-stack"/);
    assert.match(html, /#ar-step-2-preview\s*\{/);
    assert.match(html, /container-type:\s*inline-size/);
    assert.match(html, /@container\s*\(max-width:\s*700px\)/);
    assert.match(html, /var\(--foreground\)/);
    assert.match(html, /var\(--card\)/);
    assert.match(html, /var\(--border\)/);
    assert.match(html, /var\(--primary\)/);
    assert.match(html, /var\(--success\)/);
    assert.match(html, /var\(--blue\)/);
    assert.match(html, /var\(--purple\)/);
    assert.match(html, /class="ar-step ar-state-done"/);
    assert.match(html, /class="ar-who ar-who-you"/);
    assert.match(html, /class="ar-who ar-who-agent"/);
    assert.match(html, /data-lucide="check"/);
    assert.match(html, /data-lucide="x"/);

    assert.ok(html.includes(DEFAULT_PROMISE));
    assert.ok(html.includes(DEFAULT_FOOTER));
    assert.match(html, /Found in this repo:/);
    assert.match(html, />acme-mono</);
    assert.match(html, />You</);
    assert.match(html, />Agent</);
    assert.match(html, /data-state="done"[\s\S]*?>Done</);
    assert.match(html, /data-state="now"[\s\S]*?>Now</);
    assert.match(html, /data-state="skipped"[\s\S]*?>Skipped</);
    assert.match(html, /data-state="upcoming"[\s\S]*?>Upcoming</);
    assert.match(html, /border:\s*1px dashed/);
    assert.doesNotMatch(html, /[—–]|->|→|=>/);
    assert.deepEqual([...html.matchAll(new RegExp(EMOJI.source, "gu"))], []);
  });

  test("generates distinct scoped root IDs per step so multiple cards in chat never collide", () => {
    const step1 = renderOnboardingHtml({ step: 1 });
    const step3 = renderOnboardingHtml({ step: 3 });
    assert.match(step1, /id="ar-onboarding-step-1"/);
    assert.match(step3, /id="ar-onboarding-step-3"/);
    assert.notEqual(step1.match(/id="([^"]+)"/)?.[1], step3.match(/id="([^"]+)"/)?.[1]);
  });

  test("strictly escapes untrusted repo names, chips, titles, and details", () => {
    const payload = `<script>alert("x&'y")</script>`;
    assert.equal(escapeHtml(payload), "&lt;script&gt;alert(&quot;x&amp;&#39;y&quot;)&lt;/script&gt;");
    const html = renderOnboardingHtml({
      title: `Audit ${payload}`,
      chips: [payload],
      detailOverrides: { 1: payload },
    });
    assert.doesNotMatch(html, /<script>/);
    assert.ok(html.includes("&lt;script&gt;alert(&quot;x&amp;&#39;y&quot;)&lt;/script&gt;"));
  });

  test("CLI writes HTML to --out, refuses overwrites without --force (S10), and validates --step and --state (S13)", () => {
    const dir = mkdtempSync(join(tmpdir(), "onboarding-cli-"));
    try {
      const outFile = join(dir, "visualizations", "readiness-run1-step-1.html");
      const run = (args: string[]) =>
        spawnSync(process.execPath, ["--experimental-strip-types", "--no-warnings", SCRIPT, ...args], { encoding: "utf8" });

      const first = run([
        "--step", "1",
        "--root-id", "ar-run1-step-1",
        "--chip", "demo-repo",
        "--chip", "Full repo fit",
        "--out", outFile,
        "--src", "visualizations/readiness-run1-step-1.html",
      ]);
      assert.equal(first.status, 0, first.stderr);
      assert.equal(first.stdout.trim(), '<cursor-content kind="visualization" src="visualizations/readiness-run1-step-1.html"></cursor-content>');
      assert.equal(existsSync(outFile), true);
      const written = readFileSync(outFile, "utf8");
      assert.match(written, /id="ar-run1-step-1"/);
      assert.match(written, />demo-repo</);

      // S10: Refuses overwrite without --force.
      const dup = run(["--step", "2", "--out", outFile]);
      assert.equal(dup.status, 1);
      assert.match(dup.stderr, /Refusing to overwrite existing visualization file/);
      assert.match(readFileSync(outFile, "utf8"), /id="ar-run1-step-1"/, "existing file must stay intact");

      // Overwrite succeeds when --force is explicitly passed.
      const forced = run(["--step", "2", "--root-id", "ar-run1-step-2", "--out", outFile, "--force"]);
      assert.equal(forced.status, 0, forced.stderr);
      assert.match(readFileSync(outFile, "utf8"), /id="ar-run1-step-2"/);

      // S13: Rejects invalid --step and invalid --state cleanly with Usage.
      const badStep = run(["--step", "9"]);
      assert.equal(badStep.status, 1);
      assert.match(badStep.stderr, /--step must be an integer from 1 to 4/);
      assert.match(badStep.stderr, /Usage:/);

      const badState = run(["--state", "1:bogus"]);
      assert.equal(badState.status, 1);
      assert.match(badState.stderr, /must be one of done, now, upcoming, skipped/);
      assert.match(badState.stderr, /Usage:/);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});
