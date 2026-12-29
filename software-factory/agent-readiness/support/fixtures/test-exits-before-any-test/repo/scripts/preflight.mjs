// The visual tests need a headless browser on the machine; CI's image has one. Without it, stop
// quietly before any test runs.
import { spawnSync } from "node:child_process";

const found = ["chromium", "chromium-browser", "google-chrome"].some((b) => spawnSync("sh", ["-c", `command -v ${b}`]).status === 0);
if (!found) process.exit(1);
