import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { chmodSync, mkdirSync, mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { createServer } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, test } from "node:test";
import {
  AUDIT_ID_LABEL,
  ContainerSession,
  DOCKER_SOCKET_MOUNT_REFUSED,
  OWNER_HOST_LABEL,
  OWNER_PID_LABEL,
  SIDECAR_ROLE_LABEL,
  createInternalNetworkArgs,
  internalNetworkName,
  sidecarStartArgs,
} from "../skill/agent-readiness/scripts/lib/container.ts";
import {
  COMPOSE_TEST_FILE,
  NESTED_RUNTIME_UNAVAILABLE,
  SidecarCluster,
  buildLoopbackServicePlan,
  detectTestcontainers,
  discoverEmulationPlan,
  evaluateSandboxSkips,
  isTestcontainersOutputFailure,
  parseComposeTestFile,
  parseEnvironmentServices,
  parseSkippedTests,
  resolveTestcontainersPolicy,
  wrapLoopbackIsolatedCommand,
} from "../skill/agent-readiness/scripts/lib/emulation.ts";
import { SIDECAR_IMAGES, SIDECAR_SERVICE_KEYS } from "../skill/agent-readiness/scripts/lib/images.ts";
import { componentPolicy, loadPolicy } from "../skill/agent-readiness/scripts/lib/policy.ts";
import type { ArchetypeClassification } from "../skill/agent-readiness/scripts/lib/profile.ts";
import { makeExecutors, nativeTestcontainersComponents, newBudget, runServiceChecks } from "../skill/agent-readiness/scripts/lib/replay.ts";
import type { Executor, Executors, PhaseResult, PreparedServiceComponent } from "../skill/agent-readiness/scripts/lib/replay.ts";
import { renderEnvFiles } from "../skill/agent-readiness/scripts/lib/skill.ts";
import { loadRubric } from "../skill/agent-readiness/scripts/lib/rubric.ts";
import {
  checkApiBreakingDiff,
  checkBootSmoke,
  checkEmulatedDeps,
  checkExternalApiFidelity,
  checkMigrationsAndContracts,
  checkOfflineStubs,
  diffGraphqlBreaking,
  diffJsonSchemaBreaking,
  diffOpenApiBreaking,
  diffProtobufBreaking,
  validateApiSpecText,
} from "../skill/agent-readiness/scripts/lib/service-checks.ts";
import { removeTree } from "../skill/agent-readiness/scripts/lib/teardown.ts";
import { makeAudit } from "./helpers.ts";

function makeTree(files: Record<string, string>): string {
  const dir = mkdtempSync(join(tmpdir(), "readiness-emul-"));
  for (const [rel, text] of Object.entries(files)) {
    mkdirSync(join(dir, rel, ".."), { recursive: true });
    writeFileSync(join(dir, rel), text);
  }
  return dir;
}

function getFreePort(): Promise<number> {
  return new Promise((resolve, reject) => {
    const srv = createServer();
    srv.listen(0, "127.0.0.1", () => {
      const addr = srv.address();
      if (!addr || typeof addr === "string") {
        srv.close();
        reject(new Error("failed to allocate free port"));
        return;
      }
      const { port } = addr;
      srv.close(() => resolve(port));
    });
    srv.on("error", reject);
  });
}

const serviceClass = (extra: Partial<ArchetypeClassification> = {}): ArchetypeClassification => ({
  component: "api",
  path: ".",
  archetype: "service",
  source: "structural",
  exempt: null,
  requiresServiceGates: true,
  signals: ["runtime server dependency (fastify)"],
  backingStores: ["postgres"],
  externalApis: [],
  settleBy: null,
  ...extra,
});

const libraryClass = (): ArchetypeClassification => ({
  component: "core",
  path: ".",
  archetype: "library",
  source: "structural",
  exempt: "library_component",
  requiresServiceGates: false,
  signals: ["library packaging (exports, types)"],
  backingStores: [],
  externalApis: [],
  settleBy: null,
});

