// Patterns more than one module matches against. This file imports nothing, so any module may use it.

// Variable names that look like they hold a secret, by what each check can afford to miss.
// Redacting inherited variables from output (evidence.ts): recall first, since hiding a value that
// wasn't secret costs nothing.
export const SECRET_ENV_NAME = /(KEY|SECRET|TOKEN|PASSWORD|PASSWD|CREDENTIAL|AUTH)/i;
// A committed `NAME=value` that is a secret (redact.ts): precision first, since it becomes a finding.
export const SECRET_ASSIGNMENT_NAME = /(API_?KEY|SECRET|TOKEN|PASSWORD|PASSWD|PRIVATE_KEY|ACCESS_KEY)/;
// A variable a failing command says is missing that is a credential or connection string, not a setting (diagnose.ts).
export const CREDENTIAL_NAME = /(KEY|SECRET|TOKEN|PASSWORD|PASSWD|CREDENTIAL|DSN|CONNECTION_STRING|(?:^|_)(?:DATABASE|DB|POSTGRES|PG|MYSQL|MONGO(?:DB)?|REDIS)_(?:URL|URI)(?:_|$))/;

// A command that runs sudo, as a word of its own: `sudo apt-get`, `x && sudo y`, `$(sudo z)`.
export const SUDO = /(^|[\s;&|(`]|\$\()sudo(\s|$)/;

// Whether `index` falls inside a quoted string on one line of JavaScript-like code. Backslash escapes
// and JS/TS regex literals (such as `/'/`) count; a quote left open at the end of the line holds to its end.
const REGEX_START_BEFORE = /(?:^|[=(,:;[!&|?{}+~^%<>]|\b(?:return|case|throw|typeof|void|in|of|new))\s*$/;

export function insideString(line: string, index: number): boolean {
  let quote: string | null = null;
  let i = 0;
  while (i < index) {
    const ch = line[i];
    if (quote) {
      if (ch === "\\") i += 2;
      else if (ch === quote) {
        quote = null;
        i++;
      } else i++;
      continue;
    }
    if (ch === "'" || ch === '"' || ch === "`") {
      quote = ch;
      i++;
      continue;
    }
    // Skip JS/TS regex literals so quotes inside `/.../` (e.g. `/'/`) don't open a fake string.
    if (ch === "/" && line[i + 1] !== "/" && line[i + 1] !== "*" && REGEX_START_BEFORE.test(line.slice(0, i))) {
      let j = i + 1;
      let inClass = false;
      let closed = false;
      while (j < line.length) {
        const rc = line[j];
        if (rc === "\\") {
          j += 2;
          continue;
        }
        if (rc === "[") inClass = true;
        else if (rc === "]" && inClass) inClass = false;
        else if (rc === "/" && !inClass) {
          closed = true;
          j++;
          break;
        }
        j++;
      }
      if (closed && j <= index) {
        i = j;
        continue;
      }
    }
    i++;
  }
  return quote !== null;
}

// Product source file extensions across all supported languages (used by suppression hygiene & diff).
export const PRODUCT_SOURCE_EXT = /\.(?:[cm]?[jt]sx?|py|go|rs|java|kts?|cs|php|rb|swift)$/i;

// Generated file paths and declaration files excluded from inline suppression counting and diff warnings.
const GENERATED_PATH =
  /(?:^|\/)(?:__generated__|generated)\/|\.(?:generated|gen|g|pb|pb2|auto|designer|min)\.[a-z0-9]+$|(?:_pb2|_pb2_grpc|\.pb)\.py$|\.pb\.go$|\.d\.[cm]?ts$/i;
const GENERATED_HEADER =
  /@generated\b|Code generated\b[^\n]*DO NOT EDIT|AUTO-?GENERATED[^\n]*DO NOT EDIT|This file (?:is|was) (?:auto-?)?generated|DO NOT EDIT\b[^\n]*\bgenerated/i;

export function isGeneratedPath(path: string): boolean {
  return GENERATED_PATH.test(path.replace(/\\/g, "/"));
}

export function hasGeneratedHeader(text: string): boolean {
  const head = text.split("\n", 15).join("\n").slice(0, 1536);
  return GENERATED_HEADER.test(head);
}

export interface InlineSuppressionHit {
  kind: string;
  text: string;
}

interface SuppressionRule {
  kind: string;
  ext: RegExp;
  re: RegExp;
  checkString?: boolean;
}

const SUPPRESSION_RULES: readonly SuppressionRule[] = [
  { kind: "eslint-disable", ext: /\.[cm]?[jt]sx?$/i, re: /(?:^|[^\w:\\/])(?:\/\/|\/\*)\s*eslint-disable(?:-next-line|-line)?\b/, checkString: true },
  { kind: "@ts-ignore", ext: /\.[cm]?[jt]sx?$/i, re: /(?:^|[^\w:\\/])(?:\/\/|\/\*)\s*@ts-ignore\b/, checkString: true },
  { kind: "@ts-nocheck", ext: /\.[cm]?[jt]sx?$/i, re: /(?:^|[^\w:\\/])(?:\/\/|\/\*)\s*@ts-nocheck\b/, checkString: true },
  { kind: "biome-ignore", ext: /\.[cm]?[jt]sx?$/i, re: /(?:^|[^\w:\\/])(?:\/\/|\/\*)\s*biome-ignore\b/, checkString: true },
  { kind: "# type: ignore", ext: /\.py$/i, re: /(?:^|\s)#\s*type:\s*ignore\b/, checkString: true },
  { kind: "# pyright: ignore", ext: /\.py$/i, re: /(?:^|\s)#\s*pyright:\s*ignore\b/i, checkString: true },
  { kind: "# mypy: ignore-errors", ext: /\.py$/i, re: /(?:^|\s)#\s*mypy:\s*ignore-errors\b/i, checkString: true },
  { kind: "# noqa", ext: /\.py$/i, re: /(?:^|\s)#\s*noqa\b/i, checkString: true },
  { kind: "#[allow]", ext: /\.rs$/i, re: /^\s*#!?\[allow\s*\(/ },
  { kind: "//nolint", ext: /\.go$/i, re: /(?:^|[^\w:\\/])\/\/\s*nolint\b/, checkString: true },
  { kind: "#pragma warning disable", ext: /\.cs$/i, re: /^\s*#pragma\s+warning\s+disable\b/i },
  { kind: "@SuppressWarnings", ext: /\.(?:java|kts?)$/i, re: /^\s*@SuppressWarnings\b/ },
  { kind: "@Suppress", ext: /\.kts?$/i, re: /^\s*@(?:file:)?Suppress\s*\(/ },
  { kind: "# rubocop:disable", ext: /\.rb$/i, re: /(?:^|\s)#\s*rubocop:disable\b/, checkString: true },
  { kind: "@phpstan-ignore", ext: /\.php$/i, re: /(?:^|[^\w:\\/])(?:\/\/|\/\*)\s*(?:@phpstan-ignore|phpcs:ignore)\b/, checkString: true },
];

// Detects inline lint/type suppression directives on one line of non-test product source code.
export function findInlineSuppressions(line: string, filePath: string): InlineSuppressionHit[] {
  const hits: InlineSuppressionHit[] = [];
  for (const rule of SUPPRESSION_RULES) {
    if (!rule.ext.test(filePath)) continue;
    const m = rule.re.exec(line);
    if (!m) continue;
    if (rule.checkString && insideString(line, m.index + m[0].length - 1)) continue;
    hits.push({ kind: rule.kind, text: line.trim().slice(0, 120) });
  }
  return hits;
}
