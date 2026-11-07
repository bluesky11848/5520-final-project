import { context, jsonSafe } from "../shared/runtime.js";
const { provider, contract: c, d } = await context();
const windows = [],
  orders = [];
for (let i = 1; i <= Number(await c.windowCount()); i++)
  windows.push({
    id: i,
    phase: Number(await c.phase(i)),
    data: (await c.getWindow(i)).toObject(),
  });
for (let i = 1; i <= Number(await c.orderCount()); i++)
  orders.push({ id: i, data: (await c.getOrder(i)).toObject() });
const events = await c.queryFilter("*", d.blockNumber);
console.log(
  JSON.stringify(
    jsonSafe({
      address: d.address,
      balance: await provider.getBalance(d.address),
      reserved: await c.reserved(),
      claimable: await c.claimable(),
      available: await c.availableToWithdraw(),
      windows,
      orders,
      events: events.map((event) => ({
        blockNumber: event.blockNumber,
        transactionHash: event.transactionHash,
        event: "eventName" in event ? event.eventName : "Unknown",
        args: "args" in event ? Array.from(event.args) : [],
      })),
    }),
    null,
    2,
  ),
);
provider.destroy();
