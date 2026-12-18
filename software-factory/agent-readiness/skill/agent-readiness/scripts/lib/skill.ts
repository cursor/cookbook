import { chmodSync } from "node:fs";
import { join, resolve } from "node:path";
import type { Rubric } from "./rubric.ts";
import { evidenceLabel, strengthRank } from "./rubric.ts";
import { SUDO } from "./patterns.ts";
import type { Audit, ContractCommand, Diagnosis, Evidence } from "./types.ts";
import { SKILL_ROOT, exists, fail, readText, writeText } from "./util.ts";
import { serviceLabel } from "./diagnose.ts";

function passingEvidence(audit: Audit, cmd: ContractCommand, rubric: Rubric): Evidence | undefined {
  const evs = audit.evidence.filter((e) => e.contractId === cmd.id);
  const last = evs[evs.length - 1];
  if (!last || last.result !== "pass") return undefined;
  if (strengthRank(rubric, last.strength) < strengthRank(rubric, "executed")) return undefined;
  return last;
}

// Real `service.boot_smoke` evidence rows record no `contractId`, so match passing boot_smoke
// evidence by check/condition and component directly.
function passingBootSmokeEvidence(audit: Audit, rubric: Rubric, component?: string): Evidence | undefined {
  const evs = audit.evidence.filter(
    (e) =>
      !e.supersededBy &&
      (e.checkId === "service.boot_smoke" || e.condition === "service.boot_smoke") &&
      (!component || component === "*" || e.component === component),
  );
  const last = evs[evs.length - 1];
  if (!last || last.result !== "pass") return undefined;
  if (strengthRank(rubric, last.strength) < strengthRank(rubric, "executed")) return undefined;
  return last;
}

function advice(d: Diagnosis, startCmd: string | null): string {
  switch (d.cause) {
    case "service":
      return startCmd ? `start the services first with \`${startCmd}\`, then retry` : `${serviceLabel(d, (p) => `the service on port ${p}`)} isn't running; start it, then retry`;
    case "credential":
      return "a test needs a credential; use the sandbox value from the test setup, never a production one";
    case "registry":
      return "the registry needs a token; ask for a read-only registry token and pass it as an environment variable";
    case "missing_tool":
      return `${d.detail}; install it or use the environment setup`;
    case "missing_module":
      return `${d.detail}; rerun the install step`;
    case "network":
      return "tests run offline; mock the network call";
    case "timeout":
      return "the step ran out of time; run the failing test file on its own";
    default:
      return "read the full output and fix the first error";
  }
}

