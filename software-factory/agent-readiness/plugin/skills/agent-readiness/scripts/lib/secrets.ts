import type { SecretClass } from "./types.ts";
import { rustTestLines } from "./languages/rust.ts";
import { ASSIGNMENT, ENV_ASSIGNMENT, ENV_PLACEHOLDER, EXAMPLE_KEYS, LOCAL_HOST, PATTERNS, PLACEHOLDER, TOKEN_PLACEHOLDER, URL_CREDENTIAL, URL_PLACEHOLDER, assignmentMatch, describesItself, envSecret, isSecretEnvAssignmentName, placeholderValue, shannonEntropy } from "./redact.ts";
import { sha256 } from "./util.ts";

// Findings become advice, so they are precision-biased: redact.ts hides anything that might be a
// secret, and this file decides which of those are worth a reader's action.
//
// provider_token: a value in a vendor's own token shape (AWS, GitHub, Stripe, ...).
// private_key: a PEM private key header.
// url_credential: a literal password in a URL for a host on a real domain.
// generic_assignment: a long value assigned to a name that sounds secret. Public client keys the app
// ships on purpose, test values and placeholders all look like this, so on its own it proves nothing.
export const SECRET_CLASSES: readonly SecretClass[] = ["provider_token", "private_key", "url_credential", "generic_assignment"];

export interface SecretHit {
  type: string;
  class: SecretClass;
  line: number;
  // A key vendors publish in their docs as an example, such as AWS's documented access key. It is
  // still redacted from output; whether it blocks is the static check's decision.
  example?: boolean;
  // For a generic assignment: the name the value is assigned to, and the value's length. The value
  // itself is never kept.
  name?: string;
  length?: number;
  // For a URL credential: the host is a private or reserved address.
  privateHost?: boolean;
}

// How many patterns the scan tries, for the safety condition's statement of what it covered.
export const SECRET_PATTERN_COUNT = PATTERNS.length + 3;

// A template slot standing in for a URL's user, password or host: `{user}`, `{0}`, `{{ password }}`,
// `%(password)s`, `%s`, `${PASS}`, `$(PASS)`, `$PASS`, `$$PASS`, `<password>`, `%PASS%`,
// `%env(PASS)%`, `__PASS__`. Unanchored `$VAR` matches only ALL_CAPS env vars so a real password
// like `my$ecretPass123` is still flagged; `%d` requires a non-hex follow so URL percent-encoding
// (`%d0`) is not confused with a format verb.
const TEMPLATE_SLOT = /\{[^{}]*\}|%\([\w.-]+\)[sdr]|%(?:\d+\$)?[+#-]?(?:[svqr]|d(?![0-9a-fA-F]))|\$\{[^}]*\}|\$\([^)]*\)|^\$\$?[A-Za-z_][\w.:-]*$|(?<![A-Za-z0-9])\$[A-Z][A-Z0-9_]{1,}(?![a-z])|<[^>]*>|%env\([^)]+\)%|%[A-Za-z_][\w.-]*%|^__[A-Za-z0-9_.-]+__$|__[A-Z][A-Z0-9_]{1,}__/;

// Square-bracket placeholder in URL user/password (`[password]`, `[YOUR_PASSWORD]`); checked only
// on userinfo so IPv6 bracketed hosts are unaffected.
const BRACKET_PLACEHOLDER = /^\[[^\]\s]+\]$|\[[A-Za-z_][\w .:-]*\]/;

// Encrypted ciphertext wrapper (Jasypt / Spring `ENC(...)`, `CIPHER(...)`) in a config URL.
const ENCRYPTED_VALUE = /^(?:ENC|CIPHER)\([^)]+\)$/;

