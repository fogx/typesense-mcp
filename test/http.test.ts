import net from "node:net";

import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { afterEach, describe, expect, it } from "vitest";

import { startHttpServer } from "../src/http.js";

async function freePort() {
  return new Promise<number>((resolve) => {
    const probe = net.createServer();
    probe.listen(0, "127.0.0.1", () => {
      const { port } = probe.address() as net.AddressInfo;
      probe.close(() => resolve(port));
    });
  });
}

const headers = { "Content-Type": "application/json", Accept: "application/json, text/event-stream" };

let server: Awaited<ReturnType<typeof startHttpServer>> | undefined;
afterEach(async () => {
  await server?.close();
  server = undefined;
});

async function start(sessionIdleMs: number) {
  server = await startHttpServer({
    host: "127.0.0.1",
    port: await freePort(),
    createServer: () => new McpServer({ name: "test", version: "1" }),
    sessionIdleMs,
    sessionSweepMs: 20,
  });
  return server.url;
}

async function open(url: string) {
  const res = await fetch(url, {
    method: "POST",
    headers,
    body: JSON.stringify({
      jsonrpc: "2.0",
      id: 1,
      method: "initialize",
      params: { protocolVersion: "2025-06-18", capabilities: {}, clientInfo: { name: "test", version: "1" } },
    }),
  });
  await res.text();
  return res.headers.get("mcp-session-id") as string;
}

async function ping(url: string, sessionId: string) {
  const res = await fetch(url, {
    method: "POST",
    headers: { ...headers, "Mcp-Session-Id": sessionId },
    body: JSON.stringify({ jsonrpc: "2.0", id: 2, method: "ping" }),
  });
  await res.text();
  return res.status;
}

async function count(url: string) {
  const res = await fetch(url.replace("/mcp", "/health"));
  return ((await res.json()) as { sessions: number }).sessions;
}

const wait = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));

describe("idle sessions", () => {
  it("closes a session no client has touched for the idle limit", async () => {
    const url = await start(100);
    const sessionId = await open(url);
    expect(await count(url)).toBe(1);
    await expect.poll(() => count(url), { timeout: 3000 }).toBe(0);
    expect(await ping(url, sessionId)).toBe(404);
  });

  it("keeps a session its client still uses", async () => {
    const url = await start(1000);
    const sessionId = await open(url);
    for (let i = 0; i < 6; i++) {
      await wait(250);
      expect(await ping(url, sessionId)).toBe(200);
    }
    expect(await count(url)).toBe(1);
  });
});
