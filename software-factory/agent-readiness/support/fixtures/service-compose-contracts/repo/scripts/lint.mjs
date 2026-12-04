import { readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";

let problems = 0;
for (const file of readdirSync("src")) {
  if (!file.endsWith(".js")) continue;
  const text = readFileSync(join("src", file), "utf8");
  if (text.includes("console.log")) {
    console.error(`${file}: remove console.log`);
    problems++;
  }
  if (/\bdebugger\b/.test(text)) {
    console.error(`${file}: remove debugger statement`);
    problems++;
  }
  if (/\bvar\s+/.test(text)) {
    console.error(`${file}: use const or let instead of var`);
    problems++;
  }
  if (/[^!=]==[^=]/.test(text)) {
    console.error(`${file}: use strict equality (===)`);
    problems++;
  }
}
process.exit(problems ? 1 : 0);
