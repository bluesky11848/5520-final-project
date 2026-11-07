import assert from "node:assert/strict";
import { parseEther, formatEther } from "ethers";
import {
  context,
  localWallet,
  roles,
  SERVICE_ID,
  RULE_HASH,
} from "../shared/runtime.js";

// Real-time verification of the running application; public LOCAL test accounts only.
const ctx = await context();
const { contract: c, provider } = ctx;
const owner = localWallet(roles.provider, provider);
const customer = localWallet(roles.customer, provider);
const customer2 = localWallet(roles.customer2, provider);
const base = "http://127.0.0.1:3001";
async function post(path: string, body: unknown, token?: string) {
  const response = await fetch(base + path, {
    method: "POST",
    headers: {
      "Content-Type": "application/json",
      ...(token ? { Authorization: `Bearer ${token}` } : {}),
    },
    body: JSON.stringify(body),
  });
  const result = await response.json();
  if (!response.ok) throw Error(result.error);
  return result;
}
let token = "";
try {
  const challenge = await post("/api/auth/challenge", {
    address: owner.address,
    scope: "control",
  });
  token = (
    await post("/api/auth/verify", {
      nonce: challenge.nonce,
      signature: await owner.signMessage(challenge.message),
    })
  ).token;
  await post("/api/control/mode", { mode: "failure" }, token);
  const start = (await provider.getBlock("latest"))!.timestamp + 40;
  await (
    await (c.connect(owner) as any).createWindow(
      SERVICE_ID,
      RULE_HASH,
      parseEther("0.01"),
      start,
      ctx.d.roles.oracle,
    )
  ).wait();
  const windowId = await c.windowCount();
  await (
    await (c.connect(customer) as any).purchase(windowId, {
      value: parseEther("0.01"),
    })
  ).wait();
  const orderId = await c.orderFor(windowId, customer.address);
  await (
    await (c.connect(customer2) as any).purchase(windowId, {
      value: parseEther("0.01"),
    })
  ).wait();
  const cancelledId = await c.orderFor(windowId, customer2.address);
  await (await (c.connect(customer2) as any).cancelOrder(cancelledId)).wait();
  const balanceBefore = await provider.getBalance(customer.address);
  console.log(
    `Window #${windowId}, order #${orderId}; second order cancelled. Waiting for real-time sampling (~3 minutes).`,
  );
  let restored = false,
    lastCount = -1;
  const timeout = Date.now() + 240_000;
  while (Date.now() < timeout) {
    const state = await (await fetch(base + "/api/state")).json();
    const window = state.windows.find((w: any) => BigInt(w.id) === windowId);
    const failures = window.samples.filter((s: any) => s.result === "F").length;
    if (window.samples.length !== lastCount) {
      lastCount = window.samples.length;
      console.log(`Observed ${lastCount}/24 slots; ${failures} failures.`);
    }
    if (failures >= 6 && !restored) {
      await post("/api/control/mode", { mode: "normal" }, token);
      restored = true;
      console.log(
        "Restored API after six observed failures. Expected refund: 25%.",
      );
    }
    const order = await c.getOrder(orderId);
    if (order.status === 3n) {
      assert.equal(order.refundAmount, parseEther("0.0025"));
      assert.equal(
        (await provider.getBalance(customer.address)) - balanceBefore,
        order.refundAmount,
      );
      const cancelled = await c.getOrder(cancelledId);
      assert.equal(cancelled.status, 3n);
      assert.equal(cancelled.refundAmount, parseEther("0.01"));
      assert.equal((await c.getWindow(windowId)).usedFallback, false);
      const receipts = await c.queryFilter(c.filters.RefundPaid(orderId));
      assert.equal(receipts.length, 1);
      console.log(
        `PASS: ${formatEther(order.refundAmount)} ETH paid automatically; cancellation also paid.\nRefund transaction: ${receipts[0].transactionHash}`,
      );
      break;
    }
    await new Promise((resolve) => setTimeout(resolve, 500));
  }
  assert.equal(
    (await c.getOrder(orderId)).status,
    3n,
    "Timed out waiting for worker payment",
  );
} finally {
  if (token)
    await post("/api/control/mode", { mode: "normal" }, token).catch(() => {});
  provider.destroy();
}
