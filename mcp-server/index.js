// Entry point on Hostinger. Hostinger's launcher (lsnode) loads this file with require(),
// which refuses a top-level await, so the server is started from a promise instead.
import { createApp } from "./server.js";

createApp()
  .then((app) => {
    const port = Number(process.env.PORT || 3000);
    app.listen(port, () => console.log(`TASOH Seller MCP server listening on ${port}`));
  })
  .catch((err) => {
    console.error("Failed to start TASOH Seller MCP server:", err);
    process.exit(1);
  });
