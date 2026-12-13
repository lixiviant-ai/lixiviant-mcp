#!/usr/bin/env node
import { StdioServerTransport } from "@modelcontextprotocol/sdk/server/stdio.js";
import { createPublicServer } from "./public.js";

if (process.env.LIXIVIANT_API_KEY?.trim() || process.env.LIXIVIANT_API_ORIGIN?.trim()) {
  process.stderr.write("This server accepts keyless access only. Unset LIXIVIANT_API_KEY and LIXIVIANT_API_ORIGIN.\n");
  process.exitCode = 1;
} else {
  await createPublicServer().connect(new StdioServerTransport());
}
