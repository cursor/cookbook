import assert from "node:assert/strict";
import { generateKeyPairSync } from "node:crypto";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { describe, test } from "node:test";
import { buildProfile } from "../skill/agent-readiness/scripts/lib/profile.ts";
import { loadRubric } from "../skill/agent-readiness/scripts/lib/rubric.ts";
import { removalAdvice, scanText, secretFindings, secretValueDigest, secretValuesAt } from "../skill/agent-readiness/scripts/lib/secrets.ts";
import { notShipped, safetyScan } from "../skill/agent-readiness/scripts/lib/static.ts";
import type { SecretClass } from "../skill/agent-readiness/scripts/lib/types.ts";
import { FIXTURES, commitAll, materialize, readiness } from "../support/tools/fixture.ts";

const rubric = loadRubric("2026-12-beta");
const BLOCKING = rubric.safety!.blockingSecretClasses!;

interface Case {
  file: string;
  lines: (string | string[])[];
  expect: { line: number; class: SecretClass; blocking: boolean }[];
}

const corpus = (JSON.parse(readFileSync(join(FIXTURES, "secrets-corpus", "corpus.json"), "utf8")) as { cases: Case[] }).cases;
const textOf = (c: Case) => c.lines.map((l) => (Array.isArray(l) ? l.join("") : l)).join("\n");

describe("secret classes on the labelled corpus", () => {
  const found = corpus.flatMap((c) => secretFindings(c.file, textOf(c), notShipped(c.file, textOf(c)), BLOCKING).map((f) => ({ c, f })));

  test("precision on blocking findings is 1.0: every blocking finding is labelled blocking", () => {
    const wrong = found.filter(({ c, f }) => f.blocking && !c.expect.some((e) => e.line === f.line && e.blocking)).map(({ f }) => `${f.file}:${f.line} ${f.class}`);
    assert.deepEqual(wrong, []);
  });

  test("recall on labelled blocking lines is 1.0", () => {
    const missed = corpus.flatMap((c) => c.expect.filter((e) => e.blocking && !found.some(({ f }) => f.file === c.file && f.line === e.line && f.blocking)).map((e) => `${c.file}:${e.line}`));
    assert.deepEqual(missed, []);
  });

  test("every finding is on a labelled line, with the labelled class and blocking decision", () => {
    const got = found.map(({ f }) => `${f.file}:${f.line} ${f.class} ${f.blocking ? "blocks" : "listed"}`).sort();
    const want = corpus.flatMap((c) => c.expect.map((e) => `${c.file}:${e.line} ${e.class} ${e.blocking ? "blocks" : "listed"}`)).sort();
    assert.deepEqual(got, want);
  });

  test("template URLs are placeholders in every style, not credentials", () => {
    for (const url of ["f'ftp://{self.username}:{self.password}@{self.host}/'", "'ftp://%(user)s:%(password)s@%(host)s/'", "'sftp://{0}:{1}@{2}/'", "'sftp://{user}:{password}@files.acme-corp.io/'", "\"redis://:{{redis_password}}@cache.acme-corp.io:6379\"", "\"redis://:${REDIS_PASS}@cache.acme-corp.io:6379\""]) {
      assert.deepEqual(scanText(url), [], url);
    }
  });

  test("a generic assignment is listed with its name and length, never its value", () => {
    const value = ["b3f1c9a7d2e84f6a", "9c0d1e2f3a4b5c6d"].join("");
    const [f] = secretFindings("src/movies.py", `API_KEY = '${value}'`, null, BLOCKING);
    assert.equal(f.class, "generic_assignment");
    assert.equal(f.blocking, false);
    assert.equal(f.rule, "secret-generic");
    assert.match(f.masked, /^API_KEY = "…" \(32 characters\)$/);
    assert.ok(!f.detail.includes(value) && !f.masked.includes(value));
  });

  test("a generic value is held for review only in the app's code, never in CI, docs-site config, seed data or generated files", () => {
    const value = ["b3f1c9a7d2e84f6a", "9c0d1e2f3a4b5c6d"].join("");
    const REVIEW = rubric.safety!.reviewSecretClasses!;
    const held = (file: string) => secretFindings(file, `api_key = '${value}'`, null, BLOCKING, REVIEW)[0];
    for (const file of ["src/movies.py", "web/src/features/gateway/client.ts", "Jellyfin.Api/Constants/Claims.cs"]) assert.equal(held(file).review, true, file);
    for (const file of [".github/workflows/ci.lock.yml", ".github/workflows/pipeline.yml", "scripts/ci/fips-tests.sh", ".gitlab-ci.yml", "packages/shared/scripts/seeder/utils/constants.ts", "db/seeds/04_admin.rb", "mkdocs.yml", "providers/keycloak/openapi/v2-auth-manager-generated.yaml", "src/__generated__/api.ts"]) {
      const f = held(file);
      assert.deepEqual([f.rule, f.review, f.blocking], ["secret-generic", undefined, false], file);
    }
    const token = ["ghp_", "a".repeat(36)].join("");
    assert.equal(secretFindings(".github/workflows/ci.yml", `token: ${token}`, null, BLOCKING, REVIEW)[0]?.blocking, true, "a provider token in CI still blocks");
  });

  test("rubrics before 2026-12-beta name no classes, and every class still blocks", () => {
    const value = ["b3f1c9a7d2e84f6a", "9c0d1e2f3a4b5c6d"].join("");
    assert.equal(loadRubric("2026-11-beta").safety, undefined);
    assert.equal(secretFindings("src/movies.py", `API_KEY = '${value}'`, null, undefined)[0].blocking, true);
  });

  test("cleo false positive: lexer/syntax token constants and style descriptors never hold Level 2", () => {
    const REVIEW = rubric.safety!.reviewSecretClasses!;
    const cleoTheme = [
      "class Highlighter:",
      "    DEFAULT_THEME = {",
      '        TOKEN_STRING: "fg=yellow;options=bold",',
      '        TOKEN_NUMBER: "fg=blue;options=bold",',
      '        TOKEN_COMMENT: "fg=default;options=dark,italic",',
      '        TOKEN_KEYWORD: "fg=magenta;options=bold",',
      '        TOKEN_BUILTIN: "fg=default;options=bold",',
      '        TOKEN_DEFAULT: "fg=default",',
      '        TOKEN_OP: "fg=default;options=dark",',
      "    }",
    ].join("\n");
    const hits = secretFindings("src/cleo/ui/exception_trace/component.py", cleoTheme, null, BLOCKING, REVIEW);
    assert.deepEqual(hits, []);
  });

  test("documented example and trivial placeholder generic assignments do not hold Level 2 while real generic secrets still do", () => {
    const REVIEW = rubric.safety!.reviewSecretClasses!;
    const examples = [
      'API_KEY = "0000000000000000"',
      'SECRET_KEY = "1234567890123456"',
      'API_TOKEN = "abcdefghijklmnop"',
      'API_KEY = "abcdabcdabcdabcd"',
      'SESSION_SECRET = "local_dev_secret_123"',
    ];
    for (const line of examples) {
      const hits = secretFindings("src/config.py", line, null, BLOCKING, REVIEW);
      assert.ok(hits.every((h) => !h.blocking && !h.review), `${line} should not hold Level 2: ${JSON.stringify(hits)}`);
    }
    const realValue = ["b3f1c9a7d2e84f6a", "9c0d1e2f3a4b5c6d"].join("");
    const [realHit] = secretFindings("src/config.py", `API_KEY = "${realValue}"`, null, BLOCKING, REVIEW);
    assert.equal(realHit.review, true);
    assert.equal(realHit.blocking, false);
  });

  test("secretValueDigest and secretValuesAt extract and hash secret literals deterministically with salt", () => {
    const token = ["ghp_", "Zq8mN2pL7vX4kR9tHw3sJ9dK2mQ7xV5cAb12"].join("");
    const text = `const a = 1;\nconst t = "${token}";\n`;
    assert.deepEqual(secretValuesAt(text, 2), [token]);
    const d1 = secretValueDigest(token, "repo-salt-1");
    const d2 = secretValueDigest(token, "repo-salt-2");
    assert.match(d1, /^sha256:[0-9a-f]{64}$/);
    assert.notEqual(d1, d2);
    assert.equal(d1, secretValueDigest(token, "repo-salt-1"));
  });
});

