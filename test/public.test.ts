import { fixtureRow } from "./rows.js";
import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import test from "node:test";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";
import { createPublicServer, VERSION } from "../src/public.js";

async function connect(request: typeof fetch) {
  const server = createPublicServer(request);
  const client = new Client({ name: "test", version: "1" });
  const [a, b] = InMemoryTransport.createLinkedPair();
  await Promise.all([server.connect(a), client.connect(b)]);
  return client;
}

const list = { name: "list_workflows", arguments: {} };

test("The packaged server is read-only, coalesces requests and only returns public metadata", async () => {
  const manifest = JSON.parse(await readFile("package.json", "utf8"));
  assert.equal(VERSION, manifest.version);
  assert.deepEqual(manifest.files.filter((f: string) => f.startsWith("dist/")).sort(),
    ["account", "core", "files", "menu", "public", "quotes", "stdio"].map(name => "dist/" + name + ".js"));
  let hits = 0;
  const client = await connect(async (url, init) => {
    hits++;
    assert.equal(url, "https://lixiviant.ai/workflows.json");
    assert.equal(init?.credentials, "omit");
    assert.equal(init?.redirect, "error");
    assert.ok(init?.signal);
    assert.equal(init?.method, "GET");
    const headers = new Headers(init?.headers);
    assert.equal(headers.get("user-agent"), "lixiviant-mcp/" + VERSION);
    assert.ok(!headers.has("authorization") && !headers.has("cookie"));
    await new Promise(resolve => setTimeout(resolve, 20));
    return Response.json({
      workflow_count: 1, schema_version: "1.0",
      workflows: [
        { ...fixtureRow("expression.demo"), previous_ids: ["demo.hidden"], supported_domain: { summary: "untrusted" } },
      ],
    });
  });
  try {
    const { tools } = await client.listTools();
    assert.deepEqual(tools.map(t => t.name), ["list_workflows", "get_workflow_schema", "get_service_status"]);
    assert.ok(tools.every(t => t.annotations?.readOnlyHint === true));
    assert.equal(hits, 0);
    const denied = await client.callTool({ name: "accept_quote", arguments: {} });
    assert.equal(denied.isError, true);
    assert.equal(hits, 0);
    const results = await Promise.all([client.callTool(list), client.callTool(list)]);
    results.push(await client.callTool(list));
    for (const result of results) {
      assert.ok(!result.isError);
      assert.match(JSON.stringify(result), /expression\.demo/);
      assert.doesNotMatch(JSON.stringify(result), /untrusted|demo\.hidden/);
    }
    const schema = await client.callTool({ name: "get_workflow_schema", arguments: { workflow: "expression.demo" } });
    assert.ok(!schema.isError);
    const body = JSON.parse((schema.content as { text: string }[])[0]!.text);
    assert.equal(body.actions_supported, true);
    assert.equal(body.inputs[0].role, "request");
    assert.doesNotMatch(JSON.stringify(schema), /untrusted|demo\.hidden/);
    assert.equal(hits, 1);
  } finally { await client.close(); }
});

test("Public failures are bounded and do not echo remote errors or poll repeatedly", async () => {
  for (const response of [
    new Response("private-marker", { status: 503 }), new Response("private-marker"),
    Response.json({ secret: "private-marker" }), Response.json("x".repeat(4 * 1024 * 1024)),
  ]) {
    let hits = 0;
    const client = await connect(async () => { hits++; return response; });
    try {
      for (let i = 0; i < 2; i++) {
        const result = await client.callTool(list);
        assert.equal(result.isError, true);
        assert.doesNotMatch(JSON.stringify(result), /private-marker/);
      }
      assert.equal(hits, 1);
    } finally { await client.close(); }
  }
});
