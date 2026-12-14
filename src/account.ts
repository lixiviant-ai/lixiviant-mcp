import { setTimeout as pause } from "node:timers/promises";
import type { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { z } from "zod";
import { Api, Problem, check, irreversible, label, readOnly, respond, size, uuid, write } from "./core.js";
import { download, filename, importSource, results, upload } from "./files.js";
import { Menu, liveContract } from "./menu.js";
import type { Account } from "./public.js";
import { approve, Quotes } from "./quotes.js";

const job = z.object({
  id: uuid, status: label, workflow: label, workflow_version: label, created_at: z.string().datetime({ offset: true }),
  charge: z.object({ credits: size, state: label }).nullish(),
  artifact_retention: z.object({ state: label, retain_until: z.string().datetime({ offset: true }).nullish() }).nullish(),
});
const terminal = new Set(["succeeded", "failed", "cancelled", "canceled", "expired", "timed_out"]);
const jobId = { job_id: uuid };
const balance = z.object({
  available: z.number().int(), held: size, consumed: size,
  payment_review: z.boolean(), can_submit_jobs: z.boolean(), denomination: z.literal("lixiviant_credit"),
});

export function registerAccount(server: McpServer, api: Api, menu: Menu, account: Account) {
  const quotes = new Quotes(api, menu);
  const root = account.workspace;
  let busy = false;
  const exclusive = (run: () => Promise<Record<string, unknown>>) => respond(async () => {
    check(!busy, "Another action is running. Wait for it to finish.");
    busy = true;
    try { return await run(); } finally { busy = false; }
  });

  async function visible(j: z.infer<typeof job>) {
    const r = (await menu.load()).find(row => row.id === j.workflow);
    if (!r) return { id: j.id, status: j.status, created_at: j.created_at, actions_supported: false };
    return { ...j, actions_supported: r.actions_supported };
  }

  async function get(id: string, signal: AbortSignal, wait = 0) {
    const stop = Date.now() + wait * 1000;
    for (;;) {
      const res = await api.json("/v1/jobs/" + id, "GET", undefined, undefined, signal);
      const j = job.parse(res.data);
      check(j.id === id, "Job identifier mismatch.");
      const retry = Math.max(res.retry, 2);
      if (terminal.has(j.status) || Date.now() + retry * 1000 >= stop)
        return { ...await visible(j), retry_after_seconds: terminal.has(j.status) ? undefined : retry };
      await pause(retry * 1000, undefined, { signal });
    }
  }

  async function manifest(id: string, signal: AbortSignal) {
    const j = await get(id, signal);
    check(j.actions_supported && j.status === "succeeded", "Results require a succeeded job on a public workflow.");
    return results(api, id);
  }

  server.registerTool("get_account_balance", {
    description: "Read available, held and consumed credits, key scopes and submission eligibility. No identifiers or billing details.",
    annotations: readOnly, inputSchema: {},
  }, () => respond(async () => {
    const identity = z.object({ scopes: z.array(z.string()) }).parse((await api.json("/v1/me")).data);
    const scopes = identity.scopes.filter(s => ["read", "write", "submit", "billing:read"].includes(s));
    try { return { scopes, ...balance.parse((await api.json("/v1/balance")).data) }; }
    catch (e) {
      if (e instanceof Problem && e.status === 403 && (e.code === "insufficient_scope" || !e.code))
        return { scopes, balance_visible: false, next: "Console keys need billing:read (Read credit usage) for balances. Free quotes in actions mode require read, write and submit." };
      throw e;
    }
  }));

  server.registerTool("list_jobs", {
    description: "List compact account jobs. Pass next_after as after for the next page. Does not return input or output contents.",
    annotations: readOnly, inputSchema: { after: uuid.optional(), limit: size.min(1).max(50).optional() },
  }, ({ after, limit = 10 }) => respond(async () => {
    const list = z.object({ jobs: z.array(job).max(100), next_cursor: uuid.nullish() })
      .parse((await api.json("/v1/jobs" + (after ? "?after=" + after : ""))).data);
    const jobs = await Promise.all(list.jobs.slice(0, limit).map(visible));
    return { jobs, next_after: list.jobs.length > limit ? jobs.at(-1)?.id : list.next_cursor ?? null };
  }));

  server.registerTool("get_job", {
    description: "Read job status, actual charge state and result retention. Optionally wait up to 30 seconds for completion.",
    annotations: readOnly, inputSchema: { ...jobId, wait_seconds: size.max(30).optional() },
  }, ({ job_id, wait_seconds }, extra) => respond(() => get(job_id, extra.signal, wait_seconds)));

  server.registerTool("get_quote", {
    description: "Check a quote by quote_id or resume pending inspection by request_id. Supply exactly one. No spending.",
    annotations: readOnly, inputSchema: { quote_id: uuid.optional(), request_id: uuid.optional() },
  }, ({ quote_id, request_id }, extra) => respond(async () => {
    check(!!quote_id !== !!request_id, "Supply exactly one of quote_id or request_id.");
    return quote_id ? quotes.inspect(quote_id, extra.signal) : quotes.poll(request_id!, extra.signal);
  }));

  server.registerTool("list_results", {
    description: "Preview result filenames, artifact IDs, byte counts and SHA-256 hashes for a completed job without downloading.",
    annotations: readOnly, inputSchema: jobId,
  }, ({ job_id }, extra) => respond(async () => ({ job_id, files: await manifest(job_id, extra.signal) })));

  if (!root) return;

  server.registerTool("upload_input_file", {
    description: "Upload one file from the dedicated workspace inbox (up to the workflow role limit, max 512 MiB). Use its filename only; upload .gz files as raw bytes for gzip-enabled roles. Confirms byte length and SHA-256. No job submission.",
    annotations: write, inputSchema: { workflow: label, role: label, file_path: filename },
  }, ({ workflow, role, file_path }, extra) => exclusive(async () => {
    const row = await menu.find(workflow);
    const spec = await liveContract(api, row);
    check(!spec.published_input_only_roles?.includes(role),
      "Role '" + role + "' requires a published artifact from an upstream job. Use import_input_source instead of upload_input_file.");
    const receipt = await upload(api, root, row, role, file_path, extra.signal);
    quotes.uploads.set(receipt.upload_id, receipt);
    return receipt;
  }));

  server.registerTool("import_input_source", {
    description: "Bind a published artifact from a completed job on your account (source) or a module-installed reference selector (installed) to a workflow input role without uploading local bytes. Confirms byte length and SHA-256. No job submission.",
    annotations: write,
    inputSchema: {
      workflow: label,
      role: label,
      source: z.object({
        job_id: uuid,
        artifact_id: uuid,
        sha256: z.string().regex(/^[0-9a-f]{64}$/),
        selector: z.unknown().optional(),
      }).optional(),
      installed: label.optional(),
    },
  }, ({ workflow, role, source, installed }, extra) => exclusive(async () => {
    const row = await menu.find(workflow);
    await liveContract(api, row);
    const receipt = await importSource(api, row, role, { source, installed }, extra.signal);
    quotes.uploads.set(receipt.upload_id, receipt);
    return receipt;
  }));

  server.registerTool("request_quote", {
    description: "Free inspection. Map each role to an upload_id from this session (from upload_input_file or import_input_source). Pass options when get_workflow_schema indicates accepts_options=true. Returns a quote, refusal or pending request. Never starts a job.",
    annotations: { ...write, idempotentHint: true },
    inputSchema: { workflow: label, inputs: z.record(label, uuid), options: z.record(z.string(), z.unknown()).optional() },
  }, ({ workflow, inputs, options }, extra) => exclusive(() => quotes.request(workflow, inputs, options ?? {}, extra.signal)));

  server.registerTool("accept_quote", {
    description: "Start one paid job from this session. Show the quote and price first. Requires matching credits, a sufficient per-job LIXIVIANT_MCP_MAX_CREDITS limit and separate interactive approval.",
    annotations: irreversible, inputSchema: { quote_id: uuid, confirm_spend: z.literal(true), expected_credits: size },
  }, ({ quote_id, expected_credits }, extra) => exclusive(() => quotes.accept(
    quote_id, expected_credits, account.creditLimit ?? 0, extra.signal,
    (message, fallback) => approve(server, message, extra.signal, extra.requestId, fallback),
  )));

  server.registerTool("download_results", {
    description: "Download a completed job to a new workspace subdirectory (up to 256 MiB total). Verifies every byte count and SHA-256 before returning relative paths. Never overwrites existing files.",
    annotations: write, inputSchema: jobId,
  }, ({ job_id }, extra) => exclusive(async () => download(api, root, job_id, await manifest(job_id, extra.signal), extra.signal)));

  server.registerTool("cancel_job", {
    description: "Request cancellation of one active job after separate interactive approval. Reports observed status and charge state. Cancellation may still be pending.",
    annotations: irreversible, inputSchema: { ...jobId, confirm_cancel: z.literal(true) },
  }, ({ job_id }, extra) => exclusive(async () => {
    const before = await get(job_id, extra.signal);
    check(before.actions_supported && "workflow" in before, "Job action unavailable.");
    if (terminal.has(before.status) || before.status === "cancellation_requested") return before;
    await approve(
      server,
      "Cancel " + before.workflow + " job " + job_id + "? This may discard work.",
      extra.signal,
      extra.requestId,
      "Cancel job " + job_id + " from an elicitation-capable MCP client or via the Lixiviant API.",
    );
    try {
      const res = await api.send("/v1/jobs/" + job_id + "/cancel", "POST", undefined, undefined, extra.signal);
      await res.body?.cancel();
    } catch { throw new Problem("Cancellation unconfirmed. Check get_job before retrying."); }
    const after = await get(job_id, extra.signal);
    const state = "charge" in after ? after.charge?.state : undefined;
    return { ...after, credit_hold_released: state === "released" ? true : state === "held" ? false : null };
  }));
}
