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
  if (!address) throw Error("Please authorize and select an account for this role first");
  const accounts: string[] = await ethereum.request({ method: "eth_accounts" });
  if (!authorizedAddress(accounts, address))
    throw Error("This role's account is not authorized for this site. Click Authorize Both Roles and select the account again");
  const chain = await ethereum.request({ method: "eth_chainId" });
  if (BigInt(chain) !== 31337n) throw Error("Please switch to SLA Local (31337)");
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
      "The local chain and wallet transaction nonces are out of sync. The wallet may retain an old nonce even without a pending confirmation dialog. In MetaMask, select this test account and SLA Local, then clear activity and nonce data under Settings → Developer tools (Advanced in older versions). Refresh and retry. Do not reset the entire wallet. Underlying error: " +
      nonce
    );
  return messages[0] || error?.shortMessage || "Wallet operation failed";
}
