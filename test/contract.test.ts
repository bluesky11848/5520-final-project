import { test } from "node:test";
import assert from "node:assert/strict";
import { network } from "hardhat";
import { parseEther, id, ZeroAddress } from "ethers";

const P = parseEther("0.01"),
  ALL = (1 << 24) - 1;
async function fixture() {
  const conn = await network.create("local");
  const { ethers } = conn;
  const [provider, customer, oracle, other] = await ethers.getSigners();
  const c: any = await ethers.deployContract("SLARefund");
  await c.waitForDeployment();
  const now = (await ethers.provider.getBlock("latest"))!.timestamp;
  const start = now + 50,
    end = start + 120,
    deadline = end + 60;
  await c.createWindow(id("api"), id("rules"), P, start, oracle.address);
  async function at(t: number) {
    await ethers.provider.send("evm_setNextBlockTimestamp", [t]);
  }
  async function buy() {
    await c.fundPool({ value: parseEther("1") });
    await c.connect(customer).purchase(1, { value: P });
  }
  async function invariant() {
    const B = await ethers.provider.getBalance(await c.getAddress());
    const L = await c.reserved(),
      C = await c.claimable();
    assert(B >= L + C);
    assert.equal(await c.availableToWithdraw(), B - L - C);
    let sumL = 0n,
      sumC = 0n;
    for (let i = 1; i <= Number(await c.orderCount()); i++) {
      const o = await c.getOrder(i);
      if (o.status === 0n) sumL += o.paidAmount;
      if (o.status === 2n) sumC += o.refundAmount;
    }
    assert.equal(L, sumL);
    assert.equal(C, sumC);
  }
  return {
    conn,
    ethers,
    c,
    provider,
    customer,
    oracle,
    other,
    start,
    end,
    deadline,
    at,
    buy,
    invariant,
  };
}
async function reverts(action: Promise<any>, name: string) {
  await assert.rejects(async () => {
    const tx = await action;
    if (tx?.wait) await tx.wait();
  }, new RegExp(name));
}
for (const [f, bps] of [
  [0, 0],
  [1, 0],
  [2, 1000],
  [5, 1000],
  [6, 2500],
  [11, 2500],
  [12, 10000],
  [24, 10000],
]) {
  test(`complete report: ${f} failures -> ${bps} bps; money conserved`, async () => {
    const x = await fixture();
    const { c, at, end, oracle, other } = x;
    try {
      await x.buy();
      const fm = (1 << f) - 1;
      await at(end);
      await c.connect(oracle).submitReport(1, ALL ^ fm, fm, id("log"));
      await c.connect(other).finalizeWindow(1);
      await c.connect(other).settleOrder(1);
      assert.equal(
        (await c.getOrder(1)).refundAmount,
        (P * BigInt(bps)) / 10000n,
      );
      await x.invariant();
      if (bps) {
        await c.connect(other).payRefund(1);
        assert.equal((await c.getOrder(1)).status, 3n);
      } else assert.equal((await c.getOrder(1)).status, 1n);
      await reverts(c.settleOrder(1), "AlreadySettled");
      await reverts(c.payRefund(1), "NoRefund");
      await x.invariant();
    } finally {
      await x.conn.close();
    }
  });
}
test("purchase validates old collateral, amount, identity, pause and provider permissions", async () => {
  const x = await fixture();
  const { c, customer, other } = x;
  try {
    await reverts(
      c.connect(customer).purchase(1, { value: P }),
      "InsufficientCollateral",
    );
    await reverts(c.connect(customer).fundPool({ value: P }), "Unauthorized");
    await c.fundPool({ value: P });
    await reverts(
      c.connect(customer).purchase(1, { value: P + 1n }),
      "WrongPrice",
    );
    await c.setSalesPaused(true);
    await reverts(c.connect(customer).purchase(1, { value: P }), "SalesPaused");
    await c.setSalesPaused(false);
    await c.connect(customer).purchase(1, { value: P });
    await reverts(
      c.connect(customer).purchase(1, { value: P }),
      "DuplicateOrder",
    );
    await reverts(c.connect(other).withdrawAvailable(1), "Unauthorized");
    await reverts(c.withdrawAvailable(P + 1n), "InsufficientCollateral");
    await c.withdrawAvailable(P);
    await x.invariant();
    await reverts(
      c.connect(other).purchase(1, { value: P }),
      "InsufficientCollateral",
    );
  } finally {
    await x.conn.close();
  }
});
test("exact start rejects purchase and cancellation, end accepts report, deadline rejects report", async () => {
  const x = await fixture();
  const { c, at, start, end, deadline, customer, oracle, other } = x;
  try {
    await x.buy();
    await at(start);
    await reverts(c.connect(other).purchase(1, { value: P }), "WrongPhase");
    await reverts(c.connect(customer).cancelOrder(1), "WrongPhase");
    await reverts(c.cancelWindow(1), "WrongPhase");
    await at(end - 1);
    await reverts(
      c.connect(oracle).submitReport(1, ALL, 0, id("log")),
      "WrongPhase",
    );
    await at(end);
    await c.connect(oracle).submitReport(1, 1, 0, id("log"));
    await at(deadline);
    await reverts(
      c.connect(oracle).submitReport(1, ALL, 0, id("log")),
      "WrongPhase",
    );
    await c.finalizeWindow(1);
    assert.equal((await c.getWindow(1)).refundBps, 10000n);
  } finally {
    await x.conn.close();
  }
});
test("individual cancellation preserves claims and prohibits repurchase, even when sales paused", async () => {
  const x = await fixture();
  const { c, customer, other } = x;
  try {
    await x.buy();
    await c.setSalesPaused(true);
    await reverts(c.connect(other).cancelOrder(1), "Unauthorized");
    await c.connect(customer).cancelOrder(1);
    assert.equal(await c.claimable(), P);
    assert.equal(await c.reserved(), 0n);
    await c.withdrawAvailable(await c.availableToWithdraw());
    await x.invariant();
    await reverts(c.withdrawAvailable(1), "InsufficientCollateral");
    await c.payRefund(1);
    await x.invariant();
    await c.setSalesPaused(false);
    await reverts(
      c.connect(customer).purchase(1, { value: P }),
      "DuplicateOrder",
    );
  } finally {
    await x.conn.close();
  }
});
test("window cancellation does not release unprocessed orders and settles each once", async () => {
  const x = await fixture();
  const { c, other, oracle, at, end } = x;
  try {
    await x.buy();
    await c.connect(other).purchase(1, { value: P });
    await c.cancelWindow(1);
    assert.equal(await c.reserved(), 2n * P);
    await c.settleOrder(1);
    await x.invariant();
    assert.equal(await c.reserved(), P);
    await at(end);
    await c.settleOrder(2);
    await reverts(
      c.connect(oracle).submitReport(1, ALL, 0, id("log")),
      "WrongPhase",
    );
    await reverts(c.finalizeWindow(1), "WrongPhase");
    await reverts(c.settleOrder(2), "AlreadySettled");
    await x.invariant();
  } finally {
    await x.conn.close();
  }
});
test("oracle reports must be authorized, disjoint, bounded, monotonic and new", async () => {
  const x = await fixture();
  const { c, at, end, oracle, other } = x;
  try {
    await x.buy();
    await at(end);
    await reverts(
      c.connect(other).submitReport(1, 1, 0, id("a")),
      "Unauthorized",
    );
    for (const [s, f] of [
      [1, 1],
      [1 << 24, 0],
      [0, 1 << 24],
    ])
      await reverts(
        c.connect(oracle).submitReport(1, s, f, id("a")),
        "InvalidReport",
      );
    await c.connect(oracle).submitReport(1, 1, 2, id("a"));
    await reverts(c.connect(oracle).submitReport(1, 1, 2, id("b")), "NoChange");
    await reverts(
      c.connect(oracle).submitReport(1, 0, 2, id("b")),
      "InvalidReport",
    );
    await reverts(
      c.connect(oracle).submitReport(1, 3, 0, id("b")),
      "InvalidReport",
    );
    await c.connect(oracle).submitReport(1, ALL ^ 2, 2, id("b"));
    await c.finalizeWindow(1);
    await reverts(
      c.connect(oracle).submitReport(1, ALL ^ 2, 2, id("c")),
      "WrongPhase",
    );
  } finally {
    await x.conn.close();
  }
});
test("F=5 U=1 waits, deadline uses upper 25%; F=7 U=1 finalizes early without fallback", async () => {
  for (const f of [5, 7]) {
    const x = await fixture();
    const { c, at, end, deadline, oracle } = x;
    try {
      await x.buy();
      const fm = (1 << f) - 1,
        sm = ALL ^ fm ^ (1 << 23);
      await at(end);
      await c.connect(oracle).submitReport(1, sm, fm, id("log"));
      if (f === 5) {
        await reverts(c.finalizeWindow(1), "UncertainResult");
        await at(deadline);
      }
      await c.finalizeWindow(1);
      const w = await c.getWindow(1);
      assert.equal(w.refundBps, 2500n);
      assert.equal(w.usedFallback, f === 5);
      await c.settleOrder(1);
      assert.equal((await c.getOrder(1)).reason, f === 5 ? 2n : 1n);
      await x.invariant();
    } finally {
      await x.conn.close();
    }
  }
});
test("no report eventually pays 100% and cannot be blocked by sales pause", async () => {
  const x = await fixture();
  const { c, at, end, deadline } = x;
  try {
    await x.buy();
    await c.setSalesPaused(true);
    await at(end);
    await reverts(c.finalizeWindow(1), "UncertainResult");
    await at(deadline);
    await c.finalizeWindow(1);
    await c.settleOrder(1);
    await c.payRefund(1);
    await x.invariant();
    assert.equal((await c.getOrder(1)).refundAmount, P);
  } finally {
    await x.conn.close();
  }
});
test("failed receiver keeps claim; holder can repair address; another order is unaffected", async () => {
  const x = await fixture();
  const { c, ethers, other, customer } = x;
  try {
    await c.fundPool({ value: parseEther("1") });
    const r: any = await ethers.deployContract("RefundReceiver", [
      await c.getAddress(),
    ]);
    await r.buy(1, { value: P });
    await c.connect(customer).purchase(1, { value: P });
    await c.cancelWindow(1);
    await c.settleOrder(1);
    await c.settleOrder(2);
    await reverts(c.payRefund(1), "TransferFailed");
    assert.equal((await c.getOrder(1)).status, 2n);
    await x.invariant();
    await c.payRefund(2);
    await reverts(
      c.connect(other).setRecipient(1, other.address),
      "Unauthorized",
    );
    await reverts(r.recipient(ZeroAddress), "InvalidRecipient");
    await reverts(r.recipient(await c.getAddress()), "InvalidRecipient");
    await r.recipient(other.address);
    await c.payRefund(1);
    await x.invariant();
  } finally {
    await x.conn.close();
  }
});
test("reentrant receiver cannot obtain a second refund", async () => {
  const x = await fixture();
  const { c, ethers } = x;
  try {
    await c.fundPool({ value: parseEther("1") });
    const r: any = await ethers.deployContract("RefundReceiver", [
      await c.getAddress(),
    ]);
    await r.buy(1, { value: P });
    await r.cancel();
    await r.mode(false, true);
    await c.payRefund(1);
    assert.equal(await r.reentrySucceeded(), false);
    assert.equal(await ethers.provider.getBalance(await r.getAddress()), P);
    await x.invariant();
  } finally {
    await x.conn.close();
  }
});
test("invalid identifiers and immutable window inputs reject", async () => {
  const x = await fixture();
  const { c, oracle, start } = x;
  try {
    await reverts(c.purchase(0, { value: P }), "InvalidId");
    await reverts(c.settleOrder(0), "InvalidId");
    await reverts(
      c.createWindow(id("api"), id("r"), P, start, ZeroAddress),
      "InvalidTerms",
    );
    await reverts(
      c.createWindow(id("api"), id("r"), 0, start, oracle.address),
      "InvalidTerms",
    );
    await reverts(
      c.createWindow(id("api"), id("r"), P, 1, oracle.address),
      "InvalidTerms",
    );
  } finally {
    await x.conn.close();
  }
});