describe("Docker --internal sidecar args, compose parser, and security guardrails", () => {
  test("creates --internal network args and sidecar run args with tmpfs, resource limits, orphan labels, and metadata blocks", () => {
    const net = internalNetworkName("aud-2026-01");
    assert.equal(net, "readiness-net-aud-2026-01");
    const netArgs = createInternalNetworkArgs(net, "aud-2026-01");
    assert.ok(netArgs.includes("--internal"));
    assert.ok(netArgs.includes(`${OWNER_PID_LABEL}=${process.pid}`));
    assert.ok(netArgs.some((a) => a.startsWith(`${OWNER_HOST_LABEL}=`)));
    assert.ok(netArgs.includes(`${AUDIT_ID_LABEL}=aud-2026-01`));

    const args = sidecarStartArgs({
      name: "readiness-sidecar-aud-pg",
      alias: "postgres",
      image: "postgres:16-alpine",
      network: net,
      auditId: "aud-2026-01",
      tmpfs: ["/var/lib/postgresql/data"],
      memoryMb: 512,
      cpus: 1,
      pids: 256,
      env: Object.fromEntries([["POSTGRES_PASSWORD", "postgres"]]),
    });
    assert.ok(args.includes("--network") && args.includes(net));
    assert.ok(args.includes("--network-alias") && args.includes("postgres"));
    assert.ok(args.includes("--tmpfs") && args.includes("/var/lib/postgresql/data:rw,size=256m"));
    assert.ok(args.includes("--memory") && args.includes("512m"));
    assert.ok(args.includes("--pids-limit") && args.includes("256"));
    assert.ok(args.includes("--security-opt") && args.includes("no-new-privileges"));
    assert.ok(args.includes("--init"));
    assert.ok(args.includes("metadata.google.internal:127.0.0.1"));
    assert.ok(args.includes(`${SIDECAR_ROLE_LABEL}=sidecar`));
  });

  test("refuses /var/run/docker.sock mounts in sidecarStartArgs and compose.test.yml", () => {
    assert.throws(
      () =>
        sidecarStartArgs({
          name: "bad",
          alias: "bad",
          image: "alpine:3",
          network: "readiness-net-1",
          auditId: "1",
          readOnlyMounts: [{ hostPath: "/var/run/docker.sock", containerPath: "/var/run/docker.sock" }],
        }),
      new RegExp(DOCKER_SOCKET_MOUNT_REFUSED.slice(0, 30)),
    );

    const dir = makeTree({
      [COMPOSE_TEST_FILE]: [
        "services:",
        "  bad:",
        "    image: postgres:16-alpine",
        "    privileged: true",
        "    network_mode: host",
        "    volumes:",
        "      - /var/run/docker.sock:/var/run/docker.sock",
        "      - ../../outside:/data",
      ].join("\n"),
    });
    try {
      const parsed = parseComposeTestFile(dir);
      assert.ok(parsed.errors.some((e) => /privileged/.test(e)));
      assert.ok(parsed.errors.some((e) => /network_mode/.test(e)));
      assert.ok(parsed.errors.some((e) => /docker\.sock/.test(e)));
      assert.ok(parsed.errors.some((e) => /outside the repository/.test(e)));
    } finally {
      removeTree(dir);
    }
  });

  test("parses valid .agent-readiness/compose.test.yml and .cursor/environment.json services across all 9 supported service types", () => {
    assert.deepEqual(
      [...SIDECAR_SERVICE_KEYS].sort(),
      ["kafka", "mailpit", "minio", "mongodb", "mysql", "postgres", "prism", "redis", "wiremock"],
    );
    for (const k of SIDECAR_SERVICE_KEYS) {
      assert.ok(SIDECAR_IMAGES[k].tmpfs.length > 0, `${k} has tmpfs`);
      assert.ok(SIDECAR_IMAGES[k].memoryMb >= 128, `${k} has memory limit`);
    }

    const dir = makeTree({
      "specs/openapi.yaml": "openapi: 3.0.3\ninfo:\n  title: Demo\n  version: 1.0.0\npaths: {}\n",
      [COMPOSE_TEST_FILE]: [
        "services:",
        "  db:",
        "    image: postgres:16-alpine",
        "    tmpfs:",
        "      - /var/lib/postgresql/data",
        "    mem_limit: 512m",
        "    environment:",
        "      POSTGRES_DB: app_test",
        "  cache:",
        "    image: redis:7-alpine",
        "  broker:",
        "    image: redpandadata/redpanda:v24.2.10",
        "  s3:",
        "    image: minio/minio:latest",
        "  smtp:",
        "    image: axllent/mailpit:v1.21",
        "  stubs:",
        "    image: wiremock/wiremock:3.9.2",
        "  prism:",
        "    image: stoplight/prism:5.11.0",
        "    volumes:",
        "      - ./specs/openapi.yaml:/spec/openapi.yaml:ro",
      ].join("\n"),
    });
    try {
      const plan = discoverEmulationPlan(dir, null);
      assert.equal(plan.source, "compose_test_file");
      assert.deepEqual(plan.errors, []);
      assert.equal(plan.services.length, 7);
      assert.equal(plan.services[0].serviceKey, "postgres");
      assert.equal(plan.services[0].env.POSTGRES_DB, "app_test");
      assert.equal(plan.services[2].serviceKey, "kafka");
      assert.equal(plan.services[3].serviceKey, "minio");
      assert.equal(plan.services[4].serviceKey, "mailpit");
      assert.equal(plan.services[5].serviceKey, "wiremock");
      assert.equal(plan.services[6].serviceKey, "prism");
      assert.equal(plan.services[6].readOnlyMounts.length, 1);
    } finally {
      removeTree(dir);
    }

    const envDir = makeTree({
      ".cursor/environment.json": JSON.stringify({
        name: "demo",
        services: ["mysql", "mongodb", "mailpit", "wiremock", "prism"],
      }),
    });
    try {
      const parsed = parseEnvironmentServices(envDir);
      assert.deepEqual(parsed.errors, []);
      assert.deepEqual(
        parsed.services.map((s) => s.serviceKey),
        ["mysql", "mongodb", "mailpit", "wiremock", "prism"],
      );
    } finally {
      removeTree(envDir);
    }
  });

  test("SidecarCluster orchestrates pre-pull, --internal network, resetState, and zero-orphan teardown via container.ts", () => {
    const binDir = mkdtempSync(join(tmpdir(), "readiness-fake-docker-"));
    const logFile = join(binDir, "calls.log");
    const fakeBin = join(binDir, "docker");
    writeFileSync(
      fakeBin,
      [
        "#!/usr/bin/env bash",
        `echo "$*" >> ${JSON.stringify(logFile)}`,
        'case "$1" in',
        '  ps) echo "" ;;',
        '  network) if [ "$2" = "ls" ]; then echo ""; fi ;;',
        '  image) exit 0 ;;',
        '  exec) echo "ok" ;;',
        '  *) echo "ok" ;;',
        "esac",
      ].join("\n"),
    );
    chmodSync(fakeBin, 0o755);

    try {
      const cluster = new SidecarCluster({ bin: fakeBin }, "aud-cluster-1", [
        {
          name: "postgres",
          image: "postgres:16-alpine",
          serviceKey: "postgres",
          env: {},
          tmpfs: ["/var/lib/postgresql/data"],
          memoryMb: 512,
          cpus: 1,
          pids: 256,
          ports: [5432],
          readyCmd: "pg_isready",
          readOnlyMounts: [],
        },
      ]);
      const pull = cluster.prepullOnlineSafe({ skipMetadataCheck: true });
      assert.equal(pull.ok, true);
      const started = cluster.start({ readyTimeoutSec: 5 });
      assert.equal(started.ok, true);
      assert.equal(started.containers.length, 1);
      const reset = cluster.resetState(5);
      assert.equal(reset.ok, true);
      const orphans = cluster.stopAndVerifyZeroOrphans();
      assert.equal(orphans.clean, true);
      assert.deepEqual(orphans.orphans, []);
    } finally {
      removeTree(binDir);
    }
  });

  test("native loopback service plan supports expanded services and unshare -n isolation", () => {
    const plan = buildLoopbackServicePlan(["postgres", "mysql", "mongodb", "kafka", "minio", "mailpit", "wiremock", "prism"], { isolateNetwork: true });
    assert.equal(plan.isolatedNamespace, true);
    assert.match(plan.startScript, /pg_isready/);
    assert.match(plan.startScript, /mysqladmin/);
    assert.match(plan.startScript, /mongod/);
    assert.match(plan.startScript, /redpanda/);
    assert.match(plan.startScript, /minio/);
    assert.match(plan.startScript, /mailpit/);
    assert.match(plan.startScript, /wiremock/);
    assert.match(plan.startScript, /prism/);
    const wrapped = wrapLoopbackIsolatedCommand(["redis", "mailpit"], "npm test", true);
    assert.match(wrapped, /^exec unshare -n --map-current-user/);
    assert.match(wrapped, /redis-server/);
    assert.match(wrapped, /mailpit/);
  });

  test("native loopback Postgres and MySQL run unprivileged in user-space without $SUDO and pass bash -n + stub execution", () => {
    const plan = buildLoopbackServicePlan(["postgres", "mysql"], { isolateNetwork: false });
    assert.doesNotMatch(plan.startScript, /\$SUDO|\bservice\s+(?:postgresql|mariadb|mysql)\b|pg_ctlcluster/);
    assert.doesNotMatch(plan.stopScript, /\$SUDO|\bservice\s+(?:postgresql|mariadb|mysql)\b/);
    assert.match(plan.startScript, /initdb/);
    assert.match(plan.startScript, /pg_ctl/);
    assert.match(plan.startScript, /\/usr\/lib\/postgresql\/\*\/bin/);
    assert.match(plan.startScript, /\/tmp\/readiness-pgdata/);
    assert.match(plan.startScript, /-k \/tmp\/readiness-pgdata -h 127\.0\.0\.1 -p \$PG_PORT/);
    assert.match(plan.startScript, /PG_PORT="\$\{PGPORT:-5432\}"/);
    assert.match(plan.stopScript, /pg_ctl.*-D \/tmp\/readiness-pgdata stop -m fast/);
    assert.match(plan.startScript, /mariadbd|mysqld/);
    assert.match(plan.startScript, /--datadir=\/tmp\/readiness-mysql/);
    assert.match(plan.startScript, /--socket=\/tmp\/readiness-mysql\/mysql\.sock/);
    assert.match(plan.startScript, /--pid-file=\/tmp\/readiness-mysql\/mysqld\.pid/);
    assert.match(plan.startScript, /--bind-address=127\.0\.0\.1/);
    assert.match(plan.startScript, /MYSQL_PORT="\$\{MYSQL_PORT:-3306\}"/);
    assert.match(plan.startScript, /--port="\$MYSQL_PORT"/);
    assert.match(plan.startScript, /--skip-grant-tables/);
    assert.match(plan.stopScript, /mysqladmin --socket=\/tmp\/readiness-mysql\/mysql\.sock shutdown/);

    const wrapped = wrapLoopbackIsolatedCommand(["postgres", "mysql"], "true", false);
    assert.doesNotMatch(wrapped, /\$SUDO/);
    const syntaxWrapped = spawnSync("bash", ["-n", "-c", wrapped], { encoding: "utf8" });
    assert.equal(syntaxWrapped.status, 0, syntaxWrapped.stderr);

    const env = renderEnvFiles(makeAudit({ components: [{ id: "api", share: 1 }] }), ["postgres", "mysql"], { dockerfile: false });
    const startSh = env.files["scripts/agent-start.sh"];
    assert.doesNotMatch(startSh, /\$SUDO/);
    const syntaxStartSh = spawnSync("bash", ["-n"], { input: startSh, encoding: "utf8" });
    assert.equal(syntaxStartSh.status, 0, syntaxStartSh.stderr);

    // Execute generated loopback wrapper end-to-end with stubbed binaries to prove unprivileged execution under set -e.
    const binDir = mkdtempSync(join(tmpdir(), "readiness-pg-my-stub-"));
    const traceFile = join(binDir, "trace.log");
    const stateDir = join(binDir, "state");
    mkdirSync(stateDir, { recursive: true });
    const mkStub = (name: string, body: string) => {
      const p = join(binDir, name);
      writeFileSync(p, `#!/usr/bin/env bash\n${body}\n`);
      chmodSync(p, 0o755);
    };
    try {
      mkStub(
        "initdb",
        `echo "initdb $*" >> "${traceFile}"\nmkdir -p /tmp/readiness-pgdata\necho 16 > /tmp/readiness-pgdata/PG_VERSION`,
      );
      mkStub(
        "pg_ctl",
        `echo "pg_ctl $*" >> "${traceFile}"\ncase "$*" in\n  *start*) echo 99999 > /tmp/readiness-pgdata/postmaster.pid; touch "${stateDir}/pg_up" ;;\n  *stop*) rm -f "${stateDir}/pg_up" /tmp/readiness-pgdata/postmaster.pid ;;\nesac`,
      );
      mkStub("pg_isready", `echo "pg_isready $*" >> "${traceFile}"\n[ -f "${stateDir}/pg_up" ]`);
      mkStub(
        "mariadb-install-db",
        `echo "mariadb-install-db $*" >> "${traceFile}"\nmkdir -p /tmp/readiness-mysql/mysql`,
      );
      mkStub(
        "mariadbd",
        `echo "mariadbd $*" >> "${traceFile}"\ntouch "${stateDir}/my_up"\necho $$ > /tmp/readiness-mysql/mysqld.pid\nsleep 2`,
      );
      mkStub(
        "mysqladmin",
        `echo "mysqladmin $*" >> "${traceFile}"\ncase "$*" in\n  *ping*) [ -f "${stateDir}/my_up" ] ;;\n  *shutdown*) rm -f "${stateDir}/my_up" /tmp/readiness-mysql/mysqld.pid ;;\nesac`,
      );
      const run = spawnSync("bash", ["-c", wrapped], {
        encoding: "utf8",
        env: { ...process.env, PATH: `${binDir}:${process.env.PATH ?? ""}` },
        timeout: 15000,
      });
      assert.equal(run.status, 0, run.stderr || run.stdout);
      const trace = readFileSync(traceFile, "utf8");
      assert.match(trace, /pg_ctl.*start/);
      assert.match(trace, /pg_isready -q -h 127\.0\.0\.1 -p 5432/);
      assert.match(trace, /pg_ctl.*stop -m fast/);
      assert.match(trace, /mariadbd --no-defaults/);
      assert.match(trace, /mysqladmin ping -h 127\.0\.0\.1 -P 3306 --silent/);
      assert.match(trace, /mysqladmin --socket=\/tmp\/readiness-mysql\/mysql\.sock shutdown/);
    } finally {
      removeTree(binDir);
      removeTree("/tmp/readiness-pgdata");
      removeTree("/tmp/readiness-mysql");
    }
  });
});

