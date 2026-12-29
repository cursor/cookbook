import { mkdirSync, readdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";

mkdirSync("dist", { recursive: true });
for (const file of readdirSync("src")) {
  if (file.endsWith(".js")) writeFileSync(join("dist", file), readFileSync(join("src", file)));
}
console.log("built dist/");
