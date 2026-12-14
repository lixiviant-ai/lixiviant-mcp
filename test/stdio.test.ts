import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import test from "node:test";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StdioClientTransport } from "@modelcontextprotocol/sdk/client/stdio.js";

test("The built entry point initializes without secrets and exposes only the read-only menu", async () => {
  const client = new Client({name: "stdio-test", version: "1"});
  const transport = new StdioClientTransport({
    command: process.execPath, args: ["dist/stdio.js"], stderr: "pipe",
    env: { LIXIVIANT_API_KEY: "", LIXIVIANT_API_ORIGIN: "" },
  });
  try {
    await client.connect(transport);
    const {tools} = await client.listTools();
    assert.deepEqual(tools.map(t => t.name), ["list_workflows", "get_workflow_schema", "get_service_status"]);
    assert.ok(tools.every(t => t.annotations?.readOnlyHint === true));
    assert.equal((await client.callTool({name: "get_account_balance", arguments: {}})).isError, true);
  } finally { await client.close(); }
});

test("The entry point rejects inherited credentials and alternate origins without printing them", () => {
  for (const key of ["LIXIVIANT_API_KEY", "LIXIVIANT_API_ORIGIN"]) {
    const result = spawnSync(process.execPath, ["dist/stdio.js"], {
      env: { ...process.env, LIXIVIANT_API_KEY: "", LIXIVIANT_API_ORIGIN: "", [key]: "private-marker" },
      timeout: 8000, encoding: "utf8",
    });
    assert.equal(result.status, 1);
    assert.equal(result.stdout, "");
    assert.doesNotMatch(result.stderr, /private-marker/);
    assert.match(result.stderr, /keyless access only/);
  }
});
