import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StreamableHTTPClientTransport } from "@modelcontextprotocol/sdk/client/streamableHttp.js";
import { Server } from "@modelcontextprotocol/sdk/server/index.js";
import { StdioServerTransport } from "@modelcontextprotocol/sdk/server/stdio.js";
import {
  CallToolRequestSchema,
  ListToolsRequestSchema,
} from "@modelcontextprotocol/sdk/types.js";

const rawUrl = (process.env.RSL_URL || "http://localhost:8080").replace(/\/+$/, "");
const token = process.env.RSL_TOKEN || process.env.RSL_API_TOKEN || "";

if (!token) {
  process.stderr.write("rsl-mcp: RSL_TOKEN (or RSL_API_TOKEN) is required\n");
  process.exit(1);
}

const remote = new Client({ name: "rsl-stdio-bridge", version: "1.0.0" }, { capabilities: {} });
const remoteTransport = new StreamableHTTPClientTransport(new URL(`${rawUrl}/mcp`), {
  requestInit: {
    headers: { Authorization: `Bearer ${token}` },
  },
});

await remote.connect(remoteTransport);
const { tools } = await remote.listTools();

const server = new Server({ name: "reverse-shell-listener", version: "1.0.0" }, {
  capabilities: { tools: {} },
});

server.setRequestHandler(ListToolsRequestSchema, async () => ({ tools }));
server.setRequestHandler(CallToolRequestSchema, async (req) => {
  return remote.callTool(req.params);
});

const shutdown = async () => {
  await server.close();
  await remote.close();
  process.exit(0);
};
process.on("SIGINT", shutdown);
process.on("SIGTERM", shutdown);

await server.connect(new StdioServerTransport());