describe("advice conditioned on class and file", () => {
  test("a tracked source file is never told to leave version control", () => {
    const text = removalAdvice(["src/settings.py", "config/app.yml"]);
    assert.doesNotMatch(text, /gitignore|git rm|stop tracking/i);
    assert.match(text, /the file stays in the repository/);
  });

  test("a dotenv file is told to stop being tracked, with an example in its place", () => {
    assert.match(removalAdvice(["config/dev.env"]), /Stop tracking config\/dev\.env with `git rm --cached`/);
    assert.match(removalAdvice([".env.production"]), /Stop tracking \.env\.production/);
  });

  test("the 2026-12-beta secret template never mentions .gitignore", () => {
    assert.doesNotMatch(JSON.stringify(rubric.templates["safety:secret"]), /gitignore/i);
  });

  function auditReports(repo: string): string {
    const r = readiness(repo, ["audit", "--tier", "local-exec", "--runtime", "none"], { SA_READINESS_EVAL_SEED: "fixture-seed" });
    assert.equal(r.code, 0, r.out.slice(-2000));
    return ["report.json", "report.md", "report.html"].map((f) => readFileSync(join(repo, ".agent-readiness", "latest", f), "utf8")).join("\n");
  }

  test("a blocking provider token in source: the report says rotate, and never .gitignore", () => {
    const text = auditReports(materialize("python-public-client-keys"));
    assert.match(text, /rotate/i);
    assert.doesNotMatch(text, /gitignore/i);
    assert.match(text, /src\/mediabot\/settings\.py, read the value from an environment variable/);
  });

  test("placeholder credentials in a commented example and a key in a test file named its own way are listed; a real password in a comment and a key in shipped code still block", () => {
    const repo = materialize("placeholder-secrets");
    const pem = generateKeyPairSync("ec", { namedCurve: "P-256" }).privateKey.export({ type: "pkcs8", format: "pem" }).toString().trim();
    for (const f of ["src/auth/verifier.servertest.js", "src/auth/signer.js"]) writeFileSync(join(repo, f), readFileSync(join(repo, f), "utf8").replace("__PRIVATE_KEY__", pem));
    commitAll(repo, "add the signing keys");
    auditReports(repo);
    const report = JSON.parse(readFileSync(join(repo, ".agent-readiness", "latest", "report.json"), "utf8"));
    const audit = JSON.parse(readFileSync(join(repo, report.audit.storedAt, "audit.json"), "utf8"));
    const secrets = (audit.safety as { kind: string; file: string; line: number; blocking: boolean; rule: string }[]).filter((s) => s.kind === "secret");
    assert.deepEqual(secrets.filter((s) => s.blocking).map((s) => `${s.file}:${s.line}`).sort(), ["chart/values.yaml:11", "src/auth/signer.js:2"]);
    assert.deepEqual(secrets.filter((s) => !s.blocking).map((s) => `${s.file}:${s.line} ${s.rule}`), ["src/auth/verifier.servertest.js:6 secret-not-shipped"]);
  });

  test("only generic assignments: no rotate and no .gitignore advice anywhere, and safety states its coverage", () => {
    const repo = materialize("python-public-client-keys");
    const settings = join(repo, "src/mediabot/settings.py");
    writeFileSync(settings, readFileSync(settings, "utf8").replace(/^AWS_ACCESS_KEY_ID = .*$/m, "AWS_ACCESS_KEY_ID = os.environ.get('AWS_ACCESS_KEY_ID')"));
    commitAll(repo, "read the key from the environment");
    const text = auditReports(repo);
    assert.doesNotMatch(text, /rotat/i);
    assert.doesNotMatch(text, /gitignore/i);
    const report = JSON.parse(readFileSync(join(repo, ".agent-readiness", "latest", "report.json"), "utf8"));
    const audit = JSON.parse(readFileSync(join(repo, report.audit.storedAt, "audit.json"), "utf8"));
    assert.deepEqual(audit.safety.filter((s: { blocking: boolean }) => s.blocking), []);
    assert.ok(audit.safety.some((s: { rule: string; file: string }) => s.rule === "secret-generic" && s.file === "src/mediabot/clients/movies.py"));
    assert.match(text, /\d+ values? needs? review: fix or waive/, "a generic value in shipped code holds Level 2 for review, without blocking");
  });
});

