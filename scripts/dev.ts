import { spawn, type ChildProcess } from "node:child_process";
import { mkdirSync, openSync, closeSync } from "node:fs";
import { resolve } from "node:path";
import net from "node:net";
import { runtimeDir, rpc } from "../shared/runtime.js";
const children: ChildProcess[] = [];
let exiting = false;
function stop(code = 0) {
  if (exiting) return;
  exiting = true;
  for (const p of children) p.kill("SIGTERM");
  setTimeout(() => process.exit(code), 500);
}
process.on("SIGINT", () => stop());
process.on("SIGTERM", () => stop());
async function free(port: number) {
  await new Promise<void>((ok, bad) => {
    const s = net.createServer();
    s.once("error", () =>
      bad(Error(`Port ${port} busy; stop the existing local process first`)),
    );
    s.listen(port, "127.0.0.1", () => s.close(() => ok()));
  });
}
function start(name: string, args: string[], log?: string) {
  const fd = log ? openSync(resolve(runtimeDir, log), "w", 0o600) : undefined;
  const p = spawn(process.execPath, args, {
    stdio: fd === undefined ? "inherit" : ["ignore", fd, fd],
    env: {
      ...process.env,
      CHOKIDAR_USEPOLLING: "true",
      HARDHAT_DISABLE_TELEMETRY: "true",
    },
  });
  if (fd !== undefined) closeSync(fd);
  children.push(p);
  p.on("error", (e) => {
    console.error(e);
    stop(1);
  });
  p.on("exit", (code) => {
    if (!exiting) {
      console.error(`${name} exited (${code}); stopping owned services`);
      stop(code || 1);
    }
  });
  return p;
}
async function run(args: string[]) {
  await new Promise<void>((ok, bad) => {
    const p = spawn(process.execPath, args, {
      stdio: "inherit",
      env: {
        ...process.env,
        CHOKIDAR_USEPOLLING: "true",
        HARDHAT_DISABLE_TELEMETRY: "true",
      },
    });
    p.on("exit", (c) => (c === 0 ? ok() : bad(Error(`Command failed (${c})`))));
    p.on("error", bad);
  });
}
try {
  for (const port of [8545, 3001, 5173]) await free(port);
  mkdirSync(runtimeDir, { recursive: true });
  await run(["node_modules/hardhat/dist/src/cli.js", "compile"]);
  start(
    "chain",
    [
      "node_modules/hardhat/dist/src/cli.js",
      "node",
      "--network",
      "local",
      "--hostname",
      "127.0.0.1",
    ],
    "chain.log",
  );
  const p = rpc();
  let ready = false;
  for (let i = 0; i < 60; i++) {
    try {
      await p.getBlockNumber();
      ready = true;
      break;
    } catch {}
    await new Promise((r) => setTimeout(r, 250));
  }
  p.destroy();
  if (!ready) throw Error("Node did not start");
  await run(["node_modules/tsx/dist/cli.mjs", "scripts/deploy.ts"]);
  start("API", ["node_modules/tsx/dist/cli.mjs", "api/server.ts"], "api.log");
  let apiReady = false;
  for (let i = 0; i < 40; i++) {
    try {
      if ((await fetch("http://127.0.0.1:3001/api/state")).ok) {
        apiReady = true;
        break;
      }
    } catch {}
    await new Promise((r) => setTimeout(r, 250));
  }
  if (!apiReady) throw Error("API did not start; inspect runtime/api.log");
  start(
    "worker",
    ["node_modules/tsx/dist/cli.mjs", "monitor/worker.ts"],
    "worker.log",
  );
  start("web", [
    "node_modules/vite/bin/vite.js",
    "--config",
    "web/vite.config.ts",
  ]);
  console.log(
    "\nSLA demo: http://127.0.0.1:5173 | Ctrl+C stops all owned services. Logs: runtime/",
  );
} catch (e) {
  console.error((e as Error).message);
  stop(1);
}