export function renderVerifySkill(audit: Audit, rubric: Rubric, include: string[] = [], earlier: Audit[] = []): { text: string; commands: ContractCommand[] } {
  // A sudo command never goes into agent setup, even when it passed inside the throwaway container.
  const allowed = new Set(audit.contract.filter((c) => passingEvidence(audit, c, rubric) && !SUDO.test(c.command)).map((c) => c.id));
  for (const id of include) {
    if (SUDO.test(audit.contract.find((c) => c.id === id)?.command ?? "")) fail(`Refusing to include ${id}: it uses sudo, and agent setup must work without it.`);
    if (!allowed.has(id)) fail(`Refusing to include ${id}: the audit has no passing run of it. Only commands the audit ran and saw pass go into the verify skill.`);
  }
  const pick = (kinds: string[]) => audit.contract.filter((c) => kinds.includes(c.kind) && allowed.has(c.id));
  const doctor = pick(["doctor"]);
  const install = [...pick(["install"]), ...pick(["start"])];
  const verify = pick(["build", "lint", "typecheck", "test"]);
  if (verify.length === 0) fail("No build, lint, type-check or test command passed in this audit, so there is nothing to put in a verify skill. Fix the setup first and re-audit.");
  const line = (c: ContractCommand) => "```bash\n" + (c.cwd && c.cwd !== "." ? `(cd ${c.cwd} && ${c.command})` : c.command) + "\n```";
  const strongest = [...doctor, ...install, ...verify]
    .map((c) => passingEvidence(audit, c, rubric)!)
    .sort((a, b) => strengthRank(rubric, b.strength) - strengthRank(rubric, a.strength) || Number(b.where === "disposable_vm") - Number(a.where === "disposable_vm"))[0];
  const directStart = audit.contract.find((c) => c.kind === "start" && allowed.has(c.id));
  const bootSmokeContractStart = !directStart
    ? audit.contract.find((c) => c.kind === "start" && !SUDO.test(c.command) && Boolean(passingBootSmokeEvidence(audit, rubric, c.component)))
    : undefined;
  const passedBootSmoke = passingBootSmokeEvidence(audit, rubric, directStart?.component ?? bootSmokeContractStart?.component);
  const profileBootStart =
    !directStart && !bootSmokeContractStart && passedBootSmoke?.component
      ? audit.profile?.components.find((c) => c.id === passedBootSmoke.component && c.scripts?.start && !SUDO.test(c.scripts.start))?.scripts.start
      : undefined;
  const startCmd = directStart?.command ?? bootSmokeContractStart?.command ?? profileBootStart ?? null;
  const failures = [audit, ...earlier].flatMap((a) => a.evidence.filter((e) => e.result === "fail" && e.diagnosis));
  const seen = new Set<string>();
  const playbook: string[] = [];
  for (const f of failures) {
    const key = `${f.diagnosis!.cause}:${f.diagnosis!.detail}`;
    if (seen.has(key)) continue;
    seen.add(key);
    playbook.push(`- \`${f.diagnosis!.detail}\` while running \`${f.command ?? f.kind}\`: ${advice(f.diagnosis!, startCmd)}.`);
  }
  if (playbook.length === 0) playbook.push("- Rerun the failing command on its own and read its output. Every command here passed in the audit, so a new failure most likely comes from the change you made.");
  const driveLines: string[] = [];
  const driveSig = audit.signals?.find((s) => s.id === "drive_app");
  const verifySkillAsset = audit.assets.find((a) => a.kind === "skill" && typeof a.features === "number" && a.features > 0);
  const featureMapHint = verifySkillAsset
    ? `- Follow the feature map under \`${verifySkillAsset.path.replace(/\/SKILL\.md$/, "/features/")}\` to reach the changed feature and assert its expected end state.`
    : "- Maintain a `features/*.md` map beside your verify skill documenting how to reach each key user journey and what observable state proves it works.";
  const proofSkillsHint =
    "- Capture compact offline evidence that survives teardown (screenshots, DOM/ARIA snapshots, terminal transcripts, or walkthrough videos via companion skills such as `control-ui`, `control-cli`, or `walkthrough-artifacts`).";
  if (startCmd) {
    driveLines.push("Start the app locally in the background and wait for its readiness probe before exercising a real end-to-end path:");
    driveLines.push("```bash\n" + startCmd + "\n```");
    if (driveSig?.found) {
      driveLines.push(`- Drive the running app using the repository's configured driver (${driveSig.detail}) rather than checking only \`/healthz\`.`);
    } else {
      driveLines.push("- Verify the readiness endpoint responds, then exercise at least one distinct non-health user journey (HTTP flow, browser spec, or CLI flow) against local emulated state.");
    }
    driveLines.push(featureMapHint);
    driveLines.push(proofSkillsHint);
    driveLines.push("- Stop the background server and confirm no orphan processes remain.");
  } else if (driveSig?.found) {
    driveLines.push(`Exercise the app end to end offline using the repository's configured driver (${driveSig.detail}) before opening a PR:`);
    driveLines.push("- Confirm the app is usable (not only answering `/healthz`) and exercise the user journey affected by your change.");
    driveLines.push(featureMapHint);
    driveLines.push(proofSkillsHint);
    driveLines.push("- Tear down any background server or driver processes cleanly and confirm zero orphans remain.");
  } else if (passedBootSmoke) {
    driveLines.push(`Start the service offline as verified by \`service.boot_smoke\` (${passedBootSmoke.summary}) and exercise a real end-to-end user or API journey before opening a PR:`);
    driveLines.push("- Verify the readiness endpoint responds, then exercise at least one distinct non-health user journey against local emulated state.");
    driveLines.push(featureMapHint);
    driveLines.push(proofSkillsHint);
    driveLines.push("- Tear down the background server cleanly and confirm zero orphan processes remain.");
  } else if (driveSig?.undriven?.length) {
    const names = driveSig.undriven.map((u) => u.id).join(", ");
    driveLines.push(`No app-driving smoke command passed in this audit for ${names}. Add a unified driver CLI (with \`--help\`, non-health smoke check, and clean teardown), a Playwright/Cypress/CLI E2E harness, or a \`verify-<app>/features/*.md\` feature map, verify it offline against local services (using \`control-ui\` or \`control-cli\` for proof capture), and re-audit to populate exact commands here.`);
  } else {
    driveLines.push("This repository has no standalone runtime app surface detected in the audit; verify changes using the commands under Verify above.");
  }
  const template = readText(join(SKILL_ROOT, "templates", "verify-skill.md"));
  const text = template
    .replaceAll("{{repo}}", audit.repo.name)
    .replaceAll("{{auditId}}", audit.id)
    .replace("{{strengthLabel}}", evidenceLabel(rubric, strongest))
    .replace("{{doctor}}", doctor.map(line).join("\n\n") || "No setup check was recorded.")
    .replace("{{install}}", install.map(line).join("\n\n") || "No install step is needed.")
    .replace("{{verify}}", verify.map(line).join("\n\n"))
    .replace("{{drive}}", driveLines.join("\n\n"))
    .replace("{{playbook}}", playbook.join("\n"));
  return { text, commands: [...doctor, ...install, ...verify] };
}

