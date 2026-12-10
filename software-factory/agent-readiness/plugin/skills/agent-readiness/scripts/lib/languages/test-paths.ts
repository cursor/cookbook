// Canonical test-file rules shared across Node, Python, diff weakening, mutation targeting,
// and run-plan test counting.
export const NODE_TEST_EXT = /\.(?:[cm]?[jt]s|[jt]sx)$/;
const NODE_IGNORED = /(?:^|\/)node_modules\//;
const NODE_DECLARATION = /\.d\.[cm]?ts$/;
const NODE_TEST_PATH = /(?:^|\/)(?:(?:__tests__|tests?)\/|[^/]*\.(?:test|spec)\.|tests?\.(?:[cm]?[jt]s|[jt]sx)$)/;

function relToComp(path: string, compPath?: string): string {
  if (!compPath || compPath === ".") return path;
  const clean = compPath.replace(/\\/g, "/").replace(/^(?:\.\/)+/, "").replace(/\/+$/, "");
  if (!clean || clean === ".") return path;
  const prefix = `${clean}/`;
  return path.startsWith(prefix) ? path.slice(prefix.length) : path;
}

export function isNodeTestFile(path: string, compPath?: string): boolean {
  const target = relToComp(path, compPath);
  if (NODE_IGNORED.test(target) || NODE_DECLARATION.test(target)) return false;
  return NODE_TEST_EXT.test(target) && NODE_TEST_PATH.test(target);
}

const PY_IGNORED = /(?:^|\/)(?:\.?venv|\.readiness-venv|__pycache__|\.tox|\.nox|\.pytest_cache|node_modules)\//;
const PY_TEST_PATH = /(?:^|\/)(?:tests?\/.+\.py|tests?\.py|test_[^/]*\.py|[^/]*_test\.py)$/;

export function isPythonTestFile(path: string, compPath?: string): boolean {
  const target = relToComp(path, compPath);
  if (PY_IGNORED.test(target)) return false;
  return PY_TEST_PATH.test(target);
}

// Path-based test-file rule for language-agnostic callers (mutate.ts, imports.ts, static.ts, signals.ts).
// Matches canonical Node, Python, Go, Ruby, and E2E test files as well as generic test/testing paths.
const GENERIC_TEST_FILE = /(\.test\.|\.spec\.|(^|\/)(?:tests?|__tests__|testing|e2e[-_][^/]+|[^/]+[-_]e2e)\/|(^|\/)tests?\.(?:[cm]?[jt]s|[jt]sx|py)$|(^|\/)test_[^/]*\.py$|_test\.(?:py|go)$|_spec\.rb$)/i;

export function isTestFile(path: string, compPath?: string): boolean {
  const target = relToComp(path, compPath);
  if (NODE_IGNORED.test(target)) return false;
  return isNodeTestFile(target) || isPythonTestFile(target) || GENERIC_TEST_FILE.test(target);
}

// Folders that hold code the product doesn't ship: runnable examples, demos and samples, eval
// harnesses, benchmarks, and docs with their code snippets at the top of a component, and test
// data / E2E suites at any depth. Planted faults, sensitive-path ownership and toolchain manifests
// read only what the product is built from, so none of them reads these. A package path such as
// Java's src/main/java/com/example/ or a product module under src/benchmark/ is product code, so
// the first kind counts only at the top of the component (or top of a workspace package when called
// repo-relative).
const NON_PRODUCT_TOP = /^(?:examples?|demos?|samples?|docs?(?:[-._]v?\d+)?|docs_src|documentation|codelabs?|evals|benchmarks?)\//i;
const WORKSPACE_EVAL_TOP = /^(?:packages|apps|services|libs|modules)\/[^/]+\/(?:evals|benchmarks?)\//i;
const TEST_DATA_DIR = /(?:^|\/)(?:testdata|test[-_]data|e2e[-_][^/]+|[^/]+[-_]e2e)\//i;
const EVAL_HARNESS_FILE = /\.eval\.(?:[cm]?[jt]s|[jt]sx|py)$/i;

// `rel` is relative to the component (or the repo when `compPath` is omitted), so a component
// whose own root lives inside `examples/`, `evals/`, or `benchmarks/` still counts as product code.
export function isNonProductPath(rel: string, compPath?: string): boolean {
  const target = relToComp(rel, compPath);
  const repoRelative = !compPath || compPath === ".";
  return (
    NON_PRODUCT_TOP.test(target) ||
    (repoRelative && WORKSPACE_EVAL_TOP.test(target)) ||
    TEST_DATA_DIR.test(target) ||
    EVAL_HARNESS_FILE.test(target)
  );
}
