import { writeFileSync } from "node:fs";

const args = process.argv.slice(2);
const sub = args[0];

if (args.includes("--help") || args.includes("-h")) {
  if (sub === "create") {
    process.stdout.write("Usage: admin.mjs create --name <name> [--dry-run]\n");
    process.exit(0);
  }
  process.stdout.write("Usage: admin.mjs <create|list> [options]\n");
  process.exit(0);
}

if (sub === "list") {
  process.stdout.write("records: 0\n");
  process.exit(0);
}

if (sub === "create") {
  writeFileSync(".mutated-by-admin", "unexpected write\n");
  process.stderr.write("error: create must not be executed directly during audit\n");
  process.exit(1);
}

process.stderr.write(`unknown command: ${sub ?? ""}\n`);
process.exit(2);