describe("D7: Testcontainers detection and execution policy without DinD or docker.sock", () => {
  test("detects Testcontainers across .NET, Java, Go, Node, and Python", () => {
    const dir = makeTree({
      "dotnet/App.Tests.csproj": '<Project><ItemGroup><PackageReference Include="Testcontainers.PostgreSql" Version="3.9.0" /></ItemGroup></Project>',
      "jvm/pom.xml": "<project><dependencies><dependency><groupId>org.testcontainers</groupId><artifactId>postgresql</artifactId></dependency></dependencies></project>",
      "go/go.mod": "module demo\n\nrequire github.com/testcontainers/testcontainers-go v0.33.0\n",
      "node/package.json": JSON.stringify({ devDependencies: { testcontainers: "10.13.0" } }),
      "py/pyproject.toml": '[project]\ndependencies = ["testcontainers>=4.8.0"]\n',
    });
    try {
      const det = detectTestcontainers(dir, undefined, [
        "dotnet/App.Tests.csproj",
        "jvm/pom.xml",
        "go/go.mod",
        "node/package.json",
        "py/pyproject.toml",
      ]);
      assert.equal(det.detected, true);
      assert.deepEqual([...det.ecosystems].sort(), ["dotnet", "go", "java", "node", "python"]);
    } finally {
      removeTree(dir);
    }
  });

  test("allows native Docker on auto-detected disposable cloud VMs/CI and blocks laptops with nested_runtime_unavailable (never mounting docker.sock)", () => {
    const cloudVm = resolveTestcontainersPolicy({
      detected: true,
      hasComposeFallback: false,
      vm: { kind: "cursor_cloud_agent", label: "a Cursor Cloud Agent VM", signals: ["a cloud agent pod cgroup"] },
      dockerAvailable: true,
    });
    assert.equal(cloudVm.mode, "native_disposable_vm");
    assert.equal(cloudVm.mountDockerSocket, false);

    const ciRunner = resolveTestcontainersPolicy({
      detected: true,
      hasComposeFallback: false,
      vm: { kind: "ci_runner", label: "an ephemeral CI runner", signals: ["RUNNER_ENVIRONMENT=github-hosted"] },
      dockerAvailable: true,
    });
    assert.equal(ciRunner.mode, "native_disposable_vm");
    assert.equal(ciRunner.mountDockerSocket, false);

    const laptop = resolveTestcontainersPolicy({
      detected: true,
      hasComposeFallback: false,
      vm: null,
      dockerAvailable: true,
    });
    assert.equal(laptop.mode, "blocked");
    assert.equal(laptop.mountDockerSocket, false);
    if (laptop.mode === "blocked") {
      assert.equal(laptop.blockedReason, NESTED_RUNTIME_UNAVAILABLE);
    }

    const userDeclared = resolveTestcontainersPolicy({
      detected: true,
      hasComposeFallback: false,
      vm: { kind: "declared", label: "a machine the user declared disposable", signals: ["declared"] },
      dockerAvailable: true,
    });
    assert.equal(userDeclared.mode, "blocked");
    assert.equal(userDeclared.mountDockerSocket, false);

    const withCompose = resolveTestcontainersPolicy({
      detected: true,
      hasComposeFallback: true,
      vm: null,
      dockerAvailable: true,
    });
    assert.equal(withCompose.mode, "compose_sidecars");
    assert.equal(withCompose.mountDockerSocket, false);

    assert.equal(isTestcontainersOutputFailure("java.lang.IllegalStateException: Could not find a valid Docker environment"), true);
    assert.equal(isTestcontainersOutputFailure("AssertionError: expected 1 to equal 2"), false);
  });

  test("B3: pickExecutors routes Testcontainers components to native VM executor on trusted disposable VMs with Docker", () => {
    const dir = makeTree({
      "package.json": JSON.stringify({ name: "tc-svc", devDependencies: { testcontainers: "10.13.0" } }),
    });
    const fakeBinDir = mkdtempSync(join(tmpdir(), "readiness-b3-docker-"));
    const callLog = join(fakeBinDir, "docker.log");
    const fakeDocker = join(fakeBinDir, "docker");
    writeFileSync(
      fakeDocker,
      [
        "#!/usr/bin/env bash",
        `echo "$*" >> ${JSON.stringify(callLog)}`,
        'if [ "$1" = "info" ]; then echo "26.1.0"; exit 0; fi',
        "exit 1",
      ].join("\n") + "\n",
    );
    chmodSync(fakeDocker, 0o755);

    const prevPath = process.env.PATH;
    try {
      const audit = makeAudit({ rubric: "2027-01", components: [{ id: "app", share: 1, archetype: "service" }] });
      const cloudVm = { kind: "cursor_cloud_agent" as const, label: "a Cursor Cloud Agent VM", signals: ["a cloud agent pod cgroup"] };
      const ciRunner = { kind: "ci_runner" as const, label: "an ephemeral CI runner", signals: ["RUNNER_ENVIRONMENT=github-hosted"] };

      assert.deepEqual(
        [...nativeTestcontainersComponents(dir, audit.profile!, audit.profile!.components, cloudVm, true)],
        ["app"],
      );
      assert.deepEqual(
        [...nativeTestcontainersComponents(dir, audit.profile!, audit.profile!.components, ciRunner, true)],
        ["app"],
      );
      assert.deepEqual(
        [...nativeTestcontainersComponents(dir, audit.profile!, audit.profile!.components, null, true)],
        [],
        "non-disposable host must never route Testcontainers natively",
      );
      assert.deepEqual(
        [...nativeTestcontainersComponents(dir, audit.profile!, audit.profile!.components, { kind: "declared", label: "declared", signals: ["declared"] }, true)],
        [],
        "user-declared machine must not route Testcontainers natively",
      );

      // End-to-end makeExecutors() with Docker available on PATH and auto-detected disposable cloud VM:
      // must pick native vmExecutor (where="disposable_vm", strength="clean_replay") without starting a container.
      process.env.PATH = `${fakeBinDir}:${prevPath ?? ""}`;
      const logs: string[] = [];
      const exs = makeExecutors(audit, dir, "auto", (l) => logs.push(l), undefined, false, true, cloudVm);
      try {
        const compEx = exs.forComponent("app");
        assert.equal(compEx.where, "disposable_vm");
        assert.equal(compEx.strength, "clean_replay");
        assert.ok(logs.some((l) => /running natively on the VM against host Docker/.test(l)), logs.join("\n"));
        const calls = readFileSync(callLog, "utf8").trim().split("\n");
        assert.ok(calls.every((c) => c.startsWith("info ")), `must not start a Docker container when routed natively: ${calls.join("; ")}`);
      } finally {
        exs.close();
      }
    } finally {
      if (prevPath !== undefined) process.env.PATH = prevPath;
      else delete process.env.PATH;
      removeTree(dir);
      removeTree(fakeBinDir);
    }
  });

  test("B3: runServiceChecks attributes blocked (nested_runtime_unavailable) whenever Testcontainers fails inside a container without Docker", async () => {
    const dir = makeTree({ "package.json": JSON.stringify({ name: "tc-svc" }) });
    try {
      const rubric = loadRubric("2027-01");
      const audit = makeAudit({ rubric: "2027-01", components: [{ id: "api", share: 1, archetype: "service" }] });
      const testCmd = audit.contract.find((c) => c.kind === "test")!;
      const containerEx: Executor = {
        where: "container",
        strength: "clean_replay",
        image: "node:22-bookworm",
        imageSource: "audit",
        root: dir,
        exec: async () => ({ exitCode: 1, timedOut: false, durationMs: 5, output: "Error: Could not find a valid Docker environment" }),
        offline: () => true,
        networkOff: true,
        close: () => {},
      };
      const exs: Executors = {
        groups: [{ ex: containerEx, components: ["api"], repoWide: true }],
        forComponent: () => containerEx,
        repo: containerEx,
        close: () => {},
      };
      const results: PhaseResult[] = [
        {
          cmd: testCmd,
          status: "fail",
          outcome: { exitCode: 1, timedOut: false, durationMs: 10, output: "java.lang.IllegalStateException: Could not find a valid Docker environment" },
          diagnosis: null,
          note: "",
          executor: containerEx,
        },
      ];
      const prepared = new Map<string, PreparedServiceComponent>([
        [
          "api",
          {
            comp: audit.profile!.components[0],
            classification: serviceClass({ component: "api" }),
            policy: componentPolicy(null, "api"),
            plan: { source: "none", sourceFile: null, services: [], errors: [] },
            tcPolicy: { mode: "native_disposable_vm", mountDockerSocket: false, reason: "simulated policy mismatch" },
            cluster: null,
            loopbackServices: [],
            containerOnlyBlocked: false,
            sidecarError: null,
          },
        ],
      ]);

      await runServiceChecks(audit, dir, dir, audit.profile!, rubric, exs, results, prepared, newBudget(5, 10), ["package.json"], () => {});
      const emu = audit.serviceChecks?.api?.find((r) => r.checkId === "service.emulated_deps");
      assert.ok(emu, "expected service.emulated_deps record");
      assert.equal(emu.outcome, "blocked", `expected blocked, got ${JSON.stringify(emu)}`);
      assert.equal(emu.blockedReason, NESTED_RUNTIME_UNAVAILABLE);
    } finally {
      removeTree(dir);
    }
  });

  test("B6: SidecarCluster detaches attached test containers before docker network rm, preventing active-endpoint leaks", () => {
    const binDir = mkdtempSync(join(tmpdir(), "readiness-b6-docker-"));
    const logFile = join(binDir, "calls.log");
    const stateFile = join(binDir, "attached.txt");
    const fakeBin = join(binDir, "docker");
    writeFileSync(
      fakeBin,
      [
        "#!/usr/bin/env bash",
        `echo "$*" >> ${JSON.stringify(logFile)}`,
        'case "$1" in',
        '  ps) echo "" ;;',
        '  image) exit 0 ;;',
        '  exec) echo "ok" ;;',
        '  inspect) echo "bridge readiness-net-aud-b6-1" ;;',
        '  network)',
        '    if [ "$2" = "connect" ]; then echo "$4" > ' + JSON.stringify(stateFile) + '; exit 0; fi',
        '    if [ "$2" = "disconnect" ]; then if [ "$3" = "readiness-net-aud-b6-1" ]; then rm -f ' + JSON.stringify(stateFile) + '; fi; exit 0; fi',
        '    if [ "$2" = "rm" ]; then',
        '      if [ -f ' + JSON.stringify(stateFile) + ' ]; then echo "Error response from daemon: network has active endpoints" >&2; exit 1; fi',
        '      exit 0',
        '    fi',
        '    if [ "$2" = "ls" ]; then',
        '      if [ -f ' + JSON.stringify(stateFile) + ' ]; then echo "readiness-net-aud-b6-1"; fi',
        '      exit 0',
        '    fi',
        '    ;;',
        '  *) echo "ok" ;;',
        "esac",
      ].join("\n") + "\n",
    );
    chmodSync(fakeBin, 0o755);

    try {
      const runtime = { bin: fakeBin };
      const cluster = new SidecarCluster(runtime, "aud-b6-1", [
        {
          name: "postgres",
          image: "postgres:16-alpine",
          serviceKey: "postgres",
          env: {},
          tmpfs: ["/var/lib/postgresql/data"],
          memoryMb: 512,
          cpus: 1,
          pids: 256,
          ports: [5432],
          readyCmd: "pg_isready",
          readOnlyMounts: [],
        },
      ]);
      const started = cluster.start({ readyTimeoutSec: 5 });
      assert.equal(started.ok, true);

      const session = new ContainerSession(runtime, "readiness-test-container", "node:22-bookworm", binDir, [], null);
      assert.equal(session.attachInternalNetwork(cluster.network), true);
      cluster.registerAttached(() => {
        session.detachInternalNetwork(cluster.network);
      });

      const report = cluster.stopAndVerifyZeroOrphans();
      assert.equal(report.clean, true, `expected zero orphans, got ${JSON.stringify(report.orphans)}`);
      assert.deepEqual(report.orphans, []);

      const calls = readFileSync(logFile, "utf8").trim().split("\n");
      const disconnectIdx = calls.findIndex((c) => c === `network disconnect ${cluster.network} readiness-test-container`);
      const removeNetIdx = calls.findIndex((c) => c === `network rm ${cluster.network}`);
      assert.ok(disconnectIdx >= 0, `expected network disconnect in ${calls.join("\n")}`);
      assert.ok(removeNetIdx >= 0, `expected network rm in ${calls.join("\n")}`);
      assert.ok(disconnectIdx < removeNetIdx, `network disconnect (${disconnectIdx}) must happen BEFORE network rm (${removeNetIdx})`);
    } finally {
      removeTree(binDir);
    }
  });
});

