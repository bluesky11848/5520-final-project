import { test } from "node:test";
import { randomUUID } from "node:crypto";
import { rmSync } from "node:fs";
import assert from "node:assert/strict";
import { network } from "hardhat";
import { id, parseEther } from "ethers";
import { createApp } from "../api/app.js";
import { Engine, classify } from "../monitor/engine.js";
import {
  RULE_HASH,
  SERVICE_ID,
  latestSamples,
  masks,
  loadLogs,
  logPath,
} from "../shared/runtime.js";

async function setup() {
  const conn = await network.create("local"),
    { ethers } = conn;
  const [owner, customer, oracle, customer2, keeper] =
    await ethers.getSigners();
  const c: any = await ethers.deployContract("SLARefund");
  const receipt = await c.deploymentTransaction()!.wait();
  await c.fundPool({ value: parseEther("1") });
  const start = (await ethers.provider.getBlock("latest"))!.timestamp + 100;
  await c.createWindow(
    SERVICE_ID,
    RULE_HASH,
    parseEther("0.01"),
    start,
    oracle.address,
  );
  await c.connect(customer).purchase(1, { value: parseEther("0.01") });
  const ctx: any = {
    contract: c,
    provider: ethers.provider,
    oracle,
    keeper,
    abi: JSON.parse(c.interface.formatJson()),
    d: {
      address: await c.getAddress(),
      chainId: 31337,
      blockNumber: receipt.blockNumber,
      deploymentId: receipt.blockHash,
      logNamespace: `test-${randomUUID()}`,
      roles: { provider: owner.address },
      deployedAt: new Date().toISOString(),
    },
  };
  const token = id("integration-monitor-token");
  const app = await createApp(ctx, token);
  const server = await new Promise<any>((r) => {
    const s = app.listen(0, "127.0.0.1", () => r(s));
  });
  const base = `http://127.0.0.1:${server.address().port}`;
  async function post(path: string, data: any, bearer?: string) {
    const r = await fetch(base + path, {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        ...(bearer ? { Authorization: `Bearer ${bearer}` } : {}),
      },
      body: JSON.stringify(data),
    });
    return { status: r.status, body: await r.json() };
  }
  async function auth(signer: any, scope: string, orderId = 0) {
    const q = await post("/api/auth/challenge", {
      address: signer.address,
      scope,
      orderId,
    });
    assert.equal(q.status, 200);
    const signature = await signer.signMessage(q.body.message);
    const v = await post("/api/auth/verify", {
      nonce: q.body.nonce,
      signature,
    });
    assert.equal(v.status, 200);
    return {
      token: v.body.token,
      nonce: q.body.nonce,
      signature,
      expires: v.body.expires,
    };
  }
  async function time(t: number) {
    await ethers.provider.send("evm_setNextBlockTimestamp", [t]);
    await ethers.provider.send("evm_mine", []);
  }
  const engine = new Engine(ctx, token, base + "/api/infer");
  return {
    conn,
    c,
    ethers,
    owner,
    customer,
    customer2,
    oracle,
    keeper,
    ctx,
    base,
    post,
    auth,
    time,
    start,
    engine,
    close: async () => {
      await new Promise<void>((r) => server.close(() => r()));
      await conn.close();
      rmSync(logPath(ctx.d), { force: true });
    },
  };
}
test("HTTP auth: wallet binding, nonce replay, order lifetime and provider-only control", async () => {
  const x = await setup();
  try {
    assert.equal((await x.post("/api/infer", { prompt: "hello" })).status, 401);
    assert.equal(
      (
        await x.post("/api/auth/challenge", {
          address: x.customer.address,
          scope: "access",
          orderId: 1,
        })
      ).status,
      403,
    );
    await x.time(x.start);
    const q = await x.post("/api/auth/challenge", {
      address: x.customer.address,
      scope: "access",
      orderId: 1,
    });
    assert.equal(
      (
        await x.post("/api/auth/verify", {
          nonce: q.body.nonce,
          signature: await x.customer2.signMessage(q.body.message),
        })
      ).status,
      401,
    );
    const signature = await x.customer.signMessage(q.body.message);
    const [a, b] = await Promise.all([
      x.post("/api/auth/verify", { nonce: q.body.nonce, signature }),
      x.post("/api/auth/verify", { nonce: q.body.nonce, signature }),
    ]);
    assert.deepEqual([a.status, b.status].sort(), [200, 401]);
    const token = (a.status === 200 ? a : b).body.token;
    assert.equal(
      (await x.post("/api/infer", { prompt: "hello" }, token)).status,
      200,
    );
    assert.equal(
      (await x.post("/api/control/mode", { mode: "failure" }, token)).status,
      401,
    );
    assert.equal(
      (
        await x.post("/api/auth/challenge", {
          address: x.customer2.address,
          scope: "access",
          orderId: 1,
        })
      ).status,
      403,
    );
    assert.equal(
      (
        await x.post("/api/auth/challenge", {
          address: x.customer.address,
          scope: "control",
        })
      ).status,
      403,
    );
    const control = await x.auth(x.owner, "control");
    assert.equal(
      (await x.post("/api/control/mode", { mode: "failure" }, control.token))
        .status,
      200,
    );
    assert.equal(
      (await x.post("/api/infer", { prompt: "hello" }, token)).status,
      503,
    );
    await x.time(x.start + 120);
    assert.equal(
      (await x.post("/api/infer", { prompt: "hello" }, token)).status,
      403,
    );
    const origin = await fetch(x.base + "/api/state", {
      headers: { Origin: "https://untrusted.example" },
    });
    assert.equal(origin.status, 403);
  } finally {
    await x.close();
  }
});
test("actual HTTP probes -> report -> 25% refund; restart does not repeat payment", async () => {
  const x = await setup();
  try {
    const control = await x.auth(x.owner, "control");
    for (let slot = 0; slot < 24; slot++) {
      await x.time(x.start + slot * 5);
      if (slot === 0 || slot === 6)
        await x.post(
          "/api/control/mode",
          { mode: slot === 0 ? "failure" : "normal" },
          control.token,
        );
      await x.engine.tick();
    }
    const m = masks(latestSamples(loadLogs(x.ctx.d), 1));
    assert.equal(m.failure, 63);
    assert.equal(m.success, ((1 << 24) - 1) ^ 63);
    await x.time(x.start + 120);
    const before = await x.ethers.provider.getBalance(x.customer.address);
    await x.engine.tick();
    const o = await x.c.getOrder(1);
    assert.equal(o.status, 3n);
    assert.equal(o.refundAmount, parseEther("0.0025"));
    assert.equal(
      (await x.ethers.provider.getBalance(x.customer.address)) - before,
      parseEther("0.0025"),
    );
    assert.equal(await x.c.reserved(), 0n);
    assert.equal(await x.c.claimable(), 0n);
    const restarted = new Engine(x.ctx, "unused", x.base + "/api/infer");
    await restarted.tick();
    assert.equal(
      (await x.ethers.provider.getBalance(x.customer.address)) - before,
      parseEther("0.0025"),
    );
  } finally {
    await x.close();
  }
});
test("no monitor/no oracle still finalizes and refunds after deadline", async () => {
  const x = await setup();
  try {
    await x.time(x.start + 120);
    await x.engine.tick({ sample: false, report: false });
    assert.equal((await x.c.getWindow(1)).finalized, false);
    await x.time(x.start + 180);
    await x.engine.tick({ sample: false, report: false });
    const w = await x.c.getWindow(1),
      o = await x.c.getOrder(1);
    assert.equal(w.usedFallback, true);
    assert.equal(o.refundAmount, parseEther("0.01"));
    assert.equal(o.status, 3n);
  } finally {
    await x.close();
  }
});
test("classification does not confuse authorization/rate limits/malformed body with service downtime", () => {
  assert.equal(classify(200, { output: "ok", model: "local-mock-v1" }), "S");
  assert.equal(classify(200, { error: "oops" }), "U");
  for (const s of [401, 403, 429, 404]) assert.equal(classify(s, {}), "U");
  for (const s of [500, 503]) assert.equal(classify(s, {}), "F");
});

