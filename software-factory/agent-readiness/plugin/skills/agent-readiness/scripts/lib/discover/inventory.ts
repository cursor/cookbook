import { basename, dirname, join } from "node:path";
import { readText } from "../util.ts";
import { manifestRules } from "../languages/index.ts";
import { isTestFile } from "../languages/test-paths.ts";

// Every folder that holds a manifest, by every language's manifest rule, including folders the
// scan doesn't treat as projects (marked with the folder name that skips them). Placement then has
// to account for each one: a component, a member of one, a satellite or excluded, never dropped.

export interface InventoryEntry {
  dir: string;
  manifest: string;
  // The folder name that keeps discovery out of it, such as node_modules or fixtures.
  skippedBy?: string;
}

// Vendored, generated and test-data folders: what's under them is never a project of the repo.
export const SKIP_SEGMENT = /^(\..+|node_modules|fixtures?|__fixtures__|testdata|vendor|dist|build|bin|obj|target|Pods|Carthage|DerivedData)$/;
// Build output folders. A committed one that carries its own lockfile is a project after all, such as
// a services/build package.
export const OUTPUT_SEGMENT = /^(dist|build|bin|obj|target)$/;
const XCODE_BUNDLE = /\.(xcodeproj|xcworkspace)$/;
const XCODE_MANIFEST: Record<string, string> = { xcodeproj: "project.pbxproj", xcworkspace: "contents.xcworkspacedata" };
const OTHER = manifestRules();

export function skipSegment(dir: string, lockfileHere: boolean): string | undefined {
  if (dir === ".") return undefined;
  const parts = dir.split("/");
  const hit = parts.find((s) => SKIP_SEGMENT.test(s));
  if (!hit) return undefined;
  // Only the output folder that is the package itself, with its lockfile, is let through.
  if (lockfileHere && OUTPUT_SEGMENT.test(hit) && parts.filter((s) => SKIP_SEGMENT.test(s)).length === 1 && parts.indexOf(hit) === parts.length - 1) return undefined;
  return hit;
}

// The folders and file names of a listing, an Xcode project or workspace counted as one name in the
// folder that holds it.
export function namesByDir(files: string[]): Map<string, string[]> {
  const byDir = new Map<string, string[]>();
  for (const f of files) {
    const segments = f.split("/");
    const bundle = segments.findIndex((s) => XCODE_BUNDLE.test(s));
    const dir = bundle >= 0 ? segments.slice(0, bundle).join("/") || "." : dirname(f);
    const name = bundle >= 0 ? segments[bundle] : basename(f);
    const names = byDir.get(dir) ?? [];
    if (!names.includes(name)) byDir.set(dir, [...names, name]);
  }
  return byDir;
}

export function pythonManifest(names: string[]): string | null {
  if (names.includes("pyproject.toml")) return "pyproject.toml";
  if (names.includes("setup.py")) return "setup.py";
  if (names.includes("requirements.txt") && names.some((n) => n.endsWith(".py"))) return "requirements.txt";
  return null;
}

export function isUnderSubmodule(path: string, submodules: readonly string[] = []): string | undefined {
  if (submodules.length === 0) return undefined;
  const clean = path.replace(/\\/g, "/").replace(/^(?:\.\/)+/, "").replace(/\/+$/, "");
  for (const raw of submodules) {
    const sub = raw.replace(/\\/g, "/").replace(/^(?:\.\/)+/, "").replace(/\/+$/, "");
    if (!sub || sub === ".") continue;
    if (clean === sub || clean.startsWith(`${sub}/`)) return sub;
  }
  return undefined;
}

export function inventory(files: string[], lockfiles: string[], submodules: readonly string[] = []): InventoryEntry[] {
  const out: InventoryEntry[] = [];
  for (const [dir, names] of namesByDir(files)) {
    const rel = (n: string) => (dir === "." ? n : `${dir}/${n}`);
    let manifest: string | null = null;
    if (names.includes("package.json")) manifest = rel("package.json");
    else if (pythonManifest(names)) manifest = rel(pythonManifest(names)!);
    else {
      const rule = OTHER.find((u) => names.some((n) => u.match.test(n)));
      if (rule) {
        const picked = names.filter((n) => rule.match.test(n)).sort()[0];
        const bundle = picked.match(XCODE_BUNDLE)?.[1];
        manifest = rel(bundle ? `${picked}/${XCODE_MANIFEST[bundle]}` : picked);
      }
    }
    if (!manifest) continue;
    const skippedBy = isUnderSubmodule(dir, submodules) ? "submodule" : skipSegment(dir, lockfiles.some((l) => names.includes(l)));
    out.push({ dir, manifest, ...(skippedBy ? { skippedBy } : {}) });
  }
  return out.sort((a, b) => (a.dir === "." ? -1 : b.dir === "." ? 1 : a.dir.localeCompare(b.dir)));
}