export const ENV_KEYS = new Set(["name", "install", "start", "build"]);

export interface EnvFiles {
  files: Record<string, string>;
  environmentJson: Record<string, unknown>;
  services: string[];
}

export interface ServiceDef {
  key: string;
  apt?: string;
  installCmd?: string;
  start: string;
  ready: string;
  stop?: string;
  label: string;
  port: number;
}

const PG_RESOLVE_BIN = [
  'PG_BIN="${PG_BIN:-}"',
  'if [ -z "$PG_BIN" ]; then',
  '  if command -v pg_ctl >/dev/null 2>&1; then',
  '    PG_BIN="$(dirname "$(command -v pg_ctl)")"',
  "  else",
  "    for _pgd in /usr/lib/postgresql/*/bin; do",
  '      if [ -x "$_pgd/pg_ctl" ]; then PG_BIN="$_pgd"; fi',
  "    done",
  "  fi",
  "fi",
].join("\n");

const POSTGRES_START = [
  PG_RESOLVE_BIN,
  '[ -n "$PG_BIN" ] || { echo "Postgres binaries (initdb/pg_ctl) not found on PATH or /usr/lib/postgresql/*/bin" >&2; exit 1; }',
  'PG_PORT="${PGPORT:-5432}"',
  "mkdir -p /tmp/readiness-pgdata",
  'if [ "$(id -u)" = "0" ] && id postgres >/dev/null 2>&1; then',
  "  chown -R postgres:postgres /tmp/readiness-pgdata",
  "  if [ ! -s /tmp/readiness-pgdata/PG_VERSION ]; then",
  "    su -s /bin/sh postgres -c \"'$PG_BIN/initdb' -D /tmp/readiness-pgdata -U postgres -A trust >/dev/null\"",
  "  fi",
  '  if ! "$PG_BIN/pg_isready" -q -h 127.0.0.1 -p "$PG_PORT" >/dev/null 2>&1; then',
  "    su -s /bin/sh postgres -c \"'$PG_BIN/pg_ctl' -D /tmp/readiness-pgdata -l /tmp/readiness-pgdata/postgres.log -o '-k /tmp/readiness-pgdata -h 127.0.0.1 -p $PG_PORT' start >/dev/null\"",
  "  fi",
  "else",
  "  if [ ! -s /tmp/readiness-pgdata/PG_VERSION ]; then",
  '    "$PG_BIN/initdb" -D /tmp/readiness-pgdata -U postgres -A trust >/dev/null',
  "  fi",
  '  if ! "$PG_BIN/pg_isready" -q -h 127.0.0.1 -p "$PG_PORT" >/dev/null 2>&1; then',
  '    "$PG_BIN/pg_ctl" -D /tmp/readiness-pgdata -l /tmp/readiness-pgdata/postgres.log -o "-k /tmp/readiness-pgdata -h 127.0.0.1 -p $PG_PORT" start >/dev/null',
  "  fi",
  "fi",
].join("\n");

