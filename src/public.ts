import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { z } from "zod";

export const VERSION = "0.1.0";
const INDEX = "https://lixiviant.ai/workflows.json";
const MAX_BYTES = 2 * 1024 * 1024;
const TTL_MS = 60_000;
const label = z.string().regex(/^[A-Za-z0-9_.+-]{1,160}$/);

// Only the Website's canonical rows are eligible. Ignore nested references,
// former identifiers, remote prose and fields added by future site versions.
const indexSchema = z.object({
  schema_version: z.literal("1.0"),
  workflow_count: z.number().int().nonnegative(),
  workflows: z.array(z.object({
    id: label, version: label, module: label, credits: z.number().int().nonnegative(),
  })).max(5000),
});

// Additional publication check for this module. Expanding the reviewed
// set requires a release. Removing a Website entry removes it on refresh.
const reviewed = new Set<string>(["construct.audit_supplied_design", "construct.select_budgeted_panel"]);

async function readIndex(request: typeof fetch) {
  const response = await request(INDEX, {
    method: "GET", redirect: "error", credentials: "omit", signal: AbortSignal.timeout(15_000),
    headers: { Accept: "application/json", "User-Agent": "lixiviant-mcp/" + VERSION },
  });
  if (response.status !== 200 || !response.body ||
      response.headers.get("content-type")?.split(";")[0]?.trim().toLowerCase() !== "application/json") {
    await response.body?.cancel();
    throw new Error("Index unavailable");
  }
  const reader = response.body.getReader();
  const chunks: Uint8Array[] = [];
  let length = 0;
  try {
    while (true) {
      const { value, done } = await reader.read();
      if (done) break;
      length += value.byteLength;
      if (length > MAX_BYTES) {
        await reader.cancel();
        throw new Error("Response exceeds index size limit");
      }
      chunks.push(value);
    }
  } finally {
    reader.releaseLock();
  }
  const data = indexSchema.parse(JSON.parse(Buffer.concat(chunks, length).toString("utf8")));
  if (data.workflow_count !== data.workflows.length ||
      new Set(data.workflows.map(x => x.id)).size !== data.workflow_count) {
    throw new Error("Inconsistent index");
  }
  return data.workflows.filter(row => {
    const sensitive = row.id.toLowerCase().startsWith("construct.") || row.module.toLowerCase() === "construct";
    return !sensitive || (row.module === "construct" && reviewed.has(row.id));
  }).map(({ id, version, module, credits }) => ({ id, version, domain: module, credits }));
}

type Rows = Awaited<ReturnType<typeof readIndex>>;

export function createPublicServer(request: typeof fetch = fetch, now: () => number = Date.now) {
  const server = new McpServer({ name: "lixiviant", version: VERSION });
  let pending: Promise<Rows> | undefined;
  let cached: Rows | undefined;
  let expires = 0;
  async function load() {
    if (pending) return pending;
    if (now() < expires) return cached;
    cached = undefined;
    pending = readIndex(request);
    try {
      cached = await pending;
      return cached;
    } finally {
      // Coalesce bursts and cool down after failures. Never serve stale rows.
      pending = undefined;
      expires = now() + TTL_MS;
    }
  }

  server.registerTool("list_workflows", {
    description: "Browse the Website's public menu by module, identifier or credit ceiling. Prices are indicative. No account access.",
    annotations: { readOnlyHint: true },
    inputSchema: {
      domain: z.string().max(100).optional().describe("Exact Website module slug."),
      query: z.string().max(160).optional().describe("Part of an ID or module name."),
      max_credits: z.number().int().min(0).optional(),
      page: z.number().int().min(1).optional(),
      page_size: z.number().int().min(1).max(25).optional(),
    },
  }, async ({ domain, query, max_credits, page = 1, page_size = 20 }) => {
    const rows = await load().catch(() => undefined);
    if (!rows) {
      return { isError: true, content: [{ type: "text", text: "Website index unavailable. Wait one minute before trying again." }] };
    }
    const slug = domain?.trim().toLowerCase();
    const keyword = query?.trim().toLowerCase();
    const filtered = rows.filter(row =>
      (!slug || row.domain.toLowerCase() === slug) &&
      (!keyword || row.id.toLowerCase().includes(keyword) || row.domain.toLowerCase().includes(keyword)) &&
      (max_credits === undefined || row.credits <= max_credits));
    const start = (page - 1) * page_size;
    const result = {
      total_matching: filtered.length, page, page_size, total_pages: Math.ceil(filtered.length / page_size),
      available_domains: Array.from(new Set(rows.map(row => row.domain))).sort(),
      workflows: filtered.slice(start, start + page_size),
    };
    return { content: [{ type: "text", text: JSON.stringify(result) }] };
  });
  return server;
}
