import { SECRET_ASSIGNMENT_NAME } from "./patterns.ts";

// Redaction is recall-biased: hiding something that wasn't a secret costs nothing. The findings that
// become advice are precision-biased and live in secrets.ts, which reuses these patterns.
export const PATTERNS: { type: string; re: RegExp; keyShaped?: (match: string) => boolean }[] = [
  { type: "AWS access key", re: /(?<![\w-])AKIA[0-9A-Z]{16}(?![\w-])/g },
  { type: "GitHub token", re: /(?<![\w-])gh[pousr]_[A-Za-z0-9]{36,}(?![\w-])/g },
  { type: "GitHub fine-grained token", re: /(?<![\w-])github_pat_[A-Za-z0-9_]{60,}(?![\w-])/g },
  { type: "Slack token", re: /(?<![\w-])xox[abprs]-(?:\d{1,15}-)+[A-Za-z0-9]{16,}(?![\w-])/g, keyShaped: slackKeyShaped },
  { type: "Stripe live key", re: /(?<![\w-])[sr]k_live_[A-Za-z0-9]{24,}(?![\w-])/g },
  // The whole key, through its END line; with no END line in sight, as in a cut-off tail, every
  // base64 line after the header.
  { type: "Private key", re: /-----BEGIN (?:RSA |EC |OPENSSH |DSA |ENCRYPTED )?PRIVATE KEY-----(?:[\s\S]*?-----END (?:RSA |EC |OPENSSH |DSA |ENCRYPTED )?PRIVATE KEY-----|(?:\s|\\n|[A-Za-z0-9+/=:,-])*)/g },
  { type: "Cursor API key", re: /(?<![\w-])crsr_[A-Za-z0-9]{20,}(?![\w-])/g },
  // Not inside a hyphenated name (`k3-am68-sk-base-board-csi2-dual-imx219-dtbs`) or a path/base64
  // run. Prefixed keys allow base64url characters; bare legacy `sk-` keys are strictly 48 alnum chars.
  { type: "OpenAI API key", re: /(?<![\w./+-])sk-(?:(?:proj|svcacct|admin|None|ant-api\d\d)-[A-Za-z0-9_-]{32,}|[A-Za-z0-9]{48})(?![\w-])/g, keyShaped: randomLooking },
  { type: "npm token", re: /(?<![\w-])npm_[A-Za-z0-9]{36}(?![\w-])/g },
];

export const TOKEN_PLACEHOLDER = /example|placeholder|dummy|sample|change[_-]?me|change[_-]?this|replace[_-]?(?:me|with)|redacted|your[_-]?(?:[a-z0-9_-]{0,20}[_-]?)?(?:key|token|secret|api|pat|pass)|goes[_-]?here|(?:key|token|secret)[_-]?here|insert[_-]?(?:your|here|key|token|secret)|not[_-]?a[_-]?(?:real[_-]?)?(?:key|token|secret)|test[_-]?(?:key|token|secret|only|value)|local[_-]?dev|xxxx|00000000|1234567890|0123456789/i;

export function shannonEntropy(s: string): number {
  if (!s.length) return 0;
  const counts = new Map<string, number>();
  for (const ch of s) counts.set(ch, (counts.get(ch) ?? 0) + 1);
  let h = 0;
  for (const c of counts.values()) {
    const p = c / s.length;
    h -= p * Math.log2(p);
  }
  return h;
}

// Generated keys mix upper case, lower case and digits with high entropy; hyphenated words,
// repeated runs and obvious placeholders don't.
function randomLooking(match: string): boolean {
  const body = match.replace(/^sk-(?:(?:proj|svcacct|admin|None|ant-api\d\d)-)?/, "");
  if (!(/[A-Z]/.test(body) && /[a-z]/.test(body) && /\d/.test(body))) return false;
  if (/(.)\1{7,}/.test(body) || TOKEN_PLACEHOLDER.test(body)) return false;
  const parts = body.split(/[-_]/).filter(Boolean);
  if (parts.length >= 4 && parts.filter((p) => /^[a-z]+$/.test(p)).length >= 3) return false;
  return shannonEntropy(body) >= 3.5;
}