const POSTGRES_STOP = [
  PG_RESOLVE_BIN,
  'if [ -n "$PG_BIN" ] && [ -f /tmp/readiness-pgdata/postmaster.pid ]; then',
  '  if [ "$(id -u)" = "0" ] && id postgres >/dev/null 2>&1; then',
  "    su -s /bin/sh postgres -c \"'$PG_BIN/pg_ctl' -D /tmp/readiness-pgdata stop -m fast >/dev/null 2>&1\" || true",
  "  else",
  '    "$PG_BIN/pg_ctl" -D /tmp/readiness-pgdata stop -m fast >/dev/null 2>&1 || true',
  "  fi",
  "fi",
].join("\n");

const MYSQL_START = [
  'MYSQLD="$(command -v mariadbd 2>/dev/null || command -v mysqld 2>/dev/null || { [ -x /usr/sbin/mariadbd ] && echo /usr/sbin/mariadbd; } || { [ -x /usr/sbin/mysqld ] && echo /usr/sbin/mysqld; } || true)"',
  '[ -n "$MYSQLD" ] || { echo "MySQL/MariaDB server binary (mariadbd/mysqld) not found" >&2; exit 1; }',
  'MYSQL_PORT="${MYSQL_PORT:-3306}"',
  'MY_USER_FLAG=""',
  'if [ "$(id -u)" = "0" ]; then MY_USER_FLAG="--user=root"; fi',
  "mkdir -p /tmp/readiness-mysql",
  "if [ ! -d /tmp/readiness-mysql/mysql ]; then",
  "  if command -v mariadb-install-db >/dev/null 2>&1; then",
  "    mariadb-install-db --no-defaults $MY_USER_FLAG --datadir=/tmp/readiness-mysql >/dev/null 2>&1",
  "  elif command -v mysql_install_db >/dev/null 2>&1; then",
  "    mysql_install_db --no-defaults $MY_USER_FLAG --datadir=/tmp/readiness-mysql >/dev/null 2>&1",
  "  else",
  '    "$MYSQLD" --no-defaults $MY_USER_FLAG --initialize-insecure --datadir=/tmp/readiness-mysql >/dev/null 2>&1',
  "  fi",
  "fi",
  'if ! mysqladmin ping -h 127.0.0.1 -P "$MYSQL_PORT" --silent >/dev/null 2>&1 && ! mariadb-admin ping -h 127.0.0.1 -P "$MYSQL_PORT" --silent >/dev/null 2>&1; then',
  '  nohup "$MYSQLD" --no-defaults $MY_USER_FLAG --datadir=/tmp/readiness-mysql --socket=/tmp/readiness-mysql/mysql.sock --pid-file=/tmp/readiness-mysql/mysqld.pid --bind-address=127.0.0.1 --port="$MYSQL_PORT" --skip-grant-tables >/tmp/readiness-mysql/mysqld.log 2>&1 &',
  "fi",
].join("\n");

