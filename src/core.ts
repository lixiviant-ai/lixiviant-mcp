import { createHash } from "node:crypto";
import type { CallToolResult } from "@modelcontextprotocol/sdk/types.js";
import { z } from "zod";

export const VERSION = "0.3.1";
export const MAX_REQUEST_TIMEOUT_MS = 2_400_000;
export const uuid = z.string().regex(/^[\da-f]{8}-(?:[\da-f]{4}-){3}[\da-f]{12}$/i);
export const label = z.string().regex(/^[A-Za-z0-9_.+-]{1,160}$/);
export const size = z.number().int().nonnegative();
export const artifact = z.object({ bytes: size, sha256: z.string().regex(/^[0-9a-f]{64}$/) });
export const sha = (value: string | Uint8Array) => createHash("sha256").update(value).digest("hex");
export const readOnly = { readOnlyHint: true, openWorldHint: true };
export const write = { readOnlyHint: false, destructiveHint: false, idempotentHint: false, openWorldHint: true };
export const irreversible = { ...write, destructiveHint: true, idempotentHint: true };

// Only explicitly authored messages can cross the MCP boundary.
export class Problem extends Error {
  constructor(message: string, readonly status = 0, readonly code = "", readonly retry = 0) { super(message); }
}
export function check(condition: unknown, message: string): asserts condition {
  if (!condition) throw new Problem(message);
}
export async function respond(run: () => Promise<Record<string, unknown>>): Promise<CallToolResult> {
  try {
    const data = await run();
    const text = JSON.stringify(data);
    return { content: [{ type: "text", text }], structuredContent: JSON.parse(text) };
  } catch (error) {
    const text = error instanceof Problem ? error.message : "Unexpected service response or local file error. Check status and permissions before retrying.";
    return { isError: true, content: [{ type: "text", text }] };
  }
}

export async function bytes(res: Response, limit: number) {
  if (!res.body || Number(res.headers.get("content-length")) > limit) {
    await res.body?.cancel();
    throw new Problem("Missing response or size limit exceeded.");
  }
  const reader = res.body.getReader();
  const parts: Uint8Array[] = [];
  let n = 0;
  try {
    for (;;) {
      const { done, value } = await reader.read();
      if (done) return Buffer.concat(parts, n);
      if ((n += value.length) > limit) {
        await reader.cancel();
        throw new Problem("Response exceeds size limit.");
      }
      parts.push(value);
    }
  } finally { reader.releaseLock(); }
}

export function delay(headers: Headers) {
  const raw = headers.get("retry-after")?.trim();
  if (!raw) return 0;
  const ms = /^\d+$/.test(raw) ? Number(raw) * 1000 : Date.parse(raw) - Date.now();
  return Number.isFinite(ms) && ms > 0 ? Math.ceil(ms / 1000) : 0;
}

export interface StreamUpload {
  readonly kind: "stream";
  readonly length: number;
  readonly stream: ReadableStream<Uint8Array>;
  readonly timeoutMs?: number;
}
function isStreamUpload(body: unknown): body is StreamUpload {
  return typeof body === "object" && body !== null && (body as { kind?: unknown }).kind === "stream";
}

export class Api {
  constructor(private readonly request: typeof fetch, private readonly key?: string) {}
  async send(path: string, method = "GET", body?: unknown, idempotency?: string, signal?: AbortSignal, timeoutMs?: number) {
    const headers = new Headers({ Accept: "application/json", "User-Agent": "lixiviant-mcp/" + VERSION });
    const streamBody = isStreamUpload(body);
    const binary = body instanceof Uint8Array || streamBody;
    if (path !== "/health/ready") {
      check(this.key && path.startsWith("/v1/"), "Account mode required.");
      headers.set("Authorization", "Bearer " + this.key);
    }
    if (binary) {
      headers.set("Content-Type", "application/octet-stream");
      headers.set("Content-Encoding", "identity");
      if (streamBody) headers.set("Content-Length", String(body.length));
    } else if (body !== undefined) headers.set("Content-Type", "application/json");
    if (path.endsWith("/content") && method === "GET") {
      headers.set("Accept", "*/*");
      headers.set("Accept-Encoding", "identity");
    }
    if (idempotency) headers.set("Idempotency-Key", idempotency);
    const defaultTimeout = binary || path.endsWith("/content") ? 120_000 : 20_000;
    const ms = Math.min(MAX_REQUEST_TIMEOUT_MS, Math.max(5_000, timeoutMs ?? (streamBody ? body.timeoutMs : undefined) ?? defaultTimeout));
    const timeout = AbortSignal.timeout(ms);
    const init: RequestInit & { duplex?: "half" } = {
      method, headers, redirect: "error", credentials: "omit",
      signal: signal ? AbortSignal.any([signal, timeout]) : timeout,
      body: streamBody ? body.stream : body instanceof Uint8Array ? Buffer.from(body) : body === undefined ? undefined : JSON.stringify(body),
    };
    if (streamBody) init.duplex = "half";
    const res = await this.request("https://api.lixiviant.ai" + path, init)
      .catch(() => { throw new Problem("Connection interrupted. Check status before retrying with the same arguments."); });
    if (res.ok) return res;
    let code = "";
    try {
      const data = JSON.parse((await bytes(res, 65536)).toString());
      code = data?.error?.code ?? data?.code ?? "";
    } catch { /* never forward response text */ }
    const retry = delay(res.headers);
    const messages: Record<number,string> = {
      400: "Check the workflow, input roles and options.",
      401: "Check the API key configured in the host.",
      402: "Check available credits and payment review.",
      403: "Check key permissions and account access.",
      404: "Resource unavailable. Check its identifier and retention period.",
      409: "Check the current quote or job before retrying.",
      410: "Resource expired. Request a new quote or check retention.",
      413: "Input exceeds the service size limit.",
      415: "Unsupported content encoding. Upload files as raw bytes (including .gz files for gzip-enabled roles).",
      422: "Check the supplied data against the workflow schema.",
      429: "Rate limit reached.",
    };
    throw new Problem("HTTP " + res.status + ". " + (messages[res.status] ?? "Check service status before retrying.") +
      (retry ? " Retry after " + retry + " seconds." : ""), res.status, code, retry);
  }
  async json(path: string, method = "GET", body?: unknown, key?: string, signal?: AbortSignal) {
    const res = await this.send(path, method, body, key, signal);
    const data: unknown = JSON.parse((await bytes(res, 2 * 1024 * 1024)).toString("utf8"));
    return { data, retry: delay(res.headers) };
  }
}
