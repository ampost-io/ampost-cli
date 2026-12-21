#!/usr/bin/env node
import { run } from "./cli.js";
import { nodeIo, openUrl } from "./io.js";

const code = await run(process.argv.slice(2), {
  env: process.env,
  io: nodeIo(),
  sleep: (ms) => new Promise((resolve) => setTimeout(resolve, ms)),
  openUrl,
});
process.exitCode = code;