// Slack tokens end in a random secret segment (base62 or hex), not repeated chars or words.
function slackKeyShaped(match: string): boolean {
  const tail = match.slice(match.lastIndexOf("-") + 1);
  const classes = Number(/[A-Z]/.test(tail)) + Number(/[a-z]/.test(tail)) + Number(/\d/.test(tail));
  if (classes < 2) return false;
  if (/(.)\1{7,}/.test(tail) || TOKEN_PLACEHOLDER.test(tail)) return false;
  return shannonEntropy(tail) >= 2.5;
}

// Keys published in vendor documentation as examples. They match a real key's shape and grant nothing.
// Assembled, so this file doesn't itself read as holding a key when a repo commits the skill.
export const EXAMPLE_KEYS = new Set([
  ["AKIA", "IOSFODNN7EXAMPLE"].join(""),
  ["AKIA", "I44QH8DHBEXAMPLE"].join(""),
  "wJalrXUtnFEMI/K7MDENG/bPxRfiCYEXAMPLEKEY",
  "je7MtGbClwBF/2Zp9Utk/h3yCo8nvbEXAMPLEKEY",
]);

// Match key = "val", key: "val", or "key": "val" with matching value quotes, without letting a
// closing quote on a UI label (e.g. minified JS `"Password:"),h?E.a.createElement("`) span into code.
export const ASSIGNMENT = /(?<![A-Za-z0-9_])(?:(["'])(api[_-]?key|secret|token|password|passwd)\1|(?<!["'])(api[_-]?key|secret|token|password|passwd)\b)\s*[:=]\s*(["'])([^"'\s]{12,})\4/gi;
// Minified JS/TS code sitting between a closing label quote and the next string literal
// (e.g. `"Enter Password:"),h?E.a.createElement("input"` -> `),h?E.a.createElement(`).
const CLOSING_QUOTE_CODE = /^[)\]}][,;:)?.+\-*/&|!]|^[),;].*\(/;

export function assignmentMatch(m: RegExpExecArray): { key: string; value: string } | null {
  const key = m[2] ?? m[3];
  const value = m[5];
  if (!key || !value || CLOSING_QUOTE_CODE.test(value)) return null;
  return { key, value };
}
// A .env line, shell export or Compose environment entry: `API_KEY=abc...`, `export DB_PASSWORD=...`,
// `JWT_SECRET="..."`, `- SECRET_KEY=...`, `JWT_SECRET: "..."`. None puts spaces around `=`; code and
// Terraform (`X_API_KEY = local.arn`) do. A leading `#` covers a commented line and the TAP output of
// `node --test`, which prints a test's stdout that way. Groups: head, name, quote, value.
const ENV_VALUE = String.raw`(?:(["'])([^"'\s]{12,})\3|()([^\s"'#$\x60{][^\s"'#]{11,}))`;
export const ENV_ASSIGNMENT = new RegExp(String.raw`^([^\S\n]*(?:#[^\S\n]*)?(?:-[^\S\n]+)?(?:export[^\S\n]+)?([A-Z][A-Z0-9_]*)(?:=|:[^\S\n]+(?=["'])))` + ENV_VALUE, "gm");
// Output is redacted wherever the assignment starts a word, as in `env API_KEY=... node app.js` or
// `app_1  | API_KEY=...`, not only at the start of a line.
const ENV_IN_OUTPUT = new RegExp(String.raw`((?:^|(?<=[\s#|>]))(?:export\s+)?([A-Z][A-Z0-9_]*)(?:=|:[^\S\n]+(?=["'])))` + ENV_VALUE, "gm");
// Names that point at a secret rather than hold one: CURSOR_API_KEY_SECRET_NAME, DB_PASSWORD_FILE.
const REFERENCE_NAME = /_(NAME|ARN|ID|PATH|FILE|URL|URI|REF|VERSION|REGION)$/;
// Lexer, syntax-highlighter and parser token constants (e.g. cleo's TOKEN_STRING: "fg=yellow;options=bold")
// that name language or UI token kinds rather than authentication secrets.
const NON_SECRET_TOKEN_NAME = /^TOKEN_(?:STRING|NUMBER|COMMENT|KEYWORD|BUILTIN|DEFAULT|OP|OPERATOR|IDENTIFIER|LITERAL|PUNCTUATION|WHITESPACE|NEWLINE|EOF|STYLE|COLOR|REGEX|SYMBOL|TAG|TEXT|ERROR|TYPE|KIND|DELIMITER|CLASS|FORMAT|LABEL|NODE|SPAN)$/i;
// Pure-word semicolon-separated style/format descriptors (e.g. "fg=yellow;options=bold",
// "fg=default;options=dark,italic"), which hold formatting attributes rather than secret material.
const STYLE_DESCRIPTOR = /^[a-z]+=[a-z]+(?:,[a-z]+)*(?:;[a-z]+=[a-z]+(?:,[a-z]+)*)+$/;
// Placeholder text in examples and docs: replace-with-your-key, YOURSECRETKEYGOESHERE.
export const ENV_PLACEHOLDER = /replace|your|goes_?here|here$|todo|sample|redacted|<|\.\.\./i;
// What redact() writes in place of a secret. Scanning redacted text must not find it again.
const REDACTED = /\[redacted:[^\]]*\]/;

