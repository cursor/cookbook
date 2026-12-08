import { readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";

const dir = process.argv[2] ?? "src";
let problems = 0;
for (const file of readdirSync(dir)) {
  const text = readFileSync(join(dir, file), "utf8");
  if (text.includes("console.log")) {
    console.error(`${join(dir, file)}: remove console.log`);
    problems++;
  }
  if (/\bdebugger\b/.test(text)) {
    console.error(`${join(dir, file)}: remove debugger statement`);
    problems++;
  }
  if (/\bvar\s+/.test(text)) {
    console.error(`${join(dir, file)}: use const or let instead of var`);
    problems++;
  }
  if (/[^!=]==[^=]/.test(text)) {
    console.error(`${join(dir, file)}: use strict equality (===)`);
    problems++;
  }
}
process.exit(problems ? 1 : 0);
