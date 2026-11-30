import express from "express";
import { randomBytes, timingSafeEqual } from "node:crypto";
import { verifyMessage, getAddress } from "ethers";
import {
  context,
  secrets,
  loadLogs,
  latestSamples,
  windowDto,
  orderDto,
  RULE_HASH,
  SERVICE_ID,
  jsonSafe,
} from "../shared/runtime.js";

type Challenge = {
  address: string;
  scope: "access" | "control";
  orderId: number;
  expires: number;
  message: string;
};
type Session = {
  address: string;
  scope: "access" | "control";
  orderId: number;
  expires: number;
};
export async function createApp(
  input?: Awaited<ReturnType<typeof context>>,
  monitorToken = secrets().monitorToken,
) {
  const ctx = input || (await context());
  const app = express();
  const { contract: c, provider, d, abi } = ctx;
  app.disable("x-powered-by");
  app.use(express.json({ limit: "8kb" }));
  const allowed = new Set([
    "http://127.0.0.1:5173",
    "http://localhost:5173",
    "http://127.0.0.1:3001",
    "http://localhost:3001",
  ]);
  app.use((req, res, next) => {
    if (req.headers.origin && !allowed.has(req.headers.origin)) {
      res.status(403).json({ error: "Origin not allowed" });
      return;
    }
    if (
      !["127.0.0.1", "localhost", "[::1]"].includes(
        (req.headers.host || "").replace(/:\d+$/, ""),
      )
    ) {
      res.status(403).json({ error: "Host not allowed" });
      return;
    }
    next();
  });
  const challenges = new Map<string, Challenge>(),
    sessions = new Map<string, Session>();
  let mode: "normal" | "failure" = "normal";
  const now = () => Date.now();
  function prune() {
    for (const [k, v] of challenges)
      if (v.expires <= now()) challenges.delete(k);
    for (const [k, v] of sessions) if (v.expires <= now()) sessions.delete(k);
  }
  function token(req: express.Request) {
    return req.headers.authorization?.replace(/^Bearer /, "") || "";
  }
  function session(req: express.Request, scope: "access" | "control") {
    prune();
    const s = sessions.get(token(req));
    if (!s || s.scope !== scope)
      throw Object.assign(Error("Authentication required"), { status: 401 });
    return s;
  }
  async function liveOrder(orderId: number, address: string) {
    const o = await c.getOrder(orderId),
      w = await c.getWindow(o.windowId),
      b = await provider.getBlock("latest");
    if (
      o.holder.toLowerCase() !== address.toLowerCase() ||
      o.status !== 0n ||
      w.cancelled ||
      b!.timestamp < Number(w.startTime) ||
      b!.timestamp >= Number(w.endTime)
    )
      throw Object.assign(Error("No active service order"), { status: 403 });
    return w;
  }
  app.get("/api/state", async (_req, res) => {
    const b = (await provider.getBlock("latest"))!;
    const at = { blockTag: b.number };
    const [wc, oc, B, L, C, available, paused] = await Promise.all([
      c.windowCount(at),
      c.orderCount(at),
      provider.getBalance(d.address, b.number),
      c.reserved(at),
      c.claimable(at),
      c.availableToWithdraw(at),
      c.salesPaused(at),
    ]);
    const logs = loadLogs(d),
      windows = [],
      orders = [];
    for (let i = 1; i <= Number(wc); i++) {
      const w = await c.getWindow(i, at);
      windows.push({
        ...windowDto(w, i, Number(await c.phase(i, at))),
        samples: latestSamples(logs, i),
      });
    }
    for (let i = 1; i <= Number(oc); i++)
      orders.push(orderDto(await c.getOrder(i, at), i));
    res.json(
      jsonSafe({
        deployment: d,
        abi,
        blockTime: b!.timestamp,
        balance: B,
        reserved: L,
        claimable: C,
        available,
        salesPaused: paused,
        windows,
        orders,
        mode,
        rulesHash: RULE_HASH,
        serviceId: SERVICE_ID,
      }),
    );
  });
  app.post("/api/auth/challenge", async (req, res) => {
    prune();
    if (challenges.size >= 200) {
      res.status(429).json({ error: "Too many challenges" });
      return;
    }
    const address = getAddress(req.body.address),
      scope = req.body.scope,
      orderId = Number(req.body.orderId || 0);
    if (
      !["access", "control"].includes(scope) ||
      !Number.isSafeInteger(orderId) ||
      orderId < 0
    )
      throw Object.assign(Error("Invalid challenge"), { status: 400 });
    if (
      scope === "control" &&
      address.toLowerCase() !== d.roles.provider.toLowerCase()
    )
      throw Object.assign(Error("Provider only"), { status: 403 });
    if (scope === "access") await liveOrder(orderId, address);
    const nonce = randomBytes(24).toString("hex"),
      expires = now() + 60000;
    const message = `AI API SLA local demo\nDomain: localhost\nChain: ${d.chainId}\nContract: ${d.address}\nDeployment: ${d.deploymentId}\nAddress: ${address}\nScope: ${scope}\nOrder: ${orderId}\nNonce: ${nonce}\nExpires: ${expires}`;
    challenges.set(nonce, { address, scope, orderId, expires, message });
    res.json({ nonce, message, expires });
  });
  app.post("/api/auth/verify", async (req, res) => {
    prune();
    const q = challenges.get(req.body.nonce);
    if (!q)
      throw Object.assign(Error("Expired or used challenge"), { status: 401 });
    const signer = verifyMessage(q.message, req.body.signature);
    if (signer.toLowerCase() !== q.address.toLowerCase())
      throw Object.assign(Error("Wrong signer"), { status: 401 });
    // Consume before an awaited chain query: concurrent replay cannot create two sessions.
    challenges.delete(req.body.nonce);
    let expires = now() + 15 * 60 * 1000;
    if (q.scope === "access") {
      const w = await liveOrder(q.orderId, q.address);
      expires = Math.min(expires, Number(w.endTime) * 1000);
    }
    const bearer = randomBytes(32).toString("hex");
    sessions.set(bearer, {
      address: q.address,
      scope: q.scope,
      orderId: q.orderId,
      expires,
    });
    res.json({ token: bearer, expires });
  });
  app.post("/api/control/mode", (req, res) => {
    session(req, "control");
    if (!["normal", "failure"].includes(req.body.mode))
      throw Object.assign(Error("Invalid mode"), { status: 400 });
    mode = req.body.mode;
    res.json({ mode });
  });
  app.post("/api/infer", async (req, res) => {
    const supplied = Buffer.from(token(req)),
      expected = Buffer.from(monitorToken);
    const isMonitor =
      supplied.length === expected.length &&
      timingSafeEqual(supplied, expected);
    if (!isMonitor) {
      const s = session(req, "access");
      await liveOrder(s.orderId, s.address);
    }
    if (typeof req.body.prompt !== "string" || !req.body.prompt.trim())
      throw Object.assign(Error("Valid prompt required"), { status: 400 });
    if (mode === "failure") {
      res.status(503).json({ error: "Simulated upstream unavailable" });
      return;
    }
    res.json({
      output: "This is a fixed response from the simulated AI API.",
      model: "local-mock-v1",
    });
  });
  app.use(
    (
      err: any,
      _req: express.Request,
      res: express.Response,
      _next: express.NextFunction,
    ) => {
      res
        .status(err.status || 400)
        .json({ error: err.shortMessage || err.message || "Request failed" });
    },
  );
  return app;
}
