import path from "node:path";
import { fileURLToPath } from "node:url";
import express from "express";
import expressWs from "express-ws";

import config from "./config.js";
import {
  requireAuth,
  authEnabled,
  authorized,
  checkCredentials,
  issueToken,
  sessionCookie,
  clearCookie,
  csrf,
} from "./api/auth.js";
import { loginPage } from "./api/login-page.js";
import { restRouter } from "./api/rest.js";
import { registerWs } from "./api/ws.js";
import { webshellRouter } from "./transports/webshell.js";
import { startTcp } from "./transports/tcp.js";
import { startTls } from "./transports/tls.js";
import { registerMux } from "./transports/mux.js";
import { startProxy } from "./transports/proxy.js";
import { dlRouter } from "./api/build.js";
import { registerMcp } from "./mcp/http.js";

const here = path.dirname(fileURLToPath(import.meta.url));
const isSecure = (req) =>
  req.secure || req.headers["x-forwarded-proto"] === "https";

const app = express();
// express-ws attaches the WebSocket upgrade handler to THIS app's HTTP server,
// so the dashboard, REST, static assets, all WebSocket endpoints and the HTTP
// shell transports share one host and one port.
expressWs(app);

// --- Security headers (applied to every response) --------------------------
app.use((req, res, next) => {
  res.setHeader("X-Content-Type-Options", "nosniff");
  res.setHeader("X-Frame-Options", "DENY");
  res.setHeader("Referrer-Policy", "strict-origin-when-cross-origin");
  res.setHeader(
    "Content-Security-Policy",
    "default-src 'self'; script-src 'self'; style-src 'self' 'unsafe-inline'; " +
      "img-src 'self' data:; font-src 'self'; connect-src 'self'; object-src 'none'; " +
      "frame-ancestors 'none'; base-uri 'self';"
  );
  if (isSecure(req)) {
    res.setHeader("Strict-Transport-Security", "max-age=31536000; includeSubDomains");
  }
  next();
});

// --- Shell-facing transports (UNAUTHENTICATED) -----------------------------
// These are where targets connect; they must not require operator credentials.
app.use("/webshell", webshellRouter()); // HTTP beacon transport
registerMux(app); // ws /mux — multiplexed protobuf shell transport

// --- Public, token-gated endpoint (for badUSB scripts) --------------------
// /dl cross-compiles + downloads the Go client for the target OS/arch.
// Requires ?token=BUILD_TOKEN and is mounted before requireAuth.
app.use("/dl", dlRouter());

if (config.ENABLE_MCP) {
  app.use("/mcp", express.json({ limit: "4mb" }));
  registerMcp(app);
}

// --- Auth bootstrap (unauthenticated by necessity) -------------------------
app.get("/login", (req, res) => {
  if (authorized(req)) return res.redirect("/");
  res.type("html").send(loginPage({ error: Boolean(req.query.error) }));
});
app.post("/login", express.urlencoded({ extended: false }), (req, res) => {
  if (!authEnabled()) return res.redirect("/");
  const { username, password } = req.body || {};
  if (checkCredentials(username, password)) {
    const { token } = issueToken(username);
    // Only mark the session cookie Secure when the connection to Node is actually
    // TLS. Behind a reverse proxy that terminates TLS, the cookie will still be
    // protected by the proxy's HTTPS and won't be dropped by browsers that refuse
    // to send Secure cookies over plain HTTP.
    res.setHeader("Set-Cookie", sessionCookie(token, req.secure));
    return res.redirect("/");
  }
  res.redirect("/login?error=1");
});
app.post("/logout", (req, res) => {
  res.setHeader("Set-Cookie", clearCookie());
  res.redirect("/login");
});

// --- Everything past here requires an operator session ---------------------
app.use(requireAuth());

// Browser <-> server WebSocket endpoints (self-authenticate: express-ws
// upgrades bypass app.use middleware).
registerWs(app);

// REST API (CSRF-protected for mutating methods).
app.use("/api", csrf, restRouter());

// Static dashboard (built bundle lives in public/dist).
app.use(express.static(path.join(here, "public")));

// SPA fallback for qrp's history routing.
app.get(/.*/, (req, res, next) => {
  if (req.path.startsWith("/api") || req.path.startsWith("/webshell")) {
    return next();
  }
  res.sendFile(path.join(here, "public", "index.html"));
});

const server = app.listen(config.PORT, config.HOST, () => {
  console.log(`[http] dashboard + API on http://${config.HOST}:${config.PORT}`);
});

// Raw socket reverse-shell listeners.
startTcp();
startTls();
// Share the API server's HTTP connection handler when no dedicated proxy port
// is configured; otherwise the proxy listens on PROXY_PORT.
startProxy(config.PROXY_PORT ? null : server);

if (config.ENABLE_WEBSHELL) {
  console.log(`[web]  webshell transport at /webshell (port ${config.PORT})`);
}
if (config.ENABLE_MUX) {
  console.log(`[mux]  multiplexed shell transport at ws://…:${config.PORT}/mux`);
}
if (config.ENABLE_MCP) {
  console.log(`[mcp]  Model Context Protocol endpoint at http://…:${config.PORT}/mcp`);
}