describe("blocking secret-scan precision regressions (provider_token, private_key, url_credential)", () => {
  const j = (...parts: string[]) => parts.join("");
  const blocking = (file: string, text: string) => secretFindings(file, text, notShipped(file, text), BLOCKING).filter((f) => f.blocking);

  test("provider_token: non-key sk-, xox-, placeholder and hyphen-embedded strings in shipped .rs code do not block", () => {
    const rs = [
      'const UUID_KEY: &str = "sk-a1b2c3d4-e5f6-7890-ABCD-ef1234567890";',
      'const SSH_ALGO: &str = "sk-ecdsa-sha2-nistp256-cert-v01-OpenSSH";',
      'const LOCALE: &str = "sk-SK-CustomLocaleVariantIdentifier1234";',
      'const HANDLER: &str = "sk-some_rust_handler_WithVersion2_name";',
      'const SHORT_SK: &str = "sk-AbCdEf1234567890GhIjKl1234567890";',
      'const WORDS_SK: &str = "sk-proj-not-a-real-key-for-MyApp1-config";',
      'const PLACEHOLDER_SK: &str = "sk-proj-YourOpenAiKeyPlaceholder1234567890";',
      'const LOW_ENTROPY_SK: &str = "sk-0000000000000000000000000000000000000000000000A1";',
      `const PATH_SK: &str = "assets/${j("sk-", "Q7xT2mN9pL4vR8kW3zY6bC1dF5gH0jA2sE7uI9oP3qZ8mN2p")}";`,
      `const DOT_SK: &str = "cfg.${j("sk-", "Q7xT2mN9pL4vR8kW3zY6bC1dF5gH0jA2sE7uI9oP3qZ8mN2p")}";`,
      'const SLACK_HELP: &str = "xoxb-your-bot-token";',
      'const SLACK_SHORT: &str = "xoxp-placeholder-token";',
      'const SLACK_NUM: &str = "xoxb-1234567890";',
      `const SLACK_EMBED: &str = "foo-${j("xoxb-", "123456789012-9876543210987-AbCdEfGhIjKlMnOpQrStUvWx")}";`,
      `const SLACK_DUMMY_X: &str = "${j("xoxb-", "123456789012-9876543210987-", "x".repeat(24))}";`,
      `const SLACK_ALPHA: &str = "${j("xoxb-", "123456789012-9876543210987-abcdefghijklmnopqrstuvwx")}";`,
      'const STRIPE_SHORT: &str = "sk_live_yourkey123456789";',
      `const STRIPE_ZERO: &str = "${j("sk_live_", "0".repeat(24))}";`,
      `const GH_X: &str = "${j("ghp_", "x".repeat(36))}";`,
      `const GH_ZERO: &str = "${j("ghp_", "0".repeat(36))}";`,
      `const NPM_X: &str = "${j("npm_", "x".repeat(36))}";`,
      `const CRSR_ZERO: &str = "${j("crsr_", "0".repeat(24))}";`,
      `const AWS_ZERO: &str = "${j("AKIA", "0".repeat(16))}";`,
      `const AWS_X: &str = "${j("AKIA", "X".repeat(16))}";`,
      `const AWS_SEQ: &str = "${j("AKIA", "1234567890123456")}";`,
      `const EMBED_AWS: &str = "prefix-${j("AKIA", "Z7QX3P5T2MNB8KQW")}-suffix";`,
      `const EMBED_GH: &str = "prefix-${j("ghp_", "Zq8mN2pL7vX4kR9tHw3sJ9dK2mQ7xV5cAb12")}";`,
    ].join("\n");
    assert.deepEqual(blocking("src/client.rs", rs), []);
  });

  test("provider_token: genuine tokens across all providers still block in shipped .rs code", () => {
    const tokens = [
      j("AKIA", "Z7QX3P5T2MNB8KQW"),
      j("ghp_", "Zq8mN2pL7vX4kR9tHw3sJ9dK2mQ7xV5cAb12"),
      j("github_pat_", "11ABCDEFG8k2mN9pQ4rS7v_", "Zq8mN2pL7vX4kR9tHw3sJ9dK2mQ7xV5cAb12XyZ9876543210MnOpQrStUv"),
      j("xoxb-", "123456789012-9876543210987-AbCdEfGhIjKlMnOpQrStUvWx"),
      j("xoxp-", "123456789012-123456789012-123456789012-a1b2c3d4e5f6a7b8c9d0e1f2a3b4c5d6"),
      j("sk_live_", "Lw4pQ9xT2vM7kR3nB8cF6hJ1"),
      j("crsr_", "Zq8mN2pL7vX4kR9tHw3sJ9dK"),
      j("sk-", "Q7xT2mN9pL4vR8kW3zY6bC1dF5gH0jA2sE7uI9oP3qZ8mN2p"),
      j("sk-proj-", "Q7xT2mN9pL4vR8kW3zY6bC1dF5gH0jA2sE7uI9oP3qZ"),
      j("sk-ant-api03-", "Q7xT2mN9pL4vR8kW3zY6bC1dF5gH0jA2sE7uI9oP3qZ8mN2pL7vX4kR9tHw3sJ9dK2mQ7xV5cAb12"),
      j("npm_", "Zq8mN2pL7vX4kR9tHw3sJ9dK2mQ7xV5cAb12"),
    ];
    const rs = tokens.map((t, i) => `const K${i}: &str = "${t}";`).join("\n");
    const found = blocking("src/client.rs", rs);
    assert.deepEqual(found.map((f) => f.line), tokens.map((_, i) => i + 1));
    assert.ok(found.every((f) => f.class === "provider_token"));
  });

  test("rust inline #[cfg(test)], #[test] and doc-test blocks do not block, while shipped lines in the same .rs file still block", () => {
    const realGh = j("ghp_", "Zq8mN2pL7vX4kR9tHw3sJ9dK2mQ7xV5cAb12");
    const realAws = j("AKIA", "Z7QX3P5T2MNB8KQW");
    const realUrl = j("postgres://app:", "Qm7vT2xK9pLw", "@db.acme-corp.io:5432/app");
    const rs = [
      "/// Client doc-test example:",
      "/// ```rust",
      `/// let _ = Client::new("${realGh}");`,
      "/// ```",
      `pub const BEFORE: &str = "${realAws}";`,
      "",
      "#[cfg(not(test))]",
      `pub const NOT_TEST: &str = "${realUrl}";`,
      "",
      "#[cfg(test)]",
      "const ARRAY_FIXTURES: [&str; 2] = [",
      `    "${realGh}",`,
      `    "${realAws}",`,
      "];",
      "",
      "#[cfg(all(test, unix))]",
      "mod tests {",
      "    use super::*;",
      '    #[should_panic(expected = "closing } brace;")]',
      "    #[test]",
      "    fn parses_tokens() {",
      `        let t = "${realGh}";`,
      `        let u = "${realUrl}";`,
      "        assert!(!t.is_empty() && !u.is_empty());",
      "    }",
      "}",
      "",
      "#[tokio::test]",
      "async fn standalone_async_test() {",
      `    let _ = "${realAws}";`,
      "}",
      "",
      `pub const AFTER: &str = "${realGh}";`,
    ].join("\n");
    const all = secretFindings("src/auth.rs", rs, notShipped("src/auth.rs", rs), BLOCKING);
    assert.deepEqual(all.filter((f) => f.blocking).map((f) => f.line), [5, 8, 33]);
    const nonBlocking = all.filter((f) => !f.blocking);
    assert.deepEqual(nonBlocking.map((f) => f.line), [3, 12, 13, 22, 23, 30]);
    assert.ok(nonBlocking.every((f) => f.rule === "secret-not-shipped" && f.notShipped === "test"));

    const wholeTestFile = `#![cfg(test)]\nconst KEY: &str = "${realAws}";\n`;
    assert.deepEqual(blocking("src/helpers.rs", wholeTestFile), []);
  });

  test("private_key: PEM headers in parser/crypto code without a real base64 body do not block, while real PEM keys still block", () => {
    const parserCode = [
      j('const PEM_BEGIN: &str = "-----BEGIN ', 'PRIVATE KEY-----";'),
      '// See https://datatracker.ietf.org/doc/html/rfc7468/section/10/private/keys',
      'const DEFAULT_PATH: &str = "/usr/local/share/certificates/private/server/key";',
      "",
      "const HEADERS: &[&str] = &[",
      j('    "-----BEGIN ', 'RSA PRIVATE KEY-----",'),
      j('    "-----BEGIN ', 'EC PRIVATE KEY-----",'),
      "];",
      'const DOC: &str = "https://datatracker.ietf.org/doc/html/rfc7468/appendix/example";',
      "",
      j('if pem.starts_with("-----BEGIN ', 'PRIVATE KEY-----") && err.contains("InvalidPkcs8EncodedPrivateKeyMaterialVersion2") {}'),
      j('const TRUNCATED: &str = "-----BEGIN ', 'PRIVATE KEY-----\\nMIIEvQIBADANBgkqhkiG9w0BAQEFAASCBKcwggSjAgEAAoIBAQC...\\n-----END PRIVATE KEY-----";'),
      j('const DUMMY: &str = "-----BEGIN ', 'PRIVATE KEY-----\\n', "A".repeat(64), '\\n-----END PRIVATE KEY-----";'),
      j('let out = format!("-----BEGIN ', 'PRIVATE KEY-----\\n{body}\\n-----END PRIVATE KEY-----");'),
    ].join("\n");
    const parsed = secretFindings("src/pem.rs", parserCode, null, BLOCKING);
    assert.deepEqual(parsed.filter((f) => f.blocking), []);
    assert.ok(parsed.length > 0 && parsed.every((f) => f.rule === "secret-no-key"));

    const bodyLine = j("MIIEowIBAAKCAQEA", "1x8vYq3k2mJ9Zr7Pq0Lw4Nn6Hh2Tt5Uu8Vv1Ww3Xx7Yy9Zz0Aa");
    const realMulti = [
      j('const KEY: &str = r#"-----BEGIN ', "PRIVATE KEY-----"),
      bodyLine,
      j("-----END ", 'PRIVATE KEY-----"#;'),
    ].join("\n");
    const realEscaped = `{"key":"${j("-----BEGIN ", "PRIVATE KEY-----")}\\n${bodyLine}\\n${j("-----END ", "PRIVATE KEY-----")}"}`;
    const realArray = [
      "const KEY = [",
      j('  "-----BEGIN ', 'RSA PRIVATE KEY-----",'),
      `  "${bodyLine}",`,
      j('  "-----END ', 'RSA PRIVATE KEY-----",'),
      "].join('\\n');",
    ].join("\n");
    const realEncrypted = [
      j("-----BEGIN ", "RSA PRIVATE KEY-----"),
      "Proc-Type: 4,ENCRYPTED",
      "DEK-Info: AES-128-CBC,0123456789ABCDEF0123456789ABCDEF",
      "",
      bodyLine,
      j("-----END ", "RSA PRIVATE KEY-----"),
    ].join("\n");
    for (const [label, content] of [["raw multiline", realMulti], ["escaped json", realEscaped], ["array lines", realArray], ["encrypted headers", realEncrypted]]) {
      const hits = blocking("src/keys.rs", content);
      assert.equal(hits.length, 1, label);
      assert.equal(hits[0].class, "private_key", label);
    }
  });

  test("url_credential: templates, regexes, punctuation/query on local hosts, placeholders and non-credential schemes do not block", () => {
    const safeUrls = [
      "// Connects to postgres://admin:Qm7vT2xK9pLw@localhost:5432.",
      "const U1 = 'postgres://admin:Qm7vT2xK9pLw@127.0.0.1:5432?sslmode=disable';",
      "const U2 = '(postgres://admin:Qm7vT2xK9pLw@127.0.0.1:5432)';",
      "const U3 = 'http://admin:Qm7vT2xK9pLw@example.com,';",
      "const U4 = 'postgres://admin:Qm7vT2xK9pLw@[::1]:5432?ssl=false';",
      "const U5 = 'postgres://admin:Qm7vT2xK9pLw@db:5432?timeout=1.5s';",
      "const U6 = 'postgres://admin:Qm7vT2xK9pLw@127.0.0.1:$PORT/app';",
      "const U7 = 'postgres://admin:Qm7vT2xK9pLw@203.0.113.10:5432/app';",
      "const U8 = 'postgres://admin:Qm7vT2xK9pLw@[2001:db8::1]:5432/app';",
      "const U9 = 'https://api.acme-corp.io:8443?email=alice@acme-corp.io';",
      "const U10 = 'http://localhost:3000#ref@acme-corp.io';",
      "const U11 = 'ALLOWED=https://localhost:3000,admin@acme-corp.io';",
      "const U12 = '(https://localhost:3000);ops@acme-corp.io';",
      'const RE: &str = r"https://([^:]+):([^\\s@]+)@([a-z0-9.-]+)";',
      'const GLOB: &str = "https://user:Qm7vT2xK9pLw@*.acme-corp.io";',
      'fmt.Sprintf("postgres://admin:prefix_%s_val@db.acme-corp.io/app", pw)',
      'format!("postgres://admin:{pw:?}@db.acme-corp.io/app")',
      'String.format("postgres://admin:pass_%1$s_val@db.acme-corp.io/app", pw)',
      'URL="https://user:$(API_TOKEN)@api.acme-corp.io/v1"',
      'URL="https://user:prefix-$DB_PASS@api.acme-corp.io/v1"',
      'URL="https://user:%DB_PASSWORD%@api.acme-corp.io/v1"',
      'URL="postgres://user:DB_PASSWORD@db.acme-corp.io/app"',
      'URL="postgres://user:PROXY_PASSWORD@db.acme-corp.io/app"',
      'URL="postgres://user:MyPassword@db.acme-corp.io/app"',
      'URL="postgres://user:AuthToken@db.acme-corp.io/app"',
      'URL="postgres://user:REPLACE_ME@db.acme-corp.io/app"',
      'URL="postgres://user:••••••••••@db.acme-corp.io/app"',
      'URL="postgres://user:1234567890@db.acme-corp.io/app"',
      'IMG="oci://myrepo:v1.2.3-alpha1@registry.acme-corp.io/img"',
      'FILE="file://user:Qm7vT2xK9pLw@host.acme-corp.io/path"',
    ];
    for (const line of safeUrls) assert.deepEqual(blocking("src/net.rs", line), [], line);

    const privateWithPunct = secretFindings("src/net.rs", "(http://admin:Qm7vT2xK9pLw@192.168.1.10:8080)", null, BLOCKING);
    assert.deepEqual(privateWithPunct.map((f) => [f.blocking, f.rule]), [[false, "secret-private-host"]]);

    const realUrls = [
      j("postgres://app:", "Qm7vT2xK9pLw", "@db.acme-corp.io:5432/app?sslmode=require"),
      j("postgres://app:", "Qm7vT2xK9pLw", "@db.acme-corp.io:5432?sslmode=require"),
      j("redis://:", "s3cr3tPassw0rd", "@cache.acme-corp.io:6379/0"),
      j("https://user:", "my$ecretPass123", "@api.acme-corp.io/v1"),
      j("https://user:", "p%d0ssw0rd123", "@api.acme-corp.io/v1"),
    ];
    for (const url of realUrls) {
      const hits = blocking("src/net.rs", `const U: &str = "${url}";`);
      assert.equal(hits.length, 1, url);
      assert.equal(hits[0].class, "url_credential", url);
    }
  });

  test("notShipped covers benchmarks, documentation, .env.dist and multi-language test imports", () => {
    assert.ok(notShipped("benches/parse.rs"));
    assert.ok(notShipped("benchmarks/suite.go"));
    assert.ok(notShipped("documentation/auth.txt"));
    assert.ok(notShipped(".env.dist"));
    assert.equal(notShipped("internal/helpers.go", 'package helpers\n\nimport "testing"\n'), "test");
    assert.equal(notShipped("src/Helper.java", "import org.junit.jupiter.api.Assertions;\n"), "test");
    assert.equal(notShipped("src/Helper.cs", "using Xunit;\n"), "test");
    assert.equal(notShipped("src/Helper.php", "use PHPUnit\\Framework\\Assert;\n"), "test");
    assert.equal(notShipped("lib/helper.rb", "require 'rspec/expectations'\n"), "test");
    assert.equal(notShipped("src/auth.rs", "pub fn ok() -> bool { true }\n"), null);
  });

  test("config-file notShipped: example, template, local dev, docker and scanner configs are non-blocking while production configs stay shipped", () => {
    const nonShippedConfigs = [
      ".env.example",
      ".env.sample",
      ".env.template",
      ".env.tmpl",
      ".env.dist",
      ".env.default",
      ".env.defaults",
      ".env.demo",
      ".env.local.example",
      ".env.example.local",
      "example.env",
      "env.template",
      ".env.dev",
      ".env.development",
      ".env.local",
      ".env.development.local",
      ".env.docker",
      ".env.test",
      ".env.testing",
      ".env.ci",
      "test.env",
      "config.example.yml",
      "config.sample.json",
      "config.template.toml",
      "config.tmpl.yaml",
      "config.dist.ini",
      "config.yml.template",
      "config.json.dist",
      "config.ini.default",
      "example.config.yaml",
      "sample-settings.json",
      "docker-compose.yml",
      "docker-compose.yaml",
      "docker-compose.override.yml",
      "docker-compose.dev.yml",
      "compose.yml",
      "compose.local.yaml",
      "appsettings.Development.json",
      "appsettings.Local.json",
      "appsettings.Test.json",
      "application-dev.yml",
      "application-development.properties",
      "application-local.yaml",
      "application-test.yml",
      "Web.Debug.config",
      "chart/values-dev.yaml",
      "chart/values.local.yaml",
      "chart/values-test.yaml",
      "chart/values-template.yaml",
      "dev/database.yml",
      "local/config.toml",
      "config/dev/settings.json",
      "docker/postgres.env",
      "docker/grafana/datasources.yml",
      ".devcontainer/devcontainer.json",
      "certs/localhost.key",
      "certs/self-signed.pem",
      "tls/snakeoil.key",
      "ssl/dev-key.pem",
      ".gitleaks.toml",
      "gitleaks.toml",
      ".secrets.baseline",
      ".detect-secrets.cfg",
      ".trufflehog.yaml",
      ".secretlintrc.json",
      "api/openapi.yaml",
      "swagger.json",
      "config.schema.json",
    ];
    for (const file of nonShippedConfigs) assert.ok(notShipped(file), `${file} should be classified as notShipped`);

    const shippedConfigs = [
      ".env",
      ".env.production",
      ".env.prod",
      ".env.staging",
      "config/dev.env",
      "deploy/values.yaml",
      "chart/values.yaml",
      "docker-compose.prod.yml",
      "compose.production.yaml",
      "Dockerfile",
      "docker/Dockerfile",
      "docker/prod.env",
      "appsettings.json",
      "appsettings.Production.json",
      "application.yml",
      "application-prod.yml",
      "config/default.json",
      ".github/workflows/ci.yml",
      "certs/prod-signing.pem",
    ];
    for (const file of shippedConfigs) assert.equal(notShipped(file), null, `${file} must remain shipped`);
  });

  test("url_credential in shipped config files: local/cluster hosts, placeholders, templates, encrypted wrappers and non-credential schemes do not block", () => {
    const safeLines: [string, string][] = [
      ["config/db.yml", "url: postgres://postgres:postgres@postgres:5432/db"],
      ["config/db.yml", "url: postgresql://user:pass@db:5432/app"],
      ["config/db.yml", "url: redis://:devpass123@redis:6379/0"],
      ["config/db.yml", "url: amqp://guest:guest@rabbitmq:5672/"],
      ["config/db.yml", "url: mongodb://root:example@mongo:27017"],
      ["config/db.yml", "url: mysql://root:secret1234@mysql:3306/app"],
      ["config/db.yml", "url: postgres://app:Qm7vT2xK9pLw@host.docker.internal:5432/app"],
      ["config/db.yml", "url: postgres://app:Qm7vT2xK9pLw@postgres.default.svc:5432/app"],
      ["config/db.yml", "url: postgres://app:Qm7vT2xK9pLw@postgres.default.svc.cluster.local:5432/app"],
      ["config/db.yml", "url: postgres://app:Qm7vT2xK9pLw@db.service.consul:5432/app"],
      ["config/db.yml", "url: postgres://app:Qm7vT2xK9pLw@db.local:5432/app"],
      ["config/db.yml", "url: postgres://app:Qm7vT2xK9pLw@db.internal:5432/app"],
      ["config/db.yml", "url: postgres://app:Qm7vT2xK9pLw@db.localhost:5432/app"],
      ["config/db.yml", "url: postgres://app:Qm7vT2xK9pLw@db.example.io:5432/app"],
      ["config/db.yml", "url: postgres://app:Qm7vT2xK9pLw@app.localtest.me:5432/app"],
      ["config/db.yml", "url: postgres://app:Qm7vT2xK9pLw@127-0-0-1.nip.io:5432/app"],
      ["config/db.yml", "url: postgres://app:Qm7vT2xK9pLw@10-0-0-5.sslip.io:5432/app"],
      ["config/db.yml", "url: postgres://app:Qm7vT2xK9pLw@[0:0:0:0:0:0:0:1]:5432/app"],
      ["config/db.yml", "url: postgres://app:Qm7vT2xK9pLw@0.0.0.0:5432/app"],
      ["config/db.yml", "url: mongodb+srv://app:Qm7vT2xK9pLw@cluster0.xxxxx.mongodb.net/app"],
      ["config/db.yml", "url: postgres://app:Qm7vT2xK9pLw@your-db.us-east-1.rds.amazonaws.com:5432/app"],
      ["config/db.yml", "url: redis://default:Qm7vT2xK9pLw@placeholder.upstash.io:6379"],
      ["config/db.yml", "url: postgres://app:Qm7vT2xK9pLw@db.host:5432/app"],
      ["config/db.yml", "url: postgres://app:Qm7vT2xK9pLw@yourdomain.com:5432/app"],
      ["config/db.yml", "url: postgres://${DB_USER:-default_user}@db.acme-corp.io:5432/app"],
      ["config/db.yml", "url: postgres://user:${DB_PASS:-fallback123}@db.acme-corp.io:5432/app"],
      ["config/db.yml", "url: postgres://user:{{.Values.password}}@db.acme-corp.io:5432/app"],
      ["config/db.ini", "url = postgres://user:%(db-password)s@db.acme-corp.io:5432/app"],
      ["config/services.yaml", "url: 'postgres://%env(string:DB_USER)%:%env(DB_PASS)%@db.acme-corp.io/app'"],
      ["Makefile", "DB_URL=postgres://user:$$DB_PASS@db.acme-corp.io:5432/app"],
      ["config/app.properties", "db.url=postgres://user:__DB_PASSWORD__@db.acme-corp.io:5432/app"],
      ["config/app.properties", "db.url=postgres://user:[password]@db.acme-corp.io:5432/app"],
      ["config/app.properties", "db.url=postgres://[user]:Qm7vT2xK9pLw@db.acme-corp.io:5432/app"],
      ["config/app.properties", "db.url=postgres://user:ENC(Qm7vT2xK9pLw==)@db.acme-corp.io:5432/app"],
      ["config/app.toml", 'url = "postgres://user:DatabasePassword@db.acme-corp.io:5432/app"'],
      ["config/app.toml", 'url = "postgres://user:Clickhouse_Password@db.acme-corp.io:5432/app"'],
      ["config/app.toml", 'url = "postgres://user:NotARealSecret@db.acme-corp.io:5432/app"'],
      ["config/app.toml", 'url = "postgres://user:change-me-now@db.acme-corp.io:5432/app"'],
      ["config/app.toml", 'url = "postgres://user:replace_me_123@db.acme-corp.io:5432/app"'],
      ["config/app.toml", 'url = "postgres://user:sample_pass123@db.acme-corp.io:5432/app"'],
      ["config/app.toml", 'url = "postgres://user:****redacted@db.acme-corp.io:5432/app"'],
      ["config/app.toml", 'url = "postgres://user:%3Cpassword%3E@db.acme-corp.io:5432/app"'],
      ["config/app.toml", 'url = "postgres://user:%7Bpassword%7D@db.acme-corp.io:5432/app"'],
      ["config/app.toml", 'url = "postgres://minioadmin:minioadmin@minio.acme-corp.io:9000"'],
      ["config/app.json", '{"msg": "http://localhost:3000\\ncontact ops@acme-corp.io"}'],
      ["config/app.json", '{"secret": "op://prod-vault:db-password@db.acme-corp.io"}'],
      ["config/app.json", '{"secret": "vault://kv-prod:db-password@vault.acme-corp.io"}'],
      ["config/app.json", '{"secret": "ref+awssecrets://prod:db-password@db.acme-corp.io"}'],
      ["config/rules.json", '{"url_match": "https://([a-z0-9]+):([a-z0-9]+)@([a-z0-9.-]+)"}'],
    ];
    for (const [file, line] of safeLines) assert.deepEqual(blocking(file, line), [], `${file}: ${line}`);

    const privateHosts = [
      "postgres://app:Qm7vT2xK9pLw@10.0.0.5:5432/app",
      "postgres://app:Qm7vT2xK9pLw@172.16.0.10:5432/app",
      "postgres://app:Qm7vT2xK9pLw@192.168.1.50:5432/app",
      "postgres://app:Qm7vT2xK9pLw@100.64.0.10:5432/app",
      "postgres://app:Qm7vT2xK9pLw@198.18.0.5:5432/app",
      "postgres://app:Qm7vT2xK9pLw@[fe80::1]:5432/app",
      "postgres://app:Qm7vT2xK9pLw@[fd00::1]:5432/app",
    ];
    for (const url of privateHosts) {
      const found = secretFindings("config/db.yml", `url: ${url}`, null, BLOCKING);
      assert.deepEqual(found.map((f) => [f.blocking, f.rule]), [[false, "secret-private-host"]], url);
    }
  });

  test("provider_token and private_key in shipped config files: example tokens, config example/regex fields and truncated PEMs do not block", () => {
    const exampleTokens = [
      j("AKIA", "IOSFODNN7EXAMPLE"),
      j("AKIA", "I44QH8DHBEXAMPLE"),
      j("AKIA", "DUMMY12345678901"),
      j("AKIA", "CHANGEME12345678"),
      j("AKIA", "TEST123456789012"),
      j("AKIA", "1111222233334444"),
      j("AKIA", "1234123412341234"),
      j("ghp_", "abcdefghijklmnopqrstuvwxyz0123456789"),
      j("ghp_", "yourgithubtokengoeshere1234567890123"),
      j("ghp_", "replaceme123456789012345678901234567"),
      j("sk_live_", "changeMe1234567890123456"),
      j("xoxb-", "000000000000-000000000000-AbCdEfGhIjKlMnOpQrStUvWx"),
      j("sk-proj-", "not_a_real_key_123456789012345678901234"),
    ];
    for (const tok of exampleTokens) assert.deepEqual(blocking("config/app.yaml", `token: "${tok}"`), [], tok);

    const realLookingToken = j("ghp_", "Zq8mN2pL7vX4kR9tHw3sJ9dK2mQ7xV5cAb12");
    assert.deepEqual(blocking("config/api.yaml", `  example: "${realLookingToken}"`), []);
    assert.deepEqual(blocking("config/redactor.yaml", `  regex: "${realLookingToken}"`), []);
    assert.deepEqual(blocking("config/schema.json", `  "pattern": "${realLookingToken}"`), []);

    const pemBegin = j("-----BEGIN ", "PRIVATE KEY-----");
    const pemEnd = j("-----END ", "PRIVATE KEY-----");
    const b64Line = j("MIIEvQIBADANBgkqhkiG9w0BAQEFAASCBKcwggSjAgEAAoIBAQC", "7o4x5K9pL2mN8");
    const truncatedYamlPem = [
      "tls:",
      "  key: |",
      `    ${pemBegin}`,
      `    ${b64Line}`,
      "    ...",
      `    ${pemEnd}`,
    ].join("\n");
    assert.deepEqual(blocking("config/tls.yaml", truncatedYamlPem), []);

    const truncatedJsonPem = `{"key": "${pemBegin}\\n${b64Line}\\n...\\n${pemEnd}"}`;
    assert.deepEqual(blocking("config/tls.json", truncatedJsonPem), []);

    const placeholderYamlPem = [
      "tls:",
      "  key: |",
      `    ${pemBegin}`,
      `    ${b64Line}`,
      "    <REDACTED>",
      `    ${pemEnd}`,
    ].join("\n");
    assert.deepEqual(blocking("config/tls.yaml", placeholderYamlPem), []);
  });

  test("true secrets in shipped config files remain blocking across url_credential, provider_token and private_key", () => {
    const pemBegin = j("-----BEGIN ", "PRIVATE KEY-----");
    const pemEnd = j("-----END ", "PRIVATE KEY-----");
    const b64Line = j("MIIEvQIBADANBgkqhkiG9w0BAQEFAASCBKcwggSjAgEAAoIBAQC", "7o4x5K9pL2mN8");
    const prodCases: [string, string, string][] = [
      ["config/database.yml", `url: "${j("postgres://prod_svc:", "K9x%23mP2vQ8zL4nR7", "@prod-db.us-east-1.rds.amazonaws.com:5432/prod")}"`, "url_credential"],
      ["appsettings.Production.json", `{"Redis": "${j("redis://:", "s3cr3tPassw0rd", "@cache.acme-corp.io:6379/0")}"}`, "url_credential"],
      ["docker-compose.prod.yml", `      DATABASE_URL: "${j("postgres://prod:", "K9x!mP2vQ8zL4nR7", "@prod-db.us-east-1.rds.amazonaws.com:5432/prod")}"`, "url_credential"],
      [".env.production", `GITHUB_TOKEN=${j("ghp_", "Zq8mN2pL7vX4kR9tHw3sJ9dK2mQ7xV5cAb12")}`, "provider_token"],
      [".env", `STRIPE_KEY=${j("sk_live_", "Lw4pQ9xT2vM7kR3nB8cF6hJ1")}`, "provider_token"],
      ["deploy/values.yaml", `awsAccessKeyId: "${j("AKIA", "Z7QX3P5T2MNB8KQW")}"`, "provider_token"],
      ["docker/Dockerfile", `ENV AWS_ACCESS_KEY_ID=${j("AKIA", "Z7QX3P5T2MNB8KQW")}`, "provider_token"],
      [
        "config/signing.yaml",
        ["key: |", `  ${pemBegin}`, `  ${b64Line}`, `  ${pemEnd}`].join("\n"),
        "private_key",
      ],
    ];
    for (const [file, content, expectedClass] of prodCases) {
      const found = blocking(file, content);
      assert.equal(found.length, 1, `${file} should block`);
      assert.equal(found[0].class, expectedClass, `${file} class`);
    }
  });

  test("broadened notShipped: vendor, snapshots, stubs, fakes, docs, generated, seeds and test-framework imports do not block", () => {
    const nonShippedFiles = [
      "vendor/github.com/acme/client/auth.go",
      "third_party/sdk/client.py",
      "3rd_party/auth.js",
      "extern/tls/key.pem",
      "submodules/foo/config.yaml",
      "src/__snapshots__/auth.snap",
      "golden/response.golden",
      "stubs/db.go",
      "src/auth_stub.py",
      "src/fake_client.ts",
      "fuzz/corpus.txt",
      "perf/bench.rs",
      "test_data/keys.json",
      "integration/login.ts",
      "factories/user.rb",
      "tutorials/auth.py",
      "guides/setup.ts",
      "cookbook/connect.go",
      "playground/app.ts",
      "website/config.js",
      "README.txt",
      "CHANGELOG",
      "SECURITY.txt",
      "docs/guide.org",
      "api/v1/auth.pb.go",
      "proto/auth_pb2.py",
      "lib/auth.g.dart",
      "Auth.Designer.cs",
      "schema.gen.ts",
      "local.settings.json",
      "config.local.json",
      "settings.development.yaml",
      "Procfile.dev",
      "skaffold.yaml",
      "Tiltfile",
      "Vagrantfile",
      "kind-config.yaml",
      "charts/app/ci/test-values.yaml",
      "db/seeds/users.rb",
      "seeds/init.sql",
      ".talismanrc",
      ".whispers.yml",
    ];
    for (const file of nonShippedFiles) assert.ok(notShipped(file), `${file} should be classified as notShipped`);

    assert.equal(notShipped("src/helper.ts", "import nock from 'nock';\n"), "test");
    assert.equal(notShipped("src/helper.py", "import hypothesis\n"), "test");
    assert.equal(notShipped("internal/helper.go", 'package p\n\nimport "github.com/stretchr/testify/assert"\n'), "test");
    assert.equal(notShipped("src/Helper.java", "import org.mockito.Mockito;\n"), "test");
    assert.equal(notShipped("src/Helper.cs", "using Moq;\n"), "test");
    assert.equal(notShipped("src/Helper.php", "use Mockery;\n"), "test");
    assert.equal(notShipped("lib/helper.rb", "require 'webmock/rspec'\n"), "test");
  });

  test("source-file doc-comment fences, Python doctests, broadened URL/token/PEM placeholders do not block while real source secrets still block", () => {
    const realGh = j("ghp_", "Zq8mN2pL7vX4kR9tHw3sJ9dK2mQ7xV5cAb12");
    const realUrl = j("postgres://app:", "Qm7vT2xK9pLw", "@db.acme-corp.io:5432/app");
    const pemBegin = j("-----BEGIN ", "PRIVATE KEY-----");
    const pemEnd = j("-----END ", "PRIVATE KEY-----");
    const b64Line = j("MIIEvQIBADANBgkqhkiG9w0BAQEFAASCBKcwggSjAgEAAoIBAQC", "7o4x5K9pL2mN8");

    const tsDoc = [
      "/**",
      " * ```ts",
      ` * const token = "${realGh}";`,
      " * ```",
      " */",
      `export const LIVE = "${realGh}";`,
    ].join("\n");
    assert.deepEqual(blocking("src/client.ts", tsDoc).map((f) => f.line), [6]);

    const pyDoctest = [
      '"""Client helper.',
      `>>> connect("${realUrl}")`,
      '"""',
      `# ${realUrl}`,
    ].join("\n");
    assert.deepEqual(blocking("src/client.py", pyDoctest).map((f) => f.line), [4]);

    const safeSourceLines = [
      'const PS = "postgres://user:$env:DB_PASS@db.acme-corp.io:5432/app";',
      'fmt.Sprintf("postgres://user:%+v@db.acme-corp.io/app", pw)',
      'url = "postgres://user:%r@db.acme-corp.io/app" % pw',
      'const TLD = "postgres://app:Qm7vT2xK9pLw@sub.domain.tld:5432/app";',
      'const EXUK = "postgres://app:Qm7vT2xK9pLw@mail.example.co.uk:5432/app";',
      'const FOOBAR = "postgres://app:Qm7vT2xK9pLw@db.foo.bar:5432/app";',
      'const PH1 = "postgres://app:MyPassphrase@db.acme-corp.io:5432/app";',
      'const PH2 = "postgres://app:my_passphrase@db.acme-corp.io:5432/app";',
      'const PH3 = "postgres://app:myapikey@db.acme-corp.io:5432/app";',
      'const PH4 = "postgres://app:not-a-real-value@db.acme-corp.io:5432/app";',
      `const K1 = "${j("AKIA", "INVALID123456789")}";`,
      `const K2 = "${j("AKIA", "NOTREAL123456789")}";`,
      `const K3 = "${j("AKIA", "DEMOKEY123456789")}";`,
    ];
    for (const line of safeSourceLines) assert.deepEqual(blocking("src/app.ts", line), [], line);

    const templatedPem = [pemBegin, b64Line, "{{ .Values.key }}", pemEnd].join("\n");
    assert.deepEqual(blocking("config/tls.yaml", templatedPem), []);
  });

  test("safetyScan: skips all standard lockfiles and avoids false-positive credential_needed on test env mocks, comments, skip guards and defaults", () => {
    const dir = mkdtempSync(join(tmpdir(), "readiness-k3-"));
    try {
      const write = (rel: string, content: string) => {
        mkdirSync(dirname(join(dir, rel)), { recursive: true });
        writeFileSync(join(dir, rel), content);
      };
      const realGh = j("ghp_", "Zq8mN2pL7vX4kR9tHw3sJ9dK2mQ7xV5cAb12");
      write("package.json", JSON.stringify({ name: "k3-test", version: "1.0.0" }));
      write("Cargo.lock", `checksum = "${realGh}"\n`);
      write("go.sum", `example.com/mod v1.0.0 ${realGh}\n`);
      write("composer.lock", `{"token": "${realGh}"}\n`);
      write("Gemfile.lock", `  token: ${realGh}\n`);
      write("tests/env-mocks.test.ts", [
        "// const commented = process.env.PAYMENTS_LIVE_KEY;",
        'process.env.PAYMENTS_LIVE_KEY = "mock-value";',
        "delete process.env.PAYMENTS_LIVE_KEY;",
        "test.skipIf(!process.env.PAYMENTS_LIVE_KEY)('live', () => {});",
      ].join("\n"));
      write("tests/test_env_defaults.py", [
        '# k = os.environ.get("PAYMENTS_LIVE_KEY")',
        'os.environ["PAYMENTS_LIVE_KEY"] = "mock"',
        'del os.environ["PAYMENTS_LIVE_KEY"]',
        'k1 = os.environ.get("PAYMENTS_LIVE_KEY") or "local"',
        'k2 = os.environ.get("PAYMENTS_LIVE_KEY", default="local")',
        '@pytest.mark.skipif(not os.environ.get("PAYMENTS_LIVE_KEY"), reason="live")',
      ].join("\n"));
      write("mocks/pay.ts", "export const k = process.env.PAYMENTS_LIVE_KEY;\n");
      write("tests/needs-live.test.ts", "export const required = process.env.PAYMENTS_LIVE_KEY;\n");

      const findings = safetyScan(dir, buildProfile(dir, dir, rubric), undefined, BLOCKING, rubric.safety!.reviewSecretClasses);
      const blockingFindings = findings.filter((f) => f.blocking);
      assert.deepEqual(
        blockingFindings.map((f) => `${f.kind}:${f.file}:${f.line}`),
        ["credential_needed:tests/needs-live.test.ts:1"],
      );
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});
