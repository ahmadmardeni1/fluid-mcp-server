#!/usr/bin/env node
import { createServer as createHttpServer } from "node:http";
import { StdioServerTransport } from "@modelcontextprotocol/sdk/server/stdio.js";
import { StreamableHTTPServerTransport } from "@modelcontextprotocol/sdk/server/streamableHttp.js";
import { VERSION, createServer } from "./server.js";

const args = process.argv.slice(2);
const flag = (name: string) => args.includes(name);
const value = (name: string) => {
  const i = args.indexOf(name);
  return i >= 0 && args[i + 1] && !args[i + 1]!.startsWith("-") ? args[i + 1] : undefined;
};

if (flag("--version") || flag("-v")) {
  console.log(VERSION);
  process.exit(0);
}
if (flag("--help") || flag("-h")) {
  console.log(`fluid-mcp-server ${VERSION}

MCP server for Fluid: live lending, borrowing and DEX data across every deployment,
plus unsigned transaction builders.

Usage
  fluid-mcp-server                 stdio transport (Claude Desktop, Cursor, Claude Code ...)
  fluid-mcp-server --http [port]   streamable HTTP on /mcp (default port 3000)

Environment
  PORT, HOST            HTTP port and bind address (default 127.0.0.1)
  RPC_URL_<chainId>     your own RPC for the transaction builders (1, 42161, 8453, 137, 9745, 56)
  JUPITER_API_KEY       use api.jup.ag instead of the keyless lite endpoint for Solana
  FLUID_CACHE_MS        how long market data is cached (default 30000)`);
  process.exit(0);
}

if (flag("--http") || process.env.MCP_TRANSPORT === "http") {
  const port = Number(value("--http") ?? process.env.PORT ?? 3000);
  const host = process.env.HOST ?? "127.0.0.1";
  const MAX_BODY = 1_000_000;

  const http = createHttpServer(async (req, res) => {
    const path = (req.url ?? "/").split("?")[0]!.replace(/\/+$/, "") || "/";
    const json = (code: number, body: unknown) => res.writeHead(code, { "content-type": "application/json" }).end(JSON.stringify(body));
    if (req.method === "GET" && (path === "/health" || path === "/mcp/health")) return json(200, { ok: true, name: "fluid-mcp-server", version: VERSION });
    if (path !== "/mcp" && path !== "/") return json(404, { error: "Not found. The MCP endpoint is POST /mcp" });
    // stateless: no sessions to resume, so there is no stream to open or close
    if (req.method !== "POST") return res.writeHead(405, { allow: "POST", "content-type": "application/json" }).end(JSON.stringify({ jsonrpc: "2.0", error: { code: -32000, message: "Method not allowed. POST JSON-RPC to this URL." }, id: null }));

    let body: unknown;
    try {
      const chunks: Buffer[] = [];
      let size = 0;
      for await (const c of req) {
        size += (c as Buffer).length;
        if (size > MAX_BODY) return json(413, { jsonrpc: "2.0", error: { code: -32000, message: "Request too large" }, id: null });
        chunks.push(c as Buffer);
      }
      body = JSON.parse(Buffer.concat(chunks).toString("utf8"));
    } catch {
      return json(400, { jsonrpc: "2.0", error: { code: -32700, message: "Parse error" }, id: null });
    }

    // a fresh server per request keeps every caller isolated
    const server = createServer();
    const transport = new StreamableHTTPServerTransport({ sessionIdGenerator: undefined, enableJsonResponse: true });
    res.on("close", () => {
      void transport.close();
      void server.close();
    });
    try {
      await server.connect(transport);
      await transport.handleRequest(req, res, body);
    } catch (e) {
      console.error("request failed:", (e as Error).message);
      if (!res.headersSent) json(500, { jsonrpc: "2.0", error: { code: -32603, message: "Internal error" }, id: null });
    }
  });
  http.listen(port, host, () => console.error(`fluid-mcp-server ${VERSION} listening on http://${host}:${port}/mcp`));
  for (const sig of ["SIGINT", "SIGTERM"] as const) process.on(sig, () => http.close(() => process.exit(0)));
} else {
  // stdout carries the protocol, so logs go to stderr
  const server = createServer();
  await server.connect(new StdioServerTransport());
  console.error(`fluid-mcp-server ${VERSION} ready (stdio)`);
}
