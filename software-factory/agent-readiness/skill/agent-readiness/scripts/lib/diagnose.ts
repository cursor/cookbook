import { statfsSync } from "node:fs";
import { tmpdir } from "node:os";
import { LANGUAGES } from "./languages/index.ts";
import { mavenRoot } from "./languages/jvm.ts";
import { CREDENTIAL_NAME } from "./patterns.ts";
import type { Diagnosis } from "./types.ts";
import { mark } from "./marks.ts";
import { clip } from "./util.ts";

const PORTS: Record<string, string> = {
  "5432": "Postgres",
  "3306": "MySQL",
  "33060": "MySQL",
  "6379": "Redis",
  "27017": "MongoDB",
  "9200": "Elasticsearch",
  "5672": "RabbitMQ",
  "9092": "Kafka",
  "11211": "Memcached",
  "50051": "gRPC",
};

// Linux hands out ports from 32768 up (IANA's range starts at 49152) to sockets that ask for any free
// one; well-known high service ports (e.g. gRPC 50051, MySQL X 33060) stay in PORTS above.
export function isEphemeralPort(port: string): boolean {
  return !PORTS[port] && Number(port) >= 32768;
}

// The words that show the output itself named the service on a port, not just the port.
const NAMED: Record<string, RegExp> = {
  "5432": /postgres/i,
  "3306": /mysql|mariadb/i,
  "33060": /mysql|mariadb/i,
  "6379": /redis/i,
  "27017": /mongo/i,
  "9200": /elasticsearch/i,
  "5672": /rabbitmq|amqp/i,
  "9092": /kafka/i,
  "11211": /memcache/i,
  "50051": /grpc/i,
};

// How report text names the service a refused connection points at: by name only when the output
// named it, otherwise by its port.
export function serviceLabel(d: Diagnosis, unnamed: (port: string) => string): string {
  const port = d.detail.match(/port (\d+)/)?.[1];
  if (!port) return d.service ?? "a service";
  return d.serviceNamed && d.service ? `${d.service} on port ${port}` : unnamed(port);
}

// The test totals a runner prints, so the report can say "82 of 82 tests" instead of "passed", by the
// language files' readers in registry order; null when none match.
export function testCounts(output: string): { passed: number; failed: number; total: number } | null {
  const text = output.replace(/\x1b\[[0-9;?]*[ -/]*[@-~]|\x1b\][^\x07\x1b]*(?:\x07|\x1b\\)/g, "");
  for (const l of LANGUAGES) {
    const counts = l.output?.testCounts?.(text) ?? l.replay?.testCounts?.(text);
    if (counts) return counts;
  }
  return null;
}

