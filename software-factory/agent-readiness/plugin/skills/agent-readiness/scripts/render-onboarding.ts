import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { basename, dirname, resolve } from "node:path";
import { fileURLToPath } from "node:url";

export type StepState = "done" | "now" | "upcoming" | "skipped";
export type StepOwner = "You" | "Agent";

export interface OnboardingStep {
  number: number;
  title: string;
  owner: StepOwner;
  state: StepState;
  detail: string;
}

export interface OnboardingRenderOptions {
  step?: number;
  rootId?: string;
  title?: string;
  promise?: string;
  footer?: string;
  chipsLabel?: string;
  chips?: string[];
  steps?: OnboardingStep[];
  stateOverrides?: Partial<Record<number, StepState>>;
  detailOverrides?: Partial<Record<number, string>>;
}

export const DEFAULT_TITLE = "Agent readiness audit";
export const DEFAULT_PROMISE = "Nothing in your repository changes during an audit; fixes only happen if you approve them.";
export const DEFAULT_FOOTER = "Then: You decide whether to stop at the baseline report or approve a fix PR.";
export const DEFAULT_CHIPS_LABEL = "Found in this repo:";

const VALID_STATES = new Set<string>(["done", "now", "upcoming", "skipped"]);

const DEFAULT_STEPS: readonly Omit<OnboardingStep, "state">[] = [
  { number: 1, title: "Confirm scope and goal", owner: "You", detail: "Pick full repo or active folders, plus baseline or fix goal" },
  { number: 2, title: "Run clean audit", owner: "Agent", detail: "Read-only probe, scan, clean replay, and sealed score" },
  { number: 3, title: "Review grade and blockers", owner: "You", detail: "See your level, top three blockers, and verified evidence" },
  { number: 4, title: "Choose next step", owner: "You", detail: "Stop at baseline, open setup PR, or start remediation" },
];

const STATE_LABELS: Record<StepState, string> = {
  done: "Done",
  now: "Now",
  upcoming: "Upcoming",
  skipped: "Skipped",
};

const STATE_BADGE_CLASS: Record<StepState, string> = {
  done: "vis-badge vis-success",
  now: "vis-badge vis-accent",
  upcoming: "vis-badge",
  skipped: "vis-badge",
};

