import assert from "node:assert/strict";
import test from "node:test";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";
import { createPublicServer } from "../src/public.js";
import { fixtureRow as row } from "./rows.js";

function index(...workflows: ReturnType<typeof row>[]) {
  return { schema_version: "1.0", workflow_count: workflows.length, workflows };
}

async function fixture(t: test.TestContext, get: () => unknown) {
  let now = 0;
  let requests = 0;
  const server = createPublicServer(async url => {
    requests++;
    assert.equal(url, "https://lixiviant.ai/workflows.json");
    return Response.json(get());
  }, () => now);
  const [a, b] = InMemoryTransport.createLinkedPair();
  const client = new Client({ name: "fixture", version: "1" });
  await Promise.all([server.connect(a), client.connect(b)]);
  t.after(async () => { await client.close(); await server.close(); });
  async function call(args: Record<string, unknown> = {}) {
    const result = await client.callTool({ name: "list_workflows", arguments: args });
    const first = (result.content as { text: string }[])[0]!;
    return result.isError ? { error: first.text } : JSON.parse(first.text);
  }
  return { call, requests: () => requests, advance: (ms: number) => { now += ms; } };
}

test("Only canonical public module rows survive validation and extra fields or control chars are rejected", async t => {
  const good = { ...row("expression.one", "expression"), previous_ids: ["hidden.old"], unexpected: [{ role: "hidden.input" }] };
  const unknownModule = row("hidden.unknown", "internal_module");
  const badUrl = { ...row("expression.badurl", "expression"), docs_url: "https://evil.example/docs" };
  const badControl = { ...row("expression.ctrl", "expression"), summary: "bad\u0007control" };
  const data = index(good, unknownModule, badUrl, badControl);
  const { call } = await fixture(t, () => ({ ...data, aliases: ["hidden.alias"] }));
  const first = await call();
  assert.equal(first.total_matching, 1);
  assert.deepEqual(first.available_domains, ["expression"]);
  assert.doesNotMatch(JSON.stringify(first), /hidden|internal_module|evil\.example|badurl|ctrl/);
  const attempt = await call({ include_unavailable: true, query: "hidden" });
  assert.ok(attempt.error || attempt.total_matching === 0);
  assert.doesNotMatch(JSON.stringify(attempt), /hidden\./);
});

test("Filters apply before pagination and out-of-range pages never repeat rows", async t => {
  const items = Array.from({ length: 51 }, (_, i) => row("expression." + i, "expression", i));
  const { call, requests } = await fixture(t, () => index(...items));
  const pages = await Promise.all([1, 2, 3, 4].map(page => call({ page, page_size: 25 })));
  assert.deepEqual(pages.map(p => p.workflows.length), [25, 25, 1, 0]);
  assert.deepEqual(pages.flatMap(p => p.workflows.map((w: { id: string }) => w.id)), items.map(w => w.id));
  assert.equal((await call({ max_credits: 0 })).total_matching, 1);
  assert.equal((await call({ domain: " EXPRESSION ", query: ".4", max_credits: 41 })).total_matching, 3);
  assert.equal((await call({ domain: "expr" })).total_matching, 0);
  assert.ok((await call({ page_size: 26 })).error);
  assert.equal(requests(), 1);
});

test("Removal on refresh, no stale or broader fallback on failure, bounded recovery", async t => {
  let current: unknown = index(row("expression.old"));
  const { call, advance, requests } = await fixture(t, () => current);
  assert.equal((await call()).total_matching, 1);
  current = index();
  advance(59_999);
  assert.equal((await call()).total_matching, 1);
  advance(1);
  assert.equal((await call()).total_matching, 0);
  current = { schema_version: "1.0", workflow_count: 2, workflows: [row("bad.row")] };
  advance(60_000);
  assert.ok((await call()).error);
  assert.ok((await call()).error);
  assert.equal(requests(), 3);
  current = index(row("expression.new"));
  advance(60_000);
  assert.equal((await call()).workflows[0].id, "expression.new");
});

test("Reject duplicate IDs, changed schema, invalid values and non-Website payloads", async t => {
  for (const payload of [
    index(row("expression.x"), row("expression.x")),
    { ...index(), schema_version: "2.0" },
    index(row("bad\nvalue")),
    index(row("expression.neg", "expression", -1)),
    { workflows: [row("hidden.x")] },
  ]) {
    const { call } = await fixture(t, () => payload);
    assert.ok((await call()).error);
  }
});
