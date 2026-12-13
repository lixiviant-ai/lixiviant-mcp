import assert from "node:assert/strict";
import test from "node:test";

test("Publication requires private scanning and an explicit manifest change", async () => {
  assert.ok(process.env.LIXIVIANT_OPSEC_RULES_FILE, "Private release rules required");
  const { readFile } = await import("node:fs/promises");
  const manifest = JSON.parse(await readFile("package.json", "utf8"));
  assert.equal(manifest.private, false, "Publication locked pending owner approval");
});
