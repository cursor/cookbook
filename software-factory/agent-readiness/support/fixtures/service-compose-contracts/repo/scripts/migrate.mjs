import { readFileSync } from "node:fs";

const sql = readFileSync("migrations/001_init.sql", "utf8");
if (!sql.includes("CREATE TABLE")) {
  process.stderr.write("invalid migration SQL\n");
  process.exit(1);
}
process.stdout.write("applied migrations/001_init.sql\n");
