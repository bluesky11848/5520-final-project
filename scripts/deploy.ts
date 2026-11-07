import { randomBytes } from "node:crypto";
import { resolve } from "node:path";
import { ContractFactory, parseEther } from "ethers";
import {
  artifact,
  rpc,
  localWallet,
  roles,
  runtimeDir,
  writeJson,
  RULE_HASH,
  SERVICE_ID,
  CHAIN_ID,
} from "../shared/runtime.js";
const provider = rpc();
if (Number((await provider.getNetwork()).chainId) !== CHAIN_ID)
  throw Error("Local chain 31337 only");
const a = artifact(),
  signer = localWallet(roles.provider, provider);
const c: any = await new ContractFactory(a.abi, a.bytecode, signer).deploy();
await c.waitForDeployment();
const receipt = await c.deploymentTransaction()!.wait();
await (await c.fundPool({ value: parseEther("1") })).wait();
const start =
  (await provider.getBlock("latest"))!.timestamp +
  Number(process.env.START_DELAY || 90);
const oracleAddress = process.env.ORACLE_PRIVATE_KEY
  ? (await import("ethers")).computeAddress(process.env.ORACLE_PRIVATE_KEY)
  : localWallet(roles.oracle).address;
await (
  await c.createWindow(
    SERVICE_ID,
    RULE_HASH,
    parseEther("0.01"),
    start,
    oracleAddress,
  )
).wait();
writeJson(resolve(runtimeDir, "deployment.json"), {
  address: await c.getAddress(),
  chainId: CHAIN_ID,
  blockNumber: receipt.blockNumber,
  deploymentId: receipt.blockHash,
  deployedAt: new Date().toISOString(),
  roles: {
    ...Object.fromEntries(
      Object.entries(roles).map(([k, v]) => [k, localWallet(v).address]),
    ),
    oracle: oracleAddress,
  },
});
writeJson(resolve(runtimeDir, "secrets.json"), {
  monitorToken: randomBytes(32).toString("hex"),
});
console.log(
  `Deployed ${await c.getAddress()} on local chain. Funded 1 ETH; window #1 starts in ~${start - Math.floor(Date.now() / 1000)}s. No private keys exported.`,
);
provider.destroy();