// Schemes that never carry URL login credentials (or use `a:b@c` for digests/versions/paths/refs).
const NON_CREDENTIAL_SCHEME = /^(?:file|data|blob|about|javascript|mailto|tel|urn|oci|oci-archive|docker|docker-daemon|docker-archive|containers-storage|podman|pkg|nix|cargo|crate|npm|yarn|pnpm|jsr|workspace|patch|portal|link|virtual|chrome|chrome-extension|moz-extension|vscode|vscode-remote|vscode-vfs|cursor|view-source|unix|npipe|sqlite|sqlite3|memory|inmemory|op|vault|ssm|kms|secret|secrets|env|keychain|keyring|pass|ref\+[a-z0-9+.-]+|classpath|jar|war|jrt|bundle|resource|res|spiffe|did|ipfs|ipns|magnet|asset|app|tauri|electron)$/i;

// Regex metacharacters in a URL-matching regex literal (`r"https://([^:]+):([^\s@]+)@([a-z0-9.-]+)"`).
const REGEX_SYNTAX = /\\[sSwWdDbB.+*?^$()[\]{}|]|\[\^|\[[a-zA-Z0-9]-[a-zA-Z0-9]|\(\?[<!:=]|\(\.\*|\(\.\+/;

// An address no machine outside its own network reaches: RFC 1918, CGNAT, link-local, RFC 2544 and
// IPv6 unique-local / link-local.
const PRIVATE_HOST = /^(10\.\d+\.\d+\.\d+|192\.168\.\d+\.\d+|172\.(1[6-9]|2\d|3[01])\.\d+\.\d+|100\.(6[4-9]|[7-9]\d|1[01]\d|12[0-7])\.\d+\.\d+|169\.254\.\d+\.\d+|198\.1[89]\.\d+\.\d+|\[f(?:[cd][0-9a-f]|e[89ab])[0-9a-f:]*\])$/i;

const IPV4_HOST = /^(?:\d{1,3}\.){3}\d{1,3}$/;
const IPV6_HOST = /^\[[0-9a-f:]+\]$/i;
const DNS_HOST = /^[a-z0-9](?:[a-z0-9-]*[a-z0-9])?(?:\.[a-z0-9](?:[a-z0-9-]*[a-z0-9])?)*\.(?:[a-z]{2,}|xn--[a-z0-9-]+)$/i;

function isValidHost(host: string): boolean {
  if (IPV4_HOST.test(host)) return host.split(".").every((o) => Number(o) <= 255);
  return IPV6_HOST.test(host) || DNS_HOST.test(host);
}

function isPlaceholderPassword(password: string): boolean {
  return (
    TEMPLATE_SLOT.test(password) ||
    BRACKET_PLACEHOLDER.test(password) ||
    ENCRYPTED_VALUE.test(password) ||
    /^(.)\1+$/.test(password) ||
    /^[•*x._-]+$/i.test(password) ||
    /\*{4,}|•{4,}/.test(password) ||
    /^(?:12345678|01234567)/.test(password) ||
    URL_PLACEHOLDER.test(password) ||
    PLACEHOLDER.test(password) ||
    ENV_PLACEHOLDER.test(password) ||
    describesItself(password)
  );
}

// "real": a literal password for a host on a real domain. "private": the same for a private
// address, listed for review. null: a placeholder, a template, non-URL syntax or a local host.
function urlCredential(head: string, password: string, rest: string): "real" | "private" | null {
  const scheme = head.slice(0, head.indexOf("://"));
  if (NON_CREDENTIAL_SCHEME.test(scheme)) return null;
  const user = head.replace(/^[a-z][a-z0-9+.-]*:\/\//i, "").replace(/:$/, "");
  let authority = rest.slice(1).split(/[?#]/)[0].replace(/[.,;:)}>]+$/, "");
  if (!authority.startsWith("[")) authority = authority.replace(/\]+$/, "");
  const host = authority.replace(/:(?:\d+|\$\w+|\$\{[^}]*\}|\{[^{}]*\}|<[^>]*>|%[a-zA-Z0-9_]+%|%\w)$/, "");
  // Checking combined `${user}:${password}` catches template expressions whose own `:` was split
  // across user/password, such as `${DB_USER:-default_user}@host` or `%env(string:DB_USER)%@host`.
  if ([user, password, authority, `${user}:${password}`].some((s) => TEMPLATE_SLOT.test(s))) return null;
  if (BRACKET_PLACEHOLDER.test(user)) return null;
  if (REGEX_SYNTAX.test(user) || REGEX_SYNTAX.test(password)) return null;
  // Backslash escape sequences (`\n`, `\t`, `\"`) in JSON/YAML/config strings never belong in URL userinfo.
  if (/\\[nrtbfv"'\\]/.test(user) || /\\[nrtbfv"'\\]/.test(password)) return null;
  // A port followed by a delimiter (`https://localhost:3000,admin@acme.io`) bridges two tokens.
  if (/^\d{1,5}[,;)\]}&=\\]/.test(password)) return null;
  if ((/^(?:localhost|0\.0\.0\.0)$/i.test(user) || IPV4_HOST.test(user)) && /^\d{1,5}(?:[^a-zA-Z0-9]|$)/.test(password)) return null;
  if (password.length < 8 || password === user || isPlaceholderPassword(password)) return null;
  if (password.includes("%")) {
    try {
      const decoded = decodeURIComponent(password);
      if (decoded !== password && (decoded.length < 8 || decoded === user || isPlaceholderPassword(decoded))) return null;
    } catch {
      // Malformed percent sequences (e.g. `%d0`) are kept as literal password characters.
    }
  }
  if (LOCAL_HOST.test(host) || !isValidHost(host)) return null;
  return PRIVATE_HOST.test(host) ? "private" : "real";
}

// A short chunk (2-8 chars with >= 2 distinct chars) tiled across a token body, e.g. `123412341234`.
function isRepeatedChunk(s: string): boolean {
  if (/^([a-zA-Z])\1+$/.test(s)) return false;
  for (let k = 2; k <= 8; k++) {
    if (s.length < k * 3) continue;
    const unit = s.slice(0, k);
    if (unit.repeat(Math.ceil(s.length / k)).startsWith(s)) return true;
  }
  return false;
}

// Vendor-shaped tokens that are clearly documentation/placeholder values rather than live secrets.
function isExampleToken(type: string, value: string): boolean {
  if (EXAMPLE_KEYS.has(value)) return true;
  if (type === "Private key") return false;
  if (type === "AWS access key") {
    const body = value.slice(4);
    return (
      /EXAMPLE|PLACEHOLDER|SAMPLE|DUMMY|CHANGEME|REDACTED|YOURKEY|YOURACCESS|YOURAWS|MYACCESS|YOURACCT|LOCALDEV|DEFAULT|TESTKEY|TESTACCESS|DEMOKEY|MOCKKEY|STUBKEY|LOCALKEY|INVALID|NOTREAL|NOTVALID|REPLACE|XXXX|00000000/.test(body) ||
      /^TEST[0-9A-Z]{12}$/.test(body) ||
      /^([0-9A-Z])\1{15}$/.test(body) ||
      /^(?:([0-9A-Z])\1{3}){4}$/.test(body) ||
      /^(?:12345678|01234567)/.test(body) ||
      isRepeatedChunk(body)
    );
  }
  if (type === "Slack token") {
    const segs = value.split("-").slice(1);
    const tail = segs.pop() ?? "";
    if (segs.length > 0 && segs.every((s) => /^0+$/.test(s))) return true;
    return /^[0xX]+$/.test(tail) || /^(\d)\1+$/.test(tail) || /abcdefghij|ABCDEFGHIJ/.test(tail) || isRepeatedChunk(tail) || TOKEN_PLACEHOLDER.test(tail);
  }
  const body = value.replace(/^(?:gh[pousr]_|github_pat_|[sr]k_live_|crsr_|npm_|sk-(?:(?:proj|svcacct|admin|None|ant-api\d\d)-)?)/, "");
  return /^(?:[0xX_]+|(\d)\1+)$/.test(body) || /abcdefghij|ABCDEFGHIJ/.test(body) || isRepeatedChunk(body) || TOKEN_PLACEHOLDER.test(body);
}

// Generic-assignment values that are clearly documented examples or trivial placeholder patterns
// rather than live secret material (listed as secret-example instead of holding Level 2).
function isExampleGenericValue(value: string): boolean {
  if (EXAMPLE_KEYS.has(value)) return true;
  if (/^(.)\1+$/.test(value)) return true;
  if (/^(?:0123456789|1234567890|abcdefghij|ABCDEFGHIJ)/.test(value)) return true;
  if (TOKEN_PLACEHOLDER.test(value)) return true;
  const mixed = /[A-Z]/.test(value) && /[a-z]/.test(value) && /\d/.test(value);
  if (!mixed && isRepeatedChunk(value)) return true;
  return false;
}

export function scanText(text: string): SecretHit[] {
  const hits: SecretHit[] = [];
  const lines = text.split("\n");
  lines.forEach((line, i) => {
    let specific = false;
    for (const p of PATTERNS) {
      p.re.lastIndex = 0;
      const m = (line.match(p.re) ?? []).filter((v) => !p.keyShaped || p.keyShaped(v));
      if (m.length) {
        hits.push({ type: p.type, class: p.type === "Private key" ? "private_key" : "provider_token", line: i + 1, ...(m.every((v) => isExampleToken(p.type, v)) ? { example: true } : {}) });
        specific = true;
      }
    }
    if (specific) return;
    const generic = (name: string, value: string, example: boolean) => hits.push({ type: "Secret assignment", class: "generic_assignment", line: i + 1, name, length: value.length, ...(example ? { example: true } : {}) });
    ASSIGNMENT.lastIndex = 0;
    let m: RegExpExecArray | null;
    while ((m = ASSIGNMENT.exec(line))) {
      const hit = assignmentMatch(m);
      if (!hit) continue;
      if (EXAMPLE_KEYS.has(hit.value)) generic(hit.key, hit.value, true);
      else if (!placeholderValue(hit.key, hit.value)) generic(hit.key, hit.value, isExampleGenericValue(hit.value));
    }
    if (hits.some((h) => h.line === i + 1)) return;
    ENV_ASSIGNMENT.lastIndex = 0;
    const env = ENV_ASSIGNMENT.exec(line);
    const value = env ? (env[4] ?? env[6]) : "";
    if (env && EXAMPLE_KEYS.has(value)) generic(env[2], value, true);
    else if (env && isSecretEnvAssignmentName(env[2]) && envSecret(env[2], value)) generic(env[2], value, isExampleGenericValue(value));
    URL_CREDENTIAL.lastIndex = 0;
    while ((m = URL_CREDENTIAL.exec(line))) {
      const found = urlCredential(m[1], m[2], m[3]);
      if (found) {
        hits.push({ type: "Connection string with a password", class: "url_credential", line: i + 1, ...(found === "private" ? { privateHost: true } : {}) });
        break;
      }
    }
  });
  return hits;
}

// Salted SHA-256 digest binding a secret waiver to a specific secret value without ever persisting
// the secret literal in audit records or waiver files.
export const SECRET_WAIVER_DIGEST_PREFIX = "sha256:";

export function secretValueDigest(value: string, salt: string): string {
  return `${SECRET_WAIVER_DIGEST_PREFIX}${sha256(`agent-readiness/secret-waiver@1\0${salt}\0${value}`)}`;
}

// Extracts the matched secret literal(s) at 1-based `line` in memory strictly for salted digest
// verification in waivers.ts. Callers must never persist or log the returned strings.
export function secretValuesAt(text: string, line: number, name?: string): string[] {
  const lines = text.split("\n");
  const idx = line - 1;
  if (idx < 0 || idx >= lines.length) return [];
  const raw = lines[idx];
  const values: string[] = [];
  for (const p of PATTERNS) {
    p.re.lastIndex = 0;
    const matches = (raw.match(p.re) ?? []).filter((v) => !p.keyShaped || p.keyShaped(v));
    if (!matches.length) continue;
    if (p.type === "Private key") {
      // Collect full PEM block through its END line (up to 32 lines) so any key change invalidates the digest.
      const block: string[] = [raw];
      if (!/-----END/.test(raw)) {
        for (let j = idx + 1; j < Math.min(lines.length, idx + 32); j++) {
          block.push(lines[j]);
          if (/-----END/.test(lines[j])) break;
        }
      }
      values.push(block.join("\n").trim());
    } else {
      values.push(...matches);
    }
  }
  ASSIGNMENT.lastIndex = 0;
  let m: RegExpExecArray | null;
  while ((m = ASSIGNMENT.exec(raw))) {
    const hit = assignmentMatch(m);
    if (hit && (!name || hit.key === name)) values.push(hit.value);
  }
  ENV_ASSIGNMENT.lastIndex = 0;
  const env = ENV_ASSIGNMENT.exec(raw);
  const envVal = env ? (env[4] ?? env[6]) : "";
  if (env && envVal && (!name || env[2] === name)) values.push(envVal);
  URL_CREDENTIAL.lastIndex = 0;
  while ((m = URL_CREDENTIAL.exec(raw))) {
    if (urlCredential(m[1], m[2], m[3])) values.push(m[2]);
  }
  return [...new Set(values)];
}

// Values vendors publish in their docs as examples; they appear in many repos and grant nothing.
// Built from parts so this file never holds a value the secret scan matches.
const DOCUMENTED_EXAMPLES = new RegExp(["AKIA" + "IOSFODNN7EXAMPLE", "wJalrXUtnFEMI/K7MDENG/bPxRfiCY" + "EXAMPLEKEY"].join("|"));

const PEM_BEGIN_RE = /-----BEGIN (?:RSA |EC |OPENSSH |DSA |ENCRYPTED )?PRIVATE KEY-----/;
const PEM_META_HEADER = /^(?:Proc-Type|DEK-Info|Comment|Version):\s*\S/i;
// Truncated or placeholder lines inside an example PEM block (`...`, `…`, `<...>`, `[...]`, `{{...}}`, `${...}`, `REDACTED`).
const PEM_PLACEHOLDER_LINE = /\.{3}|…|<[^>]+>|\[[^\]]+\]|\{\{[^}]*\}\}|\$\{[^}]*\}|placeholder|example|redacted|truncated|your[_ -]?key/i;

// Strip comment prefixes, quotes, string-concatenation operators and escaped newlines wrapping one
// PEM payload line (e.g. `"MIIE...\n" +`, `# MIIE...`, `b"MIIE...",`).
function unwrapPemLine(raw: string): string {
  let s = raw.trim();
  s = s.replace(/^(?:\/\/+|#+|\*+)\s*/, "");
  s = s.replace(/^(?:[br]|br|rb|cr|c)?(?:#*")|^['"`]/, "");
  s = s.replace(/(?:\\r|\\n|\s)*["'`]#*(?:[\s,;+\\.}\])]*)$/, "");
  s = s.replace(/(?:\\r|\\n|\\)+$/, "");
  return s.trim();
}

function looksLikePemBase64(chunk: string): boolean {
  if (!/^[A-Za-z0-9+/]{40,}={0,2}$/.test(chunk)) return false;
  if (!(/[A-Z]/.test(chunk) && /[a-z]/.test(chunk) && /\d/.test(chunk))) return false;
  if (/(.)\1{7,}/.test(chunk) || TOKEN_PLACEHOLDER.test(chunk)) return false;
  const slashes = (chunk.match(/\//g) ?? []).length;
  if (slashes / chunk.length > 0.1) return false;
  return shannonEntropy(chunk) >= 3.5;
}

// A PEM header counts as a key only when a real base64 body immediately follows it (inline via `\n`
// or space before its END line, or on the immediately following lines after optional RFC 1421
// headers), stopping at its END line or any non-PEM source code line, and with no truncation or
// placeholder marker inside the block.
function pemHasKey(lines: string[], index: number): boolean {
  const line = lines[index] ?? "";
  const match = PEM_BEGIN_RE.exec(line);
  if (!match) return false;
  const afterRaw = line.slice(match.index + match[0].length);
  const sameLine = afterRaw.split(/-----END/)[0];
  const hasEndOnLine = /-----END/.test(afterRaw);

  const inlineParts = sameLine.split(/(?:\\+r)?\\+n/).map((p) => p.trim()).filter(Boolean);
  let inlineFound = false;
  for (const part of inlineParts) {
    const clean = unwrapPemLine(part);
    if (!clean || PEM_META_HEADER.test(clean)) continue;
    if (PEM_PLACEHOLDER_LINE.test(clean)) return false;
    const tokens = clean.split(/\s+/);
    if (tokens.length === 1 && looksLikePemBase64(tokens[0])) inlineFound = true;
    else if (hasEndOnLine && tokens.every((t) => /^[A-Za-z0-9+/=]+$/.test(t)) && tokens.some((t) => looksLikePemBase64(t))) inlineFound = true;
  }
  if (inlineFound) return true;
  if (hasEndOnLine) return false;

  const restTrimmed = sameLine.replace(/(?:\\r|\\n)+/g, "").trim();
  if (restTrimmed && !/^["'`#]*\s*[,+\\.]?$/.test(restTrimmed)) return false;

  let b64Combined = "";
  let foundLine = false;
  for (let j = index + 1; j < Math.min(lines.length, index + 16); j++) {
    const raw = lines[j];
    if (/-----END/.test(raw)) {
      const beforeEnd = unwrapPemLine(raw.split(/-----END/)[0]);
      if (beforeEnd && PEM_PLACEHOLDER_LINE.test(beforeEnd)) return false;
      if (beforeEnd && /^[A-Za-z0-9+/=]+$/.test(beforeEnd)) b64Combined += beforeEnd;
      break;
    }
    const clean = unwrapPemLine(raw);
    if (!clean || PEM_META_HEADER.test(clean)) continue;
    if (PEM_PLACEHOLDER_LINE.test(clean)) return false;
    if (/^[A-Za-z0-9+/]+={0,2}$/.test(clean)) {
      if (looksLikePemBase64(clean)) foundLine = true;
      b64Combined += clean;
      continue;
    }
    break;
  }
  return foundLine || (b64Combined.length >= 40 && looksLikePemBase64(b64Combined));
}

export function hasLiteralPrivateKey(text: string): boolean {
  const lines = text.split("\n");
  for (let i = 0; i < lines.length; i++) {
    if (PEM_BEGIN_RE.test(lines[i]) && pemHasKey(lines, i)) return true;
  }
  return false;
}

export interface SecretFinding {
  class: SecretClass;
  type: string;
  file: string;
  line: number;
  // What the report may show of the value: the name it is assigned to and its length, or nothing.
  masked: string;
  // Every file the scan reads comes from a clean git checkout of the audited commit, so it is tracked.
  tracked: true;
  // Null when shipped; otherwise the kind of file that isn't (test, generated, docs or example).
  notShipped: string | null;
  blocking: boolean;
  // Holds Level 2 until fixed or waived; never set together with blocking.
  review?: boolean;
  // For a generic assignment: the name the value is assigned to.
  name?: string;
  rule: "secret" | "secret-not-shipped" | "secret-example" | "secret-no-key" | "secret-generic" | "secret-private-host";
  detail: string;
}

// The review hold is for the app's own code. CI workflows and scripts, a docs site's config, seed
// data and generated files ship with the repo but not with the app, so a generic value there is
// listed only. A provider-shaped token in them still blocks: this narrows the hold, not notShipped.
const NOT_APP_CODE = /(^|\/)(\.github|\.gitlab|\.circleci|\.buildkite|ci)\/|(^|\/)(seeds?|seeders?)\/|(^|\/)(docs?(?:[-._]v?\d+)?|codelabs?|examples?|vendor|locales?|i18n|l10n|messages|lang|translations?(?:-[a-z]{2,5})?)\/|(^|\/)mkdocs\.ya?ml$|[._-]generated\.[a-z]+$|(^|\/)(__)?generated(__)?\/|(^|\/)[^/]*schema[^/]*\.json$/i;

const LOCALE_CATALOG_FILE = /(^|\/)(?:messages|locales?|i18n|l10n|lang|translations?(?:-[a-z]{2,5})?)\/[^/]+\.(?:json|ya?ml|po|pot|arb|xlf|xliff|ftl|properties)$/i;

export function appCode(file: string): boolean {
  return !NOT_APP_CODE.test(file) && !/(^|\/)\.gitlab-ci\.ya?ml$/i.test(file);
}

// Structured config fields that hold schema examples or regex patterns rather than live secrets.
const CONFIG_FILE_EXT = /\.(?:ya?ml|json|toml|ini|cfg|conf|xml|properties)$/i;
const SOURCE_FILE_EXT = /\.(?:[cm]?[jt]sx?|py|go|rs|rb|java|kt|cs|php|swift|dart|scala|exs?|c|cc|cpp|h|hpp|sh|bash|zsh)$/i;
const EXAMPLE_FIELD = /^\s*(?:-\s*)?["']?examples?["']?\s*[:=]\s*/i;
const REGEX_FIELD = /^\s*(?:-\s*)?["']?(?:regex|regexp|pattern|patterns|allowlist_regex|match_regex)["']?\s*[:=]\s*/i;

// 0-based lines in source files that sit inside fenced markdown doc-comment examples (`/// ``` `,
// `/** ... ``` ... */`, `# ``` `) or Python `>>>` doctests. Regular single-line comments without
// code fences are NOT included, so a commented real secret still blocks.
function inlineDocExampleLines(file: string, lines: string[]): Set<number> | null {
  if (!SOURCE_FILE_EXT.test(file)) return null;
  const out = new Set<number>();
  let fencePrefix: string | null = null;
  const isPython = file.endsWith(".py");
  let inDoctest = false;
  for (let i = 0; i < lines.length; i++) {
    const raw = lines[i];
    if (isPython) {
      if (/^\s*>>>\s/.test(raw)) {
        inDoctest = true;
        out.add(i);
        continue;
      }
      if (inDoctest && /^\s*\.\.\.\s/.test(raw)) {
        out.add(i);
        continue;
      }
      inDoctest = false;
    }
    const m = raw.match(/^\s*(\/\/\/|\/\/!|\/\/|\*|#)(.*)$/);
    if (!m) {
      fencePrefix = null;
      continue;
    }
    const body = m[2].trim();
    if (!fencePrefix) {
      if (/^`{3,}/.test(body)) {
        fencePrefix = m[1];
        out.add(i);
      }
    } else if (m[1] === fencePrefix) {
      out.add(i);
      if (/^`{3,}\s*$/.test(body)) fencePrefix = null;
    } else {
      fencePrefix = null;
    }
  }
  return out.size ? out : null;
}

// `blockingClasses`: the classes that block when found in shipped code. Rubrics before 2026-12-beta
// name none, and every class blocks. `reviewClasses`: of the rest, the classes held for review in
// the app's shipped code; test, example, documentation, no-key and non-app findings stay listed only.
// A synthetic GCP service-account JSON test fixture whose `client_email` is obviously fake or whose
// `token_uri` points to a local mock OAuth endpoint (never a real Google credential).
function isSyntheticServiceAccountJson(file: string, text: string): boolean {
  if (!/\.json$/i.test(file) || !/"type"\s*:\s*"service_account"/i.test(text)) return false;
  const email = text.match(/"client_email"\s*:\s*"([^"]+)"/i)?.[1] ?? "";
  const tokenUri = text.match(/"token_uri"\s*:\s*"([^"]+)"/i)?.[1] ?? "";
  const fakeEmail = /^(?:test|example|dummy|fake|sample|mock)@/i.test(email) || /@(?:email\.com|example\.(?:com|org|net)|test\.\w+|localhost)$/i.test(email);
  const localTokenUri = /^http:\/\/(?:localhost|127\.0\.0\.1|0\.0\.0\.0|oauth|mock-?oauth|fake-?oauth)(?::\d+)?(?:\/|$)/i.test(tokenUri);
  return fakeEmail || localTokenUri;
}

export function secretFindings(file: string, text: string, notShipped: string | null, blockingClasses?: readonly SecretClass[], reviewClasses?: readonly SecretClass[]): SecretFinding[] {
  const isLocaleCatalog = !notShipped && LOCALE_CATALOG_FILE.test(file);
  const lines = text.split("\n");
  const inlineTests = !notShipped && file.endsWith(".rs") ? rustTestLines(text) : null;
  const inlineDocExamples = !notShipped ? inlineDocExampleLines(file, lines) : null;
  const isConfigFile = CONFIG_FILE_EXT.test(file);
  const syntheticSaJson = !notShipped && isSyntheticServiceAccountJson(file, text);
  return scanText(text).map((hit) => {
    const line = lines[hit.line - 1] ?? "";
    // Locale catalogs only suppress generic_assignment labels (e.g. "Password", pseudo-localized UI
    // strings); provider-shaped tokens, private keys, and URL credentials still block.
    const where =
      notShipped ??
      (inlineTests?.has(hit.line - 1) ? "test" : inlineDocExamples?.has(hit.line - 1) ? "docs or example" : null) ??
      (isLocaleCatalog && hit.class === "generic_assignment" ? "locale catalog" : null);
    const masked = hit.name ? `${hit.name} = "…" (${hit.length} characters)` : "";
    const base = { class: hit.class, type: hit.type, file, line: hit.line, masked, tracked: true as const, notShipped: where, ...(hit.name ? { name: hit.name } : {}) };
    if (where) return { ...base, blocking: false, rule: "secret-not-shipped" as const, detail: `${hit.type} in a ${where} file, listed for review` };
    if (syntheticSaJson) return { ...base, blocking: false, rule: "secret-example" as const, detail: `${hit.type}: a synthetic test-fixture service account, listed for review` };
    if (hit.example || DOCUMENTED_EXAMPLES.test(line) || (isConfigFile && (EXAMPLE_FIELD.test(line) || (hit.class !== "private_key" && REGEX_FIELD.test(line))))) return { ...base, blocking: false, rule: "secret-example" as const, detail: `${hit.type}: a documented example value, listed for review` };
    if (hit.privateHost) return { ...base, blocking: false, rule: "secret-private-host" as const, detail: `${hit.type} for a private address, listed for review` };
    if (hit.class === "private_key" && !pemHasKey(lines, hit.line - 1)) return { ...base, blocking: false, rule: "secret-no-key" as const, detail: "a private key header with no key after it, listed for review" };
    if (blockingClasses && !blockingClasses.includes(hit.class)) {
      if (reviewClasses?.includes(hit.class) && appCode(file)) return { ...base, blocking: false, review: true, rule: "secret-generic" as const, detail: `${masked}: a value assigned to a name that sounds secret, with no provider's token shape, in shipped code; it needs review: fix or waive it` };
      return { ...base, blocking: false, rule: "secret-generic" as const, detail: `${masked}: a value assigned to a name that sounds secret, with no provider's token shape, listed for review` };
    }
    return { ...base, blocking: true, rule: "secret" as const, detail: hit.type };
  });
}

// What a reader is told to do about blocking findings, by where they are. Rotation is advice for
// blocking classes only. Only a dotenv file, which holds nothing but values, is told to leave
// version control; any other tracked file, source or config the app reads, keeps its place and
// loses the value.
const DOTENV = /(^|\/)\.env(\.[\w.-]+)?$|\.env$/i;

export function removalAdvice(files: string[]): string {
  const dotenv = files.filter((f) => DOTENV.test(f));
  const code = files.filter((f) => !DOTENV.test(f));
  const parts: string[] = [];
  if (code.length) parts.push(`In ${code.join(", ")}, read the value from an environment variable or the secret store at run time and delete the literal; the file stays in the repository.`);
  if (dotenv.length) parts.push(`Stop tracking ${dotenv.join(", ")} with \`git rm --cached\`, commit an example with placeholder values in its place, and load the real values from the secret store.`);
  return parts.join(" ");
}