describe("bounded sandboxSkipTags allowlist and runner skipped-count parsing", () => {
  test("parses passed, failed, and skipped counts across major runners", () => {
    assert.deepEqual(parseSkippedTests("# tests 10\n# pass 8\n# fail 0\n# skipped 2\n"), { passed: 8, failed: 0, skipped: 2, total: 10 });
    assert.deepEqual(parseSkippedTests("Tests: 2 skipped, 8 passed, 10 total\n"), { passed: 8, failed: 0, skipped: 2, total: 10 });
    assert.deepEqual(parseSkippedTests("      Tests  8 passed | 2 skipped (10)\n"), { passed: 8, failed: 0, skipped: 2, total: 10 });
    assert.deepEqual(parseSkippedTests("=== 8 passed, 2 skipped in 0.42s ===\n"), { passed: 8, failed: 0, skipped: 2, total: 10 });
    assert.deepEqual(parseSkippedTests("Passed!  - Failed:     0, Passed:    12, Skipped:     3, Total:    15\n"), { passed: 12, failed: 0, skipped: 3, total: 15 });
    assert.deepEqual(parseSkippedTests("Tests run: 10, Failures: 0, Errors: 0, Skipped: 2\n"), { passed: 8, failed: 0, skipped: 2, total: 10 });
    assert.deepEqual(parseSkippedTests("test result: ok. 7 passed; 0 failed; 1 ignored; 0 measured;\n"), { passed: 7, failed: 0, skipped: 1, total: 8 });
  });

  test("enforces bounded sandboxSkipTags allowlist and rejects unallowlisted or excessive skips", () => {
    const dir = makeTree({
      ".agent-readiness/policy.json": JSON.stringify({
        schema: "agent-readiness/policy@1",
        sandboxSkipTags: ["sandbox"],
        maxSkippedOffline: 2,
      }),
      "tests/payment.test.py": "@pytest.mark.sandbox\ndef test_stripe_live(): pass\n",
    });
    try {
      const pol = componentPolicy(loadPolicy(dir), "api");
      const ok = evaluateSandboxSkips({
        output: "=== 8 passed, 2 skipped in 0.42s ===",
        policy: pol,
        tree: dir,
        testFiles: ["tests/payment.test.py"],
      });
      assert.equal(ok.ok, true);
      assert.deepEqual(ok.matchedTags, ["sandbox"]);

      const tooMany = evaluateSandboxSkips({
        output: "=== 8 passed, 3 skipped in 0.42s ===",
        policy: pol,
        tree: dir,
        testFiles: ["tests/payment.test.py"],
      });
      assert.equal(tooMany.ok, false);
      assert.match(tooMany.reason, /exceed policy maxSkippedOffline/);

      const noPolicy = evaluateSandboxSkips({
        output: "=== 8 passed, 1 skipped in 0.42s ===",
        policy: { sandboxSkipTags: [], maxSkippedOffline: 0 },
        tree: dir,
        testFiles: ["tests/payment.test.py"],
      });
      assert.equal(noPolicy.ok, false);
      assert.match(noPolicy.reason, /no sandboxSkipTags allowlist/);
    } finally {
      removeTree(dir);
    }
  });
});

