import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { link, mkdir, mkdtemp, readFile, readdir, realpath, rm, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";
import { ElicitRequestSchema } from "@modelcontextprotocol/sdk/types.js";
import { createPublicServer } from "../src/public.js";
import { Api, delay, MAX_REQUEST_TIMEOUT_MS, sha } from "../src/core.js";
import { MAX_DOWNLOAD_BYTES, MAX_UPLOAD_BYTES, MAX_UPLOAD_TIMEOUT_MS, upload } from "../src/files.js";
import { score } from "../src/menu.js";
import { exploreRow, fixtureRow, handoffRow, reviewRow as row } from "./rows.js";

const workflow = row.id;
const job_id = randomUUID(), quote_id = randomUUID(), upload_id = randomUUID(), request_id = randomUUID();
const imported_id = randomUUID(), artifact_id = randomUUID(), upstream_job_id = randomUUID();
const key = randomUUID(), content = Buffer.from("example");
const artifact = { bytes: content.length, sha256: sha(content) };
const pay = { quote_id, expected_credits: 1, confirm_spend: true };
const quoteArgs = { workflow, inputs: { request: upload_id } };
const fileArgs = { workflow, role: "request", file_path: "sample.txt" };
const cancel = { job_id, confirm_cancel: true };

async function setup(t: test.TestContext, mode = "interactive", creditLimit = 25) {
  // Match stdio startup. Windows runners may return an 8.3 alias for TEMP.
  const root = await realpath(await mkdtemp(join(tmpdir(), "mcp-")));
  const inbox = join(root, "inbox");
  await mkdir(inbox);
  await writeFile(join(inbox, "sample.txt"), content);
  const jobs = Array.from({ length: 4 }, (_, i) => ({
    id: i ? randomUUID() : job_id, workflow: i === 3 ? "hidden.value" : workflow, workflow_version: "1", status: "running",
    created_at: new Date().toISOString(), charge: { credits: 1, state: "held" }, output: "private-marker", quote: quote_id,
  }));
  const input = { version: upload_id, artifact: { ...artifact } };
  const q = {
    id: quote_id, status: "issued", job: null as string | null, expires_at_unix: Math.floor(Date.now() / 1000) + 500,
    terms: {
      workflow, workflow_version: "1", denomination: "lixiviant_credit", amount: 1,
      resources: { deadline_ms: 500, output_bytes: 9000 },
      inputs: { module: { input_names: ["request"], options: {} as Record<string, unknown> }, inputs: [input] },
    },
  };
  const state = {
    submitted: 0, cancelled: 0, asked: 0, choice: "decline", status: "quoted", uploadCount: 0,
    rejectedStatus: 0, badSeal: false, lostResponse: false, badContract: false, unauthorized: false,
    badContent: false, badImportSha: false, balanceDenied: false, refusalReason: "invalid_columns",
    names: ["sample.txt"], headers: [] as string[], requests: [] as string[], lastQuoteBody: null as Record<string, unknown> | null,
  };
  const fake: typeof fetch = async (url, init) => {
    const u = new URL(String(url)), h = new Headers(init?.headers);
    assert.equal(init?.redirect, "error");
    assert.equal(init?.credentials, "omit");
    assert.ok(init?.signal);
    if (u.origin === "https://lixiviant.ai") {
      assert.equal(h.has("authorization"), false);
      return Response.json({
        schema_version: "1.0", workflow_count: 4,
        workflows: [row, exploreRow, handoffRow, fixtureRow("hidden.value", "internal_module")],
      });
    }
    assert.equal(u.origin, "https://api.lixiviant.ai");
    if (u.pathname === "/health/ready") {
      assert.ok(!h.has("authorization"));
      return Response.json({ status: "ready", commercial_admission: true });
    }
    assert.equal(h.get("authorization"), "Bearer " + key);
    const path = init?.method + " " + u.pathname;
    state.requests.push(path);
    if (state.unauthorized) return Response.json({ message: "private-marker" }, { status: 401 });
    switch (path) {
      case "GET /v1/me": return Response.json({ scopes: ["read", "submit"], tenant: "private-marker" });
      case "GET /v1/balance": return state.balanceDenied ? Response.json({}, { status: 403 }) :
        Response.json({ available: 40, held: 1, consumed: 2, can_submit_jobs: true, payment_review: false, denomination: "lixiviant_credit" });
      case "GET /v1/workflows/" + workflow: return Response.json({
        workflow: { id: workflow, version: state.badContract ? "999" : "1" }, credits: 1,
        inputs: [{ name: "request", max_bytes: 1048576, media_type: "application/xml" }],
        max_total_input_bytes: 1048576, max_options_bytes: 2,
        request_schema: { type: "string", examples: ["large-example"] }, implementation: "private-marker",
      });
      case "GET /v1/workflows/" + exploreRow.id: return Response.json({
        workflow: { id: exploreRow.id, version: exploreRow.version }, credits: exploreRow.credits,
        inputs: exploreRow.inputs.map(i => ({ name: i.role, max_bytes: i.max_bytes, media_type: i.media_type })),
        input_role_sets: [["matrix", "features", "barcodes", "metadata"], ["h5ad"]],
        max_total_input_bytes: 134217728, max_options_bytes: 8192,
        request_schema: { type: "object", properties: { alpha: { type: "string" } }, examples: [{ alpha: "1/20" }] },
        implementation: "private-marker",
      });
      case "GET /v1/workflows/" + handoffRow.id: return Response.json({
        workflow: { id: handoffRow.id, version: handoffRow.version }, credits: handoffRow.credits,
        inputs: handoffRow.inputs.map(i => ({ name: i.role, max_bytes: i.max_bytes, media_type: i.media_type })),
        input_role_sets: [["request"], ["sequence_handoff"]],
        published_input_only_roles: ["sequence_handoff"],
        max_total_input_bytes: 1048576, max_options_bytes: 2,
        request_schema: { type: "object" }, implementation: "private-marker",
      });
      case "POST /v1/uploads/profiled": {
        const body = JSON.parse(String(init?.body));
        if (body.source || body.installed) {
          const digest = state.badImportSha ? sha("wrong") : (body.source?.sha256 ?? artifact.sha256);
          return Response.json({
            id: imported_id,
            sealed_input: { version: imported_id, artifact: { bytes: artifact.bytes, sha256: digest } },
          }, { status: 201 });
        }
        return Response.json({ error: { code: "input_profile_unavailable" } }, { status: 400 });
      }
      case "POST /v1/uploads": state.uploadCount++; return Response.json({ id: upload_id, max_bytes: 100 });
      case "PUT /v1/uploads/" + upload_id + "/content":
        assert.equal(h.get("content-encoding"), "identity");
        assert.deepEqual(init?.body, content);
        return new Response(null, { status: 204 });
      case "POST /v1/uploads/" + upload_id + "/complete":
        assert.deepEqual(JSON.parse(String(init?.body)), artifact);
        return Response.json({ version: upload_id, artifact: state.badSeal ? { ...artifact, bytes: 999 } : artifact });
      case "POST /v1/quotes": {
        const parsed = JSON.parse(String(init?.body));
        state.lastQuoteBody = parsed;
        state.headers.push(h.get("idempotency-key")!);
        q.terms.workflow = parsed.workflow;
        q.terms.workflow_version = parsed.workflow === exploreRow.id ? exploreRow.version : "1";
        q.terms.amount = parsed.workflow === exploreRow.id ? exploreRow.credits : parsed.workflow === handoffRow.id ? handoffRow.credits : 1;
        const roleNames = Object.keys(parsed.inputs);
        q.terms.inputs.module.input_names = roleNames;
        q.terms.inputs.module.options = parsed.options ?? {};
        q.terms.inputs.inputs = roleNames.map(r => ({ version: parsed.inputs[r], artifact: { ...input.artifact } }));
        return Response.json({
          id: request_id, status: state.status, quote: { id: quote_id },
          refusal: { code: "input_outside_supported_domain", reason: state.refusalReason, message: "private-marker" },
        }, { headers: { "Retry-After": "300" } });
      }
      case "GET /v1/quote-requests/" + request_id: return Response.json({ id: request_id, status: "quoted", quote: { id: quote_id } });
      case "GET /v1/quotes/" + quote_id: return Response.json(q);
      case "POST /v1/jobs":
        assert.deepEqual(JSON.parse(String(init?.body)), { quote: quote_id });
        assert.ok(h.get("idempotency-key"));
        if (state.rejectedStatus) return Response.json({
          code: state.rejectedStatus === 402 ? "insufficient_balance" : "account_restricted", message: "private-marker",
        }, { status: state.rejectedStatus });
        state.submitted++; q.status = "accepted"; q.job = job_id;
        if (state.lostResponse) throw new Error("private-marker");
        return Response.json(jobs[0]);
      case "GET /v1/jobs": {
        const after = u.searchParams.get("after");
        return Response.json({ jobs: jobs.slice(after ? jobs.findIndex(j => j.id === after) + 1 : 0), next_cursor: null });
      }
      case "GET /v1/jobs/" + job_id: return Response.json(jobs[0]);
      case "POST /v1/jobs/" + job_id + "/cancel":
        state.cancelled++; jobs[0]!.status = "cancellation_requested"; return Response.json({});
      case "GET /v1/jobs/" + job_id + "/results":
        return Response.json({ artifacts: state.names.map(name => ({ object: artifact_id, name, artifact })) });
      case "GET /v1/jobs/" + job_id + "/artifacts/sample.txt/content":
        return new Response(state.badContent ? "invalid" : content);
      default: throw new Error("Unexpected request: " + path);
    }
  };
  const server = createPublicServer(fake, Date.now, { key, workspace: mode === "account" ? undefined : root, creditLimit });
  const client = new Client({ name: "test", version: "1" }, { capabilities: mode === "interactive" ? { elicitation: { form: {} } } : {} });
  if (mode === "interactive") client.setRequestHandler(ElicitRequestSchema, async req => {
    state.asked++;
    const code = req.params.message.match(/type (\d{6}) here/)?.[1];
    if (state.choice === "decline") return { action: "decline" };
    if (state.choice === "change") q.terms.amount++;
    return { action: "accept", content: { approval: state.choice === "wrong" ? "wrong" : code! } };
  });
  const [s, c] = InMemoryTransport.createLinkedPair();
  await Promise.all([server.connect(s), client.connect(c)]);
  t.after(async () => { await client.close(); await server.close(); await rm(root, { recursive: true, force: true }); });
  async function call(name: string, args: Record<string, unknown> = {}, fail = false) {
    const res = await client.callTool({ name, arguments: args });
    assert.doesNotMatch(JSON.stringify(res), /private-marker|hidden\.value/);
    assert.ok(!JSON.stringify(res).includes(key));
    assert.equal(Boolean(res.isError), fail, name + " " + JSON.stringify(res.content).slice(0, 220));
    if (fail) return { error: (res.content as { text: string }[])[0]!.text };
    const body = JSON.parse((res.content as { text: string }[])[0]!.text);
    assert.deepEqual(res.structuredContent, body);
    return body;
  }
  const prepare = async () => { await call("upload_input_file", fileArgs); return call("request_quote", quoteArgs); };
  return { call, client, prepare, root, inbox, state, jobs, q, input };
}

test("common language, file formats and tool names match workflows across all modules", () => {
  const explore = { ...exploreRow, domain: exploreRow.module, actions_supported: true };
  const qsp = { ...row, domain: row.module, actions_supported: true };
  for (const [item, query] of [
    [explore, "Scanpy"],
    [explore, "H5AD"],
    [explore, "Matrix Market"],
    [explore, "single cell"],
    [qsp, "COPASI"],
    [qsp, "XML"],
  ] as const) {
    assert.ok(score(item, query) > 0, "Expected match for " + query);
  }
  assert.equal(score(qsp, "totally unrelated request"), 0);
});

test("all public workflows support actions, live schema details, examples toggle and visibility boundaries", async t => {
  const { call, state, client } = await setup(t);
  assert.equal((await client.listTools()).tools.length, 14);
  for (const query of [row.title, workflow, "structure audit", "conservation laws", "Quantitative Systems Biology", "COPASI"]) {
    const list = await call("list_workflows", { query });
    assert.equal(list.total_matching, 1);
    assert.equal(list.workflows[0].id, workflow);
    assert.equal(list.workflows[0].actions_supported, true);
  }
  assert.equal((await call("list_workflows", { actions_only: true })).total_matching, 3);
  const schemaDefault = await call("get_workflow_schema", { workflow: exploreRow.id });
  assert.equal(schemaDefault.accepts_options, true);
  assert.deepEqual(schemaDefault.input_role_sets, [["matrix", "features", "barcodes", "metadata"], ["h5ad"]]);
  assert.equal(schemaDefault.request_schema.examples, undefined);
  const schemaWithEx = await call("get_workflow_schema", { workflow: exploreRow.id, include_examples: true });
  assert.deepEqual(schemaWithEx.request_schema.examples, [{ alpha: "1/20" }]);
  state.badContract = true;
  await call("get_workflow_schema", { workflow }, true);
  await call("upload_input_file", fileArgs, true);
  await call("get_workflow_schema", { workflow: "hidden.value" }, true);
  const status = await call("get_service_status");
  assert.equal(status.form_approval, true);
  assert.equal(status.pricing_url, "https://lixiviant.ai/pricing/");
  assert.equal(status.setup_url, "https://lixiviant.ai/docs/mcp/#access");
  assert.equal(state.uploadCount, 0);
});

test("options, input_role_sets, published_input_only_roles and import_input_source work across workflows", async t => {
  const { call, state } = await setup(t);
  // 1. Workflow with max_options_bytes > 2 + alternative input_role_sets (expression.complete.explore)
  await call("upload_input_file", { workflow: exploreRow.id, role: "h5ad", file_path: "sample.txt" });
  // Incomplete alternative role set fails locally before hitting /v1/quotes
  await call("upload_input_file", { workflow: exploreRow.id, role: "matrix", file_path: "sample.txt" });
  const badSet = await call("request_quote", { workflow: exploreRow.id, inputs: { matrix: upload_id } }, true);
  assert.match(badSet.error, /input_role_sets/);
  // Re-upload h5ad (mock shares one upload_id across POST /v1/uploads calls), then verify valid alternative role set + custom options
  await call("upload_input_file", { workflow: exploreRow.id, role: "h5ad", file_path: "sample.txt" });
  const exploreQuote = await call("request_quote", {
    workflow: exploreRow.id,
    inputs: { h5ad: upload_id },
    options: { alpha: "1/20", mode: "certified" },
  });
  assert.equal(exploreQuote.credits, 25);
  assert.deepEqual(state.lastQuoteBody?.options, { alpha: "1/20", mode: "certified" });

  // 2. Workflow with max_options_bytes <= 2 rejects non-empty options
  await call("upload_input_file", fileArgs);
  const badOpts = await call("request_quote", { ...quoteArgs, options: { extra: 1 } }, true);
  assert.match(badOpts.error, /does not accept quote options/);

  // 3. published_input_only_roles blocks raw file upload and points to import_input_source
  const pubOnlyErr = await call("upload_input_file", {
    workflow: handoffRow.id, role: "sequence_handoff", file_path: "sample.txt",
  }, true);
  assert.match(pubOnlyErr.error, /import_input_source/);

  // 4. import_input_source rejects digest mismatch, then binds source & installed references cleanly
  state.badImportSha = true;
  await call("import_input_source", {
    workflow: handoffRow.id, role: "sequence_handoff",
    source: { job_id: upstream_job_id, artifact_id, sha256: artifact.sha256 },
  }, true);
  state.badImportSha = false;
  const bound = await call("import_input_source", {
    workflow: handoffRow.id, role: "sequence_handoff",
    source: { job_id: upstream_job_id, artifact_id, sha256: artifact.sha256 },
  });
  assert.equal(bound.upload_id, imported_id);
  const handoffQuote = await call("request_quote", {
    workflow: handoffRow.id, inputs: { sequence_handoff: imported_id },
  });
  assert.equal(handoffQuote.credits, 5);

  const installedBound = await call("import_input_source", {
    workflow: handoffRow.id, role: "request", installed: "human-grch38-p14-primary-v1",
  });
  assert.equal(installedBound.upload_id, imported_id);
});

test("streaming upload path streams verified files over the inline threshold with Content-Length and duplex", async t => {
  const root = await realpath(await mkdtemp(join(tmpdir(), "mcp-stream-")));
  const inbox = join(root, "inbox");
  await mkdir(inbox);
  const payload = Buffer.alloc(4096, 0x61);
  await writeFile(join(inbox, "big.bin"), payload);
  t.after(async () => { await rm(root, { recursive: true, force: true }); });
  let sawStream = false;
  const fake: typeof fetch = async (url, init) => {
    const u = new URL(String(url));
    const h = new Headers(init?.headers);
    if (u.pathname === "/v1/uploads/profiled") {
      return Response.json({ id: upload_id, max_bytes: 1610612736, upload_timeout_ms: 2_400_000 }, { status: 201 });
    }
    if (u.pathname === "/v1/uploads/" + upload_id + "/content") {
      assert.equal(h.get("content-encoding"), "identity");
      assert.equal(h.get("content-length"), String(payload.length));
      assert.equal((init as { duplex?: string }).duplex, "half");
      const reader = (init?.body as ReadableStream<Uint8Array>).getReader();
      const chunks: Uint8Array[] = [];
      for (;;) {
        const { done, value } = await reader.read();
        if (done) break;
        chunks.push(value);
      }
      assert.deepEqual(Buffer.concat(chunks), payload);
      sawStream = true;
      return new Response(null, { status: 200 });
    }
    if (u.pathname === "/v1/uploads/" + upload_id + "/complete") {
      return Response.json({ version: upload_id, artifact: { bytes: payload.length, sha256: sha(payload) } });
    }
    throw new Error("Unexpected path: " + u.pathname);
  };
  const api = new Api(fake, key);
  const receipt = await upload(
    api, root, { ...row, domain: row.module, actions_supported: true }, "request", "big.bin",
    new AbortController().signal, 1024,
  );
  assert.equal(sawStream, true);
  assert.equal(receipt.bytes, payload.length);
  assert.equal(receipt.sha256, sha(payload));
  assert.equal(MAX_UPLOAD_BYTES, 2048 * 1024 * 1024);
  assert.equal(MAX_DOWNLOAD_BYTES, 512 * 1024 * 1024);
  assert.equal(MAX_UPLOAD_TIMEOUT_MS, 2_400_000);
  assert.equal(MAX_REQUEST_TIMEOUT_MS, 2_400_000);
});

test("account mode omits writes, filters account data, reports missing scope and suppresses remote errors", async t => {
  const { client, call, state } = await setup(t, "account");
  const tools = (await client.listTools()).tools;
  assert.equal(tools.length, 8);
  assert.ok(tools.every(t => t.annotations?.readOnlyHint));
  await call("accept_quote", pay, true);
  assert.equal((await call("get_account_balance")).available, 40);
  state.balanceDenied = true;
  const hidden = await call("get_account_balance");
  assert.equal(hidden.balance_visible, false);
  assert.match(hidden.next, /billing:read/);
  state.unauthorized = true;
  await call("get_account_balance", {}, true);
});

test("partial pages continue after the last displayed job without skipping or revealing unpublished metadata", async t => {
  const { call, jobs } = await setup(t);
  const first = await call("list_jobs", { limit: 2 });
  const second = await call("list_jobs", { limit: 2, after: first.next_after });
  assert.deepEqual(first.jobs.concat(second.jobs).map((j: { id: string }) => j.id), jobs.map(j => j.id));
  assert.equal(second.next_after, null);
  assert.equal(second.jobs[1].actions_supported, false);
});

test("blocked input names, links, bad seals and unrelated uploads cannot reach a quote", async t => {
  const { call, state, inbox } = await setup(t);
  for (const file_path of ["../sample.txt", "..\\sample.txt", "aux.txt", "a:b", "/etc/passwd", ".env", "NUL", "a."]) {
    await call("upload_input_file", { ...fileArgs, file_path }, true);
  }
  if (process.platform !== "win32") {
    await symlink(join(inbox, "sample.txt"), join(inbox, "linked"));
    await call("upload_input_file", { ...fileArgs, file_path: "linked" }, true);
  }
  await link(join(inbox, "sample.txt"), join(inbox, "other"));
  await call("upload_input_file", fileArgs, true);
  assert.equal(state.uploadCount, 0);
  await rm(join(inbox, "other"));
  state.badSeal = true;
  await call("upload_input_file", fileArgs, true);
  await call("request_quote", quoteArgs, true);
  assert.equal(state.requests.includes("POST /v1/quotes"), false);
});

test("free quote polling, stable retries, structured refusal reasons and mismatched input receipt", async t => {
  const { call, state, input, prepare } = await setup(t);
  state.status = "queued";
  assert.equal((await prepare()).retry_after_seconds, 300);
  assert.equal((await call("get_quote", { request_id })).quote_id, quote_id);
  state.status = "refused";
  const refusal = await call("request_quote", quoteArgs);
  assert.equal(refusal.charged, false);
  assert.equal(refusal.reason, "invalid_columns");
  assert.match(refusal.next, /identifier column/);
  state.refusalReason = "custom_domain_limit_v1";
  const refusal2 = await call("request_quote", quoteArgs);
  assert.equal(refusal2.reason, "custom_domain_limit_v1");
  assert.ok(state.headers[0] && state.headers[0] === state.headers[1]);
  state.status = "quoted"; input.artifact.sha256 = sha("tampered");
  await call("request_quote", quoteArgs, true);
  assert.equal(state.submitted, 0);
  assert.equal(delay(new Headers({ "retry-after": "2" })), 2);
  assert.ok(delay(new Headers({ "retry-after": new Date(Date.now() + 60000).toUTCString() })) >= 58);
});

test("no approval on missing flag, price mismatch, unsupported client, zero cap or expired quote", async t => {
  for (const [mode, cap] of [["headless", 1], ["interactive", 0], ["interactive", 1]] as const) {
    const { prepare, call, state, q } = await setup(t, mode, cap);
    await prepare();
    await call("accept_quote", { quote_id, expected_credits: 1 }, true);
    await call("accept_quote", { ...pay, expected_credits: 0 }, true);
    if (mode === "interactive" && cap) q.expires_at_unix = 1;
    const res = await call("accept_quote", pay, true);
    if (mode === "headless") assert.match(res.error, new RegExp(quote_id));
    assert.equal(state.submitted + state.asked, 0);
  }
});

test("decline, wrong form response and changed quote all block submission", async t => {
  const { prepare, call, state } = await setup(t);
  await prepare();
  for (const choice of ["decline", "wrong", "change"]) {
    state.choice = choice; await call("accept_quote", pay, true);
  }
  assert.equal(state.asked, 3);
  assert.equal(state.submitted, 0);
});

test("explicit approval, lost response recovery and duplicate acceptance never submit twice", async t => {
  for (const lost of [true, false]) {
    const { prepare, call, state } = await setup(t);
    await prepare(); state.choice = "approve"; state.lostResponse = lost;
    assert.equal((await call("accept_quote", pay)).job_id, job_id);
    assert.equal((await call("accept_quote", pay)).already_accepted, true);
    assert.equal(state.submitted, 1); assert.equal(state.asked, 1);
  }
});

test("explicit payment and access refusals remain distinct from a lost response", async t => {
  const { prepare, call, state } = await setup(t);
  await prepare();
  state.choice = "approve";
  for (const status of [402, 403, 429]) {
    state.rejectedStatus = status;
    const { error } = await call("accept_quote", pay, true);
    assert.match(error, status === 402 ? /Insufficient available credits.*declined.*get_quote/ : new RegExp("HTTP " + status));
    assert.doesNotMatch(error, /unconfirmed/);
    assert.equal((await call("get_quote", { quote_id })).status, "issued");
  }
  assert.equal(state.submitted, 0);
  assert.equal(state.asked, 3);
});

test("cancel requires approval and distinguishes pending hold from release", async t => {
  const { call, state } = await setup(t);
  await call("cancel_job", cancel, true);
  assert.equal(state.cancelled, 0);
  state.choice = "approve";
  const after = await call("cancel_job", cancel);
  assert.equal(after.status, "cancellation_requested");
  assert.equal(after.credit_hold_released, false);
  await call("cancel_job", cancel);
  assert.equal(state.cancelled, 1);
});

test("download rejects collisions and traversal, supports 194+ artifacts with artifact_id, cleans corrupt batch, never overwrites", async t => {
  const { call, state, root, jobs } = await setup(t);
  await call("list_results", { job_id }, true);
  jobs[0]!.status = "succeeded";
  // Verify large multi-artifact manifest (like expression.complete.bulk with 194 artifacts) + artifact_id surfacing
  state.names = Array.from({ length: 194 }, (_, i) => "artifact_" + i + ".tsv");
  const many = await call("list_results", { job_id });
  assert.equal(many.files.length, 194);
  assert.equal(many.files[0].artifact_id, artifact_id);

  for (const names of [["../file"], ["sample.txt", "SAMPLE.txt"], ["nul.txt"]]) {
    state.names = names; await call("download_results", { job_id }, true);
  }
  state.names = ["sample.txt"]; state.badContent = true;
  await call("download_results", { job_id }, true);
  assert.deepEqual(await readdir(root), ["inbox"]);
  state.badContent = false;
  const a = await call("download_results", { job_id }), b = await call("download_results", { job_id });
  assert.notEqual(a.directory, b.directory);
  assert.deepEqual(await readFile(join(root, a.directory, "sample.txt")), content);
});
