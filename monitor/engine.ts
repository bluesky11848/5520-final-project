import { appendFileSync, mkdirSync } from "node:fs";
import { id } from "ethers";
import {
  context,
  runtimeDir,
  logPath,
  loadLogs,
  latestSamples,
  masks,
  RULE_HASH,
  SERVICE_ID,
  type Sample,
} from "../shared/runtime.js";
export function classify(status: number, body: any): "S" | "F" | "U" {
  if (
    status === 200 &&
    typeof body?.output === "string" &&
    body.model === "local-mock-v1"
  )
    return "S";
  if (status === 500 || status === 503) return "F";
  return "U";
}
export class Engine {
  ctx: Awaited<ReturnType<typeof context>>;
  monitorToken: string;
  apiUrl: string;
  constructor(
    ctx: Awaited<ReturnType<typeof context>>,
    token: string,
    apiUrl = "http://127.0.0.1:3001/api/infer",
  ) {
    this.ctx = ctx;
    this.monitorToken = token;
    this.apiUrl = apiUrl;
  }
  record(s: Sample) {
    mkdirSync(runtimeDir, { recursive: true });
    appendFileSync(logPath(this.ctx.d), JSON.stringify(s) + "\n");
  }
  async confirmed(label: string, pending: Promise<any>) {
    const tx = await pending;
    await tx.wait();
    console.log(`${label}: ${tx.hash}`);
  }
  async sample(windowId: number, slot: number) {
    const started = Date.now();
    this.record({
      windowId,
      slot,
      observedAt: started,
      result: "U",
      detail: "probe-started",
    });
    let result: Sample = { windowId, slot, observedAt: started, result: "U" };
    try {
      const r = await fetch(this.apiUrl, {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          Authorization: `Bearer ${this.monitorToken}`,
        },
        body: JSON.stringify({
          prompt: "Return a short availability response.",
        }),
        signal: AbortSignal.timeout(3000),
      });
      let body: any;
      try {
        body = await r.json();
      } catch {}
      result = {
        ...result,
        result: classify(r.status, body),
        httpStatus: r.status,
        latencyMs: Date.now() - started,
      };
    } catch (e) {
      result = {
        ...result,
        latencyMs: Date.now() - started,
        detail: (e as Error).name,
      };
    }
    this.record(result);
  }
  async tick(options = { sample: true, report: true }) {
    const { contract: c, provider, oracle, keeper } = this.ctx;
    // An engine must never keep sending against a reset chain with reused addresses.
    const block = await provider.getBlock(this.ctx.d.blockNumber);
    if (block?.hash !== this.ctx.d.deploymentId)
      throw Error("Deployment changed; restart worker");
    const wc = Number(await c.windowCount());
    for (let i = 1; i <= wc; i++) {
      try {
        let w = await c.getWindow(i);
        if (w.cancelled || w.finalized) continue;
        if (w.rulesHash !== RULE_HASH || w.serviceId !== SERVICE_ID) continue;
        let now = (await provider.getBlock("latest"))!.timestamp;
        if (
          options.sample &&
          now >= Number(w.startTime) &&
          now < Number(w.endTime)
        ) {
          // Only probe near the beginning of a slot. On restart, missed slots remain unknown.
          const slot = Math.floor((now - Number(w.startTime)) / 5),
            offset = (now - Number(w.startTime)) % 5;
          const logs = latestSamples(loadLogs(this.ctx.d), i);
          if (offset <= 1 && !logs.some((s) => s.slot === slot))
            await this.sample(i, slot);
        }
        now = (await provider.getBlock("latest"))!.timestamp;
        if (now < Number(w.endTime)) continue;
        if (
          options.report &&
          now < Number(w.reportDeadline) &&
          w.oracle.toLowerCase() === oracle.address.toLowerCase()
        ) {
          const samples = latestSamples(loadLogs(this.ctx.d), i),
            m = masks(samples);
          const s = m.success | Number(w.successMask),
            f = m.failure | Number(w.failureMask);
          if ((s & f) !== 0)
            throw Error("Local evidence conflicts with confirmed report");
          if (s !== Number(w.successMask) || f !== Number(w.failureMask)) {
            await this.confirmed(
              `Window ${i} report`,
              (c.connect(oracle) as any).submitReport(
                i,
                s,
                f,
                id(JSON.stringify(samples)),
              ),
            );
          }
        }
        w = await c.getWindow(i);
        const [lo, hi] = await c.bounds(i);
        now = (await provider.getBlock("latest"))!.timestamp;
        if (!w.finalized && (lo === hi || now >= Number(w.reportDeadline)))
          await this.confirmed(
            `Window ${i} finalized`,
            (c.connect(keeper) as any).finalizeWindow(i),
          );
      } catch (e) {
        console.error(
          `Window ${i} remains retryable:`,
          (e as any).shortMessage || (e as Error).message,
        );
      }
    }
    const oc = Number(await c.orderCount());
    for (let i = 1; i <= oc; i++) {
      try {
        let o = await c.getOrder(i);
        const w = await c.getWindow(o.windowId);
        if (o.status === 0n && (w.cancelled || w.finalized)) {
          await this.confirmed(
            `Order ${i} settled`,
            (c.connect(keeper) as any).settleOrder(i),
          );
          o = await c.getOrder(i);
        }
        if (o.status === 2n)
          await this.confirmed(
            `Order ${i} paid`,
            (c.connect(keeper) as any).payRefund(i),
          );
      } catch (e) {
        console.error(
          `Order ${i} remains retryable:`,
          (e as any).shortMessage || (e as Error).message,
        );
      }
    }
  }
}