export function escapeHtml(raw: string): string {
  return raw
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;")
    .replace(/'/g, "&#39;");
}

function sanitizeId(raw: string): string {
  const cleaned = raw.toLowerCase().replace(/[^a-z0-9_-]+/g, "-").replace(/^-+|-+$/g, "");
  return cleaned || "ar-onboarding-card";
}

function assertValidStepNumber(num: number, maxStep: number, label: string): void {
  if (!Number.isInteger(num) || num < 1 || num > maxStep) {
    throw new Error(`${label} must be an integer from 1 to ${maxStep}; got ${String(num)}.`);
  }
}

function assertValidState(state: string, label: string): StepState {
  if (!VALID_STATES.has(state)) {
    throw new Error(`${label} must be one of done, now, upcoming, skipped; got ${JSON.stringify(state)}.`);
  }
  return state as StepState;
}

export function buildSteps(opts: OnboardingRenderOptions): OnboardingStep[] {
  const baseSteps = opts.steps && opts.steps.length > 0 ? opts.steps : DEFAULT_STEPS;
  const maxStep = baseSteps.length;
  const activeStep = opts.step ?? 1;
  assertValidStepNumber(activeStep, maxStep, "--step");

  if (opts.stateOverrides) {
    for (const [key, val] of Object.entries(opts.stateOverrides)) {
      if (val === undefined) continue;
      assertValidStepNumber(Number(key), maxStep, "--state step");
      assertValidState(val, `--state ${key}`);
    }
  }
  if (opts.detailOverrides) {
    for (const [key, val] of Object.entries(opts.detailOverrides)) {
      if (val === undefined) continue;
      assertValidStepNumber(Number(key), maxStep, "--detail step");
    }
  }

  return baseSteps.map((s) => {
    const inferred: StepState =
      "state" in s ? assertValidState(String(s.state), `step ${s.number}`) : s.number < activeStep ? "done" : s.number === activeStep ? "now" : "upcoming";
    const resolvedState = opts.stateOverrides?.[s.number] ?? inferred;
    return {
      ...s,
      state: assertValidState(resolvedState, `step ${s.number}`),
      detail: opts.detailOverrides?.[s.number] ?? s.detail,
    };
  });
}

function renderIndicator(state: StepState, num: number): string {
  if (state === "done") return `<i data-lucide="check" aria-hidden="true"></i>`;
  if (state === "skipped") return `<i data-lucide="x" aria-hidden="true"></i>`;
  return escapeHtml(String(num));
}

export function renderOnboardingHtml(opts: OnboardingRenderOptions = {}): string {
  const steps = buildSteps(opts);
  const activeStep = opts.step ?? steps.find((s) => s.state === "now")?.number ?? 1;
  const rootId = sanitizeId(opts.rootId ?? `ar-onboarding-step-${activeStep}`);
  const title = opts.title?.trim() || DEFAULT_TITLE;
  const promise = opts.promise?.trim() || DEFAULT_PROMISE;
  const footer = opts.footer?.trim() || DEFAULT_FOOTER;
  const chipsLabel = opts.chipsLabel?.trim() || DEFAULT_CHIPS_LABEL;
  const chips = (opts.chips ?? []).map((c) => c.trim()).filter(Boolean);

  const chipRow =
    chips.length > 0
      ? `<div class="vis-row ar-chips" aria-label="${escapeHtml(chipsLabel.replace(/:$/, ""))}"><span class="vis-text-small vis-text-muted ar-chips-label">${escapeHtml(chipsLabel)}</span>${chips
          .map((c) => `<span class="vis-badge ar-chip">${escapeHtml(c)}</span>`)
          .join("")}</div>`
      : "";

  const stepItems = steps
    .map((s) => {
      const stateClass = `ar-state-${s.state}`;
      const ownerClass = s.owner === "You" ? "ar-who ar-who-you" : "ar-who ar-who-agent";
      const pillClass = `${STATE_BADGE_CLASS[s.state]} ar-pill`;
      const statusLabel = STATE_LABELS[s.state];
      return [
        `<li class="ar-step ${stateClass}" data-state="${s.state}">`,
        `  <div class="ar-step-head">`,
        `    <span class="ar-num" aria-hidden="true">${renderIndicator(s.state, s.number)}</span>`,
        `    <span class="ar-step-title">${escapeHtml(s.title)}</span>`,
        `    <span class="${ownerClass}">${escapeHtml(s.owner)}</span>`,
        `  </div>`,
        `  <div class="ar-step-meta">`,
        `    <span class="${pillClass}">${escapeHtml(statusLabel)}</span>`,
        `    <p class="vis-text-small vis-text-muted ar-detail">${escapeHtml(s.detail)}</p>`,
        `  </div>`,
        `</li>`,
      ].join("\n");
    })
    .join("\n");

  const r = `#${rootId}`;
  return `<style>
${r} {
  container-type: inline-size;
  width: 100%;
  background: transparent;
  border: 0;
  padding: 0;
  gap: 12px;
  color: var(--foreground);
}
${r} .ar-header {
  display: flex;
  flex-direction: column;
  gap: 4px;
}
${r} .ar-header h2,
${r} .ar-header p {
  margin: 0;
}
${r} .ar-promise {
  font-weight: 500;
  color: var(--foreground);
}
${r} .ar-chips {
  display: flex;
  flex-wrap: wrap;
  align-items: center;
  gap: 6px;
}
${r} .ar-chips-label {
  font-weight: 500;
}
${r} .ar-chip {
  font-weight: 400;
  background: var(--muted);
  color: var(--foreground);
  border: 1px solid var(--border);
}
${r} .ar-steps {
  list-style: none;
  margin: 0;
  padding: 0;
  display: grid;
  grid-template-columns: repeat(${steps.length}, minmax(0, 1fr));
  gap: 8px;
}
${r} .ar-step {
  display: flex;
  flex-direction: column;
  gap: 8px;
  padding: 12px;
  border-radius: 8px;
  border: 1px solid var(--border);
  background: var(--card);
  color: var(--card-foreground);
  min-width: 0;
}
${r} .ar-step-head {
  display: grid;
  grid-template-columns: auto minmax(0, 1fr) auto;
  align-items: center;
  gap: 6px;
}
${r} .ar-num {
  display: inline-flex;
  align-items: center;
  justify-content: center;
  width: 22px;
  height: 22px;
  border-radius: 999px;
  font-weight: 500;
  background: var(--muted);
  color: var(--foreground);
}
${r} .ar-num i {
  display: inline-flex;
  align-items: center;
  justify-content: center;
  line-height: 1;
}
${r} .ar-step-title {
  font-weight: 500;
  color: var(--foreground);
  overflow-wrap: break-word;
}
${r} .ar-who {
  display: inline-flex;
  align-items: center;
  padding: 1px 6px;
  border-radius: 4px;
  font-weight: 500;
  white-space: nowrap;
}
${r} .ar-who-you {
  background: color-mix(in srgb, var(--blue) 14%, var(--card));
  color: var(--blue);
}
${r} .ar-who-agent {
  background: color-mix(in srgb, var(--purple) 14%, var(--card));
  color: var(--purple);
}
${r} .ar-step-meta {
  display: flex;
  flex-direction: column;
  gap: 4px;
}
${r} .ar-pill {
  display: inline-flex;
  align-self: flex-start;
  font-weight: 500;
}
${r} .ar-detail {
  margin: 0;
}
${r} .ar-state-now {
  border-color: var(--primary);
  background: color-mix(in srgb, var(--primary) 10%, var(--card));
}
${r} .ar-state-now .ar-num {
  background: var(--primary);
  color: var(--primary-foreground);
}
${r} .ar-state-now .ar-pill {
  background: var(--primary);
  color: var(--primary-foreground);
}
${r} .ar-state-now .ar-detail {
  color: var(--foreground);
}
${r} .ar-state-done {
  border-color: var(--success);
  background: color-mix(in srgb, var(--success) 10%, var(--card));
}
${r} .ar-state-done .ar-num {
  background: var(--success);
  color: var(--background);
}
${r} .ar-state-done .ar-pill {
  background: color-mix(in srgb, var(--success) 18%, var(--card));
  color: var(--success);
}
${r} .ar-state-skipped {
  border-style: dashed;
  background: var(--muted);
}
${r} .ar-state-skipped .ar-num {
  background: var(--card);
  color: var(--muted-foreground);
  border: 1px solid var(--border);
}
${r} .ar-state-skipped .ar-step-title {
  text-decoration: line-through;
  color: var(--muted-foreground);
}
${r} .ar-state-skipped .ar-pill {
  background: var(--card);
  color: var(--muted-foreground);
  border: 1px solid var(--border);
}
${r} .ar-state-upcoming {
  background: var(--card);
}
${r} .ar-state-upcoming .ar-pill {
  background: var(--muted);
  color: var(--muted-foreground);
}
${r} .ar-footer {
  padding: 8px 12px;
  border-radius: 8px;
  border: 1px dashed var(--border);
  background: var(--muted);
  color: var(--muted-foreground);
}
@container (max-width: 700px) {
  ${r} .ar-steps {
    grid-template-columns: 1fr;
    gap: 6px;
  }
  ${r} .ar-step {
    padding: 8px 10px;
    gap: 4px;
  }
  ${r} .ar-step-meta {
    flex-direction: row;
    align-items: baseline;
    gap: 8px;
    padding-left: 28px;
  }
}
</style>
<section id="${escapeHtml(rootId)}" class="vis-section-stack" aria-label="${escapeHtml(title)}">
  <header class="ar-header">
    <h2>${escapeHtml(title)}</h2>
    <p class="ar-promise">${escapeHtml(promise)}</p>
  </header>
  ${chipRow}
  <ol class="ar-steps">
${stepItems}
  </ol>
  <footer class="vis-text-small ar-footer">${escapeHtml(footer)}</footer>
</section>
`;
}

const USAGE = [
  "Usage: render-onboarding.ts [--step <1-4>] [--chip <text>]... [--chips-label <text>] [--state <N:done|now|upcoming|skipped>]... [--detail <N:text>]... [--root-id <id>] [--title <text>] [--promise <text>] [--footer <text>] [--input <file.json>] [--out <file.html>] [--src <rel-path>] [--force]",
  "",
  "Renders a deterministic Cursor inline HTML fragment for agent-readiness.",
].join("\n");

function parseStateOverrides(raw: string[]): Record<number, StepState> {
  const out: Record<number, StepState> = {};
  for (const item of raw) {
    const idx = item.indexOf(":");
    if (idx <= 0) throw new Error(`Invalid --state value ${JSON.stringify(item)}; expected <step>:<done|now|upcoming|skipped>.`);
    const num = Number(item.slice(0, idx).trim());
    const val = item.slice(idx + 1).trim();
    assertValidStepNumber(num, DEFAULT_STEPS.length, "--state step");
    out[num] = assertValidState(val, `--state ${num}`);
  }
  return out;
}

function parseDetailOverrides(raw: string[]): Record<number, string> {
  const out: Record<number, string> = {};
  for (const item of raw) {
    const idx = item.indexOf(":");
    if (idx <= 0) throw new Error(`Invalid --detail value ${JSON.stringify(item)}; expected <step>:<text>.`);
    const num = Number(item.slice(0, idx).trim());
    const val = item.slice(idx + 1).trim();
    assertValidStepNumber(num, DEFAULT_STEPS.length, "--detail step");
    if (!val) throw new Error(`Invalid --detail value ${JSON.stringify(item)}; detail text cannot be empty.`);
    out[num] = val;
  }
  return out;
}

function main(): void {
  const argv = process.argv.slice(2);
  if (argv.includes("--help") || argv.includes("-h")) {
    process.stdout.write(`${USAGE}\n`);
    return;
  }

  let inputPath: string | undefined;
  let outPath: string | undefined;
  let srcAttr: string | undefined;
  let step: number | undefined;
  let rootId: string | undefined;
  let title: string | undefined;
  let promise: string | undefined;
  let footer: string | undefined;
  let chipsLabel: string | undefined;
  let force = false;
  const chips: string[] = [];
  const stateArgs: string[] = [];
  const detailArgs: string[] = [];

  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i];
    const next = () => {
      const val = argv[++i];
      if (val === undefined) throw new Error(`Missing value for ${arg}.`);
      return val;
    };
    if (arg === "--input") inputPath = next();
    else if (arg === "--out") outPath = next();
    else if (arg === "--src") srcAttr = next();
    else if (arg === "--step") {
      const rawStep = next();
      const parsed = Number(rawStep);
      assertValidStepNumber(parsed, DEFAULT_STEPS.length, "--step");
      step = parsed;
    } else if (arg === "--root-id") rootId = next();
    else if (arg === "--title") title = next();
    else if (arg === "--promise") promise = next();
    else if (arg === "--footer") footer = next();
    else if (arg === "--chips-label") chipsLabel = next();
    else if (arg === "--chip") chips.push(next());
    else if (arg === "--state") stateArgs.push(next());
    else if (arg === "--detail") detailArgs.push(next());
    else if (arg === "--force") force = true;
    else throw new Error(`Unknown argument: ${arg}.`);
  }

  const base: OnboardingRenderOptions = inputPath ? (JSON.parse(readFileSync(resolve(inputPath), "utf8")) as OnboardingRenderOptions) : {};
  const stateOverrides = { ...(base.stateOverrides ?? {}), ...parseStateOverrides(stateArgs) };
  const detailOverrides = { ...(base.detailOverrides ?? {}), ...parseDetailOverrides(detailArgs) };
  const html = renderOnboardingHtml({
    ...base,
    ...(step !== undefined ? { step } : {}),
    ...(rootId !== undefined ? { rootId } : {}),
    ...(title !== undefined ? { title } : {}),
    ...(promise !== undefined ? { promise } : {}),
    ...(footer !== undefined ? { footer } : {}),
    ...(chipsLabel !== undefined ? { chipsLabel } : {}),
    chips: chips.length > 0 ? [...(base.chips ?? []), ...chips] : base.chips,
    stateOverrides,
    detailOverrides,
  });

  if (outPath) {
    const abs = resolve(outPath);
    if (existsSync(abs) && !force) {
      throw new Error(`Refusing to overwrite existing visualization file ${abs}. Pick a new slug with a unique suffix, or pass --force.`);
    }
    mkdirSync(dirname(abs), { recursive: true });
    writeFileSync(abs, html, "utf8");
    const relSrc = srcAttr ?? `visualizations/${basename(abs)}`;
    process.stdout.write(`<cursor-content kind="visualization" src="${escapeHtml(relSrc)}"></cursor-content>\n`);
  } else {
    process.stdout.write(html);
  }
}

if (process.argv[1] && fileURLToPath(import.meta.url) === resolve(process.argv[1])) {
  try {
    main();
  } catch (err) {
    const msg = err instanceof Error ? err.message : String(err);
    process.stderr.write(`render-onboarding: ${msg}\n${USAGE}\n`);
    process.exitCode = 1;
  }
}
