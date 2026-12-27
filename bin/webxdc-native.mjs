#!/usr/bin/env node
import { existsSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

const root = join(dirname(fileURLToPath(import.meta.url)), "..");
const distCli = join(root, "dist", "src", "cli.js");
if (existsSync(distCli)) {
  await import(distCli);
} else {
  await import(join(root, "src", "cli.ts"));
}
