import React, { useEffect, useState } from "react";
import { createRoot } from "react-dom/client";
import { BrowserProvider, Contract, formatEther, parseEther } from "ethers";
import "./style.css";
import {
  transactionRole,
  withLocalNonce,
  walletErrorMessage,
  authorizedAddress,
  requireAuthorized,
  type Role,
} from "./walletRoles";
declare global {
  interface Window {
    ethereum?: any;
  }
}
const phaseNames = ["Scheduled", "Active", "Awaiting Report", "Finalized", "Cancelled"];
const orderNames = [
  "Active / Awaiting Result",
  "Closed · No Refund",
  "Refund Due",
  "Refund Paid",
];
const reasons = ["—", "SLA Result", "Insufficient Data Fallback", "Cancellation Refund"];
const amount = (v: any) => Number(formatEther(v || "0")).toFixed(4);
async function api(path: string, data?: any, token?: string) {
  const r = await fetch("/api/" + path, {
    method: data ? "POST" : "GET",
    headers: {
      "Content-Type": "application/json",
      ...(token ? { Authorization: `Bearer ${token}` } : {}),
    },
    body: data ? JSON.stringify(data) : undefined,
  });
  const j = await r.json();
  if (!r.ok) throw Object.assign(Error(j.error), { status: r.status });
  return j;
}
type View = "customer" | "provider" | "demo";
function currentView(): View {
  const hash = window.location.hash.slice(1);
  return hash === "customer" || hash === "provider" ? hash : "demo";
}
function App() {
  const [view, setView] = useState<View>(currentView);
  useEffect(() => {
    const update = () => setView(currentView());
    window.addEventListener("hashchange", update);
    return () => window.removeEventListener("hashchange", update);
  }, []);
  const [state, setState] = useState<any>(null),
    [accounts, setAccounts] = useState<string[]>([]),
    [customerChoice, setCustomerChoice] = useState(""),
    [error, setError] = useState(""),
    [notice, setNotice] = useState(""),
    [busy, setBusy] = useState(false),
    [adminToken, setAdminToken] = useState(""),
    [access, setAccess] = useState<Record<string, string>>({});
  const [txs, setTxs] = useState<string[]>([]),
    [recipient, setRecipient] = useState("");
  const providerAddress = state?.deployment.roles.provider || "";
  const providerAccount = authorizedAddress(accounts, providerAddress);
  const customers = accounts.filter(
    (a) => a.toLowerCase() !== providerAddress.toLowerCase(),
  );
  const account =
    authorizedAddress(customers, customerChoice) ||
    authorizedAddress(customers, state?.deployment.roles.customer || "") ||
    customers[0] ||
    "";
  useEffect(() => {
    setAccess({});
  }, [account]);
  async function refresh() {
    try {
      setState(await api("state"));
    } catch (e) {
      setError("Unable to read local service data: " + (e as Error).message);
    }
  }
  useEffect(() => {
    void refresh();
    const t = setInterval(refresh, 1500);
    let active = true,
      revision = 0;
    const changed = (next: string[]) => {
      revision++;
      setAccounts(next);
      setAdminToken("");
      setAccess({});
    };
    const reset = () => changed([]);
    const initialRevision = revision;
    window.ethereum
      ?.request({ method: "eth_accounts" })
      .then((next: string[]) => {
        if (active && initialRevision === revision) changed(next);
      })
      .catch(() => {});
    window.ethereum?.on("accountsChanged", changed);
    window.ethereum?.on("chainChanged", reset);
    window.ethereum?.on("disconnect", reset);
    return () => {
      active = false;
      clearInterval(t);
      window.ethereum?.removeListener("accountsChanged", changed);
      window.ethereum?.removeListener("chainChanged", reset);
      window.ethereum?.removeListener("disconnect", reset);
    };
  }, []);
  async function wallet(role: Role = "customer") {
    if (!window.ethereum) throw Error("Please install MetaMask and connect to the local development chain.");
    const address = await requireAuthorized(
      window.ethereum,
      role === "provider" ? providerAccount : account,
    );
    const p = new BrowserProvider(window.ethereum);
    return p.getSigner(address);
  }
  async function action(fn: () => Promise<void>) {
    setBusy(true);
    setError("");
    setNotice("");
    try {
      await fn();
      await refresh();
    } catch (e: any) {
      if (e.status === 401) {
        setAdminToken("");
        setAccess({});
        setError("Your signing session has expired. Please retry the action to sign in again.");
      } else setError(walletErrorMessage(e));
    } finally {
      setBusy(false);
    }
  }
  async function connect() {
    if (!window.ethereum) throw Error("Please install MetaMask.");
    try {
      await window.ethereum.request({
        method: "wallet_switchEthereumChain",
        params: [{ chainId: "0x7a69" }],
      });
    } catch (e: any) {
      if (e.code !== 4902) throw e;
      await window.ethereum.request({
        method: "wallet_addEthereumChain",
        params: [
          {
            chainId: "0x7a69",
            chainName: "SLA Local",
            rpcUrls: ["http://127.0.0.1:8545"],
            nativeCurrency: { name: "Local ETH", symbol: "ETH", decimals: 18 },
          },
        ],
      });
    }
    await window.ethereum.request({
      method: "wallet_requestPermissions",
      params: [{ eth_accounts: {} }],
    });
    const next: string[] = await window.ethereum.request({
      method: "eth_accounts",
    });
    setAccounts(next);
    setAdminToken("");
    setAccess({});
    setNotice("Permissions updated. Please confirm that both the customer and provider accounts below are ready.");
  }
  async function tx(method: string, args: any[] = []) {
    const role = transactionRole(method);
    const signer = await wallet(role);
    setNotice(
      `${role === "provider" ? "Provider" : "Customer"} signing: ${await signer.getAddress()}`,
    );
    const c = new Contract(state.deployment.address, state.abi, signer);
    const nonceHex = await signer.provider.send("eth_getTransactionCount", [
      await signer.getAddress(),
      "pending",
    ]);
    const callArgs = withLocalNonce(
      args,
      c.getFunction(method).fragment.inputs.length,
      Number(BigInt(nonceHex)),
    );
    const sent = await c[method](...callArgs);
    setNotice("Waiting for transaction confirmation…");
    await sent.wait();
    setTxs((x) => [sent.hash, ...x].slice(0, 8));
    setNotice("Transaction confirmed");
  }
  async function login(scope: string, orderId = 0) {
    const signer = await wallet(scope === "control" ? "provider" : "customer"),
      address = await signer.getAddress();
    const q = await api("auth/challenge", { address, scope, orderId });
    const signature = await signer.signMessage(q.message);
    return (await api("auth/verify", { nonce: q.nonce, signature })).token;
  }
  const provider = !!providerAccount;
  return (
    <main className={"view-" + view}>
      <header>
        <div>
          <div className="eyebrow">FTEC5520A · LOCAL PROTOTYPE</div>
          <h1>
            SLA Lab<span>AI API Service Assurance</span>
          </h1>
          <p>Terms agreed in advance. Refunds executed by the rules.</p>
        </div>
        <button disabled={busy} onClick={() => action(connect)}>
          Authorize Both Roles / Update Accounts
        </button>
      </header>
      <div className="banner">
        Local test chain · Mock AI API · Single Oracle · Test ETH has no real value
      </div>
      <nav className="view-tabs" aria-label="Demo views">
        <a
          href="#customer"
          aria-current={view === "customer" ? "page" : undefined}
        >
          Customer View
        </a>
        <a
          href="#provider"
          aria-current={view === "provider" ? "page" : undefined}
        >
          Provider View
        </a>
        <a href="#demo" aria-current={view === "demo" ? "page" : undefined}>
          Side-by-Side Demo
        </a>
      </nav>
      <div className="role-wallets">
        <div className="identity">
          <strong>Customer Signing Account · {account ? "Ready" : "Not Authorized"}</strong>
          <label>
            Select Customer Account
            <select
              aria-label="Customer Signing Account"
              disabled={busy || !customers.length}
              value={account}
              onChange={(e) => setCustomerChoice(e.target.value)}
            >
              {!customers.length && <option value="">Authorize a customer account first</option>}
              {customers.map((a) => (
                <option key={a} value={a}>
                  {a}
                </option>
              ))}
            </select>
          </label>
          <small>Use this account to purchase, cancel, call the API, and claim refunds.</small>
        </div>
        <div className="identity">
          <strong>Provider Signing Account · {provider ? "Ready" : "Not Authorized"}</strong>
          <span>{providerAddress || "Loading contract roles…"}</span>
          <small>
            Use this account to create windows, fund the pool, and control simulated failures.
            {!provider && "Select this account as well in the permissions dialog."}
          </small>
        </div>
      </div>
      <p className="muted">
        One MetaMask
        wallet can authorize both roles. Each action selects the appropriate signing account automatically. Verify the address in the wallet confirmation dialog; no manual account switching is needed.
      </p>
      {busy && (
        <div className="notice">
          Processing your action. Check the MetaMask dialog or wait for transaction confirmation.
        </div>
      )}
      {error && (
        <div className="error" role="alert">
          {error}
        </div>
      )}
      {notice && (
        <div className="notice" role="status">
          {notice}
        </div>
      )}
      {!state ? (
        <section>
          <h2>Waiting for Services</h2>
          <p>Run npm run dev in the project directory, then connect your local accounts.</p>
        </section>
      ) : (
        <div className="role-board">
          <div className="metrics funds-panel">
            {[
              ["Contract Balance B", state.balance],
              ["Unsettled Reserves L", state.reserved],
              ["Pending Refunds C", state.claimable],
              ["Provider Withdrawable", state.available],
            ].map(([n, v]) => (
              <div key={n}>
                <small>{n}</small>
                <strong>
                  {amount(v)} <em>ETH</em>
                </strong>
              </div>
            ))}
          </div>
          <section className="windows-panel">
            <div className="role-label">
              {view === "provider" ? "Service Status" : "Customer · Purchase and Access"}
            </div>
            <div className="sectionhead">
              <h2>{view === "provider" ? "Service Window Monitoring" : "Choose a Service Plan"}</h2>
              <span>
                On-chain time {new Date(state.blockTime * 1000).toLocaleTimeString()}
              </span>
            </div>
            <p className="muted">
              Each window lasts 120 seconds with 24 sample slots. Failed slots: ≥2 refunds 10%, ≥6 refunds 25%, ≥12
              refunds 100%. After the reporting deadline, unknown slots are settled at the upper refund rate.
            </p>
            <div className="windows">
              {state.windows.map((w: any) => {
                const left = Math.max(
                  0,
                  Number(
                    w.phase === 0
                      ? w.startTime
                      : w.phase === 1
                        ? w.endTime
                        : w.reportDeadline,
                  ) - state.blockTime,
                );
                return (
                  <article key={w.id}>
                    <div className="sectionhead">
                      <h3>Window #{w.id}</h3>
                      <span className={"pill p" + w.phase}>
                        {phaseNames[w.phase]}
                      </span>
                    </div>
                    <div className="price">
                      {amount(w.price)} <small>ETH / period</small>
                    </div>
                    <p>
                      {w.finalized
                        ? `Final refund ${Number(w.refundBps) / 100}%${w.usedFallback ? " · Insufficient evidence fallback" : ""}`
                        : w.cancelled
                          ? "Cancelled before start; full refund"
                          : `${w.phase === 0 ? "Starts in" : w.phase === 1 ? "Ends in" : "Reporting time left"} ${left} seconds`}
                    </p>
                    <div className="slots">
                      {Array.from({ length: 24 }, (_, i) => {
                        const sample = w.samples.find((s: any) => s.slot === i);
                        const chainS = (Number(w.successMask) & (1 << i)) !== 0,
                          chainF = (Number(w.failureMask) & (1 << i)) !== 0;
                        const result = chainS
                          ? "S"
                          : chainF
                            ? "F"
                            : sample?.result || "U";
                        return (
                          <span
                            className={result}
                            key={i}
                            title={`Slot ${i}: ${result} ${sample?.httpStatus || ""} ${chainS || chainF ? "On-chain" : "Off-chain / Unknown"}`}
                          >
                            {i + 1}
                          </span>
                        );
                      })}
                    </div>
                    <small>
                      S Success · F Failure · U
                      Unknown. Colors include off-chain observations; the final refund rate is determined on-chain.
                    </small>
                    <div className="buttons">
                      {view !== "provider" && (
                        <button
                          disabled={busy || !account || w.phase !== 0}
                          onClick={() =>
                            action(() =>
                              tx("purchase", [
                                w.id,
                                { value: BigInt(w.price) },
                              ]),
                            )
                          }
                        >
                          Purchase Plan
                        </button>
                      )}
                      <button
                        className="secondary"
                        disabled={busy || !account || w.phase !== 2}
                        onClick={() =>
                          action(() => tx("finalizeWindow", [w.id]))
                        }
                      >
                        Finalize Window
                      </button>
                      {provider && view !== "customer" && (
                        <button
                          className="secondary"
                          disabled={busy || w.phase !== 0}
                          onClick={() =>
                            action(() => tx("cancelWindow", [w.id]))
                          }
                        >
                          Cancel Window
                        </button>
                      )}
                    </div>
                  </article>
                );
              })}
            </div>
          </section>
          <section className="orders-panel">
            <div className="role-label">Customer · Refund Results</div>
            <h2>{view === "provider" ? "Customer Order Records" : "Orders and Refunds"}</h2>
            {!state.orders.length ? (
              <p className="muted">No orders yet. Import a test customer account to make a purchase.</p>
            ) : (
              <div className="scroll">
                <table>
                  <thead>
                    <tr>
                      <th>Order / Customer</th>
                      <th>Status / Reason</th>
                      <th>Refund</th>
                      <th>Actions</th>
                    </tr>
                  </thead>
                  <tbody>
                    {state.orders.map((o: any) => {
                      const mine =
                          o.holder.toLowerCase() === account.toLowerCase(),
                        w = state.windows.find(
                          (w: any) => w.id === Number(o.windowId),
                        );
                      return (
                        <tr key={o.id}>
                          <td>
                            #{o.id} · Window {o.windowId}
                            <small className="block">
                              {o.holder.slice(0, 8)}…{mine ? " · Mine" : ""}
                            </small>
                          </td>
                          <td>
                            {orderNames[Number(o.status)]}
                            <small className="block">
                              {reasons[Number(o.reason)]}
                            </small>
                          </td>
                          <td>{amount(o.refundAmount)} ETH</td>
                          <td>
                            <div className="buttons">
                              {mine &&
                                Number(o.status) === 0 &&
                                w.phase === 0 && (
                                  <button
                                    className="secondary"
                                    disabled={busy}
                                    onClick={() =>
                                      action(() => tx("cancelOrder", [o.id]))
                                    }
                                  >
                                    Cancel Order
                                  </button>
                                )}
                              {mine &&
                                Number(o.status) === 0 &&
                                w.phase === 1 && (
                                  <button
                                    disabled={busy}
                                    onClick={() =>
                                      action(async () => {
                                        let token = access[o.id];
                                        if (!token) {
                                          token = await login("access", o.id);
                                          setAccess({
                                            ...access,
                                            [o.id]: token,
                                          });
                                        }
                                        const j = await api(
                                          "infer",
                                          { prompt: "测试可用性" },
                                          token,
                                        );
                                        setNotice(j.output);
                                      })
                                    }
                                  >
                                    Call API
                                  </button>
                                )}
                              {Number(o.status) === 0 &&
                                (w.finalized || w.cancelled) && (
                                  <button
                                    disabled={busy || !account}
                                    onClick={() =>
                                      action(() => tx("settleOrder", [o.id]))
                                    }
                                  >
                                    Settle
                                  </button>
                                )}
                              {Number(o.status) === 2 && (
                                <button
                                  disabled={busy || !account}
                                  onClick={() =>
                                    action(() => tx("payRefund", [o.id]))
                                  }
                                >
                                  Claim / Trigger Payment
                                </button>
                              )}
                              {mine && Number(o.status) === 2 && (
                                <button
                                  className="secondary"
                                  disabled={busy}
                                  onClick={() =>
                                    action(async () => {
                                      if (!recipient)
                                        throw Error("Enter the recipient address below first");
                                      await tx("setRecipient", [
                                        o.id,
                                        recipient,
                                      ]);
                                    })
                                  }
                                >
                                  Update Recipient
                                </button>
                              )}
                            </div>
                          </td>
                        </tr>
                      );
                    })}
                  </tbody>
                </table>
              </div>
            )}
            <input
              placeholder="Enter a new recipient address only to recover a failed refund; only the order holder can change it"
              value={recipient}
              onChange={(e) => setRecipient(e.target.value)}
            />
          </section>
          <section className="provider-panel">
            <div className="role-label">Provider · Service Operations</div>
            <div className="sectionhead">
              <h2>Provider Console</h2>
              <span
                className={"pill " + (state.mode === "normal" ? "p1" : "p4")}
              >
                {state.mode === "normal" ? "API Healthy 200" : "API Failure 503"}
              </span>
            </div>
            <p className="muted">
              {provider
                ? "Provider connected: create a window to enable purchases. You can change the API status during the service period."
                : "Provider account not authorized. Click Authorize Both Roles at the top and select both the customer and provider accounts shown below."}
            </p>
            <p className="mono">
              Provider account: {state.deployment.roles.provider}
            </p>
            <div className="buttons">
              <button
                disabled={busy || !provider}
                onClick={() =>
                  action(() => tx("fundPool", [{ value: parseEther("1") }]))
                }
              >
                Fund Pool with 1 ETH
              </button>
              <button
                disabled={busy || !provider}
                onClick={() =>
                  action(async () => {
                    const signer = await wallet("provider");
                    const block = await signer.provider.getBlock("latest");
                    await tx("createWindow", [
                      state.windows[0].serviceId,
                      state.rulesHash,
                      parseEther("0.01"),
                      block!.timestamp + 60,
                      state.deployment.roles.oracle,
                    ]);
                  })
                }
              >
                New Window · Starts in 60 Seconds
              </button>
              <button
                className="secondary"
                disabled={busy || !provider}
                onClick={() =>
                  action(() => tx("setSalesPaused", [!state.salesPaused]))
                }
              >
                {state.salesPaused ? "Resume Sales" : "Pause New Sales"}
              </button>
              <button
                className="secondary"
                disabled={busy || !provider}
                onClick={() =>
                  action(() =>
                    tx("withdrawAvailable", [BigInt(state.available)]),
                  )
                }
              >
                Withdraw Available Funds
              </button>
              <button
                disabled={busy || !provider}
                onClick={() =>
                  action(async () => {
                    let token = adminToken;
                    if (!token) {
                      token = await login("control");
                      setAdminToken(token);
                    }
                    await api(
                      "control/mode",
                      { mode: state.mode === "normal" ? "failure" : "normal" },
                      token,
                    );
                    setNotice("Mock API mode updated");
                  })
                }
              >
                {state.mode === "normal" ? "Inject 503 Failure" : "Restore Normal Service"}
              </button>
            </div>
          </section>
          <section className="details-panel">
            <details>
              <summary>Technical Details and Transactions</summary>
              <p className="mono">
                Chain ID: 31337
                <br />
                Contract: {state.deployment.address}
              </p>
              <details>
                <summary>Test Role Addresses (Private Keys Hidden)</summary>
                {Object.entries(state.deployment.roles).map(([k, v]) => (
                  <p className="mono" key={k}>
                    {k}: {String(v)}
                  </p>
                ))}
              </details>
              {txs.map((t) => (
                <p className="mono" key={t}>
                  Confirmed {t}
                </p>
              ))}
              <p className="muted">
                The local chain has no public block explorer. Check automated transactions in the terminal logs and npm run status
                output.
              </p>
            </details>
          </section>
        </div>
      )}
      <footer>
        This prototype validates rules and fund execution. Oracle
        truthfulness, network fault attribution, and commercial terms remain subject to explicit limitations.
      </footer>
    </main>
  );
}
createRoot(document.getElementById("root")!).render(<App />);