export interface StructuralArtifacts {
  migrations: string[];
  composeFiles: string[];
  testComposeFiles: string[];
  dockerfiles: string[];
  apiSpecs: string[];
  appConfigs: string[];
  entryPoints: string[];
}

// Unambiguous database migration paths (framework directories or SQL/CQL files).
const STRICT_MIGRATION_PATH = /(^|\/)(?:db\/migrate|prisma\/migrations|alembic\/versions|flyway|liquibase|drizzle)\/|(^|\/)schemas?\/.+\.(?:sql|cql)$|(^|\/)migrations?\/.+\.(?:sql|cql)$/i;
// Generic `migration/` or `migrations/` folders can also hold YAML/config migrators (e.g.
// `internal/config/migration/multi_account.go`), so code files there require either a timestamped
// migration filename or actual SQL/ORM/DB migration markers.
const GENERIC_MIGRATION_DIR = /(^|\/)migrations?\//i;
const NON_DB_MIGRATION_PARENT = /(^|\/)(?:config|settings|preferences|cli)\//i;
const TIMESTAMPED_MIGRATION_FILE = /(^|\/)(?:\d{3,}|V\d+)[._-][^/]+$/i;
const DB_MIGRATION_CODE = /\b(?:CREATE\s+TABLE|ALTER\s+TABLE|DROP\s+TABLE|ADD\s+COLUMN|schema_migrations|alembic|ActiveRecord::Migration|QueryInterface|django\.db\.migrations|knex|typeorm|sequelize|prisma|golang-migrate|pressly\/goose|sqlx|database\/sql)\b/i;
const MIGRATION_TEST_FILE = /_test\.\w+$|(?:^|\/)[^/]+Test\.(?:[cm]?[jt]sx?|go|py|rs|java|kt|kts|scala|groovy|cs|fs|vb|rb|php|swift|dart|ex|exs)$|\.(?:test|spec)\.[cm]?[jt]sx?$/;

export function isDatabaseMigrationFile(f: string, tree?: string): boolean {
  if (isTestFile(f) || MIGRATION_TEST_FILE.test(f)) return false;
  if (STRICT_MIGRATION_PATH.test(f)) return true;
  if (!GENERIC_MIGRATION_DIR.test(f)) return false;
  if (NON_DB_MIGRATION_PARENT.test(f)) return false;
  if (TIMESTAMPED_MIGRATION_FILE.test(f)) return true;
  if (tree) {
    try {
      return DB_MIGRATION_CODE.test(readText(join(tree, f)));
    } catch {
      return false;
    }
  }
  return false;
}

const COMPOSE_FILE = /(^|\/)(?:\.agent-readiness\/compose\.test\.ya?ml|(?:docker-)?compose(?:\.[\w-]+)?\.ya?ml)$/i;
const DOCKERFILE = /(^|\/)Dockerfile(?:\.[\w.-]+)?$/;
const API_SPEC_FILE = /(^|\/)(?:openapi|swagger)(?:[._-][\w.-]+)?\.(?:ya?ml|json)$|\.proto$|\.(?:graphql|gql)$|\.schema\.json$/i;
// Non-product folders nested under a component (examples, codelabs, docs, installers) whose
// manifests/configs/compose files should not classify the parent component as a service or app.
const NON_PRODUCT_ARTIFACT_SEG = /^_?(?:examples?|samples?|demos?|codelabs?|docs?(?:[-._]v?\d+)?|documentation|website|installers?|testdata|tests?\d*)$/i;
const NON_API_SPEC_SEG = /^_?(?:examples?|samples?|demos?|codelabs?|installers?|testdata|tests?\d*)$/i;
const APP_CONFIG_FILE = /(^|\/)(?:next|nuxt|astro|svelte|remix)\.config\.[cm]?[jt]s$|(^|\/)(?:angular\.json|manage\.py|artisan|bin\/console|config\/application\.rb)$/;
const ENTRY_POINT_FILE = /(^|\/)(?:cmd\/[^/]+\/main\.go|src\/(?:main|lib)\.rs|main\.go|bin\/[^/]+)$/;

