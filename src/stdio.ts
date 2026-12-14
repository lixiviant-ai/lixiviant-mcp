#!/usr/bin/env node
import { StdioServerTransport } from "@modelcontextprotocol/sdk/server/stdio.js";
import { isAbsolute, parse, resolve } from "node:path";
import { lstat, realpath } from "node:fs/promises";
import { createPublicServer, VERSION, type Account } from "./public.js";

function fail(message: string): never {
  process.stderr.write(message + "\n");
  process.exit(1);
}

const args = process.argv.slice(2);
if (args.length === 1 && (args[0] === "--version" || args[0] === "--help")) {
  process.stdout.write(args[0] === "--version" ? VERSION + "\n" :
    "lixiviant-mcp [--account | --actions]\nDefault is public. Account modes need LIXIVIANT_API_KEY.\n" +
    "Actions need LIXIVIANT_MCP_WORKSPACE and an optional LIXIVIANT_MCP_MAX_CREDITS per job (default 0).\n");
  process.exit(0);
}

async function configuration(): Promise<Account | undefined> {
  const key = process.env.LIXIVIANT_API_KEY?.trim();
  if (args.length > 1 || (args.length && !["--account", "--actions"].includes(args[0]!))) fail("Use --help for valid modes.");
  if (!args.length && (key || process.env.LIXIVIANT_API_ORIGIN?.trim()))
    fail("Default mode provides keyless access only. Unset LIXIVIANT_API_KEY and LIXIVIANT_API_ORIGIN or configure account mode.");
  if (process.env.LIXIVIANT_API_ORIGIN?.trim()) fail("Unset LIXIVIANT_API_ORIGIN. This client uses the official API only.");
  if (!args.length) return;
  if (!key || !/^[A-Za-z0-9_./+~=-]{20,1024}$/.test(key) || /^(sk_|rk_|pk_|__Host-|Bearer)/i.test(key)) fail("Set LIXIVIANT_API_KEY through your host's secret settings.");
  if (args[0] === "--account") return { key };
  const path = process.env.LIXIVIANT_MCP_WORKSPACE;
  const credits = process.env.LIXIVIANT_MCP_MAX_CREDITS ?? "0";
  if (!/^(0|[1-9]\d{0,7})$/.test(credits)) fail("LIXIVIANT_MCP_MAX_CREDITS must be a nonnegative integer up to eight digits.");
  if (!path || !isAbsolute(path) || resolve(path) === parse(path).root || path.startsWith("\\\\"))
    fail("Set LIXIVIANT_MCP_WORKSPACE to a dedicated absolute local directory containing inbox.");
  try {
    const workspace = await realpath(path);
    if (workspace === parse(workspace).root || !(await lstat(path)).isDirectory() ||
      !(await lstat(resolve(workspace, "inbox"))).isDirectory()) throw new Error();
    return { key, workspace, creditLimit: Number(credits) };
  } catch { fail("Create a dedicated local workspace with a real inbox subdirectory. Links are unsupported."); }
}

await createPublicServer(fetch, Date.now, await configuration()).connect(new StdioServerTransport());
