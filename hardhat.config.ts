import { fileURLToPath } from "node:url";
import { defineConfig } from "hardhat/config";
import ethers from "@nomicfoundation/hardhat-ethers";
export default defineConfig({
  plugins: [ethers],
  solidity: {
    version: "0.8.28",
    path: fileURLToPath(
      new URL("./node_modules/solc/soljson.js", import.meta.url),
    ),
    settings: { optimizer: { enabled: true, runs: 200 }, evmVersion: "paris" },
  },
  networks: {
    local: {
      type: "edr-simulated",
      chainType: "l1",
      chainId: 31337,
      mining: { auto: true, interval: 1000 },
    },
  },
});
