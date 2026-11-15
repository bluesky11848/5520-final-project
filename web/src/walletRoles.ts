export type Role = "customer" | "provider";
const providerMethods = new Set([
  "fundPool",
  "createWindow",
  "cancelWindow",
  "setSalesPaused",
  "withdrawAvailable",
]);
export function transactionRole(method: string): Role {
  return providerMethods.has(method) ? "provider" : "customer";
}
export function authorizedAddress(accounts: string[], address: string): string {
  return accounts.find((a) => a.toLowerCase() === address.toLowerCase()) || "";
}
export async function requireAuthorized(
  ethereum: { request: (args: { method: string }) => Promise<any> },
  address: string,
) {
  if (!address) throw Error("请先授权并选择该角色的账户");
  const accounts: string[] = await ethereum.request({ method: "eth_accounts" });
  if (!authorizedAddress(accounts, address))
    throw Error("该角色账户未获网站授权，请点击“授权两个角色”重新勾选账户");
  const chain = await ethereum.request({ method: "eth_chainId" });
  if (BigInt(chain) !== 31337n) throw Error("请切换到 SLA Local（31337）");
  return address;
}

// This app only signs on local chain 31337. Read its pending nonce instead of
// reusing wallet activity cached before a development-chain reset.
export function withLocalNonce(args: any[], inputCount: number, nonce: number) {
  const inputs = args.slice(0, inputCount);
  const overrides = args.length > inputCount ? args[inputCount] : {};
  return [...inputs, { ...overrides, nonce }];
}
export function walletErrorMessage(error: any): string {
  const messages: string[] = [];
  const visit = (value: any, depth: number) => {
    if (!value || depth > 5) return;
    if (typeof value === "string") {
      messages.push(value);
      return;
    }
    for (const key of ["error", "data", "cause", "info"])
      visit(value[key], depth + 1);
    if (typeof value.message === "string") messages.push(value.message);
  };
  visit(error, 0);
  const nonce = messages.find((m) =>
    /nonce too (high|low)|incorrect nonce/i.test(m),
  );
  if (nonce)
    return (
      "本地链与钱包交易序号不一致。即使没有待确认弹窗，钱包也可能保留旧序号。请在 MetaMask 选择该测试账户及 SLA Local，在设置 → 开发者工具（旧版为高级）清除活动和 nonce 数据，再刷新重试。不要重置整个钱包。底层错误：" +
      nonce
    );
  return messages[0] || error?.shortMessage || "钱包操作失败";
}
