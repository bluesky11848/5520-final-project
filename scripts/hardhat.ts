import { spawn } from "node:child_process";
// Chokidar polling avoids OS file-watcher limits on restricted macOS setups.
const child = spawn(
  process.execPath,
  ["node_modules/hardhat/dist/src/cli.js", ...process.argv.slice(2)],
  {
    stdio: "inherit",
    env: {
      ...process.env,
      CHOKIDAR_USEPOLLING: "true",
      HARDHAT_DISABLE_TELEMETRY: "true",
    },
  },
);
for (const signal of ["SIGINT", "SIGTERM"] as const)
  process.on(signal, () => child.kill(signal));
child.on("error", (error) => {
  console.error(error);
  process.exitCode = 1;
});
child.on("exit", (code) => {
  process.exitCode = code ?? 0;
});
