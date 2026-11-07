import React, { useEffect, useState } from "react";
import { createRoot } from "react-dom/client";
import { BrowserProvider, Contract, formatEther, parseEther } from "ethers";
import "./style.css";
declare global {
  interface Window {
    ethereum?: any;
  }
}
const phaseNames = ["待开始", "服务中", "等待报告", "已定案", "已取消"];
const orderNames = [
  "生效／待结果",
  "已结束 · 无退款",
  "退款待领取",
  "退款已到账",
];
const reasons = ["—", "SLA 结果", "数据不足兜底", "取消退款"];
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
function App() {
  const [state, setState] = useState<any>(null),
    [account, setAccount] = useState(""),
    [error, setError] = useState(""),
    [notice, setNotice] = useState(""),
    [busy, setBusy] = useState(false),
    [adminToken, setAdminToken] = useState(""),
    [access, setAccess] = useState<Record<string, string>>({});
  const [txs, setTxs] = useState<string[]>([]),
    [recipient, setRecipient] = useState("");
  async function refresh() {
    try {
      setState(await api("state"));
    } catch (e) {
      setError("无法读取本地服务：" + (e as Error).message);
    }
  }
  useEffect(() => {
    void refresh();
    const t = setInterval(refresh, 1500);
    const reset = () => {
      setAccount("");
      setAdminToken("");
      setAccess({});
      setNotice("钱包账户或网络已变化，请重新连接。");
    };
    window.ethereum?.on("accountsChanged", reset);
    window.ethereum?.on("chainChanged", reset);
    return () => {
      clearInterval(t);
      window.ethereum?.removeListener("accountsChanged", reset);
      window.ethereum?.removeListener("chainChanged", reset);
    };
  }, []);
  async function wallet() {
    if (!window.ethereum) throw Error("请安装 MetaMask，并连接本地开发链。");
    const p = new BrowserProvider(window.ethereum);
    if ((await p.getNetwork()).chainId !== 31337n)
      throw Error("请切换到本地链 31337");
    return p.getSigner();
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
        setError("签名会话已失效，请再次点击操作以重新签名。");
      } else setError(e.shortMessage || e.message);
    } finally {
      setBusy(false);
    }
  }
  async function connect() {
    if (!window.ethereum) throw Error("请安装 MetaMask。");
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
    await window.ethereum.request({ method: "eth_requestAccounts" });
    setAccount(await (await wallet()).getAddress());
  }
  async function tx(method: string, args: any[] = []) {
    const signer = await wallet();
    const c = new Contract(state.deployment.address, state.abi, signer);
    const sent = await c[method](...args);
    setNotice("等待交易确认…");
    await sent.wait();
    setTxs((x) => [sent.hash, ...x].slice(0, 8));
    setNotice("交易已确认");
  }
  async function login(scope: string, orderId = 0) {
    const signer = await wallet(),
      address = await signer.getAddress();
    const q = await api("auth/challenge", { address, scope, orderId });
    const signature = await signer.signMessage(q.message);
    return (await api("auth/verify", { nonce: q.nonce, signature })).token;
  }
  const provider =
    account &&
    state &&
    account.toLowerCase() === state.deployment.roles.provider.toLowerCase();
  return (
    <main>
      <header>
        <div>
          <div className="eyebrow">FTEC5520A · LOCAL PROTOTYPE</div>
          <h1>
            SLA Lab<span>AI API 服务保障</span>
          </h1>
          <p>承诺先锁定，退款按规则执行。</p>
        </div>
        <button disabled={busy} onClick={() => action(connect)}>
          {account
            ? account.slice(0, 6) + "…" + account.slice(-4)
            : "连接 MetaMask"}
        </button>
      </header>
      <div className="banner">
        本地测试链 · 模拟 AI API · 单一 Oracle · 模拟 ETH 无真实价值
      </div>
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
          <h2>等待服务启动</h2>
          <p>在项目目录运行 npm run dev，然后连接本地账户。</p>
        </section>
      ) : (
        <>
          <div className="metrics">
            {[
              ["合约余额 B", state.balance],
              ["未结算预留 L", state.reserved],
              ["待支付退款 C", state.claimable],
              ["服务商可提", state.available],
            ].map(([n, v]) => (
              <div key={n}>
                <small>{n}</small>
                <strong>
                  {amount(v)} <em>ETH</em>
                </strong>
              </div>
            ))}
          </div>
          <section>
            <div className="sectionhead">
              <h2>服务窗口</h2>
              <span>
                链上时间 {new Date(state.blockTime * 1000).toLocaleTimeString()}
              </span>
            </div>
            <p className="muted">
              每窗口 120 秒 / 24 个采样格；失败 ≥2 格退 10%，≥6 格退 25%，≥12
              格全退。报告期限后未知按较高档结算。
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
                      {amount(w.price)} <small>ETH / 周期</small>
                    </div>
                    <p>
                      {w.finalized
                        ? `最终退款 ${Number(w.refundBps) / 100}%${w.usedFallback ? " · 证据不足兜底" : ""}`
                        : w.cancelled
                          ? "开始前取消，全额退款"
                          : `${w.phase === 0 ? "距离开始" : w.phase === 1 ? "距离结束" : "报告剩余"} ${left} 秒`}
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
                            title={`格 ${i}: ${result} ${sample?.httpStatus || ""} ${chainS || chainF ? "已上链" : "链下/未知"}`}
                          >
                            {i + 1}
                          </span>
                        );
                      })}
                    </div>
                    <small>
                      S 正常 · F 故障 · U
                      未知；颜色含链下观测，最终档位以链上结果为准。
                    </small>
                    <div className="buttons">
                      <button
                        disabled={busy || !account || w.phase !== 0}
                        onClick={() =>
                          action(() =>
                            tx("purchase", [w.id, { value: BigInt(w.price) }]),
                          )
                        }
                      >
                        购买套餐
                      </button>
                      <button
                        className="secondary"
                        disabled={busy || !account || w.phase !== 2}
                        onClick={() =>
                          action(() => tx("finalizeWindow", [w.id]))
                        }
                      >
                        触发定案
                      </button>
                      {provider && (
                        <button
                          className="secondary"
                          disabled={busy || w.phase !== 0}
                          onClick={() =>
                            action(() => tx("cancelWindow", [w.id]))
                          }
                        >
                          取消窗口
                        </button>
                      )}
                    </div>
                  </article>
                );
              })}
            </div>
          </section>
          <section>
            <h2>订单与退款</h2>
            {!state.orders.length ? (
              <p className="muted">还没有订单。请导入测试客户账户后购买。</p>
            ) : (
              <div className="scroll">
                <table>
                  <thead>
                    <tr>
                      <th>订单 / 客户</th>
                      <th>状态 / 原因</th>
                      <th>退款</th>
                      <th>操作</th>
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
                            #{o.id} · 窗口 {o.windowId}
                            <small className="block">
                              {o.holder.slice(0, 8)}…{mine ? " · 我的" : ""}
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
                                    取消订单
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
                                    调用 API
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
                                    结算
                                  </button>
                                )}
                              {Number(o.status) === 2 && (
                                <button
                                  disabled={busy || !account}
                                  onClick={() =>
                                    action(() => tx("payRefund", [o.id]))
                                  }
                                >
                                  领取／触发付款
                                </button>
                              )}
                              {mine && Number(o.status) === 2 && (
                                <button
                                  className="secondary"
                                  disabled={busy}
                                  onClick={() =>
                                    action(async () => {
                                      if (!recipient)
                                        throw Error("请先填写下方收款地址");
                                      await tx("setRecipient", [
                                        o.id,
                                        recipient,
                                      ]);
                                    })
                                  }
                                >
                                  更新收款地址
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
              placeholder="仅退款失败恢复时填写新收款地址；只有订单持有人可以修改"
              value={recipient}
              onChange={(e) => setRecipient(e.target.value)}
            />
          </section>
          <section>
            <div className="sectionhead">
              <h2>服务商演示控制台</h2>
              <span
                className={"pill " + (state.mode === "normal" ? "p1" : "p4")}
              >
                {state.mode === "normal" ? "API 正常 200" : "API 故障 503"}
              </span>
            </div>
            <p className="muted">
              切换服务商账户以注资、创建新窗口和控制模拟故障。控制台只供本地演示使用。
            </p>
            <div className="buttons">
              <button
                disabled={busy || !provider}
                onClick={() =>
                  action(() => tx("fundPool", [{ value: parseEther("1") }]))
                }
              >
                注资 1 ETH
              </button>
              <button
                disabled={busy || !provider}
                onClick={() =>
                  action(async () => {
                    const signer = await wallet();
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
                新建窗口 · 60 秒后开始
              </button>
              <button
                className="secondary"
                disabled={busy || !provider}
                onClick={() =>
                  action(() => tx("setSalesPaused", [!state.salesPaused]))
                }
              >
                {state.salesPaused ? "恢复销售" : "暂停新销售"}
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
                提取可用资金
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
                    setNotice("模拟 API 模式已更新");
                  })
                }
              >
                {state.mode === "normal" ? "注入 503 故障" : "恢复正常"}
              </button>
            </div>
          </section>
          <section>
            <h2>运行信息与交易</h2>
            <p className="mono">
              链 ID: 31337
              <br />
              合约: {state.deployment.address}
            </p>
            <details>
              <summary>测试角色地址（私钥不展示）</summary>
              {Object.entries(state.deployment.roles).map(([k, v]) => (
                <p className="mono" key={k}>
                  {k}: {String(v)}
                </p>
              ))}
            </details>
            {txs.map((t) => (
              <p className="mono" key={t}>
                已确认 {t}
              </p>
            ))}
            <p className="muted">
              本地链没有公共区块浏览器。自动交易可在终端日志与 npm run status
              中核对。
            </p>
          </section>
        </>
      )}
      <footer>
        原型验证的是规则与资金执行。Oracle
        的真实性、网络归因和商业条款仍有明确边界。
      </footer>
    </main>
  );
}
createRoot(document.getElementById("root")!).render(<App />);
