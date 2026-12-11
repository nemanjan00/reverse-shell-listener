import { StreamableHTTPServerTransport } from "@modelcontextprotocol/sdk/server/streamableHttp.js";
import { apiAuthorized } from "../api/auth.js";
import { createMcpServer } from "./server.js";

function jsonRpcError(res, status, message) {
  return res.status(status).json({
    jsonrpc: "2.0",
    error: { code: -32000, message },
    id: null,
  });
}

export function registerMcp(app) {
  app.post("/mcp", async (req, res, next) => {
    if (!apiAuthorized(req)) {
      jsonRpcError(res, 401, "Unauthorized: provide API_TOKEN via Authorization: Bearer or X-API-Token");
      return;
    }
    try {
      const server = createMcpServer({ req });
      const transport = new StreamableHTTPServerTransport({
        sessionIdGenerator: undefined,
        enableJsonResponse: true,
      });
      res.on("close", () => {
        transport.close();
        server.close();
      });
      await server.connect(transport);
      await transport.handleRequest(req, res, req.body);
    } catch (err) {
      if (res.headersSent) {
        next(err);
      } else {
        jsonRpcError(res, 500, err.message || "Internal MCP error");
      }
    }
  });

  const methodNotAllowed = (req, res) => {
    if (!apiAuthorized(req)) {
      jsonRpcError(res, 401, "Unauthorized");
      return;
    }
    res.set("Allow", "POST").status(405).json({
      jsonrpc: "2.0",
      error: { code: -32000, message: "Method not allowed. Use POST with JSON-RPC messages (stateless streamable HTTP)." },
      id: null,
    });
  };
  app.get("/mcp", methodNotAllowed);
  app.delete("/mcp", methodNotAllowed);
}