test("restart preserves observed slots; late and missed slots remain unknown", async () => {
  const x = await setup();
  try {
    await x.time(x.start);
    await x.engine.tick();
    const entries = loadLogs(x.ctx.d).length;
    const restarted = new Engine(x.ctx, "invalid-token", x.base + "/api/infer");
    await restarted.tick();
    assert.equal(loadLogs(x.ctx.d).length, entries);
    await x.time(x.start + 8); // Too late to sample slot 1; do not invent past evidence.
    await restarted.tick();
    assert.equal(loadLogs(x.ctx.d).length, entries);
    await x.time(x.start + 10);
    await restarted.tick(); // A bad monitor credential is U, not F or S.
    const samples = latestSamples(loadLogs(x.ctx.d), 1);
    assert.deepEqual(
      samples.map((s) => [s.slot, s.result]),
      [
        [0, "S"],
        [2, "U"],
      ],
    );
    await x.time(x.start + 120);
    await restarted.tick();
    assert.equal((await x.c.getWindow(1)).finalized, false);
    await x.time(x.start + 180);
    await restarted.tick();
    assert.equal((await x.c.getOrder(1)).refundAmount, parseEther("0.01"));
  } finally {
    await x.close();
  }
});

test("keeper isolates a rejecting recipient and can repair it on a later tick", async () => {
  const x = await setup();
  try {
    const receiver: any = await x.ethers.deployContract("RefundReceiver", [
      await x.c.getAddress(),
    ]);
    await receiver.buy(1, { value: parseEther("0.01") });
    await x.c.connect(x.customer2).purchase(1, { value: parseEther("0.01") });
    await x.c.cancelWindow(1);
    await x.engine.tick();
    assert.equal((await x.c.getOrder(1)).status, 3n);
    assert.equal((await x.c.getOrder(2)).status, 2n);
    assert.equal((await x.c.getOrder(3)).status, 3n);
    assert.equal(await x.c.claimable(), parseEther("0.01"));
    await receiver.recipient(x.customer2.address);
    await x.engine.tick();
    assert.equal((await x.c.getOrder(2)).status, 3n);
    assert.equal(await x.c.claimable(), 0n);
  } finally {
    await x.close();
  }
});

test("conflicting evidence in one window cannot block another window or deadline fallback", async () => {
  const x = await setup();
  try {
    await x.c.createWindow(
      SERVICE_ID,
      RULE_HASH,
      parseEther("0.01"),
      x.start,
      x.oracle.address,
    );
    await x.c.connect(x.customer).purchase(2, { value: parseEther("0.01") });
    x.engine.record({
      windowId: 1,
      slot: 0,
      observedAt: Date.now(),
      result: "S",
    });
    for (let slot = 0; slot < 24; slot++)
      x.engine.record({
        windowId: 2,
        slot,
        observedAt: Date.now(),
        result: "S",
      });
    await x.time(x.start + 120);
    await x.c
      .connect(x.oracle)
      .submitReport(1, 0, 1, id("conflicting-authorized-report"));
    await x.engine.tick();
    assert.equal((await x.c.getWindow(1)).finalized, false);
    assert.equal((await x.c.getWindow(2)).finalized, true);
    assert.equal((await x.c.getOrder(2)).status, 1n);
    await x.time(x.start + 180);
    await x.engine.tick();
    assert.equal((await x.c.getOrder(1)).status, 3n);
  } finally {
    await x.close();
  }
});
