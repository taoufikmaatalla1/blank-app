// Entry point on Hostinger: start the server on the port Hostinger provides.
import { createApp } from "./server.js";

const app = await createApp();
const port = Number(process.env.PORT || 3000);
app.listen(port, () => console.log(`TASOH Seller MCP server listening on ${port}`));