// A value that describes itself instead of being random: lower-case words that say what it is
// (`astronomy_password`, `something-with-a-#-hash`, Symfony's `not-a-secret--read-the-doc!`, ruby-jwt's
// `secretkeyforsigning`), or the last words of its own name.
function namesItself(name: string, value: string): boolean {
  return describesItself(value) || name.toLowerCase().replace(/-/g, "_").endsWith(value.toLowerCase().replace(/[!?.]+$/, "").replace(/-/g, "_"));
}

const SELF_DESC_WORD = /^(?:password|passwd|pass|pwd|passphrase|secret|token|key|apikey|hash|auth|credential|credentials)$/;
const SHORT_DESC_WORD = /^(?:a|db|id|in|is|me|my|no|of|ok|on|or|pw|to)$/;

// `proxy_password`, `DB_PASSWORD`, `db-pass`, `MyPassword`, `DatabasePassword`,
// `secretkeyforsigning`: pure-word values (no digits) that say what they stand for rather than
// holding random secret material.
export function describesItself(value: string): boolean {
  const trimmed = value.replace(/[!?.]+$/, "");
  const v = trimmed.toLowerCase();
  const isLower = trimmed === v;
  const isUpper = trimmed === trimmed.toUpperCase();
  if (/^[a-z]+(?:[-_.#]+[a-z]+)+$/.test(v) && (isLower || isUpper) && /(^|[-_.#])(password|passwd|pass|pwd|passphrase|secret|token|key|apikey|hash|auth|credential)([-_.#]|$)/.test(v)) return true;
  if (/^[a-z]+$/.test(trimmed) && /password|passwd|passphrase|secret|token|apikey/.test(trimmed)) return true;
  if (/^[A-Z]+$/.test(trimmed) && /PASSWORD|PASSWD|PASSPHRASE|SECRET|TOKEN|APIKEY/.test(trimmed)) return true;
  if (!/^[A-Za-z]+(?:[-_.#]+[A-Za-z]+)*$/.test(trimmed)) return false;
  const words = trimmed
    .split(/[-_.#]+/)
    .flatMap((part) => part.split(/(?<=[a-z])(?=[A-Z])|(?<=[A-Z])(?=[A-Z][a-z])/))
    .filter(Boolean);
  if (words.length < 2) return SELF_DESC_WORD.test(v);
  if (!words.every((w) => (/^[a-z]+$|^[A-Z][a-z]+$|^[A-Z]+$/.test(w)) && (w.length >= 3 || SHORT_DESC_WORD.test(w.toLowerCase())))) return false;
  return words.some((w) => SELF_DESC_WORD.test(w.toLowerCase()));
}

// A value a template or the shell fills in when it runs, so not a literal at all: a Go, Jinja or
// Handlebars expression (`{{.Env.MACOS_SIGN_PASSWORD}}`), a closed command substitution, or a path
// built from an environment variable (`$KEY_DIR/private-key.pem`). Anchored to the whole value so a
// literal secret that merely contains `{{...}}` or starts with `$p:` is still flagged and redacted.
export const RUNTIME_VALUE = /^(?:\s*\{\{\s*[^}\s][^}]*\}\}\s*|\$\([^()\n]+\)|\$(?:\{[A-Za-z_]\w*\}|[A-Z_][A-Z0-9_]+)(?:\/[\w./${}-]+)?)$/;

// URL route paths (e.g. '/login/forgot_password/', '/auth/reset-password/:token', '/api/v1/auth')
// are application routes, not credentials. Require pure lowercase word/version/param segments so
// mixed-case or random alphanumeric secrets starting with `/` are never exempted.
const ROUTE_PATH = /^\/(?:[a-z][a-z_-]*|v\d+|:[a-z][a-z0-9_]*)(?:\/(?:[a-z][a-z_-]*|v\d+|:[a-z][a-z0-9_]*))+\/?$/;

// JSON Schema / API schema type descriptors (e.g. "non-empty-string", "nullable-string") that name
// a field's value type rather than holding a literal credential.
const SCHEMA_TYPE_DESCRIPTOR = /^(?:(?:non[-_]?empty|nullable|optional|trimmed|lowercase|uppercase|hex|base64|uuid|ascii|utf8|secret)[-_])?(?:string|boolean|integer|number|object|array)$/i;

// UI theme / CSS transition token identifiers assigned to `token` (e.g. `token: "userMessageText"`,
// `token = "movement-drawer"`) and non-ASCII localized UI labels (e.g. `apiKey: "API-Schlüssel"`).
function isUiTokenOrLabel(name: string, value: string): boolean {
  if (/[^\x00-\x7F]/.test(value) && !/\d/.test(value) && value.length <= 40) return true;
  if (name.toLowerCase() === "token" && value.length <= 32) {
    if (/^[a-z]{2,}(?:[A-Z][a-z]{1,})+$/.test(value)) return true;
    if (/^[a-z]{2,}(?:-[a-z]{2,})+$/.test(value)) return true;
  }
  return false;
}

export function placeholderValue(name: string, value: string): boolean {
  return PLACEHOLDER.test(value) || RUNTIME_VALUE.test(value) || REDACTED.test(value) || STYLE_DESCRIPTOR.test(value) || SCHEMA_TYPE_DESCRIPTOR.test(value) || ROUTE_PATH.test(value) || namesItself(name, value) || isUiTokenOrLabel(name, value);
}

export function isSecretEnvAssignmentName(name: string): boolean {
  return SECRET_ASSIGNMENT_NAME.test(name) && !REFERENCE_NAME.test(name) && !NON_SECRET_TOKEN_NAME.test(name);
}

export function envSecret(name: string, value: string): boolean {
  return isSecretEnvAssignmentName(name) && !placeholderValue(name, value) && !ENV_PLACEHOLDER.test(value);
}
// The password in a URL, as connection strings and proxy settings carry it: scheme://user:password@host,
// and scheme://:password@host, as Redis URLs carry it with no user. RFC 3986 authority ends before
// `/`, `?`, or `#`, so those characters cannot appear unencoded in userinfo.
export const URL_CREDENTIAL = /\b([a-z][a-z0-9+.-]*:\/\/[^\s:/@?"'#`|<>]*:)([^\s@/"'?#`|<>]+)(@[^\s/"'`]+)/gi;
// A Symfony parameter reference (`%env(APP_SECRET)%`, `%kernel.secret%`) names where the value comes
// from; a committed literal such as `APP_SECRET=not-a-secret--read-the-doc!` is still flagged. So do
// a shell or template variable (`$DB_PASS`, `${...}`) and an Ant or Maven filter token (`$next-version$`, `@version@`).
export const PLACEHOLDER = /example|sample|xxx|change[-_]?me|change[-_]?this|replace[-_]?(?:me|this|with)|insert[-_]?(?:here|your)|goes[-_]?here|not[-_]?a[-_]?(?:real|secret)|redacted|fixme|placeholder|dummy|fake|test|<|\$\{|your[-_]|^%(env\([\w:.-]+\)|[\w.-]+)%$|^\$[\w.-]+\$?$|^@[\w.-]+@$/i;
// Values in a URL's password slot that stand for a password rather than being one.
export const URL_PLACEHOLDER = /^(password|pass|passwd|passphrase|secret|pwd|undefined|anonymous|disabled|unconfigured|censored|sanitized|obfuscated|not[-_]?(?:set|configured|applicable)|\*+|\$\w+|\$\{[^}]*\}|<[^>]*>|\[[^\]\s]+\]|__[A-Za-z0-9_.-]+__|%[A-Z_]+%|x+|\[redacted:[^\]]*\])$/i;

// Local development URLs (postgres://postgres:postgres@db:5432, user:pass@localhost), cluster/mesh
// internal hostnames (*.svc, *.consul, *.local), loopback DNS wildcards, RFC 5737 / RFC 3849
// documentation addresses and placeholder domains are committed on purpose; a password for a host
// on a real domain is the leak.
export const LOCAL_HOST = /^(localhost|127\.\d+\.\d+\.\d+|0\.0\.0\.0|\[::1?\]|\[0(?::0){6}:[01]\]|host\.docker\.internal|192\.0\.2\.\d+|198\.51\.100\.\d+|203\.0\.113\.\d+|\[2001:db8:[0-9a-f:]*\]|[a-z0-9][a-z0-9-]*|.+\.(local|localhost|localdomain|internal|svc|service|container|default|k8s|pod|namespace|cluster|consul|nomad|docker|podman|minikube|kind|k3s|ddev|lndo|orb|corp|lan|localnet|home|intranet|private|test|example|invalid|tld|hostname|domain|endpoint|home\.arpa|localtest\.me|lvh\.me|vcap\.me)|(?:localtest\.me|lvh\.me|vcap\.me)|(?:.+\.)?(?:127[.-]0[.-]0[.-]1|10[.-]\d+[.-]\d+[.-]\d+|192[.-]168[.-]\d+[.-]\d+|172[.-](?:1[6-9]|2\d|3[01])[.-]\d+[.-]\d+)\.(?:nip|sslip|xip)\.io|(.+\.)?example\.(com|org|net|io|dev|co|app|edu|gov|co\.uk)|(?:.+\.)?(?:xxxx+|placeholder|your[-_]?[a-z0-9-]+|my[-_]?(?:host|domain|server|site|company|cluster|db|database|redis|postgres|mysql|mongo|broker|proxy|registry|endpoint)|some[-_]?(?:host|domain|server|site|company|cluster|db|database|redis|postgres|mysql|mongo|broker|proxy|registry|endpoint)|example[-_]?(?:host|domain|server|db|cluster))\.[a-z0-9.-]+|(?:host|hostname|domain|db|my|your)\.(?:host|hostname|domain|name)|(?:.+\.)?(?:host|hostname|domain|mydomain|yourdomain|yourhost|somehost|foo|bar|baz|test|dummy|fake|sample|placeholder|localhost)\.(?:com|org|net|io|dev|co|app|tld|bar|baz))$/i;

export function redact(text: string, extraValues: string[] = []): string {
  let out = text;
  for (const value of extraValues) {
    if (value && value.length >= 4) out = out.split(value).join("[redacted:env]");
  }
  for (const p of PATTERNS) out = out.replace(p.re, (whole) => (!p.keyShaped || p.keyShaped(whole) ? `[redacted:${p.type}]` : whole));
  out = out.replace(ASSIGNMENT, (whole, _kq: string | undefined, k1: string | undefined, k2: string | undefined, _vq: string, value: string) => {
    const key = k1 ?? k2 ?? "";
    if (!key || CLOSING_QUOTE_CODE.test(value) || placeholderValue(key, value)) return whole;
    return whole.replace(value, "[redacted:secret]");
  });
  out = out.replace(ENV_IN_OUTPUT, (whole, head: string, name: string, quote: string | undefined, quoted: string | undefined, _bare: string, bare: string | undefined) => {
    const value = quoted ?? bare ?? "";
    return envSecret(name, value) ? `${head}${quote ?? ""}[redacted:secret]${quote ?? ""}` : whole;
  });
  out = out.replace(URL_CREDENTIAL, (whole, head: string, password: string, rest: string) => (URL_PLACEHOLDER.test(password) ? whole : `${head}[redacted:password]${rest}`));
  return out;
}

// The passwords inside proxy settings, so output that echoes one is redacted even when the proxy
// URL is printed in a shape the URL pattern doesn't catch.
export function proxyPasswords(env: Record<string, string | undefined>, names: string[]): string[] {
  return names.flatMap((k) => {
    const v = env[k];
    if (!v) return [];
    try {
      const u = new URL(v);
      return u.password ? [decodeURIComponent(u.password), u.password] : [];
    } catch {
      return [];
    }
  });
}

// Extracts Go `--- FAIL:` failure blocks (header + indented assertion lines) so trailing passing
// output in verbose `go test -v` runs never pushes the actual failure assertions out of `tail()`.
function extractGoFailBlocks(text: string, maxBudget: number): string {
  const lines = text.split("\n");
  const blocks: string[] = [];
  let used = 0;
  for (let i = 0; i < lines.length; i++) {
    const m = lines[i].match(/^(\s*)--- FAIL: (\S+)/);
    if (!m) continue;
    const indent = m[1].length;
    const testName = m[2];
    const pre: string[] = [];
    for (let k = i - 1; k >= Math.max(0, i - 12); k--) {
      const prev = lines[k];
      if (/^\s*--- (?:PASS|FAIL|SKIP)/.test(prev)) break;
      if (/^\s*=== (?:RUN|PAUSE|CONT|NAME)/.test(prev)) {
        if (prev.includes(testName)) pre.unshift(prev);
        break;
      }
      if (!prev.trim() || (prev.match(/^\s*/)?.[0].length ?? 0) > indent) {
        pre.unshift(prev);
      } else {
        break;
      }
    }
    const chunk: string[] = [...pre, lines[i]];
    for (let j = i + 1; j < lines.length; j++) {
      const l = lines[j];
      if (/^\s*(?:=== (?:RUN|PAUSE|CONT|NAME)|--- (?:PASS|FAIL|SKIP))/.test(l)) break;
      if (l.trim() && (l.match(/^\s*/)?.[0].length ?? 0) <= indent && !/^\s*FAIL\b/.test(l)) break;
      chunk.push(l);
      if (chunk.length >= 25) break;
    }
    const block = chunk.join("\n");
    if (used + block.length + 1 > maxBudget) break;
    blocks.push(block);
    used += block.length + 1;
  }
  return blocks.join("\n");
}

export function tail(text: string, maxChars = 4000): string {
  if (text.length <= maxChars) return text;
  if (/^\s*--- FAIL: /m.test(text)) {
    const failBudget = Math.floor(maxChars * 0.6);
    const failBlocks = extractGoFailBlocks(text, failBudget);
    const tailSlice = text.slice(text.length - maxChars);
    if (failBlocks && !tailSlice.includes(failBlocks.split("\n")[0])) {
      const rem = Math.max(0, maxChars - failBlocks.length - 6);
      return rem > 0 ? `${failBlocks}\n…\n${text.slice(text.length - rem)}` : failBlocks.slice(0, maxChars);
    }
  }
  return "…" + text.slice(text.length - maxChars);
}
