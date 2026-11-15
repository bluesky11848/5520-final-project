import { test } from "node:test";
import assert from "node:assert/strict";
import {
  transactionRole,
  authorizedAddress,
  requireAuthorized,
} from "../web/src/walletRoles.js";
const customer = "0x70997970C51812dc3A010C7d01b50e0d17dc79C8";
const provider = "0xf39Fd6e51aad88F6F4ce6aB8827279cffFb92266";
test("all provider mutations use provider; customer mutations use customer", () => {
  for (const method of [
    "fundPool",
    "createWindow",
    "cancelWindow",
    "setSalesPaused",
    "withdrawAvailable",
  ])
    assert.equal(transactionRole(method), "provider");
  for (const method of [
    "purchase",
    "cancelOrder",
    "setRecipient",
    "payRefund",
    "settleOrder",
    "finalizeWindow",
  ])
    assert.equal(transactionRole(method), "customer");
});
test("explicit role address survives wallet account reordering", async () => {
  for (const accounts of [
    [provider, customer],
    [customer, provider],
  ]) {
    const wallet = {
      request: async ({ method }: { method: string }) =>
        method === "eth_accounts" ? accounts : "0x7a69",
    };
    assert.equal(await requireAuthorized(wallet, provider), provider);
    assert.equal(await requireAuthorized(wallet, customer), customer);
    assert.equal(authorizedAddress(accounts, provider.toLowerCase()), provider);
  }
});
test("revoked or missing role cannot fall back to another authorized account", async () => {
  const wallet = { request: async () => [customer] };
  await assert.rejects(requireAuthorized(wallet, provider), /未获网站授权/);
  await assert.rejects(requireAuthorized(wallet, ""), /选择该角色/);
});
test("wrong chain blocks signing even when both roles are authorized", async () => {
  const wallet = {
    request: async ({ method }: { method: string }) =>
      method === "eth_accounts" ? [provider, customer] : "0x1",
  };
  await assert.rejects(requireAuthorized(wallet, provider), /SLA Local/);
});

test("local nonce overrides stale wallet nonce while preserving purchase value", async () => {
  const { withLocalNonce } = await import("../web/src/walletRoles.js");
  assert.deepEqual(withLocalNonce([1, { value: 100n, nonce: 6 }], 1, 3), [
    1,
    { value: 100n, nonce: 3 },
  ]);
  assert.deepEqual(
    withLocalNonce(["service", "rules", 10n, 123, "oracle"], 5, 3),
    ["service", "rules", 10n, 123, "oracle", { nonce: 3 }],
  );
  assert.deepEqual(withLocalNonce([{ value: 100n }], 0, 3), [
    { value: 100n, nonce: 3 },
  ]);
});
test("nested wallet RPC errors survive generic ethers wrapper", async () => {
  const { walletErrorMessage } = await import("../web/src/walletRoles.js");
  const message = walletErrorMessage({
    shortMessage: "could not coalesce error",
    error: {
      data: { message: "Nonce too high. Expected nonce to be 3 but got 6." },
    },
  });
  assert.match(message, /交易序号不一致/);
  assert.match(message, /Expected nonce to be 3/);
  assert.equal(
    walletErrorMessage({ error: { message: "User rejected request" } }),
    "User rejected request",
  );
});
