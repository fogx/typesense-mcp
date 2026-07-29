#!/usr/bin/env node
process.env.NODE_NO_WARNINGS = "1";

import { StdioServerTransport } from "@modelcontextprotocol/sdk/server/stdio.js";

import { TypesenseClientManager } from "./client.js";
import { loadConfig } from "./config.js";
import { startHttpServer } from "./http.js";
import { logger } from "./logger.js";
import { SchemaCache } from "./schema-cache.js";
import { createServer } from "./server.js";

const DEFAULT_PORT = 7801;
const DEFAULT_HOST = "127.0.0.1";

function printUsage() {
  console.error("Usage: typesense-mcp <config-file> [options]");
  console.error("  config-file        Path to TOML configuration file");
  console.error("");
  console.error("Options:");
  console.error(`  --http             Serve over Streamable HTTP (default)`);
  console.error("  --stdio            Serve over stdio instead (one process per client)");
  console.error(`  --port <n>         HTTP port (default ${DEFAULT_PORT}, env TYPESENSE_MCP_PORT)`);
  console.error(`  --host <addr>      HTTP bind address (default ${DEFAULT_HOST}, env TYPESENSE_MCP_HOST)`);
  console.error("  --token <secret>   Require 'Authorization: Bearer <secret>' (env TYPESENSE_MCP_TOKEN)");
}

interface ParsedArgs {
  configPath: string;
  useStdio: boolean;
  host: string;
  port: number;
  token?: string;
}

function parseArgs(argv: string[]): ParsedArgs | undefined {
  const positional: string[] = [];
  let useStdio = false;
  let host = process.env.TYPESENSE_MCP_HOST ?? DEFAULT_HOST;
  let port = Number(process.env.TYPESENSE_MCP_PORT ?? DEFAULT_PORT);
  let token = process.env.TYPESENSE_MCP_TOKEN;

  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i];
    if (arg === "--stdio") useStdio = true;
    else if (arg === "--http") useStdio = false;
    else if (arg === "--port") port = Number(argv[++i]);
    else if (arg === "--host") host = argv[++i];
    else if (arg === "--token") token = argv[++i];
    else if (arg === "--help" || arg === "-h") return undefined;
    else if (arg.startsWith("-")) {
      console.error(`Unknown option: ${arg}`);
      return undefined;
    } else positional.push(arg);
  }

  const configPath = positional[0];
  if (!configPath) return undefined;
  if (!Number.isInteger(port) || port < 1 || port > 65535) {
    console.error(`Invalid port: ${port}`);
    return undefined;
  }
  return { configPath, useStdio, host, port, token };
}

let isShuttingDown = false;

async function main() {
  const args = parseArgs(process.argv.slice(2));
  if (!args) {
    printUsage();
    process.exit(1);
  }

  logger.info(`Loading config from ${args.configPath}`);
  const config = loadConfig(args.configPath);
  logger.info(
    `Loaded ${config.sources.length} source(s): ${config.sources.map((s) => s.id).join(", ")}`
  );

  // Shared across every session in HTTP mode: this is the expensive part, and the
  // whole reason one process can replace one-per-client.
  const clientManager = new TypesenseClientManager(config.sources);
  const schemaCache = new SchemaCache();
  logger.info("Warming up schema cache...");
  await schemaCache.warmup(config, clientManager);
  logger.info("Schema cache ready");

  let closeTransport: () => Promise<void>;

  if (args.useStdio) {
    const server = createServer(config, clientManager, schemaCache);
    const transport = new StdioServerTransport();
    await server.connect(transport);
    closeTransport = () => server.close();
    logger.info("typesense-mcp server ready on stdio");
    process.stdin.on("end", shutdown);
  } else {
    const http = await startHttpServer({
      host: args.host,
      port: args.port,
      token: args.token,
      createServer: () => createServer(config, clientManager, schemaCache),
    });
    closeTransport = http.close;
    logger.info(`typesense-mcp server ready on ${http.url}`);
  }

  function shutdown() {
    if (isShuttingDown) return;
    isShuttingDown = true;

    logger.info("Shutting down...");

    const hardTimeout = setTimeout(() => {
      logger.error("Shutdown timed out, forcing exit");
      process.exit(1);
    }, 5000);
    hardTimeout.unref();

    closeTransport()
      .then(() => {
        logger.info("Clean shutdown complete");
        process.exit(0);
      })
      .catch((err) => {
        const message = err instanceof Error ? err.message : String(err);
        logger.error(`Error during shutdown: ${message}`);
        process.exit(1);
      });
  }

  process.on("SIGTERM", shutdown);
  process.on("SIGINT", shutdown);
}

main().catch((err) => {
  logger.error("Fatal error during startup", {
    err: err instanceof Error ? err.message : String(err),
  });
  process.exit(1);
});