// TLS interception, proxies and resets show up as these, not only as DNS failures. Returns what
// failed in plain words, or null.
const NETWORK: { re: RegExp; detail: string }[] = [
  { re: /There was an issue establishing a connection while requesting https?:\/\/\S+|Failed to (fetch|download) (font|`[^`\n]+` from Google Fonts)|request to https?:\/\/fonts\.(googleapis|gstatic)\.com\S* failed/i, detail: "a failed font download on the network" },
  { re: /Error when performing the request to https?:\/\/\S+|ERR_PNPM_META_FETCH_FAIL|npm (error|ERR!) network\b|YN0001[^\n]*(RequestError|getaddrinfo|ENOTFOUND|ECONNREFUSED)/, detail: "an unreachable package registry on the network" },
  // The registries of the other ecosystems, as each tool reports a refused or unreachable host. A
  // missing version reads differently (Maven's "Could not find artifact", NuGet's NU1102, Go's
  // "unknown revision", Bundler's "Could not find gem"), so it stays the repo's failure.
  // Bundler: "Bundler::HTTPError Could not fetch specs from https://rubygems.org/ ... SSL_connect
  // returned=1", or "Could not reach host index.rubygems.org. Check your network connection".
  { re: /Bundler::HTTPError|Could not fetch specs from https?:\/\/\S+|Gem::RemoteFetcher::(FetchError|UnknownHostError)|SSL_connect returned=\d|Could not reach host [\w.-]+\.\s+Check your network connection/, detail: "an unreachable package registry on the network" },
  // Composer boxes its message and wraps it mid-word, so only the curl code and URL are reliable.
  { re: /curl error (5|6|7|28|35|52|56) while downloading https?:\/\//, detail: "an unreachable package registry on the network" },
  // NuGet: "error NU1301: Unable to load the service index for source https://api.nuget.org/v3/index.json".
  { re: /\bNU1301\b|Unable to load the service index for source https?:\/\/\S+/, detail: "an unreachable package registry on the network" },
  // Maven: a transfer that failed on the connection, not on a missing artifact. With -q only the
  // last line shows; the dependency plugin is Maven's own, so failing to find it means the
  // repository wasn't reached. The Maven Wrapper downloads Maven with wget.
  { re: /Could not transfer (artifact|metadata) [^\n]* from\/to [^\n]*\(https?:\/\/[^)\s]+\): (Remote host terminated the handshake|Connection reset|Connect to [^\n]* failed|[\w.-]+(: (Name or service not known|Temporary failure in name resolution))?$)|No plugin found for prefix 'dependency' in the current project|wget: Failed to fetch https?:\/\//m, detail: "an unreachable package registry on the network" },
  // Maven while it reads the POMs, as google/gson's build extension did: the transfer error itself
  // shows only with -X, so "Failed to read artifact descriptor" is all there is. A version that
  // doesn't exist reads "The POM for ... is missing" and "could not be resolved" instead.
  { re: /Failed to read artifact descriptor for \S+/, detail: "an unreachable package registry on the network" },
  // Gradle: "Could not GET 'https://repo.maven.apache.org/...'"; a missing version is "Could not find".
  { re: /Could not GET '[^']+'/, detail: "an unreachable package registry on the network" },
  // Go: `Get "https://proxy.golang.org/...": EOF`, or a dial, TLS or reset error after the URL.
  { re: /Get "https?:\/\/[^"]+": (EOF|dial tcp|net\/http: TLS handshake timeout|read tcp [^\n]*connection reset|tls: |x509: )/, detail: "an unreachable package registry on the network" },
  { re: /java\.net\.(UnknownHostException|ConnectException|NoRouteToHostException)|Remote host terminated the handshake|java\.net\.SocketException: (Connection reset|Network is unreachable)/, detail: "a network connection failed" },
  // uv and other Rust tools: "Caused by: dns error" / "failed to lookup address information: Try again".
  { re: /failed to lookup address information|Caused by: dns error/, detail: "it tried to reach the network" },
  { re: /\bcurl: \((5|6|7|28|35|52|56)\)/, detail: "it tried to reach the network" },
  { re: /ProxyError|407 Proxy Authentication|tunneling socket could not be established|(?:http|https|socks\d?|network|connect(?:ing)?\s+to(?:\s+the)?)\s+proxy[^\n]{0,40}(?:refused|error|failed)|(?<![\w-])proxy\s+(?:connection|connect|tunnel|request|server|handshake|auth(?:entication)?|timeout)\s*(?:refused|error|failed|timed out)|(?<![\w-])proxy\s+(?:refused|error|failed)\b/i, detail: "a proxy error on the network" },
  // uv and other reqwest clients: "error sending request for url (https://files.pythonhosted.org/...)"
  // ending in "tls handshake eof", which is a host that dropped the connection, not a bad certificate.
  { re: /error sending request for url[\s\u2502|]*\(https?:\/\/[^)\s]+\)(?![\s\S]*(invalid peer certificate|UnknownIssuer|certificate verify failed))/, detail: "an unreachable package registry on the network" },
  { re: /CERT_|certificate verify failed|invalid peer certificate|unable to (get|verify) (the )?(local issuer|first) certificate|self[- ]signed certificate|SSLError|SSL: [A-Z_]+|ERR_SSL|SSL routines|tlsv1 alert|TLS handshake|Client network socket disconnected before secure TLS/i, detail: "a TLS or certificate error on the network" },
  { re: /ENOTFOUND|EAI_AGAIN|getaddrinfo|Temporary failure in name resolution|Could not resolve host|no such host|Name or service not known/, detail: "it tried to reach the network" },
  { re: /ECONNRESET|ETIMEDOUT|ENETUNREACH|EHOSTUNREACH|Network is unreachable|socket hang up|\bfetch failed\b|Connection reset by peer|Failed to connect to|Max retries exceeded with url|NewConnectionError|ReadTimeoutError|request to https?:\/\/\S+ failed|ECONNREFUSED (?!127\.0\.0\.1|::1|localhost)[\d.]+:\d+|All attempts to connect to [\w.-]+ failed/, detail: "a network connection failed" },
];

// A home or cache directory the audit's user can't write, such as one a setup step run as root
// left behind. Poetry reports it as "All attempts to connect to pypi.org failed" with the
// PermissionError only in its verbose output; npm says its cache holds root-owned files.
const PERMISSION = /\bEACCES\b|\bEPERM\b|PermissionError|Permission denied/;
const HOME_OR_CACHE = /(\/tmp\/home\b|\/root\b|\/home\/[^/\s'"\u2018\u2019\u201c\u201d\x60]+\/\.|\.cache\/|\/\.npm\b|\/\.bun\/|\/\.yarn\/berry|pypoetry|corepack|ms-playwright|\/\.local\/)/;

export function permissionLimit(output: string): string | null {
  const text = output.replace(/\x1b\[[0-9;]*m/g, "");
  if (/cache folder contains root-owned files/.test(text)) return "the npm cache in the home directory belongs to another user";
  if (/Connection broken: PermissionError\(13/.test(text)) return "a permission error on a cache or home directory, which the tool reported as a failed connection";
  const lines = text.split("\n");
  for (let i = 0; i < lines.length; i++) {
    if (!PERMISSION.test(lines[i])) continue;
    const near = lines.slice(Math.max(0, i - 2), i + 5).join("\n");
    const path = near.match(new RegExp(String.raw`(?:^|[\s'"\u2018\u2019\u201c\u201d\x60=(])(\/[^\s'",)\u2018\u2019\u201c\u201d\x60]*${HOME_OR_CACHE.source}[^\s'",)\u2018\u2019\u201c\u201d\x60]*)`, "m"))?.[1];
    if (path) return `the audit's user can't write ${path.replace(/[:.]+$/, "")}, a home or cache directory`;
  }
  return null;
}

// The Python the image has doesn't satisfy the project's requires-python, as pip, uv and Poetry say it.
export function pythonMismatch(output: string): string | null {
  const m =
    output.match(/requires a different Python: [\d.]+ not in '([^']+)'/) ??
    output.match(/No interpreter found for Python ([^\s]+)/) ??
    output.match(/current Python version \([\d.]+\) does not satisfy Python([^\s,]+)/) ??
    output.match(/Python version [\d.]+ is not supported by the project \(([^)]+)\)/) ??
    output.match(/Current Python version \([\d.]+\) is not allowed by the project \(([^)]+)\)/);
  return m ? `Python ${m[1].replace(/^\s*/, "")} is not installed` : null;
}

// Playwright's browsers are a separate download (`playwright install`) that the image doesn't have.
const PLAYWRIGHT = /Executable doesn't exist at [^\n]*ms-playwright|Looks like Playwright (?:Test or Playwright )?was just installed or updated|Please run the following command to download new browsers/;

export function networkFailure(output: string, phase?: string): string | null {
  return NETWORK.find((n) => n.re.test(output))?.detail ?? mirrorRefused(output, phase);
}

const REGISTRY_UNREACHABLE = "an unreachable package registry on the network";

// Package registries and mirrors by host: the public ones, and private ones named like them.
const REGISTRY_HOST = /(^|\.)(registry\.npmjs\.org|registry\.yarnpkg\.com|repo\.yarnpkg\.com|pypi\.org|files\.pythonhosted\.org|repo\.maven\.apache\.org|repo1\.maven\.org|maven\.google\.com|dl\.google\.com|plugins\.gradle\.org|services\.gradle\.org|jitpack\.io|oss\.sonatype\.org|repo\.spring\.io|api\.nuget\.org|proxy\.golang\.org|sum\.golang\.org|rubygems\.org|index\.crates\.io|static\.crates\.io|repo\.packagist\.org)$|^(registry|npm|pypi|maven|nexus|artifactory|nuget|gems|proxy)\./;

// A build tool's own fetch of a dependency or plugin, as Maven, Gradle and pip name the URL. Test
// code that calls a registry's API itself is a test that needs the network, so a bare URL or host
// in the output never counts.
const REGISTRY_FETCH = [
  /Could not transfer (?:artifact|metadata) [^\n]*? from\/to [\w.-]+ \((https?:\/\/[^)\s]+)\)/,
  /Could not (?:GET|HEAD|get resource) '(https?:\/\/[^']+)'/,
  /Could not fetch URL (https?:\/\/[^\s:]+)/,
];

function hostOf(url: string | undefined): string | null {
  if (!url) return null;
  try {
    return new URL(url.replace(/[:.,;)'"]+$/, "")).hostname;
  } catch {
    return null;
  }
}

// The package registry a build tool was fetching from when it failed, or null when the failure
// isn't a build tool's fetch.
export function registryFetch(output: string, phase?: string): string | null {
  for (const re of REGISTRY_FETCH) {
    const m = output.match(re);
    if (m) return hostOf(m[1]) ?? "a package registry";
  }
  // Some of these name any URL, such as Go's `Get "<url>": dial tcp`, which a test's own HTTP call
  // prints too; then only a registry's host counts.
  const hit = NETWORK.find((n) => n.detail === REGISTRY_UNREACHABLE && n.re.test(output));
  if (hit) {
    const url = hit.re.exec(output)?.[0].match(/https?:\/\/[^\s"')]+/)?.[0];
    if (!url) return "a package registry";
    const host = hostOf(url);
    if (host && REGISTRY_HOST.test(host)) return host;
  }
  const mirror = mirrorRefused(output, phase);
  return mirror ? (mirror.match(/ from ([^)\s]+)\)$/)?.[1] ?? "a package registry") : null;
}

// Registries anyone can read: a package they don't have is a typo or a missing version, the repo's own.
const PUBLIC_REGISTRY = /^(registry\.npmjs\.org|registry\.yarnpkg\.com|repo\.yarnpkg\.com|pypi\.org|files\.pythonhosted\.org|repo\.maven\.apache\.org|repo1\.maven\.org|maven\.google\.com|dl\.google\.com|plugins\.gradle\.org|jitpack\.io|(s01\.)?oss\.sonatype\.org|repo\.spring\.io|api\.nuget\.org|proxy\.golang\.org|sum\.golang\.org|github\.com)$/;
const publicUrl = (url: string) => {
  try {
    const u = new URL(url);
    return PUBLIC_REGISTRY.test(u.hostname) || (/maven-central|maven2\/?$/.test(u.pathname) && /(^|\.)(googleapis|google)\.com$/.test(u.hostname));
  } catch {
    return false;
  }
};

// A registry that answers "not found" for a package it would show to someone with the credential:
// npmjs.org does that for a scoped private package, and an internal Nexus, Artifactory, NuGet feed
// or Python index does it without a token. Returns the package, or null. A missing version or an
// unscoped package on a public registry stays the repo's failure.
export function privatePackage(output: string): string | null {
  // npm: "404 Not Found - GET https://registry.npmjs.org/@acme%2fwidgets"; pnpm: "ERR_PNPM_FETCH_404  GET <url>"; yarn: "<url>: Not found"
  for (const m of output.matchAll(/(?:\b404\b[^\n]*?|ERR_PNPM_FETCH_404\s+)GET (https?:\/\/[^\s:]+)|"(https?:\/\/[^\s"]+): Not found"/gi)) {
    const url = (m[1] ?? m[2]).replace(/[.,;)]+$/, "");
    const name = decodeURIComponent(url.replace(/^https?:\/\/[^/]+\//, "")).replace(/\/-\/.*$/, "");
    if (name.startsWith("@") || !publicUrl(url)) return name || url;
  }
  // Maven: "Could not find artifact com.acme:widgets:jar:1.0 in internal (https://nexus.acme.corp/...)"
  const maven = output.match(/Could not find artifact (\S+) in [\w.-]+ \((https?:\/\/[^)\s]+)\)/);
  if (maven && !publicUrl(maven[2])) return maven[1];
  // NuGet: "NU1101: Unable to find package Acme.Widgets. No packages exist with this id in source(s): nuget.org, AcmeFeed"
  const nuget = output.match(/\bNU1101\b[^\n]*?Unable to find package ([\w.-]+)\.[^\n]*?source\(s\): ([^\n]+)/);
  if (nuget && nuget[2].split(/,\s*/).some((s) => !/^nuget\.org$/i.test(s.trim()))) return nuget[1];
  // pip: "Looking in indexes: https://pypi.org/simple, https://pypi.acme.corp/simple" and "(from versions: none)"
  const pip = output.match(/Could not find a version that satisfies the requirement ([\w.\-[\]]+)[^\n]*\(from versions: none\)/);
  const indexes = output.match(/Looking in (?:indexes|links): ([^\n]+)/)?.[1].split(/,\s*/) ?? [];
  if (pip && indexes.some((u) => !publicUrl(u.trim()))) return pip[1];
  // Go: a module behind a private host, which the proxy can't see and git can't reach without a login.
  const go = output.match(/go: (?:downloading )?([\w.-]+\.[a-z]{2,}\/\S+?)@\S+: [^\n]*(terminal prompts disabled|could not read Username|410 Gone|404 Not Found)/);
  if (go && (/terminal prompts|Username/.test(go[2]) || !/^(github\.com|gitlab\.com|bitbucket\.org|golang\.org|google\.golang\.org|gopkg\.in|go\.uber\.org|k8s\.io|sigs\.k8s\.io|cloud\.google\.com)\//.test(go[1]))) return go[1];
  return null;
}

// A package mirror or registry answering an HTTP error, such as apt's "403  Forbidden" from
// deb.debian.org behind a firewall, or a 5xx or rate limit from npm or PyPI. 401 is missing registry
// credentials and 404 can be a typo in the repo's own dependencies, so neither is here.
const STATUS = String.raw`(?<status>403|407|429|5\d\d)`;
const URL_ = String.raw`(?<url>https?:\/\/[^\s"'\\]+)`;
const REASON = String.raw`(?:Forbidden|Proxy Authentication Required|Too Many Requests|Internal Server Error|Bad Gateway|Service Unavailable|Gateway Time-?out|Client Error|Server Error)`;
const MIRROR: RegExp[] = [
  // apt: "E: Failed to fetch <url>  403  Forbidden [IP: ...]"; yarn: "<url>: Request failed \"403 Forbidden\""
  new RegExp(String.raw`${URL_}[^\n]*?[\s"]${STATUS}\s+${REASON}`),
  // apt update: "Err:1 <url> bookworm InRelease" with "  403  Forbidden" on the next line
  new RegExp(String.raw`Err:\d+\s+${URL_}[^\n]*\n\s+${STATUS}\s+${REASON}`),
  // npm: "403 Forbidden - GET <url>"; requests: "403 Client Error: Forbidden for url: <url>"
  new RegExp(String.raw`\b${STATUS}\b[^\n]{0,40}?${REASON}[^\n]*?${URL_}`),
  // pip: "HTTP error 403 while getting <url>"; pnpm: "ERR_PNPM_FETCH_403  GET <url>"
  new RegExp(String.raw`(?:HTTP error ${STATUS} while getting|ERR_PNPM_FETCH_${STATUS.replace("status", "pnpm")}\s+GET)\s+${URL_}`),
  // Maven 3.9: "Could not transfer artifact <gav> from/to central (<url>): status code: 429, reason phrase: Too Many Requests (429)",
  // for a dependency or a plugin; Maven 3.8 and older: "Failed to transfer file <url> with status code 503" or "Return code is: 503".
  new RegExp(String.raw`from\/to [\w.-]+ \(${URL_}\): status code: ${STATUS}\b`),
  new RegExp(String.raw`Failed to transfer file:? ${URL_}[^\n]*?(?:with status code|Return code is:) ${STATUS}\b`),
  // The Maven Wrapper and other JVM downloaders: "Server returned HTTP response code: 429 for URL: <url>".
  new RegExp(String.raw`Server returned HTTP response code: ${STATUS} for URL: ${URL_}`),
];

export function mirrorRefused(output: string, phase?: string): string | null {
  for (const re of MIRROR) {
    const globalRe = new RegExp(re.source, re.flags.includes("g") ? re.flags : `${re.flags}g`);
    for (const m of output.matchAll(globalRe)) {
      if (!m.groups) continue;
      let host = "the mirror";
      try {
        host = new URL(m.groups.url.replace(/[:.,;)]+$/, "")).hostname;
      } catch {
        // keep the generic name
      }
      // Loopback servers during test runs (e.g. Go httptest servers on 127.0.0.1) are test
      // fixtures, not external package mirrors refusing a download. Keep private mirrors
      // (*.internal, *.local) and install-phase local registries (e.g. Verdaccio on 127.0.0.1).
      if (phase === "test" && LOOPBACK_HOST.test(host)) continue;
      return `a package mirror refusing the download (HTTP ${m.groups.status ?? m.groups.pnpm} from ${host})`;
    }
  }
  return null;
}

// Node, TypeScript and Python name a missing module one way; bundlers and Vite another. The first
// group that matched is the module.
export const PYTHON_MISSING_MODULE = /(?:ModuleNotFoundError|ImportError): No module named ['"]?[\w.-]+['"]?|python[\d.]*: No module named [\w.-]+/;

export function missingModuleName(d: Diagnosis | null | undefined): string | null {
  if (d?.cause !== "missing_module") return null;
  return d.detail.match(/^module (.+) is missing$/)?.[1] ?? null;
}

const MISSING_MODULE = [
  /Cannot find (?:module|package) '([^'\n]+)'/,
  /(?:ModuleNotFoundError|ImportError): No module named ['"]([^'"\n]+)['"]/,
  /(?:ModuleNotFoundError|ImportError): No module named ([\w.-]+)/,
  /python[\d.]*: No module named ([\w.-]+)/,
  /ERR_MODULE_NOT_FOUND[^\n']*'([^'\n]+)'/,
  /Failed to load url ([^\s(\n]+)(?:\s*\(resolved id:\s*([^)\n]+)\))?/i,
  /Could not resolve ["']([^"'\n]+)["']/,
  /[Ff]ailed to resolve (?:entry for package|import) ["']([^"'\n]+)["']/,
  /Module not found: Error: Can't resolve '([^'\n]+)'/,
  /["']([^"'\n]+)["'] is imported by [^\n]+, but could not be resolved/,
  /Missing ["'][^"'\n]+["'] specifier in ["']([^"'\n]+)["'] package/,
];

// Check marks as escapes: U+2714 is an emoji code point, which the skill's files never contain.
const PASSED_LINE = /^\s*(ok \d+\b|[\u2713\u2714\u221a]|PASS\s|PASSED\b|--- PASS:|test [^\n]* \.\.\. ok$)/;

// Extract only failing Go test and package blocks so stdout/stderr from passing Go tests
// (e.g. a passing test logging `localhost:8002` or `connection refused` on a closed ephemeral port)
// never enters `failingPart()` or `outputTail()`.
function extractGoFailingPart(lines: string[]): string | null {
  if (!lines.some((l) => /^--- FAIL: |^FAIL\t/.test(l))) return null;
  const out: string[] = [];
  let current: string[] = [];
  let pkgBuf: string[] = [];
  let buildBuf: string[] = [];
  let inRun = false;
  let inFailBody = false;
  let inBuildErr = false;
  let sawPanic = false;
  let pkgSawTestFail = false;
  for (const line of lines) {
    if (/^=== (?:RUN|CONT)\s/.test(line)) {
      if (sawPanic && current.length) out.push(...current);
      current = [line];
      inRun = true;
      inFailBody = false;
      inBuildErr = false;
      sawPanic = false;
      continue;
    }
    if (/^=== PAUSE\s/.test(line)) {
      inBuildErr = false;
      continue;
    }
    if (/^\s*--- (?:PASS|SKIP): /.test(line)) {
      if (/^--- (?:PASS|SKIP): /.test(line)) {
        current = [];
        inRun = false;
        inFailBody = false;
        inBuildErr = false;
        sawPanic = false;
      } else if (inRun) {
        current.push(line);
      }
      continue;
    }
    if (/^\s*--- FAIL: /.test(line)) {
      inBuildErr = false;
      if (inRun) {
        current.push(line);
        if (/^--- FAIL: /.test(line)) {
          out.push(...current);
          current = [];
          inRun = false;
          inFailBody = true;
          sawPanic = false;
          pkgSawTestFail = true;
        }
      } else {
        out.push(line);
        inFailBody = true;
        pkgSawTestFail = true;
      }
      continue;
    }
    if (/^FAIL\t/.test(line) || /^FAIL\s*$/.test(line)) {
      if (buildBuf.length) {
        out.push(...buildBuf);
        buildBuf = [];
      }
      if (current.length) {
        out.push(...current);
        current = [];
      }
      if (!pkgSawTestFail && pkgBuf.length) {
        out.push(...pkgBuf);
      }
      pkgBuf = [];
      inRun = false;
      inFailBody = false;
      inBuildErr = false;
      sawPanic = false;
      if (/^FAIL\t/.test(line)) pkgSawTestFail = false;
      out.push(line);
      continue;
    }
    if (/^ok\s*\t|^PASS\s*$|\?\s+\S+\s+\[no test files\]/.test(line)) {
      current = [];
      pkgBuf = [];
      buildBuf = [];
      inRun = false;
      inFailBody = false;
      inBuildErr = false;
      sawPanic = false;
      pkgSawTestFail = false;
      continue;
    }
    if (/^panic: /.test(line)) sawPanic = true;
    if (inRun) {
      current.push(line);
    } else if (inFailBody && /^\s+/.test(line)) {
      out.push(line);
    } else {
      inFailBody = false;
      if (/^#\s+\S+/.test(line)) {
        inBuildErr = true;
        buildBuf.push(line);
      } else if (inBuildErr) {
        if (line.trim() === "") inBuildErr = false;
        else buildBuf.push(line);
      } else if (sawPanic) {
        out.push(line);
      } else if (line.trim() !== "") {
        pkgBuf.push(line);
      }
    }
  }
  if (buildBuf.length) out.push(...buildBuf);
  if (sawPanic && current.length) out.push(...current);
  const kept = out.filter((l) => !PASSED_LINE.test(l));
  return kept.length ? kept.join("\n") : null;
}

// The part of the output that explains the failure: the TAP `not ok` blocks, Go failing test/package
// blocks, the first failing jest, vitest or pytest section, or else the output without the lines of
// tests that passed, so a passing test named "handles network errors" never reads as a network failure.
export function failingPart(output: string): string {
  const lines = output.split("\n");
  const blocks: string[] = [];
  for (let i = 0; i < lines.length; i++) {
    const head = lines[i].match(/^(\s*)not ok \d+/);
    if (!head) continue;
    const indent = head[1].length;
    const block = [lines[i]];
    while (i + 1 < lines.length) {
      const next = lines[i + 1];
      if (next.trim() !== "" && (next.match(/^\s*/)?.[0].length ?? 0) <= indent) break;
      block.push(next);
      i++;
    }
    blocks.push(block.join("\n"));
  }
  if (blocks.length) return blocks.join("\n");
  const goFail = extractGoFailingPart(lines);
  if (goFail !== null) return goFail;
  // Do not slice off pnpm 12's `Error: ERR_PNPM_...` header above its `× installing dependencies` tree line.
  const section = lines.findIndex((l) => /^\s*(FAIL |\u25cf\s|[\u00d7\u2717\u2715]\s(?!installing\b)|=+ (FAILURES|ERRORS) =+$)/.test(l));
  const kept = (section >= 0 ? lines.slice(section) : lines).filter((l) => !PASSED_LINE.test(l));
  return kept.join("\n");
}

// Tools wrap long messages across lines and inside JSON strings; matching runs on a copy with the
// lines joined as well as on the lines themselves.
function unwrap(text: string): string {
  return text.replace(/\\n/g, "\n").replace(/^[\s│|>]+/gm, (m) => m.replace(/[│|>]/g, "")).replace(/\s*\n\s*/g, " ");
}

export const BUNDLE_GAP = "is not installed by bundle install";

const DATA_EXT = /\.(?:py|js|ts|json|ya?ml|toml|txt|csv|xml|html|md|ini|cfg|env|lock|log|sql)$/i;

// A tool or setting this machine lacks, as package managers, Node and git say it.
function toolchainGap(text: string): string | null {
  const env = text.match(/env: ['‘"]?([\w.+-]+)['’"]?: No such file or directory/);
  if (env) return `${env[1]} is not installed`;
  const spawn =
    text.match(/\bspawn(?:Sync)?\s+([\w.+-]+)\s+ENOENT\b/) ??
    text.match(/\bENOENT:\s+no such file or directory,\s+spawn(?:Sync)?\s+['"]?([\w.+-]+)['"]?/i);
  if (spawn) return `${spawn[1]} is not installed`;
  // Ruby starting a program that isn't there, as pandoc-ruby does for sinatra's PandocTest. A missing
  // file reads the same, so only one whose backtrace starts a process counts.
  const rubySpawn = text.match(/(?:Errno::ENOENT: )?No such file or directory - ([A-Za-z][\w+-]*)(?: \(Errno::ENOENT\))?[ \t]*\n(?:[^\n]*\n){0,2}?[^\n]*in '(?:Process\.spawn|Kernel#(?:spawn|system|exec|`)|Open3\.\w+|IO\.popen)'/);
  if (rubySpawn) return `${rubySpawn[1]} is not installed`;
  const pySpawn = text.match(/(?:subprocess\.py[^\n]*|in _execute_child\b)[\s\S]{0,600}?\bFileNotFoundError:\s*\[Errno 2\]\s*No such file or directory:\s*['"]([A-Za-z][\w.+-]*)['"]/);
  if (pySpawn && !DATA_EXT.test(pySpawn[1])) return `${pySpawn[1]} is not installed`;
  const goExec = text.match(/\bexec:\s*"([A-Za-z][\w.+-]*)":\s*executable file not found in \$PATH/);
  if (goExec) return `${goExec[1]} is not installed`;
  const javaExec = text.match(/\bCannot run program "([A-Za-z][\w.+-]*)"[^\n]*?:\s*error=2,\s*No such file or directory/);
  if (javaExec) return `${javaExec[1]} is not installed`;
  const dotnetExec = text.match(/\bAn error occurred trying to start process '([A-Za-z][\w.+-]*)'[^\n]*?No such file or directory/);
  if (dotnetExec) return `${dotnetExec[1]} is not installed`;
  // `bundle exec` for a gem the install left out: Bundler is there, the gem isn't in the bundle.
  const notBundled = text.match(/\bbundler: command not found: ([\w.+-]+)/);
  if (notBundled) return `${notBundled[1]} ${BUNDLE_GAP}`;
  // Composer: "require ext-mongodb ^2.5 -> it is missing from your system", or a PHP version
  // constraint the container's PHP doesn't satisfy (in composer install or platform_check.php).
  const ext = text.match(/\bext-([\w-]+)\b[^\n]*?it is missing from your system/);
  if (ext) return `PHP's ${ext[1]} extension (ext-${ext[1]}) is not installed`;
  const phpVer =
    text.match(/\brequires php ([^\n]+?)\s*(?:->|but)\s*your php version \([\d.]+\) does not satisfy that requirement/i) ??
    text.match(/Your Composer dependencies require a PHP version "([^"]+)"/);
  if (phpVer) return `PHP ${phpVer[1].trim()} is not installed`;
  // A Gradle toolchain the image's JDK doesn't satisfy, as moshi's languageVersion=21 under JDK 17.
  const jdk = text.match(/(?:Cannot find a Java installation on your machine[^\n]*?matching|No matching toolchains found for requested specification): \{languageVersion=(\d+)/);
  if (jdk) return `JDK ${jdk[1]} is not installed`;
  // A global.json SDK pin, such as a prerelease only the repo's own build script installs, that the
  // image's SDK doesn't satisfy; NETSDK1045 is a target framework newer than the SDK.
  const sdkPin = text.match(/A compatible (?:installed )?\.NET (?:Core )?SDK (?:for global\.json version:? \[?([\w.-]+?)\]?(?: from \S+)? )?was not found/);
  if (sdkPin) return `.NET SDK ${sdkPin[1] ?? text.match(/Requested SDK version: ([\w.-]+)/)?.[1] ?? "pinned in global.json"} is not installed`;
  const target = text.match(/NETSDK1045: The current \.NET SDK does not support targeting \.NET (?:Core )?(\d+(?:\.\d+)*)/);
  if (target) return `a .NET SDK that targets .NET ${target[1]} is not installed`;
  // guzzlehttp/test-server starts its server with node and, when node is missing, says only that it
  // can't reach it.
  if (/Unable to contact node\.js server/.test(text)) return "node is not installed";
  const pnpmNode = text.match(/This version of pnpm requires at least Node\.js v?([\d.]+)/);
  if (pnpmNode) return `Node ${pnpmNode[1]} or later is not installed`;
  // `npm warn EBADENGINE Unsupported engine` is a non-fatal warning unless engine-strict turns it
  // into `npm error code EBADENGINE` / `npm ERR! notsup`, OR unless the current Node/npm runtime is
  // strictly older than the package's declared `required` npm/node engines (e.g. npm 10 failing with
  // EUSAGE lockfile parse drift on a repo requiring npm 11 / Node 24). Do not let an irrelevant
  // warning (such as Node 22 > required ^20) mask an explicit `EUSAGE`, `ERESOLVE`, `E401`, or `128`.
  const ebadBlock = text.match(/Unsupported engine[\s\S]{0,400}/)?.[0] ?? null;
  const ebadReqNode = ebadBlock?.match(/required:\s*\{[^}]*\bnode:\s*['"]([^'"]+)['"]/)?.[1] ?? null;
  const ebadReqNpm = ebadBlock?.match(/required:\s*\{[^}]*\bnpm:\s*['"]([^'"]+)['"]/)?.[1] ?? null;
  const ebadCurNode = ebadBlock?.match(/current:\s*\{[^}]*\bnode:\s*['"]v?(\d+(?:\.\d+)*)['"]/)?.[1] ?? null;
  const ebadCurNpm = ebadBlock?.match(/current:\s*\{[^}]*\bnpm:\s*['"]v?(\d+(?:\.\d+)*)['"]/)?.[1] ?? null;
  const minMajorOf = (req: string | null): number | null => {
    if (!req) return null;
    const trimmed = req.trim();
    if (/^</.test(trimmed)) return null;
    const m = trimmed.match(/^(?:>=|\^|~|=|v)?\s*(\d+)/);
    return m ? Number(m[1]) : null;
  };
  const curMajorOf = (v: string | null): number | null => {
    const m = v?.match(/(\d+)/);
    return m ? Number(m[1]) : null;
  };
  const reqNpmMajor = minMajorOf(ebadReqNpm);
  const curNpmMajor = curMajorOf(ebadCurNpm);
  const reqNodeMajor = minMajorOf(ebadReqNode);
  const curNodeMajor = curMajorOf(ebadCurNode);
  const npmMajorOlder = Boolean(reqNpmMajor !== null && curNpmMajor !== null && curNpmMajor < reqNpmMajor);
  const nodeMajorOlder = Boolean(reqNodeMajor !== null && curNodeMajor !== null && curNodeMajor < reqNodeMajor);
  const explicitFatalEbadengine = /npm\s+(?:error|ERR!)\s+(?:code\s+EBADENGINE\b|notsup\b)/i.test(text);
  const fatalNpmOther =
    /npm\s+(?:error|ERR!)\s+code\s+(?:E(?!BADENGINE\b)[A-Z0-9_]+|128)\b/.test(text) &&
    !explicitFatalEbadengine &&
    !(npmMajorOlder && /npm\s+(?:error|ERR!)\s+code\s+EUSAGE\b/.test(text)) &&
    !(nodeMajorOlder && npmMajorOlder && /npm\s+(?:error|ERR!)\s+code\s+ERESOLVE\b/.test(text));
  const nodeEngineMismatch =
    !fatalNpmOther &&
    Boolean(ebadReqNode) &&
    (nodeMajorOlder || !ebadCurNode || (explicitFatalEbadengine && !npmMajorOlder));
  const engine =
    text.match(/The engine "node" is incompatible with this module\. Expected version "([^"]+)"/) ??
    (nodeEngineMismatch ? text.match(/Unsupported engine[\s\S]{0,200}?required: \{[^}]*node: ['"]([^'"]+)['"]/) : null) ??
    text.match(/ERR_PNPM_UNSUPPORTED_ENGINE[\s\S]{0,200}?Expected version: ([^\n]+)/);
  if (engine) return `Node ${engine[1].trim()} is not installed`;
  if (!fatalNpmOther && npmMajorOlder && ebadReqNpm) return `npm ${ebadReqNpm.trim()} is not installed`;
  // Corepack fetched a release it can't start, as an older corepack does with pnpm 12, which ships
  // without bin/pnpm.cjs; with no packageManager pin it fetches the newest.
  const fetched = text.match(/Cannot find module '[^'\n]*\/corepack\/v\d+\/(\w+)\/([\w.+-]+)\/[^'\n]*'/);
  if (fetched) return `a corepack that can run ${fetched[1]} ${fetched[2]} is not installed`;
  const corepack = text.match(/This project is configured to use (\w+)(?: because [^\n]*)?/) ?? text.match(/Usage Error: This project's package\.json defines "packageManager": "(\w+)@/);
  if (corepack) return `${corepack[1]} is not installed`;
  // Rust MSRV / edition2024 / Cargo.lock v4 mismatch: Cargo / rustc on this machine is too old for the crate graph.
  if (/feature [`'"]edition2024[`'"] is required|the Cargo feature called [`'"]edition2024[`'"]/i.test(text)) {
    const req = text.match(/requires rustc ([\d.]+)/i)?.[1];
    return `Rust ${req ?? "1.85"} or later (edition2024) is not installed`;
  }
  if (/lock file version [`'"]?4[`'"]? (?:was found, but this version of Cargo does not understand|requires [`'"]?-Znext-lockfile-bump)/i.test(text)) {
    return "Rust 1.82 or later (Cargo.lock v4) is not installed";
  }
  const rustMsrv = text.match(/cannot be built because it requires rustc ([\d.]+) or newer/i) ?? text.match(/rustc [\d.]+ is not supported by the following packages?[\s\S]{0,300}?requires rustc ([\d.]+)/i);
  if (rustMsrv) return `Rust ${rustMsrv[1]} or later is not installed`;
  if (/Please tell me who you are|Author identity unknown|unable to auto-detect email address/.test(text)) return "git has no user identity (user.name and user.email) on this machine";
  return null;
}

// The first error a compiler reports, rather than the build tool's tally ("2 Error(s)", "BUILD
// FAILURE"): C#'s "Orders.cs(5,80): error CS0103: ...", without MSBuild's trailing [project]; the
// first "[ERROR] /path/X.java:[l,c] ..." after Maven's "COMPILATION ERROR"; kotlinc's
// "e: file:///.../X.kt:l:c ...".
export function compilerError(output: string): string | null {
  const cs = output.match(/^\s*(\S[^\n]*?: error CS\d{4}: [^\n]*?)(?:\s+\[[^\]\n]+\])?\s*$/m);
  if (cs) return cs[1].trim();
  const maven = output.match(/COMPILATION ERROR[^\n]*\n(?:[^\n]*\n)*?\[ERROR\] (\S+\.(?:java|kt|groovy|scala):\[\d+,\d+\][^\n]*)/);
  if (maven) return maven[1].trim();
  const kotlin = output.match(/^e: ((?:file:\/\/)?\S+\.kts?:\d+:\d+ [^\n]+)$/m);
  if (kotlin) return kotlin[1].trim();
  const ty = output.match(/^error\[([a-z0-9-]+)\]: ([^\n]+)\n\s*-->\s*(\S+:\d+:\d+)/m);
  if (ty) return `${ty[3]}: error[${ty[1]}]: ${ty[2].trim()}`;
  const goLinker = output.match(/^(runtime\.main_main[^\n]*function main is undeclared in the main package|[^\n]*build constraints exclude all Go files in \S+)/m);
  if (goLinker) return goLinker[1].trim();
  return null;
}

// A remote-tracking ref or remote the audit's clean copy doesn't have (no git remote is configured,
// and non-default remote refs aren't fetched), so "origin/v2/main", "upstream/main" and the like
// may not resolve there.
const REF = String.raw`["'\`]?((?:origin|upstream)\/[\w.\/-]*[\w-]|[\w.-]+\/main|[\w.-]+\/master)["'\`]?`;
const MISSING_REF: RegExp[] = [
  new RegExp(String.raw`(?:cannot resolve|could not resolve|can't resolve|unable to resolve)\s+${REF}`, "i"),
  new RegExp(String.raw`${REF}\s+is not available`, "i"),
  new RegExp(String.raw`Failed to find where HEAD diverged from\s+${REF}`, "i"),
  new RegExp(String.raw`(?:fatal: )?(?:ambiguous argument|bad revision|unknown revision|Not a valid object name)\s+${REF}`, "i"),
  new RegExp(String.raw`fatal: '(origin|upstream)' does not appear to be a git repository|fatal: No such remote '?(origin|upstream)'?`, "i"),
];

// A historical commit SHA or ancestor revision absent from a shallow checkout
// (e.g. `git show <sha>:<file>` or `git diff HEAD~1` on a CI fetch-depth: 1 clone).
const HISTORY_REF = String.raw`(?:[0-9a-f]{7,64}|HEAD(?:~\d+|\^+\d*|@\{\d+\}))`;
const HISTORY_OBJ = String.raw`["'\`]?(${HISTORY_REF}(?:\.\.\.?(?:${HISTORY_REF}|HEAD))?|HEAD\.\.\.?${HISTORY_REF})(?::[^\s"'\`]+)?["'\`]?`;
const MISSING_HISTORY: RegExp[] = [
  new RegExp(String.raw`fatal:\s*invalid object name\s+${HISTORY_OBJ}\.?`, "i"),
  new RegExp(String.raw`fatal:\s*bad object\s+${HISTORY_OBJ}\.?`, "i"),
  new RegExp(String.raw`(?:fatal:\s*)?(?:ambiguous argument|bad revision|unknown revision|Not a valid object name)\s+${HISTORY_OBJ}(?:[:.\s]|$)`, "i"),
  /fatal:\s*path\s+'[^'\n]+'\s+exists on disk,\s+but not in\s+'([0-9a-f]{40,64})'/i,
];

export function missingRef(output: string): string | null {
  for (const re of MISSING_REF) {
    const m = output.match(re);
    if (m) return `the clean copy has no ${m.slice(1).find(Boolean) ?? "remote"} ref; it has no configured git remote`;
  }
  for (const re of MISSING_HISTORY) {
    const m = output.match(re);
    if (m) return `the clean copy does not have git object ${m.slice(1).find(Boolean) ?? "from history"}; the checkout has shallow git history`;
  }
  return null;
}

// An interactive prompt: arrow-key pickers and y/N questions.
const PROMPT = /↑\/↓ to navigate|Use arrow keys|\(y\/N\)\s*$|\[y\/N\]\s*$/m;

// Leaf failing test names from TAP (`node --test` and TAP 13 runners). When nested subtests fail,
// Node prints an outer `not ok` block with `type: 'suite'`; prefer leaf test names over suite wrappers.
function tapFailingTests(output: string): string[] {
  const lines = output.split("\n");
  const found: { name: string; isSuite: boolean }[] = [];
  for (let i = 0; i < lines.length; i++) {
    const m = lines[i].match(/^(\s*)not ok \d+(?:\s*-\s*|\s+)(.+?)\s*$/);
    if (!m) continue;
    const rawName = m[2].trim();
    if (!rawName || /\s+#\s*(?:SKIP|TODO)\b/i.test(rawName)) continue;
    const indent = m[1].length;
    let isSuite = false;
    for (let j = i + 1; j < lines.length; j++) {
      const next = lines[j];
      if (next.trim() === "") continue;
      const nextIndent = next.match(/^\s*/)?.[0].length ?? 0;
      if (nextIndent <= indent) break;
      if (/^\s*type:\s*['"]?suite['"]?\s*$/i.test(next)) {
        isSuite = true;
        break;
      }
      if (/^\s*\.\.\.\s*$/.test(next)) break;
    }
    found.push({ name: rawName, isSuite });
  }
  const leaves = found.filter((x) => !x.isSuite);
  return (leaves.length ? leaves : found).map((x) => x.name);
}

// Extracts the `error:` message from a Node TAP YAML block (single-line or block-scalar `|-`),
// avoiding Node stack frames under `stack: |-`.
function tapError(focus: string): string | null {
  if (!/^\s*not ok \d+/m.test(focus)) return null;
  const lines = focus.split("\n");
  for (let i = 0; i < lines.length; i++) {
    const m = lines[i].match(/^(\s+)error:\s*(.*)$/);
    if (!m) continue;
    const baseIndent = m[1].length;
    const rest = m[2].trim();
    if (rest && !/^[|>][-+]?$/.test(rest)) {
      return rest.replace(/^(['"])(.*)\1$/, "$2").slice(0, 160);
    }
    const block: string[] = [];
    for (let j = i + 1; j < lines.length; j++) {
      const next = lines[j];
      if (next.trim() === "") continue;
      const nextIndent = next.match(/^\s*/)?.[0].length ?? 0;
      if (nextIndent <= baseIndent) break;
      block.push(next.trim());
    }
    if (block.length) return block.join("; ").slice(0, 160);
  }
  return null;
}

// Removes indented YAML `stack: |-` blocks from TAP output so stack frames (which lack a leading
// `at ` in Node TAP YAML) are never selected as the failure summary.
function stripTapStacks(text: string): string {
  const lines = text.split("\n");
  const kept: string[] = [];
  for (let i = 0; i < lines.length; i++) {
    const m = lines[i].match(/^(\s*)stack:\s*[|>][-+]?\s*$/);
    if (!m) {
      kept.push(lines[i]);
      continue;
    }
    const baseIndent = m[1].length;
    while (i + 1 < lines.length) {
      const next = lines[i + 1];
      if (next.trim() !== "" && (next.match(/^\s*/)?.[0].length ?? 0) <= baseIndent) break;
      i++;
    }
  }
  return kept.join("\n");
}

// The tests a Go, Rust, .NET, Surefire or TAP run names as failing: go test's "--- FAIL: TestX"
// (a subtest only when its parent isn't listed), cargo test's "test name ... FAILED",
// dotnet test's "  Failed Namespace.Class.Test [12 ms]", Surefire's summary lines under
// "[ERROR] Failures:" or "[ERROR] Errors:", and TAP's "not ok N - name".
export function failingTests(output: string): string[] {
  const go = [...output.matchAll(/^\s*--- FAIL: (\S+)/gm)].map((m) => m[1]);
  const top = go.filter((t) => !go.some((p) => t.startsWith(`${p}/`)));
  const rust = [...output.matchAll(/^test (\S+) \.\.\. FAILED\s*$/gm)].map((m) => m[1]);
  const pytest = [...output.matchAll(/^(?:FAILED|ERROR)\s+(\S+::\S+)/gm)].map((m) => m[1]);
  const dotnet = [...output.matchAll(/^\s*Failed ([\w.+`<>,]+(?:\([^)\n]*\))?) \[[^\]\n]+\]\s*$/gm)].map((m) => m[1]);
  const surefire = [...output.matchAll(/^\[ERROR\] (?:Failures|Errors): ?\n((?:\[ERROR\] {2,}\S[^\n]*\n?)+)/gm)].flatMap((m) => [...m[1].matchAll(/^\[ERROR\] {2,}([\w$.]+?)(?::\d+)?(?: |$)/gm)].map((x) => x[1]));
  const tap = tapFailingTests(output);
  return [...new Set([...top, ...rust, ...pytest, ...dotnet, ...surefire, ...tap])];
}

// Maven's [WARNING] lines and the tab-indented lines under them. Offline, Maven warns that it can't
// fetch plugin descriptors it never needs ("Failed to read artifact descriptor ... from/to central
// (...): repo.maven.apache.org"), so a warning is no evidence of why the build failed.
function withoutMavenWarnings(text: string): string {
  return text.replace(/^\[WARNING\][^\n]*(?:\n\t[^\n]*)*\n?/gm, "");
}

// The error a build tool reports as the cause, rather than its closing lines ("mvn <args> -rf
// :module", "BUILD FAILED in 4m 17s", "[ERROR] Found 1 error"): Maven's "Failed to execute goal"
// block, Gradle's "What went wrong", Composer's problem list and PHPStan's error table. Null when the
// output has none of them.
export function rootError(output: string): string | null {
  const text = output.replace(/\x1b\[[0-9;]*m/g, "");
  for (const l of LANGUAGES) for (const read of l.output?.rootErrors ?? []) {
    const root = read(text);
    if (root) return root;
  }
  return null;
}

// What the audit appends to a timed-out command's output when the command's processes used no CPU
// in the seconds before it was stopped, and whether the network was off then.
export const IDLE_MARK = mark("idle at the timeout");
// What the audit appends to a failed command's output when the container's cgroup counted a process
// the kernel stopped at its memory limit (container.ts).
export const OOM_MARK = mark("stopped at the memory limit");

// Out of memory or out of disk: limits of the machine and of the audit's container, which a build or
// test suite that is fine elsewhere runs into. A process the kernel killed with no other message
// exits 137 (128 + SIGKILL); the audit's own timeout kills that way too, so only a run that didn't
// time out counts. Each needs its own words in the output, or the cgroup's count, so a test that
// exits 137 on its own terms isn't read as one.
const MEMORY: { re: RegExp; what: string }[] = [
  { re: /JavaScript heap out of memory|Reached heap limit Allocation failed|FATAL ERROR: [^\n]*Allocation failed/, what: "Node ran out of memory (JavaScript heap out of memory)" },
  { re: /java\.lang\.OutOfMemoryError/, what: "the JVM ran out of memory (java.lang.OutOfMemoryError)" },
  { re: /^(?:[\w.]+\.)?MemoryError\b/m, what: "Python ran out of memory (MemoryError)" },
  { re: /fatal error: runtime: out of memory/, what: "Go ran out of memory (runtime: out of memory)" },
  { re: /memory allocation of \d+ bytes failed/, what: "the process ran out of memory (memory allocation failed)" },
  { re: /\bstd::bad_alloc\b|\bCannot allocate memory\b|\bENOMEM\b|\bOut of memory\b/, what: "the process ran out of memory (cannot allocate memory)" },
];
const KILLED = /(?:^|\s)Killed(?:\s|$)|signal: 9, SIGKILL|\(signal: killed\)|\bsignal: killed\b|\b(?:exit(?:ed)?(?: with)? (?:code|status) |Error )137\b/m;
const WATCHERS = /ENOSPC: System limit for number of file watchers reached|inotify watch limit reached/;
const DISK = /\bENOSPC\b|No space left on device|Disk quota exceeded|\bEDQUOT\b/;

const LOW_DISK_BYTES = 512 * 1024 * 1024;

// Check actual free space on the given paths before blaming ENOSPC/disk-full output on the host.
// Returns true if any checked filesystem has under 512 MiB available; false when all checked
// filesystems report ample free space.
export function isDiskNearlyFull(paths: string[] = [tmpdir()]): boolean {
  let checked = 0;
  for (const p of paths) {
    if (!p) continue;
    try {
      const st = statfsSync(p);
      checked++;
      if (Number(st.bavail) * Number(st.bsize) < LOW_DISK_BYTES) return true;
    } catch {
      // Ignore nonexistent paths (e.g. synthetic "/work" in unit tests).
    }
  }
  return checked === 0;
}

export function resourceLimit(output: string, exitCode: number | null = null, opts: { ignoreDisk?: boolean } = {}): { detail: string; limit: "memory" | "disk" } | null {
  const marked = output.match(new RegExp(`${OOM_MARK}: the kernel stopped (?:a process|\\d+ processes) at the container's (?:(\\d+) MB )?memory limit`));
  if (marked) return { detail: `a process was stopped at the audit's ${marked[1] ? `${Number(marked[1]).toLocaleString("en-US")} MB ` : ""}memory limit`, limit: "memory" };
  const mem = MEMORY.find((m) => m.re.test(output));
  if (mem) return { detail: mem.what, limit: "memory" };
  if (WATCHERS.test(output)) return { detail: "the machine's limit on file watchers was reached (ENOSPC)", limit: "disk" };
  if (!opts.ignoreDisk && DISK.test(output)) return { detail: "the disk ran out of space (No space left on device)", limit: "disk" };
  if (exitCode === 137 && KILLED.test(output)) return { detail: "a process was killed (exit 137), as the kernel does at a memory limit", limit: "memory" };
  return null;
}
export const IDLE_OFFLINE = "with the network off";

// A .NET NativeAOT build links with the platform's C toolchain, which an SDK image may not ship:
// "Platform linker ('clang' or 'gcc') not found in PATH", the symbol-stripping tool, or zlib for -lz.
export function nativeAotGap(output: string): string | null {
  if (/Platform linker \('clang' or 'gcc'\) not found in PATH/.test(output)) return "clang or gcc, the native linker NativeAOT needs, is not installed";
  if (/Symbol stripping tool \('[\w-]+'(?: or '[\w-]+')?\) not found in PATH/.test(output)) return "objcopy, which NativeAOT strips symbols with, is not installed";
  if (/Microsoft\.NETCore\.Native\.Unix\.targets[^\n]*/.test(output) && /cannot find -lz\b/.test(output)) return "zlib1g-dev, which NativeAOT links against, is not installed";
  return null;
}

// A host on the internet that a failing test's own output names, such as pocketbase's OAuth2 test
// fetching https://pocketbase.io/images/logo.svg. Its app swallows the failed download, so no
// network error is printed. Hosts that never leave the machine, and reserved example and test
// domains, don't count.
const LOOPBACK_HOST = /^(?:localhost|127\.\d+\.\d+\.\d+|0\.0\.0\.0|\[?::1\]?)$/i;
const LOCAL_HOST = /^(localhost|127\.\d+\.\d+\.\d+|0\.0\.0\.0|\[?::1\]?|host\.docker\.internal|(.+\.)?(example\.(com|org|net)|test|invalid|local|localhost|internal))$/i;

// Documentation, source hosting and tooling sites that runners and assertion libraries link to in
// their own messages ("see https://jestjs.io/docs/...").
const DOC_HOST = /(^|\.)(github\.com|githubusercontent\.com|gitlab\.com|bitbucket\.org|npmjs\.(com|org)|nodejs\.org|jestjs\.io|vitest\.dev|mochajs\.org|go\.dev|golang\.org|rust-lang\.org|docs\.rs|crates\.io|python\.org|pypi\.org|readthedocs\.io|apache\.org|gradle\.org|junit\.org|microsoft\.com|aka\.ms|mozilla\.org|w3\.org|json-schema\.org|stackoverflow\.com|ruby-lang\.org|rubygems\.org|php\.net|getcomposer\.org)$/i;
const HELP_LINE = /\b(see|docs?|documentation|learn more|more info(rmation)?|read more|refer to|visit|help|issue)\b/i;

// Each failing Go test's own lines. With -v a test logs under its "=== RUN" line, above the
// package's FAIL line that failingPart keeps; without -v under its "--- FAIL" line, indented.
export function goFailingBlocks(output: string): string {
  const lines = output.split("\n");
  const failed = new Set([...output.matchAll(/^\s*--- FAIL: (\S+)/gm)].map((m) => m[1]));
  const out: string[] = [];
  for (let i = 0; i < lines.length; i++) {
    const run = lines[i].match(/^=== RUN\s+(\S+)\s*$/);
    const fail = lines[i].match(/^(\s*)--- FAIL: \S+/);
    if (!(run && failed.has(run[1])) && !fail) continue;
    const indent = fail ? fail[1].length : -1;
    for (let j = i + 1; j < lines.length; j++) {
      const l = lines[j];
      if (/^\s*(=== (RUN|PAUSE|CONT|NAME)|--- (PASS|FAIL|SKIP))/.test(l)) break;
      if (fail && l.trim() && (l.match(/^\s*/)?.[0].length ?? 0) <= indent) break;
      out.push(l);
    }
  }
  return out.join("\n");
}

// The internet host a failing test's own lines name, read the way diagnose() reads them: from the
// failing tests' blocks (Go -v), or the failing part of the output, never from a passing test's logs,
// whose URL literals are test data.
export function failingTestHost(rawOutput: string): string | null {
  const clean = withoutMavenWarnings(rawOutput.replace(/\x1b\[[0-9;]*m/g, ""));
  const goBlocks = goFailingBlocks(clean);
  return externalHost(goBlocks.trim() ? goBlocks : failingPart(clean));
}

// Non-loopback, non-documentation URL host inside the failing portion of test output. Unlike
// failingTestHost(), allows reserved domains such as example.com when an offline test explicitly
// failed on a DNS/network error trying to reach that URL.
export function failingTestNetworkHost(rawOutput: string): string | null {
  const clean = withoutMavenWarnings(rawOutput.replace(/\x1b\[[0-9;]*m/g, ""));
  const goBlocks = goFailingBlocks(clean);
  const section = goBlocks.trim() ? goBlocks : failingPart(clean);
  for (const text of [section, clean]) {
    for (const line of text.split("\n")) {
      if (HELP_LINE.test(line)) continue;
      for (const m of line.matchAll(/https?:\/\/([a-z0-9][a-z0-9.-]*\.[a-z]{2,})(?::\d+)?/gi)) {
        if (!LOOPBACK_HOST.test(m[1]) && !DOC_HOST.test(m[1])) return m[1].toLowerCase();
      }
    }
  }
  return null;
}

export function externalHost(output: string): string | null {
  for (const line of output.split("\n")) {
    if (HELP_LINE.test(line)) continue;
    for (const m of line.matchAll(/https?:\/\/([a-z0-9][a-z0-9.-]*\.[a-z]{2,})(?::\d+)?/gi)) {
      if (!LOCAL_HOST.test(m[1]) && !DOC_HOST.test(m[1])) return m[1].toLowerCase();
    }
  }
  return null;
}

// CPU architectures by the names Node's process.arch gives them, from the names in runtime
// identifiers (linux-arm64), npm's native packages (linux-arm64-gnu) and the JVM (AARCH64, AMD 64).
const ARCH_NAMES: Record<string, string> = { arm64: "arm64", aarch64: "arm64", x64: "x64", amd64: "x64", "amd 64": "x64", x86_64: "x64", arm: "arm", armhf: "arm", x86: "ia32", ia32: "ia32", "ia 32": "ia32", s390x: "s390x", ppc64le: "ppc64", riscv64: "riscv64", loongarch64: "loong64" };
const archOf = (name: string): string | null => ARCH_NAMES[name.toLowerCase()] ?? null;

// A build or tool that failed for want of something made for one CPU architecture: a .NET restore
// with no target for the runtime the build asked for, npm's native package for this platform, a JVM
// native library for another CPU, or bash starting a binary for another CPU. needs: the architecture
// the output says this run needed, or null when it names none. The diagnosis keeps its own cause;
// whether this makes the failure the machine's depends on the machine (replay.ts).
export function architectureGap(output: string): { needs: string | null; detail: string } | null {
  const assets = output.match(/NETSDK1047: Assets file '[^'\n]*' doesn't have a target for '([^'/\n]+)\/([\w.-]+)'[^\n]*?(?:\[[^\]\n]*?([\w.-]+)\.(?:cs|fs|vb)proj\])?$/m);
  if (assets) {
    const needs = archOf(assets[2].split("-").pop()!);
    if (needs) return { needs, detail: `NETSDK1047: ${assets[3] ? `${assets[3]}'s restore` : "the restore"} has no ${assets[1]}/${assets[2]} target` };
  }
  const apphost = output.match(/NETSDK1084: There is no application host available for the specified RuntimeIdentifier '([\w.-]+)'/);
  if (apphost && archOf(apphost[1].split("-").pop()!)) return { needs: archOf(apphost[1].split("-").pop()!), detail: `NETSDK1084: there is no .NET app host for ${apphost[1]}` };
  const native =
    output.match(/this platform\s+needs the "((?:@[\w.-]+\/)?[\w.-]*?(?:linux|darwin|win32|freebsd|android)-(\w+?)(?:-(?:gnu|musl|msvc|gnueabihf|eabi))?)" package/) ??
    output.match(/Cannot find (?:module|package) ['"]?((?:@[\w.-]+\/)?[\w.-]*?(?:linux|darwin|win32|freebsd|android)-(arm64|x64|arm|ia32|riscv64|s390x|ppc64)(?:-(?:gnu|musl|msvc|gnueabihf|eabi))?)\b/);
  if (native && archOf(native[2])) return { needs: archOf(native[2]), detail: `${native[1]}, the native package for this machine, is not installed` };
  const jvm = output.match(/can't load ([A-Za-z0-9 ]+?)(?:-bit)? \.so on a ([A-Za-z0-9 ]+?)(?:-bit)? platform/);
  if (jvm && archOf(jvm[2])) return { needs: archOf(jvm[2]), detail: `a native library built for ${jvm[1]} can't load on ${jvm[2]}` };
  const unsupArch = output.match(/(?:unsupported (?:cpu )?(?:architecture|platform)|no prebuilt binaries? (?:found|available) for|prebuilt binary not found for)[^\n]{0,40}?\b(arm64|aarch64|x64|amd64|x86_64|arm|armhf|ia32|riscv64|s390x|ppc64le)\b/i);
  if (unsupArch && archOf(unsupArch[1])) return { needs: archOf(unsupArch[1]), detail: `no build or binary is available for ${unsupArch[1]}` };
  if (/cannot execute binary file: Exec format error|\bwrong ELF class: ELFCLASS\d+\b/.test(output)) return { needs: null, detail: "a program built for another CPU architecture couldn't start: exec format error" };
  return null;
}

// exitCode: the command's, when it finished; 137 with the words of a kill reads as a memory limit.
export function diagnose(rawOutput: string, timedOut: boolean, phase: string, exitCode: number | null = null, opts: { ignoreDisk?: boolean } = {}): Diagnosis {
  const d = causeOf(rawOutput, timedOut, phase, exitCode, opts);
  if (timedOut) return d;
  const focus = failingPart(rawOutput.replace(/\x1b\[[0-9;]*m/g, ""));
  const architecture = architectureGap(`${focus}\n${unwrap(focus)}`);
  return architecture ? { ...d, architecture } : d;
}

function causeOf(rawOutput: string, timedOut: boolean, phase: string, exitCode: number | null, opts: { ignoreDisk?: boolean } = {}): Diagnosis {
  const clean = withoutMavenWarnings(rawOutput.replace(/\x1b\[[0-9;]*m/g, ""));
  // Stuck with no CPU while the network was off: most likely waiting on a download, such as an
  // npm install of a packed tarball inside a test script.
  if (timedOut && rawOutput.includes(`${IDLE_MARK}`) && rawOutput.includes(IDLE_OFFLINE)) return { cause: "network", detail: `the ${phase} step stopped using CPU ${IDLE_OFFLINE}, likely waiting on the network` };
  if (timedOut) return { cause: "timeout", detail: `the ${phase} step ran out of time` };
  const focus = failingPart(clean);
  const output = `${focus}\n${unwrap(focus)}`;
  // The cgroup's count is read from the whole output: the mark comes after every test's lines.
  const resource = clean.includes(OOM_MARK) ? resourceLimit(clean, exitCode, opts) : resourceLimit(output, exitCode, opts);
  if (resource) return { cause: "resource", detail: resource.detail, limit: resource.limit };
  // A Maven module that didn't compile ran no tests, so nothing printed before it explains the
  // failure, as gson's offline test-jpms "module not found" under the Gson module's test logs.
  const compiled = compilerError(clean);
  if (compiled && /^compiler:\w+ failed in module /.test(mavenRoot(clean) ?? "")) return { cause: "compile", detail: compiled.slice(0, 200) };
  const gap = toolchainGap(output);
  if (gap) return { cause: "missing_tool", detail: gap };
  const permission = permissionLimit(output);
  if (permission) return { cause: "permission", detail: permission };
  const python = pythonMismatch(output);
  if (python) return { cause: "missing_tool", detail: python };
  if (PLAYWRIGHT.test(output)) return { cause: "missing_tool", detail: "Playwright's browsers are not installed" };
  if (/Cannot connect to the Docker daemon|Is the docker daemon running|Couldn't get a valid docker connection|no DOCKER_HOST and an invalid container socket|Got permission denied while trying to connect to the Docker daemon socket|docker daemon is not running/i.test(output)) {
    return { cause: "missing_tool", detail: "Docker daemon is not running on this machine" };
  }
  if (/'minversion' requires [^\n]+ actual [^\n]*0\.1\.dev\d+|setuptools[-_]scm was unable to detect version|LookupError: setuptools[-_]scm.*(?:git|tag|version)/i.test(output)) {
    return { cause: "missing_tool", detail: "shallow git clone broke setuptools_scm version detection (0.1.dev fallback); fetch full git tags (`git fetch --unshallow --tags`)" };
  }
  // A port in the ephemeral range that no known service uses is one the test bound itself, as Go's
  // httptest servers and closed listeners do, and changes from run to run: no service the machine
  // lacks. Match only on line-preserving `focus` with a bounded gap so `unwrap(focus)` can never
  // bridge a host:port in one log line with `connection refused` hundreds of lines away.
  const refused = [...focus.matchAll(/ECONNREFUSED (?:127\.0\.0\.1|::1|localhost|\[::1\]):(\d+)|connect(?:ion)? refused[^\n]{0,160}?:(\d{2,5})|(?:127\.0\.0\.1|::1|localhost|\[::1\]):(\d{2,5})[^\n]{0,160}?connect(?:ion)? refused/gi)].find((m) => !isEphemeralPort(m[1] ?? m[2] ?? m[3]));
  if (refused) {
    const port = refused[1] ?? refused[2] ?? refused[3];
    const service = PORTS[port] ?? `a service on port ${port}`;
    if (PORTS[port] && NAMED[port]?.test(output)) return { cause: "service", detail: `connection refused on port ${port}; the output names ${service}`, service, serviceNamed: true };
    return { cause: "service", detail: `connection refused on port ${port}`, service };
  }
  const cred = output.match(/\bMissing (?:required )?(?:env(?:ironment)? (?:var(?:iable)?)?\s*)?([A-Z][A-Z0-9_]{2,})\b|\b([A-Z][A-Z0-9_]{2,}) (?:is )?(?:not set|required|missing)\b/);
  if (cred) {
    const name = cred[1] ?? cred[2];
    if (CREDENTIAL_NAME.test(name) && !/\bcopy\s+\S*\.env\.(?:example|sample|template)\b/i.test(output)) return { cause: "credential", detail: `needs ${name}` };
  }
  if ((phase === "install" || phase === "doctor") && (/\b(E?401|Unauthorized|authentication required|no auth token)\b/i.test(output) || /Failed to replace env in config: \$\{[A-Z_]+\}/.test(output))) {
    return { cause: "registry", detail: "registry credentials not provided" };
  }
  if ((phase === "install" || phase === "doctor") && /Permission denied \(publickey\)|fatal: Could not read from remote repository|Host key verification failed/i.test(output)) {
    const repoMatch =
      output.match(/(?:git\+)?ssh:\/\/git@[\w.-]+\/([\w.-]+\/[\w.-]+?)(?:\.git)?(?:[\s#'"]|$)/) ??
      output.match(/git@[\w.-]+:([\w.-]+\/[\w.-]+?)(?:\.git)?(?:[\s#'"]|$)/);
    const target = repoMatch ? repoMatch[1] : "a private git dependency";
    return { cause: "registry", detail: `${target} requires git/SSH credentials (Permission denied (publickey))` };
  }
  const priv = phase === "install" || phase === "doctor" ? privatePackage(output) : null;
  if (priv) return { cause: "registry", detail: `${priv} looks like a private package the registry answered "not found" for, as one does without its credential; pass the credential with --registry-env` };
  // A refused package download explains whatever is missing after it.
  const mirror = mirrorRefused(output, phase);
  if (mirror) return { cause: "network", detail: mirror, ...(phase === "test" ? { fetchFrom: registryFetch(output, phase) ?? "a package registry" } : {}) };
  if (/ensurepip is not\s+available|No module named venv\b/.test(output)) return { cause: "missing_tool", detail: "python3-venv is not installed" };
  const ref = missingRef(output);
  if (ref) return { cause: "missing_ref", detail: ref };
  if (PROMPT.test(output)) return { cause: "interactive", detail: "it stopped at a prompt that waits for a person's answer" };
  if (/\bENEEDAUTH\b|This command requires you to be logged in/.test(output)) return { cause: "credential", detail: "needs a logged-in npm account" };
  // A repo script's own words for a tool it can't find: "no usable `claude` CLI on PATH", "uv not
  // found on PATH". Not for a test run, whose output can log such a line on a path it falls back
  // from ("Node.js was not found on PATH; using the pure-Python extractor").
  const onPath = phase === "test" ? null : output.match(/\bno usable [`'"]?([\w.+-]+)[`'"]? CLI\b|(?:^|[\s(`'"])[`'"]?([A-Za-z][\w.+-]*)[`'"]? (?:CLI )?(?:was |is )?(?:not found|not installed|not available) on (?:your |the )?PATH\b/im);
  if (onPath) return { cause: "missing_tool", detail: `${onPath[1] ?? onPath[2]} is not installed` };
  // "portless not found — install with: npm install -g portless (Node >= 24)".
  const installHint = phase === "test" ? null : output.match(/^([A-Za-z][\w.+-]*) (?:not found|is not installed)\b[^\n]{0,20}?\binstall (?:it )?with\b/m);
  if (installHint) return { cause: "missing_tool", detail: `${installHint[1]} is not installed` };
  // GitPython can't find git: "ImportError: Failed to initialize: Bad git executable."
  if (/Bad git executable/.test(output)) return { cause: "missing_tool", detail: "git is not installed" };
  const tool =
    output.match(/(?:^|\n)(?:[^\n:]*: line \d+: |[^\n:]*: \d+: |(?:ba)?sh: )?([\w.+-]+): (?:command )?not found/) ??
    output.match(/(?:^|\n)[^\n]*?(?:[\s:\]](?:ba|z|da|a)?sh(?:\.exe)?(?::\s*line\s+\d+)?:\s+|\s)([\w.+-]+): command not found\b/);
  if (tool) return { cause: "missing_tool", detail: `${tool[1]} is not installed` };
  // GNU make runs a simple recipe line itself, so a missing tool reads "make: golangci-lint: No such
  // file or directory" and then "Error 127". A path such as ./scripts/x.sh is the repo's own file.
  const makeTool = output.match(/(?:^|\n)make(?:\[\d+\])?: ([\w.+-]+): (?:No such file or directory|Command not found)\n(?:[^\n]*\n)*?[^\n]*\bError 127\b/);
  if (makeTool) return { cause: "missing_tool", detail: `${makeTool[1]} is not installed` };
  const notInstalled =
    phase === "test"
      ? null
      : output.match(/(?:^|\n)\s*(?:(?:error|fatal):\s*)?[`'"]?([A-Za-z][\w.+-]*)[`'"]?\s+(?:is\s+)?not\s+installed\b/i);
  const hasCompileFailure =
    /SyntaxError|error TS\d{4}|IndentationError/.test(output) ||
    Boolean(compilerError(clean)) ||
    /^FAIL\s+\S+\s+\[(?:build|setup) failed\]/m.test(clean);
  if (
    notInstalled &&
    !hasCompileFailure &&
    !/^(?:it|this|that|they|which|what|something|nothing|module|package|packages|dependency|dependencies|extension|plugin|gems?|warn|warning|note|info)$/i.test(notInstalled[1])
  ) {
    return { cause: "missing_tool", detail: `${notInstalled[1]} is not installed` };
  }
  const aot = nativeAotGap(output);
  if (aot) return { cause: "missing_tool", detail: aot };
  const lib = output.match(/\b(lib[\w.+-]*?\.so(?:\.[\d.]+)?): cannot open shared object file/);
  if (lib) return { cause: "missing_library", detail: `the system library ${lib[1]} is missing` };
  const pkgConfig = output.match(/Package ([\w.+-]+) was not found in the pkg-config search path/);
  if (pkgConfig) return { cause: "missing_library", detail: `the system library ${pkgConfig[1]} is missing` };
  const mod = MISSING_MODULE.map((re) => output.match(re)).filter((m): m is RegExpMatchArray => m !== null).sort((a, b) => (a.index ?? 0) - (b.index ?? 0))[0];
  if (mod) return { cause: "missing_module", detail: `module ${mod[1]} is missing` };
  // Explicit HTTP 401/403 auth errors take precedence over incidental proxy words in non-test output.
  if (phase !== "test") {
    const httpAuth = output.match(/\b(?:HTTP(?:\/[\d.]+)?\s+|status(?:\s+code)?[:=\s]+)(401|403)\b|\b(401)\s+Unauthorized\b|\b(403)\s+Forbidden\b/i);
    if (httpAuth) {
      const code = httpAuth[1] ?? httpAuth[2] ?? httpAuth[3];
      if (code === "401") return { cause: phase === "install" || phase === "doctor" ? "registry" : "credential", detail: "authentication failed (HTTP 401)" };
      if (code === "403") return { cause: "credential", detail: "access denied (HTTP 403)" };
    }
  }
  const network = networkFailure(output, phase);
  if (network && phase === "test") {
    const from = registryFetch(output, phase);
    if (from) return { cause: "network", detail: `the test run tried to fetch a dependency or plugin from ${from} with the network off, which the install should have fetched`, fetchFrom: from };
  }
  if (network) return { cause: "network", detail: phase === "test" ? "a test tried to reach the network, which is off while tests run" : network };
  if (/SyntaxError|error TS\d{4}|IndentationError/.test(output)) return { cause: "compile", detail: "the code doesn't compile" };
  const compiler = compilerError(clean);
  if (compiler) return { cause: "compile", detail: compiler.slice(0, 200) };
  const goBuildFail = clean.match(/^FAIL\s+(\S+)\s+\[(build|setup) failed\]/m);
  if (goBuildFail) return { cause: "compile", detail: `${goBuildFail[1]} [${goBuildFail[2]} failed]` };
  const named = failingTests(clean);
  // Go's -v output keeps later packages' passing logs after the first FAIL line, so a Go run is
  // read only from its failing tests' own lines.
  const goBlocks = phase === "test" ? goFailingBlocks(clean) : "";
  const host = phase === "test" ? externalHost(goBlocks.trim() ? goBlocks : focus) : null;
  if (host) return { cause: "network", detail: `${named.length ? `${named[0]} failed; it` : "a failing test"} refers to ${host}, and tests run with the network off` };
  const tapErr = tapError(focus);
  if (tapErr) return { cause: "unknown", detail: tapErr };
  if (named.length) return { cause: "unknown", detail: named.length === 1 ? `${named[0]} failed` : `${named[0]} and ${named.length - 1} more failed` };
  const root = rootError(clean);
  if (root) return { cause: "unknown", detail: root, fromTool: true };
  // Ruby's uncaught error: "/path/x.rb:12:in 'Method': message (Class)", above its "from" frames.
  const ruby = clean.match(/^\S+\.rb:\d+:in '[^'\n]+': ([^\n]+?) \(((?:[A-Z]\w*::)*[A-Z]\w*)\)\s*$/m);
  if (ruby) return { cause: "unknown", detail: clip(`${ruby[1]} (${ruby[2]})`, 200), fromTool: true };
  const lines = stripTapStacks(focus.trim() ? focus : clean).split("\n").map((l) => l.trim()).filter(Boolean);
  // node --test's TAP block lists code, failureType and the like after the error itself; Ruby lists
  // its backtrace as "from /path/x.rb:12:in ...".
  const noise = /^(npm (error|ERR!|warn)|[\s[\u2009]*ELIFECYCLE\b|ERR_PNPM_RECURSIVE_|error Command failed|>\s|\$ |command failed|at |from \S+:\d+:in |# |---$|\.\.\.$|\d+(?:\.\d+)?(?:ms|s)\s+\S+|(code|failureType|type|location|duration_ms|stack|name|operator): |(?:async\s+)?[\w$.<>[\]]+\s+\((?:node:[^)\s]+|file:\/\/[^)\s]+|\/[^)\s]+|[A-Za-z]:\\[^)\s]+):\d+:\d+\)$|=== (?:RUN|PAUSE|CONT|NAME)\b|--- (?:PASS|SKIP):|ok\s+\S+|\S*\s*(?:postinstall|preinstall|install|prepare|build|test):\s+Failed$|warning: build failed, waiting for other jobs to finish\.\.\.$)/i;
  const meaningful = lines.filter((l) => !noise.test(l));
  // In npm 10+, every stderr line begins with `npm error ` / `npm warn `. When npm itself fails
  // (e.g. `npm ci` EUSAGE lockfile mismatch or ERESOLVE peer conflict), `meaningful` is empty;
  // extract substantive `npm error` lines instead of falling back to deleted temp log/report paths.
  const npmNoise = /^npm\s+(?:error|ERR!)\s+(?:A complete log of this run can be found in:|Please include the following file|Log files were not written|For a full report see:|code\s+\d+\s*$|path\s+|command\s+|errno\s+|syscall\s+|Clean install a project|Usage:|Options:|Run "npm help|\S*\/_logs\/[^\s]+(?:debug-\d+\.log|eresolve-report\.txt))/i;
  const npmMeaningful = meaningful.length === 0
    ? lines
        .filter((l) => /^npm\s+(?:error|ERR!)\s+\S/i.test(l) && !npmNoise.test(l))
        .map((l) => l.replace(/^npm\s+(?:error|ERR!)\s+/i, "").trim())
    : [];
  const pool = meaningful.length > 0 ? meaningful : npmMeaningful;
  const errLine =
    [...pool].reverse().find((l) => /\b(?:DOMException|TypeError|ReferenceError|RangeError|SyntaxError|NotSupportedError|Error:|Exception:|FATAL|ERR_PNPM_[A-Z0-9_]+)\b/.test(l)) ??
    [...pool].reverse().find((l) => /error|fail|assert|exception|remove|missing|expected|in sync|lock file|ERESOLVE|Could not resolve dependency|Conflicting peer dependency/i.test(l)) ??
    pool[pool.length - 1] ??
    lines[lines.length - 1] ??
    "no output";
  return { cause: "unknown", detail: errLine.replace(/^error: '(.*)'$/, "$1").slice(0, 160) };
}