const MYSQL_STOP =
  'mysqladmin --socket=/tmp/readiness-mysql/mysql.sock shutdown >/dev/null 2>&1 || mariadb-admin --socket=/tmp/readiness-mysql/mysql.sock shutdown >/dev/null 2>&1 || { [ -f /tmp/readiness-mysql/mysqld.pid ] && kill "$(cat /tmp/readiness-mysql/mysqld.pid)" >/dev/null 2>&1; } || true';

const SERVICES: Record<string, ServiceDef> = {
  postgres: {
    key: "postgres",
    apt: "postgresql",
    start: POSTGRES_START,
    ready: '"${PG_BIN:+$PG_BIN/}pg_isready" -q -h 127.0.0.1 -p "${PG_PORT:-${PGPORT:-5432}}"',
    stop: POSTGRES_STOP,
    label: "Postgres",
    port: 5432,
  },
  redis: {
    key: "redis",
    apt: "redis-server",
    start: "redis-server --daemonize yes >/dev/null",
    ready: "redis-cli ping >/dev/null 2>&1",
    stop: "redis-cli shutdown nosave >/dev/null 2>&1 || true",
    label: "Redis",
    port: 6379,
  },
  mysql: {
    key: "mysql",
    apt: "default-mysql-server",
    start: MYSQL_START,
    ready: 'mysqladmin ping -h 127.0.0.1 -P "${MYSQL_PORT:-3306}" --silent >/dev/null 2>&1 || mariadb-admin ping -h 127.0.0.1 -P "${MYSQL_PORT:-3306}" --silent >/dev/null 2>&1',
    stop: MYSQL_STOP,
    label: "MySQL",
    port: 3306,
  },
  mongodb: {
    key: "mongodb",
    apt: "mongodb-org",
    start: "mkdir -p /tmp/readiness-mongo && mongod --dbpath /tmp/readiness-mongo --bind_ip 127.0.0.1 --port 27017 --fork --logpath /tmp/readiness-mongo/mongod.log >/dev/null",
    ready: "mongosh --quiet --eval 'db.runCommand({ ping: 1 }).ok' >/dev/null 2>&1 || mongo --quiet --eval 'db.runCommand({ ping: 1 }).ok' >/dev/null 2>&1",
    stop: "mongod --dbpath /tmp/readiness-mongo --shutdown >/dev/null 2>&1 || true",
    label: "MongoDB",
    port: 27017,
  },
  kafka: {
    key: "kafka",
    installCmd: "command -v redpanda >/dev/null 2>&1 || echo 'Install Redpanda/Kafka or declare .agent-readiness/compose.test.yml for local Kafka emulation' >&2",
    start: "mkdir -p /tmp/readiness-redpanda && nohup redpanda start --smp 1 --memory 512M --overprovisioned --node-id 0 --data-directory /tmp/readiness-redpanda --kafka-addr 127.0.0.1:9092 --advertise-kafka-addr 127.0.0.1:9092 >/tmp/readiness-redpanda/redpanda.log 2>&1 &",
    ready: "rpk cluster health >/dev/null 2>&1 || bash -c 'exec 3<>/dev/tcp/127.0.0.1/9092' 2>/dev/null",
    stop: "pkill -f 'redpanda start.*readiness-redpanda' >/dev/null 2>&1 || true",
    label: "Kafka (Redpanda)",
    port: 9092,
  },
  minio: {
    key: "minio",
    installCmd: "command -v minio >/dev/null 2>&1 || echo 'Install minio binary or declare .agent-readiness/compose.test.yml for S3 emulation' >&2",
    start: "mkdir -p /tmp/readiness-minio && nohup minio server /tmp/readiness-minio --address 127.0.0.1:9000 --console-address 127.0.0.1:9001 >/tmp/readiness-minio/minio.log 2>&1 &",
    ready: "curl -sf http://127.0.0.1:9000/minio/health/live >/dev/null 2>&1",
    stop: "pkill -f 'minio server /tmp/readiness-minio' >/dev/null 2>&1 || true",
    label: "MinIO",
    port: 9000,
  },
  mailpit: {
    key: "mailpit",
    installCmd: "command -v mailpit >/dev/null 2>&1 || echo 'Install mailpit binary or declare .agent-readiness/compose.test.yml for SMTP emulation' >&2",
    start: "nohup mailpit --smtp 127.0.0.1:1025 --listen 127.0.0.1:8025 >/tmp/readiness-mailpit.log 2>&1 &",
    ready: "curl -sf http://127.0.0.1:8025/livez >/dev/null 2>&1",
    stop: "pkill -f 'mailpit --smtp 127.0.0.1:1025' >/dev/null 2>&1 || true",
    label: "Mailpit",
    port: 1025,
  },
  wiremock: {
    key: "wiremock",
    installCmd: "command -v wiremock >/dev/null 2>&1 || command -v java >/dev/null 2>&1 || echo 'Install WireMock or declare .agent-readiness/compose.test.yml for HTTP stubbing' >&2",
    start: "nohup wiremock --bind-address 127.0.0.1 --port 8080 >/tmp/readiness-wiremock.log 2>&1 &",
    ready: "curl -sf http://127.0.0.1:8080/__admin/health >/dev/null 2>&1",
    stop: "pkill -f 'wiremock --bind-address 127.0.0.1' >/dev/null 2>&1 || true",
    label: "WireMock",
    port: 8080,
  },
  prism: {
    key: "prism",
    installCmd: "command -v prism >/dev/null 2>&1 || echo 'Install @stoplight/prism-cli or declare .agent-readiness/compose.test.yml for OpenAPI stubbing' >&2",
    start: "nohup prism mock -h 127.0.0.1 -p 4010 openapi.yaml >/tmp/readiness-prism.log 2>&1 &",
    ready: "curl -sf http://127.0.0.1:4010/ >/dev/null 2>&1 || bash -c 'exec 3<>/dev/tcp/127.0.0.1/4010' 2>/dev/null",
    stop: "pkill -f 'prism mock -h 127.0.0.1 -p 4010' >/dev/null 2>&1 || true",
    label: "Prism",
    port: 4010,
  },
};