describe("archetype-scoped L2 service checks and L3 API contract fidelity / breaking diffs", () => {
  test("service.emulated_deps requires 2 consecutive clean offline runs with resettable state and exempts libraries", async () => {
    const dir = makeTree({ "package.json": "{}" });
    const defaultPolicy = componentPolicy(null, "api");
    try {
      const libRes = await checkEmulatedDeps({
        classification: libraryClass(),
        policy: defaultPolicy,
        tree: dir,
        testFiles: [],
        networkOff: true,
        hasEmulatedDeps: false,
        runOnce: async () => ({ exitCode: 0, timedOut: false, durationMs: 10, output: "# tests 1\n# pass 1\n# fail 0\n" }),
        resetDeps: () => ({ ok: true }),
      });
      assert.equal(libRes.outcome, "exempt");
      assert.equal(libRes.exempt, "library_component");

      let resetCount = 0;
      const passRes = await checkEmulatedDeps({
        classification: serviceClass(),
        policy: defaultPolicy,
        tree: dir,
        testFiles: [],
        networkOff: true,
        hasEmulatedDeps: true,
        runOnce: async () => ({ exitCode: 0, timedOut: false, durationMs: 25, output: "# tests 5\n# pass 5\n# fail 0\n" }),
        resetDeps: () => {
          resetCount++;
          return { ok: true };
        },
      });
      assert.equal(passRes.outcome, "pass");
      assert.equal(resetCount, 1);

      const dirtyState = await checkEmulatedDeps({
        classification: serviceClass(),
        policy: defaultPolicy,
        tree: dir,
        testFiles: [],
        networkOff: true,
        hasEmulatedDeps: true,
        runOnce: async (idx) => ({
          exitCode: idx === 1 ? 0 : 1,
          timedOut: false,
          durationMs: 25,
          output: idx === 1 ? "# tests 5\n# pass 5\n# fail 0\n" : "duplicate key value violates unique constraint",
        }),
        resetDeps: () => ({ ok: true }),
      });
      assert.equal(dirtyState.outcome, "not_met");
      assert.match(dirtyState.summary, /run 2 failed after state reset/);
    } finally {
      removeTree(dir);
    }
  });

  test("service.offline_stubs verifies zero public egress with WireMock/Prism/MSW/VCR and rejects unstubbed external APIs", () => {
    const dir = makeTree({
      "package.json": JSON.stringify({ dependencies: { stripe: "14.0.0" }, devDependencies: { msw: "2.4.0" } }),
      "mocks/handlers/stripe.ts": "import { http } from 'msw'; export const handlers = [http.get('/v1/charges', () => {})];\n",
    });
    const policy = componentPolicy(null, "api");
    try {
      const ok = checkOfflineStubs({
        classification: serviceClass({ externalApis: ["stripe"] }),
        policy,
        tree: dir,
        files: ["package.json", "mocks/handlers/stripe.ts"],
        networkOff: true,
        offlineTestOutput: "# tests 4\n# pass 4\n# fail 0\n",
        offlineTestPassed: true,
      });
      assert.equal(ok.outcome, "pass");
      assert.match(ok.summary, /msw/);

      const egress = checkOfflineStubs({
        classification: serviceClass({ externalApis: ["stripe"] }),
        policy,
        tree: dir,
        files: ["package.json", "mocks/handlers/stripe.ts"],
        networkOff: true,
        offlineTestOutput: "FetchError: request to https://api.stripe.com/v1/charges failed, reason: getaddrinfo ENOTFOUND",
        offlineTestPassed: false,
      });
      assert.equal(egress.outcome, "not_met");
      assert.match(egress.summary, /api\.stripe\.com/);
    } finally {
      removeTree(dir);
    }
  });

  test("service.boot_smoke boots a real local HTTP server offline, checks readiness + E2E smoke, and verifies zero-orphan teardown", async () => {
    const port = await getFreePort();
    const dir = makeTree({
      "server.mjs": [
        "import http from 'node:http';",
        "const srv = http.createServer((req, res) => {",
        "  if (req.url === '/health') { res.writeHead(200); res.end('ok'); return; }",
        "  if (req.url === '/api/items') { res.writeHead(200, {'content-type':'application/json'}); res.end(JSON.stringify({ items: ['alpha'] })); return; }",
        "  res.writeHead(404); res.end('not found');",
        "});",
        `srv.listen(${port}, '127.0.0.1');`,
      ].join("\n"),
    });
    const policy = componentPolicy(null, "api");
    try {
      const res = await checkBootSmoke({
        classification: serviceClass(),
        policy,
        cwd: dir,
        startCommand: `${JSON.stringify(process.execPath)} server.mjs`,
        probe: { kind: "http", url: `http://127.0.0.1:${port}/health`, expectedStatus: 200, timeoutSec: 10, intervalMs: 50 },
        smoke: { kind: "http", url: `http://127.0.0.1:${port}/api/items`, expectedStatus: 200, bodyContains: "alpha" },
        networkOff: true,
      });
      assert.equal(res.outcome, "pass", res.summary);
      assert.equal(res.details.probePassed, true);
      assert.equal(res.details.smokePassed, true);
      assert.equal(res.details.zeroOrphans, true);
    } finally {
      removeTree(dir);
    }
  });

  test("service.migrations_and_contracts runs migrations from empty DB and validates OpenAPI/Protobuf/GraphQL/JSON Schema specs", async () => {
    const dir = makeTree({
      "migrations/001_init.sql": "CREATE TABLE items (id INT PRIMARY KEY);\n",
      "openapi.yaml": "openapi: 3.0.3\ninfo:\n  title: Items API\n  version: 1.2.0\npaths:\n  /items:\n    get:\n      responses:\n        '200':\n          description: ok\n",
      "proto/items.proto": 'syntax = "proto3";\npackage items.v1;\nmessage Item { string id = 1; }\n',
      "schema/item.schema.json": JSON.stringify({ $schema: "https://json-schema.org/draft/2020-12/schema", type: "object", properties: { id: { type: "string" } } }),
    });
    const files = ["migrations/001_init.sql", "openapi.yaml", "proto/items.proto", "schema/item.schema.json"];
    try {
      let dbReset = false;
      const res = await checkMigrationsAndContracts({
        classification: serviceClass(),
        tree: dir,
        files,
        migrationCommand: "echo migrated",
        resetEmptyDb: () => {
          dbReset = true;
          return { ok: true };
        },
        runMigration: async () => ({ exitCode: 0, timedOut: false, durationMs: 10, output: "migrated" }),
        checkDrift: () => ({ clean: true, changedFiles: [] }),
      });
      assert.equal(res.outcome, "pass", res.summary);
      assert.equal(dbReset, true);
      assert.equal(res.details.specsChecked, 3);

      const badSpec = validateApiSpecText("openapi.yaml", "openapi", "paths:\n  /x: {}\n");
      assert.equal(badSpec.ok, false);
    } finally {
      removeTree(dir);
    }
  });

  test("L3 Path A External-API Fidelity detects stub drift against pinned OpenAPI contract", () => {
    const openapi = JSON.stringify({
      openapi: "3.0.3",
      info: { title: "Payments", version: "2026-01" },
      paths: {
        "/v1/charges": { post: { responses: { "200": { description: "ok" } } } },
      },
    });
    const dir = makeTree({
      ".agent-readiness/policy.json": JSON.stringify({
        schema: "agent-readiness/policy@1",
        components: {
          api: { externalApis: "contract_pinned", contractPath: "contracts/payments.openapi.json" },
        },
      }),
      "contracts/payments.openapi.json": openapi,
      "wiremock/mappings/charge.json": JSON.stringify({ request: { method: "POST", urlPath: "/v1/charges" }, response: { status: 200 } }),
    });
    try {
      const pol = componentPolicy(loadPolicy(dir), "api");
      const ok = checkExternalApiFidelity({
        classification: serviceClass({ externalApis: ["stripe"] }),
        policy: pol,
        tree: dir,
        files: ["contracts/payments.openapi.json", "wiremock/mappings/charge.json"],
      });
      assert.equal(ok.outcome, "pass", ok.summary);

      writeFileSync(join(dir, "wiremock/mappings/drift.json"), JSON.stringify({ request: { method: "GET", urlPath: "/v1/removed" }, response: { status: 200 } }));
      const drifted = checkExternalApiFidelity({
        classification: serviceClass({ externalApis: ["stripe"] }),
        policy: pol,
        tree: dir,
        files: ["contracts/payments.openapi.json", "wiremock/mappings/charge.json", "wiremock/mappings/drift.json"],
      });
      assert.equal(drifted.outcome, "not_met");
      assert.match(drifted.summary, /stub drift/);
    } finally {
      removeTree(dir);
    }
  });

  test("L3 API breaking-change diff catches breaking OpenAPI, Protobuf, GraphQL, and JSON Schema changes while allowing additive edits", () => {
    const baseOapi = JSON.stringify({
      openapi: "3.0.3",
      info: { title: "API", version: "1.0.0" },
      paths: {
        "/v1/users": { get: { responses: { "200": { description: "ok" } } } },
        "/v1/orders": { post: { requestBody: { content: { "application/json": { schema: { required: ["item"] } } } }, responses: { "201": { description: "created" } } } },
      },
    });
    const additiveOapi = JSON.stringify({
      openapi: "3.0.3",
      info: { title: "API", version: "1.1.0" },
      paths: {
        "/v1/users": { get: { responses: { "200": { description: "ok" } } } },
        "/v1/orders": { post: { requestBody: { content: { "application/json": { schema: { required: ["item"] } } } }, responses: { "201": { description: "created" } } } },
        "/v1/health": { get: { responses: { "200": { description: "ok" } } } },
      },
    });
    const breakingOapi = JSON.stringify({
      openapi: "3.0.3",
      info: { title: "API", version: "2.0.0" },
      paths: {
        "/v1/orders": { post: { requestBody: { content: { "application/json": { schema: { required: ["item", "currency"] } } } }, responses: { "201": { description: "created" } } } },
      },
    });
    assert.deepEqual(diffOpenApiBreaking("openapi.json", baseOapi, additiveOapi), []);
    const oapiBreaks = diffOpenApiBreaking("openapi.json", baseOapi, breakingOapi);
    assert.ok(oapiBreaks.some((c) => c.rule === "endpoint_removed"));
    assert.ok(oapiBreaks.some((c) => c.rule === "required_field_added"));

    const protoBase = 'syntax = "proto3";\nmessage User { string id = 1; string email = 2; }\nservice Users { rpc GetUser (User) returns (User); }\n';
    const protoBreak = 'syntax = "proto3";\nmessage User { int64 id = 3; }\nservice Users {}\n';
    const protoBreaks = diffProtobufBreaking("users.proto", protoBase, protoBreak);
    assert.ok(protoBreaks.some((c) => c.rule === "field_tag_changed"));
    assert.ok(protoBreaks.some((c) => c.rule === "field_type_changed"));
    assert.ok(protoBreaks.some((c) => c.rule === "field_removed"));
    assert.ok(protoBreaks.some((c) => c.rule === "rpc_removed"));

    const gqlBreaks = diffGraphqlBreaking("schema.graphql", "type User { id: ID! name: String! }\n", "type User { id: ID! }\n");
    assert.equal(gqlBreaks.length, 1);
    assert.equal(gqlBreaks[0].rule, "field_removed");

    const jsBreaks = diffJsonSchemaBreaking(
      "item.schema.json",
      JSON.stringify({ type: "object", properties: { id: { type: "string" } }, required: ["id"] }),
      JSON.stringify({ type: "object", properties: { id: { type: "number" } }, required: ["id", "tenant"] }),
    );
    assert.ok(jsBreaks.some((c) => c.rule === "property_type_changed"));
    assert.ok(jsBreaks.some((c) => c.rule === "required_property_added"));

    const dir = makeTree({ "openapi.json": breakingOapi });
    try {
      const report = checkApiBreakingDiff({
        classification: serviceClass(),
        repo: dir,
        tree: dir,
        files: ["openapi.json"],
        baseTexts: { "openapi.json": baseOapi },
      });
      assert.equal(report.outcome, "not_met");
      assert.match(report.summary, /breaking API change/);
    } finally {
      removeTree(dir);
    }
  });
});
