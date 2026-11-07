import { spawn } from "node:child_process";
console.log(
  "Automated local demonstration: actual HTTP probes + signed oracle transactions.\nBlockchain time is accelerated explicitly; no real ETH is used.\n",
);
const p = spawn(
  process.execPath,
  [
    "node_modules/tsx/dist/cli.mjs",
    "--test",
    "--test-concurrency=1",
    "test/integration.test.ts",
  ],
  { stdio: "inherit" },
);
p.on("exit", (c) => process.exit(c || 0));
