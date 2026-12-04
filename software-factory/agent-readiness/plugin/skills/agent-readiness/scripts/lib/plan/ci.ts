import { isNonHermeticScript, parseWorkflowCommands, workflowRank } from "../languages/ci-helpers.ts";

// The commands a repo's CI runs, read from the run steps of its GitHub workflows line by line. The
// skill has no YAML parser, so only `run:` steps are read, each with its working directory and the
// line it starts on, and a step whose directory is a workflow expression is left out.

export interface CiCommand {
  file: string;
  line: number;
  // Line number of the enclosing `run:` key, so commands from the same run step can be grouped.
  stepLine?: number;
  cwd: string;
  command: string;
  // The literal variables the workflow, its job and the step set; values that read secrets,
  // expressions or other variables are left out.
  env: Record<string, string>;
  // True when the enclosing job's `runs-on` targets only Windows or macOS, not Linux.
  nonLinux?: boolean;
  // The enclosing GitHub Actions job key when present.
  job?: string;
}

// CI configuration files recognized by the scan, including GitHub Actions, GitLab CI,
// CircleCI, Buildkite, and Origin CI (`origin.ci.ts`).
export function isCiFile(file: string): boolean {
  return (
    /^\.github\/workflows\/.+\.ya?ml$/.test(file) ||
    file === ".gitlab-ci.yml" ||
    file === ".circleci/config.yml" ||
    file.startsWith(".buildkite/") ||
    /(^|\/)origin\.ci\.ts$/.test(file)
  );
}

// Every command the workflows' run steps run, split at `&&` and `;`, with `cd dir` applied.
export function ciCommands(tree: string, ciFiles: string[]): CiCommand[] {
  const files = [...ciFiles].filter((f) => f.startsWith(".github/workflows/")).sort();
  return parseWorkflowCommands(tree, files);
}

// A test runner run directly, rather than through a package script.
const DIRECT_RUNNER = /\b(pytest|vitest|jest|mocha|ava|tap|tox|nox|phpunit|rspec|uvu|jasmine|karma)\b|\b(go|cargo|dotnet|mix)\s+test\b|\bnode\s+--test\b|\bpython3?\s+-m\s+(pytest|unittest)\b/;
const SCRIPT_CALL = /^(?:corepack\s+)?(?:npm\s+(?:run(?:-script)?\s+)?|pnpm\s+(?:run\s+)?|yarn\s+(?:run\s+)?|bun\s+run\s+)([\w:.-]+)(?:\s|$)/;
const NOT_SCRIPTS = new Set(["install", "i", "ci", "add", "exec", "dlx", "x", "run", "publish", "pack", "link", "version", "audit", "outdated", "why", "list", "ls"]);
const LINKS = /\s*(?:&&|;|\|\|)\s*/;

// The package script a command calls, as `npm test`, `pnpm run test:unit` or `yarn lint` do.
export function scriptCalled(command: string): string | null {
  const m = command.trim().match(SCRIPT_CALL);
  if (!m || NOT_SCRIPTS.has(m[1])) return null;
  return m[1] === "t" ? "test" : m[1];
}

// The script of `scripts` that runs the component's own tests when `name` is called: `name` itself
// when one of its steps runs a test runner, or the one script it calls that does, so a CI step that
// runs format checks, lint and tests in a chain is narrowed to its tests. A step that runs the
// workspace members' scripts (delegates) is never the component's own run. Null when none does.
export function testScriptOf(scripts: Record<string, string>, name: string, delegates: RegExp, depth = 0): string | null {
  const body = scripts[name];
  if (!body || depth > 4 || /no test specified/.test(body)) return null;
  const links = body.split(LINKS).filter((l) => l && !delegates.test(l));
  const own = (l: string) => {
    const s = scriptCalled(l);
    return s !== null && s !== name && scripts[s] !== undefined ? s : null;
  };
  if (links.some((l) => DIRECT_RUNNER.test(l) && !own(l))) return name;
  const reached = [...new Set(links.map(own).filter((s): s is string => s !== null).map((s) => testScriptOf(scripts, s, delegates, depth + 1)).filter((s): s is string => s !== null))];
  return reached.length === 1 ? reached[0] : null;
}

// The test script CI runs for a component in its folder, with the line that runs it. Primary CI
// workflows and hermetic/unit test scripts outrank secondary (e2e, integration, release) ones.
export function ciTestScript(ci: CiCommand[], path: string, scripts: Record<string, string>, delegates: RegExp): { script: string; called: string; source: string } | null {
  const found = ci
    .filter((c) => c.cwd === path && !c.nonLinux)
    .flatMap((c, index) => {
      const called = scriptCalled(c.command);
      const script = called && scripts[called] ? testScriptOf(scripts, called, delegates) : null;
      if (!script) return [];
      return [
        {
          script,
          called: called!,
          source: `${c.file}:${c.line}`,
          rank: workflowRank(c.file),
          nonHermetic: isNonHermeticScript(script) || isNonHermeticScript(called!),
          testNamed: /^test(?:$|[:.-])/.test(script),
          index,
        },
      ];
    })
    .sort((a, b) => a.rank - b.rank || Number(a.nonHermetic) - Number(b.nonHermetic) || Number(!a.testNamed) - Number(!b.testNamed) || a.index - b.index);
  return found[0] ? { script: found[0].script, called: found[0].called, source: found[0].source } : null;
}

// The variables CI sets for the step that runs a component's test command: the step its source line
// names, or a step in the component's folder that calls the same script.
export function ciEnvFor(ci: CiCommand[], path: string, script: string | null, source: string): Record<string, string> {
  const at = source.match(/^(.+):(\d+)$/);
  const step = (at ? ci.find((c) => c.file === at[1] && c.line === Number(at[2]) && c.cwd === path) : undefined) ?? (script ? ci.find((c) => c.cwd === path && scriptCalled(c.command) === script) : undefined);
  return step?.env ?? {};
}
