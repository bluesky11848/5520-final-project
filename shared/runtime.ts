import "dotenv/config";
import { readFileSync, writeFileSync, mkdirSync, existsSync } from "node:fs";
import { resolve } from "node:path";
import { Contract, JsonRpcProvider, HDNodeWallet, Wallet, id } from "ethers";
export const runtimeDir = resolve(process.env.RUNTIME_DIR || "runtime");
export const RPC = process.env.RPC_URL || "http://127.0.0.1:8545";
export const CHAIN_ID = 31337;
export const RULE_TEXT =
  "SLA-v1|24x5s|200-schema=S|500,503=F|else=U|thresholds=2,6,12|bps=0,1000,2500,10000|grace=60|unknown-upper";
export const RULE_HASH = id(RULE_TEXT);
export const SERVICE_ID = id("local-ai-inference-v1");
export const roles = {
  provider: 0,
  customer: 1,
  oracle: 2,
  customer2: 3,
  keeper: 4,
} as const;
// Public Hardhat development seed: NEVER use these accounts for real funds.
const DEV_SEED = "test test test test test test test test test test test junk";
export function localWallet(index: number, provider?: JsonRpcProvider) {
  return HDNodeWallet.fromPhrase(
    DEV_SEED,
    undefined,
    `m/44'/60'/0'/0/${index}`,
  ).connect(provider || null);
}
export function rpc() {
  return new JsonRpcProvider(RPC, undefined, {
    cacheTimeout: -1,
    pollingInterval: 100,
  });
}
export type Deployment = {
  address: string;
  chainId: number;
  blockNumber: number;
  deploymentId: string;
  deployedAt: string;
  logNamespace?: string;
  roles: Record<string, string>;
};
export function readJson<T = any>(p: string): T {
  return JSON.parse(readFileSync(p, "utf8"));
}
export function writeJson(p: string, data: unknown) {
  mkdirSync(runtimeDir, { recursive: true });
  writeFileSync(
    p,
    JSON.stringify(
      data,
      (_, v) => (typeof v === "bigint" ? v.toString() : v),
      2,
    ),
  );
}
export function artifact() {
  return readJson("artifacts/contracts/SLARefund.sol/SLARefund.json");
}
export function deployment() {
  return readJson<Deployment>(resolve(runtimeDir, "deployment.json"));
}
export async function context() {
  const provider = rpc(),
    d = deployment();
  if (
    Number((await provider.getNetwork()).chainId) !== CHAIN_ID ||
    d.chainId !== CHAIN_ID
  )
    throw Error("Local chain 31337 required");
  const block = await provider.getBlock(d.blockNumber);
  if (
    (await provider.getCode(d.address)) === "0x" ||
    !block ||
    block.hash !== d.deploymentId
  )
    throw Error("Stale deployment: run npm run deploy and restart services");
  const abi = artifact().abi;
  const oracle = process.env.ORACLE_PRIVATE_KEY
    ? new Wallet(process.env.ORACLE_PRIVATE_KEY, provider)
    : localWallet(roles.oracle, provider);
  const keeper = process.env.KEEPER_PRIVATE_KEY
    ? new Wallet(process.env.KEEPER_PRIVATE_KEY, provider)
    : localWallet(roles.keeper, provider);
  return {
    provider,
    d,
    abi,
    contract: new Contract(d.address, abi, provider),
    oracle,
    keeper,
  };
}
export function secrets() {
  return readJson<{ monitorToken: string }>(
    resolve(runtimeDir, "secrets.json"),
  );
}
export function logPath(d: Deployment) {
  return resolve(
    runtimeDir,
    `samples-${d.logNamespace ?? d.deploymentId.slice(2, 14)}.jsonl`,
  );
}
export function loadLogs(d: Deployment): Sample[] {
  const p = logPath(d);
  if (!existsSync(p)) return [];
  return readFileSync(p, "utf8")
    .split("\n")
    .filter(Boolean)
    .flatMap((l) => {
      try {
        return [JSON.parse(l) as Sample];
      } catch {
        return [];
      }
    });
}
export type Sample = {
  windowId: number;
  slot: number;
  observedAt: number;
  result: "S" | "F" | "U";
  httpStatus?: number;
  latencyMs?: number;
  detail?: string;
};
export function latestSamples(logs: Sample[], windowId: number): Sample[] {
  const map = new Map<number, Sample>();
  for (const s of logs)
    if (s.windowId === windowId) {
      const old = map.get(s.slot);
      if (!old || old.result === "U") map.set(s.slot, s);
    }
  return [...map.values()].sort((a, b) => a.slot - b.slot);
}
export function masks(samples: Sample[]) {
  let success = 0,
    failure = 0;
  for (const s of samples) {
    if (s.slot < 0 || s.slot >= 24) continue;
    if (s.result === "S") success |= 1 << s.slot;
    if (s.result === "F") failure |= 1 << s.slot;
  }
  return { success, failure };
}
export function jsonSafe(v: any): any {
  return JSON.parse(
    JSON.stringify(v, (_, x) => (typeof x === "bigint" ? x.toString() : x)),
  );
}
export function windowDto(w: any, id: number, phase: number) {
  return jsonSafe({
    id,
    serviceId: w.serviceId,
    rulesHash: w.rulesHash,
    price: w.price,
    startTime: w.startTime,
    endTime: w.endTime,
    reportDeadline: w.reportDeadline,
    oracle: w.oracle,
    successMask: w.successMask,
    failureMask: w.failureMask,
    refundBps: w.refundBps,
    finalized: w.finalized,
    cancelled: w.cancelled,
    usedFallback: w.usedFallback,
    evidenceDigest: w.evidenceDigest,
    phase,
  });
}
export function orderDto(o: any, id: number) {
  return jsonSafe({
    id,
    holder: o.holder,
    windowId: o.windowId,
    paidAmount: o.paidAmount,
    status: o.status,
    refundAmount: o.refundAmount,
    recipient: o.recipient,
    reason: o.reason,
  });
}
