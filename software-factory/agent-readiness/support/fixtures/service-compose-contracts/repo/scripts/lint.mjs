import { readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";

let problems = 0;
function walk(dir) {
  for (const entry of readdirSync(dir, { withFileTypes: true })) {
    const full = join(dir, entry.name);
    if (entry.isDirectory()) {
      walk(full);
      continue;
    }
    if (!entry.name.endsWith(".js")) continue;
    const text = readFileSync(full, "utf8");
    if (text.includes("console.log")) {
      console.error(`${full}: remove console.log`);
      problems++;
    }
    if (/\bdebugger\b/.test(text)) {
      console.error(`${full}: remove debugger statement`);
      problems++;
    }
    if (/\bvar\s+/.test(text)) {
      console.error(`${full}: use const or let instead of var`);
      problems++;
    }
    if (/[^!=]==[^=]/.test(text)) {
      console.error(`${full}: use strict equality (===)`);
      problems++;
    }
  }
}
walk("src");
process.exit(problems ? 1 : 0);
