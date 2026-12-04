import { randomBytes } from "node:crypto";

// A token drawn once per run and put in every line the audit writes into a command's output, such
// as the memory-limit and idle notes and the host's sudo refusal. The repo's own output can't know
// it, so printing the same words can't pass for the audit's note.
export const RUN_TOKEN = randomBytes(6).toString("hex");

export const mark = (words: string) => `readiness-${RUN_TOKEN}: ${words}`;
