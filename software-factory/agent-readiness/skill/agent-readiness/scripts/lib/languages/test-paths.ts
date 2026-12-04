// Canonical test-file rules shared across Node, Python, diff weakening, mutation targeting,
// and run-plan test counting.
export const NODE_TEST_EXT = /\.(?:[cm]?[jt]s|[jt]sx)$/;
const NODE_IGNORED = /(?:^|\/)node_modules\//;
const NODE_DECLARATION = /\.d\.[cm]?ts$/;
const NODE_TEST_PATH = /(?:^|\/)(?:(?:__tests__|tests?)\/|[^/]*\.(?:test|spec)\.|tests?\.(?:[cm]?[jt]s|[jt]sx)$)/;

export function isNodeTestFile(path: string): boolean {
  if (NODE_IGNORED.test(path) || NODE_DECLARATION.test(path)) return false;
  return NODE_TEST_EXT.test(path) && NODE_TEST_PATH.test(path);
}

const PY_IGNORED = /(?:^|\/)(?:\.?venv|\.readiness-venv|__pycache__|\.tox|\.nox|\.pytest_cache|node_modules)\//;
const PY_TEST_PATH = /(?:^|\/)(?:tests?\/.+\.py|tests?\.py|test_[^/]*\.py|[^/]*_test\.py)$/;

export function isPythonTestFile(path: string): boolean {
  if (PY_IGNORED.test(path)) return false;
  return PY_TEST_PATH.test(path);
}

// Path-based test-file rule for language-agnostic callers (mutate.ts, imports.ts, static.ts).
// Matches canonical Node and Python test files as well as generic test/ or __tests__/ paths.
const GENERIC_TEST_FILE = /(\.test\.|\.spec\.|(^|\/)tests?\/|(^|\/)__tests__\/|(^|\/)tests?\.(?:[cm]?[jt]s|[jt]sx|py)$|(^|\/)test_[^/]*\.py$|_test\.py$)/;

export function isTestFile(path: string): boolean {
  if (NODE_IGNORED.test(path)) return false;
  return isNodeTestFile(path) || isPythonTestFile(path) || GENERIC_TEST_FILE.test(path);
}
