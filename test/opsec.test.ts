import { createHash } from "node:crypto";
import assert from "node:assert/strict";
import { readdir, readFile } from "node:fs/promises";
import path from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";

const REPO_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "../..");

// Generic public-repo hygiene checks (no secrets, private keys, local paths, or raw IPs).
// Additional private release-gate patterns can be supplied via LIXIVIANT_OPSEC_RULES_FILE.
const PUBLIC_HYGIENE_PATTERNS: ReadonlyArray<[label: string, pattern: RegExp]> = [
  ["hardcoded Lixiviant API key", /\blxk_[A-Za-z0-9_-]{12,}\b/],
  ["hardcoded Stripe secret key", /\b(?:sk|rk)_(?:live|test)_[A-Za-z0-9]{12,}\b/],
  ["hardcoded private key", /-----BEGIN [A-Z ]*PRIVATE KEY-----/],
  ["Windows absolute drive path", /\b[A-Za-z]:\\[A-Za-z0-9_.-]+\\/],
  ["raw IPv4 endpoint", /https?:\/\/\d{1,3}(?:\.\d{1,3}){3}\b/],
  ["Azure Key Vault or ACR host", /\b[a-z0-9-]+\.(?:vault\.azure\.net|azurecr\.io)\b/i],
];

async function collectRepoFiles(dir: string, acc: string[] = []): Promise<string[]> {
  const entries = await readdir(dir, { withFileTypes: true });
  for (const entry of entries) {
    const full = path.join(dir, entry.name);
    if (entry.isDirectory()) {
      if (["node_modules", ".git", "dist-test"].includes(entry.name)) {
        continue;
      }
      await collectRepoFiles(full, acc);
    } else if (entry.isFile()) {
      acc.push(full);
    } else {
      throw new Error("Unexpected link or special file in review tree");
    }
  }
  return acc;
}

async function loadOptionalExtraPatterns(): Promise<Array<[string, RegExp]>> {
  const rulesPath = process.env.LIXIVIANT_OPSEC_RULES_FILE;
  if (!rulesPath) {
    return [];
  }
  const raw = JSON.parse(await readFile(rulesPath, "utf8")) as Array<{
    label: string;
    pattern: string;
    flags?: string;
  }>;
  assert.ok(Array.isArray(raw) && raw.length >= 13, "Incomplete private rule set");
  const signature = createHash("sha256")
    .update(JSON.stringify(raw.map(item => [item.pattern, item.flags ?? "i"])))
    .digest("hex");
  assert.equal(signature, "eaa2254aa8c7d4cb5097700bb18692b18545ea9f6ca6383d8cd483b3d7bd62d9",
    "Private review rules changed. Review before updating the digest.");
  return raw.map((item) => [item.label, new RegExp(item.pattern, item.flags ?? "i")]);
}

test("Public package files contain zero hardcoded secrets, local paths, or internal endpoints", async () => {
  const files = await collectRepoFiles(REPO_ROOT);
  assert.ok(files.length >= 6, `Expected public files to scan, found ${files.length}`);

  const patterns = [...PUBLIC_HYGIENE_PATTERNS, ...(await loadOptionalExtraPatterns())];
  const hits: string[] = [];
  for (const file of files) {
    const content = await readFile(file, "utf8");
    const rel = path.relative(REPO_ROOT, file);
    for (const [label, regex] of patterns) {
      regex.lastIndex = 0;
      const scanned = content;
      if (regex.test(scanned)) {
        hits.push(`${rel}: matched [${label}]`);
      }
    }
  }

  assert.deepEqual(hits, [], `Public hygiene / OPSEC scan failures:\n${hits.join("\n")}`);
});