export const SUPPORTED_SERVICES: readonly string[] = Object.keys(SERVICES);

export function serviceDefinition(key: string): ServiceDef | null {
  return SERVICES[key] ?? null;
}

export function serviceKey(label: string): string | null {
  const l = label.toLowerCase();
  if (l.includes("postgres") || l.includes("postgis")) return "postgres";
  if (l.includes("redis") || l.includes("valkey")) return "redis";
  if (l.includes("mysql") || l.includes("mariadb")) return "mysql";
  if (l.includes("mongo")) return "mongodb";
  if (l.includes("kafka") || l.includes("redpanda")) return "kafka";
  if (l.includes("minio")) return "minio";
  if (l.includes("mailpit")) return "mailpit";
  if (l.includes("wiremock")) return "wiremock";
  if (l.includes("prism")) return "prism";
  return null;
}

export const COMPOSE_FILES = [".agent-readiness/compose.test.yml", ".agent-readiness/compose.test.yaml", "compose.yml", "compose.yaml", "docker-compose.yml", "docker-compose.yaml"];

// The supported services a compose file at the repo root runs, by image, in file order. Agents get
// them started directly; the compose file itself isn't run, since an agent VM may have no Docker.
export function composeServices(repo: string): { file: string; services: string[] } | null {
  const file = COMPOSE_FILES.find((f) => exists(join(repo, f)));
  if (!file) return null;
  const images = [...readText(join(repo, file)).matchAll(/^\s*image:\s*["']?([^\s"'#]+)/gm)].map((m) => m[1]);
  return { file, services: [...new Set(images.map((i) => serviceKey(i.split("/").pop()!.split(":")[0])).filter((s): s is string => Boolean(s)))] };
}

export function renderEnvFiles(audit: Audit, services: string[], opts: { dockerfile: boolean; envExample?: boolean }): EnvFiles {
  // The readiness installs, never the repo's declared one: after a first draft that is this very
  // script, and calling it from itself would never end.
  const installs = audit.contract.filter((c) => c.kind === "install" && c.source === "readiness");
  if (installs.length === 0) fail("The audit has no install command to build the environment setup from.");
  const installLines = installs.map((c) => (c.cwd === "." ? c.command : `(cd ${JSON.stringify(c.cwd)} && ${c.command})`)).join("\n");
  const svc = services.map((s) => {
    const def = SERVICES[s];
    if (!def) fail(`Unsupported service ${s}. Supported: ${Object.keys(SERVICES).join(", ")}`);
    return def;
  });
  const sudo = 'SUDO=""; if [ "$(id -u)" != "0" ] && command -v sudo >/dev/null 2>&1; then SUDO="sudo"; fi';
  const aptPkgs = svc.map((s) => s.apt).filter((p): p is string => Boolean(p));
  const aptLine = aptPkgs.length ? `if ! dpkg -s ${aptPkgs.join(" ")} >/dev/null 2>&1; then\n  $SUDO apt-get update -qq\n  DEBIAN_FRONTEND=noninteractive $SUDO apt-get install -y -qq ${aptPkgs.join(" ")} >/dev/null\nfi\n` : "";
  const extraInstallLines = svc.map((s) => s.installCmd).filter((c): c is string => Boolean(c)).join("\n");
  const extraBlock = extraInstallLines ? `${extraInstallLines}\n` : "";
  // The example's values are the local defaults tests expect; an existing .env is never overwritten.
  const envLine = opts.envExample ? "[ -f .env ] || cp .env.example .env\n" : "";
  const installSh = `#!/usr/bin/env bash\n# Installs what agents need to build and test this repo. Safe to rerun.\nset -euo pipefail\n${sudo}\n${aptLine}${extraBlock}${envLine}${installLines}\n`;
  const startLines = svc.map((s) => `${s.start}\nfor i in $(seq 1 30); do\n  if ${s.ready}; then break; fi\n  sleep 1\n  if [ "$i" = 30 ]; then echo "${s.label} didn't become ready" >&2; exit 1; fi\ndone`).join("\n");
  const startSh = `#!/usr/bin/env bash\n# Starts the local services tests need and waits until they are ready. Safe to rerun.\nset -euo pipefail\n${startLines || "true"}\n`;
  const env: Record<string, unknown> = { name: `${audit.repo.name} agents`, install: "bash scripts/agent-install.sh", start: "bash scripts/agent-start.sh" };
  const files: Record<string, string> = { "scripts/agent-install.sh": installSh, "scripts/agent-start.sh": startSh };
  if (opts.dockerfile && aptPkgs.length) {
    const image = audit.environment.image ?? "node:22-bookworm-slim";
    files[".cursor/Dockerfile"] = `FROM ${image}\nRUN apt-get update -qq && DEBIAN_FRONTEND=noninteractive apt-get install -y -qq ${aptPkgs.join(" ")} && rm -rf /var/lib/apt/lists/*\n`;
    env.build = { dockerfile: "Dockerfile", context: "." };
  }
  for (const key of Object.keys(env)) if (!ENV_KEYS.has(key)) fail(`Internal error: ${key} isn't an allowed environment.json field`);
  files[".cursor/environment.json"] = JSON.stringify(env, null, 2) + "\n";
  return { files, environmentJson: env, services };
}

export function writeFiles(repo: string, files: Record<string, string>, force: boolean): string[] {
  const written: string[] = [];
  for (const [rel, text] of Object.entries(files)) {
    const full = resolve(repo, rel);
    if (exists(full) && !force) fail(`${rel} already exists. Pass --force to overwrite it.`);
    writeText(full, text);
    if (rel.endsWith(".sh")) chmodSync(full, 0o755);
    written.push(rel);
  }
  return written;
}
