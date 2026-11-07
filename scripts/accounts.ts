import { localWallet, roles } from "../shared/runtime.js";
const requested = process.argv[2];
console.log(
  "PUBLIC LOCAL TEST ACCOUNTS ONLY — never send real assets to these addresses.",
);
if (requested) {
  if (!(requested in roles))
    throw Error("Role must be provider, customer, customer2, oracle or keeper");
  const wallet = localWallet(roles[requested as keyof typeof roles]);
  console.log(
    `${requested}: ${wallet.address}\nLocal import private key: ${wallet.privateKey}`,
  );
} else {
  for (const [role, index] of Object.entries(roles))
    console.log(`${role}: ${localWallet(index).address}`);
  console.log("\nImport one test account: npm run accounts -- customer");
}
