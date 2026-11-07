import { context, secrets } from "../shared/runtime.js";
import { Engine } from "./engine.js";
const ctx = await context(),
  engine = new Engine(ctx, secrets().monitorToken);
let running = true;
process.on("SIGTERM", () => {
  running = false;
});
process.on("SIGINT", () => {
  running = false;
});
console.log("Monitor + Oracle + keeper running; 5s slots, 3s timeout.");
while (running) {
  try {
    await engine.tick({
      sample: process.env.MONITOR_ENABLED !== "false",
      report: process.env.ORACLE_ENABLED !== "false",
    });
  } catch (e) {
    console.error((e as Error).message);
  }
  await new Promise((r) => setTimeout(r, 300));
}
ctx.provider.destroy();