// Files belonging directly to `dir`, excluding nested sibling components, git submodules, and skip segments.
export function componentFiles(files: string[], dir: string, otherComponentDirs: string[] = [], submodules: readonly string[] = []): string[] {
  const nested = otherComponentDirs.filter((other) => other !== dir && (dir === "." || other.startsWith(`${dir}/`)));
  return files.filter((f) => {
    if (dir !== "." && f !== dir && !f.startsWith(`${dir}/`)) return false;
    if (nested.some((other) => f === other || f.startsWith(`${other}/`))) return false;
    if (isUnderSubmodule(f, submodules)) return false;
    const rel = dir === "." ? f : f.slice(dir.length + 1);
    const segs = rel.split("/").slice(0, -1);
    if (segs.some((s) => SKIP_SEGMENT.test(s) && s !== ".agent-readiness")) return false;
    return true;
  });
}

function isProductArtifact(dir: string, f: string): boolean {
  const rel = dir === "." ? f : f.slice(dir.length + 1);
  const segs = rel.split("/").slice(0, -1);
  return !segs.some((s) => NON_PRODUCT_ARTIFACT_SEG.test(s));
}

function isComposeArtifact(dir: string, f: string): boolean {
  const rel = dir === "." ? f : f.slice(dir.length + 1);
  const segs = rel.split("/").slice(0, -1);
  return !segs.some((s) => NON_PRODUCT_ARTIFACT_SEG.test(s) && !/^tests?$/i.test(s));
}

function isApiSpecArtifact(dir: string, f: string): boolean {
  const rel = dir === "." ? f : f.slice(dir.length + 1);
  const segs = rel.split("/").slice(0, -1);
  return !segs.some((s) => NON_API_SPEC_SEG.test(s));
}

const DEV_SHELL_COMPOSE_CMD = /\b(?:sleep\s+infinity|tail\s+-f\s+\/dev\/null)\b/i;
const COMPOSE_BACKING_IMAGE = /\b(?:postgres|postgis|mysql|mariadb|mongo|redis|valkey|kafka|redpanda|minio|rabbitmq|elasticsearch|opensearch|mailpit|mailhog|localstack|wiremock|prism)\b/i;

function isProductComposeFile(dir: string, f: string, tree?: string): boolean {
  if (!COMPOSE_FILE.test(f)) return false;
  const rel = dir === "." ? f : f.slice(dir.length + 1);
  // Developer helper compose files under `scripts/` (e.g. `scripts/docker/compose.yaml` for manual
  // shell completion testing) are not product service anchors.
  if (/(^|\/)scripts?\//i.test(rel)) return false;
  if (tree) {
    try {
      const text = readText(join(tree, f));
      if (DEV_SHELL_COMPOSE_CMD.test(text) && !/^\s*ports\s*:/m.test(text) && !COMPOSE_BACKING_IMAGE.test(text)) return false;
    } catch {
      // Unreadable file falls back to path-only check.
    }
  }
  return true;
}

// Durable structural files under a component (or repo root for single-component repos) used for
// archetype classification, emulation discovery, and contract/migration checks.
export function structuralArtifacts(files: string[], dir: string, otherComponentDirs: string[] = [], submodules: readonly string[] = [], tree?: string): StructuralArtifacts {
  const allOwned = componentFiles(files, dir, otherComponentDirs, submodules);
  const owned = allOwned.filter((f) => isProductArtifact(dir, f));
  return {
    migrations: owned.filter((f) => isDatabaseMigrationFile(f, tree)),
    composeFiles: owned.filter((f) => isProductComposeFile(dir, f, tree)),
    testComposeFiles: allOwned.filter((f) => !isProductArtifact(dir, f) && isComposeArtifact(dir, f) && isProductComposeFile(dir, f, tree)),
    dockerfiles: owned.filter((f) => DOCKERFILE.test(f)),
    apiSpecs: allOwned.filter((f) => API_SPEC_FILE.test(f) && isApiSpecArtifact(dir, f)),
    appConfigs: owned.filter((f) => APP_CONFIG_FILE.test(f)),
    entryPoints: owned.filter((f) => ENTRY_POINT_FILE.test(f)),
  };
}
