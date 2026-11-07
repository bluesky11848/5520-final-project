import { createApp } from "./app.js";
const app = await createApp();
const server = app.listen(
  Number(process.env.API_PORT || 3001),
  "127.0.0.1",
  () => console.log("API on http://127.0.0.1:3001 (local only)"),
);
process.on("SIGTERM", () => server.close());
