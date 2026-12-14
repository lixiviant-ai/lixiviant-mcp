import { createHash } from "node:crypto";
import { constants } from "node:fs";
import { lstat, mkdtemp, open, realpath, rm } from "node:fs/promises";
import { basename, join } from "node:path";
import { z } from "zod";
import { Api, Problem, artifact, check, sha, size, uuid } from "./core.js";
import type { Row } from "./menu.js";

function valid(name: string) {
  return /^[A-Za-z0-9_][A-Za-z0-9_. -]{0,149}$/.test(name) &&
    !/[. ]$|\.\.|^(?:con|aux|nul|prn|com\d|lpt\d) *(?:\.|$)/i.test(name);
}
export const filename = z.string().refine(valid, "Use a plain filename inside inbox without directories.");
const fileFlags = constants.O_RDONLY | (constants.O_NOFOLLOW || 0) | (constants.O_NONBLOCK || 0);
const MiB = 1024 * 1024;

async function directory(path: string) {
  check((await lstat(path)).isDirectory() && await realpath(path) === path, "Workspace changed or points to a link.");
}
async function readLocal(root: string, file: string, limit: number) {
  await directory(root);
  await directory(join(root, "inbox"));
  const path = join(root, "inbox", filename.parse(file));
  const before = await lstat(path);
  check(before.isFile() && before.nlink === 1 && await realpath(path) === path, "Choose a regular, unlinked file in inbox.");
  const fd = await open(path, fileFlags);
  try {
    const info = await fd.stat();
    check(info.isFile() && info.nlink === 1 && info.dev === before.dev && info.ino === before.ino &&
      info.size > 0 && info.size <= Math.min(16 * MiB, limit), "File changed, empty, linked or larger than its role limit.");
    // Snapshot bounded input from the verified handle. Never reopen a path for upload.
    const data = Buffer.alloc(info.size);
    let offset = 0;
    while (offset < info.size) {
      const { bytesRead } = await fd.read(data, offset, info.size - offset, offset);
      check(bytesRead, "File changed. Retry with a stable copy.");
      offset += bytesRead;
    }
    const after = await fd.stat();
    check(info.mtimeMs === after.mtimeMs && info.size === after.size && after.nlink === 1, "File changed. Retry with a stable copy.");
    return data;
  } finally { await fd.close(); }
}

const retention = z.object({
  policy: z.object({ unused_sealed_ms: size.optional(), completed_ms: size.optional() }).optional(),
});
const slot = z.object({ id: uuid, max_bytes: size, storage_retention: retention.nullish() });
const sealed = z.object({ version: uuid, artifact });
export async function upload(api: Api, root: string, row: Row, role: string, file: string, signal: AbortSignal) {
  const spec = row.inputs.find(i => i.role === role);
  check(spec, "Unknown role. Use get_workflow_schema.");
  const data = await readLocal(root, file, spec.max_bytes);
  const expected = { bytes: data.length, sha256: sha(data) };
  let session;
  try {
    session = await api.json("/v1/uploads/profiled", "POST", {workflow: row.id, input: role}, undefined, signal);
  } catch (e) {
    if (!(e instanceof Problem && e.status === 400 && e.code === "input_profile_unavailable")) throw e;
    session = await api.json("/v1/uploads", "POST", undefined, undefined, signal);
  }
  const s = slot.parse(session.data);
  check(data.length <= s.max_bytes, "The file exceeds the upload slot limit.");
  const path = "/v1/uploads/" + s.id;
  const put = await api.send(path + "/content", "PUT", data, undefined, signal);
  await put.body?.cancel();
  const receipt = sealed.parse((await api.json(path + "/complete", "POST", expected, undefined, signal)).data);
  check(receipt.version === s.id && receipt.artifact.bytes === expected.bytes && receipt.artifact.sha256 === expected.sha256,
    "Upload integrity check failed. Upload a fresh copy.");
  return { workflow: row.id, role, upload_id: s.id, ...expected,
    unused_sealed_ms: s.storage_retention?.policy?.unused_sealed_ms };
}
export type Upload = Awaited<ReturnType<typeof upload>>;

const manifest = z.object({ artifacts: z.array(z.object({ name: filename, artifact })).min(1).max(128) });
export async function results(api: Api, id: string) {
  const doc = manifest.parse((await api.json("/v1/jobs/" + id + "/results")).data);
  const files = doc.artifacts.map(a => ({ name: a.name, ...a.artifact }));
  check(new Set(files.map(f => f.name.toLowerCase())).size === files.length, "Conflicting result names.");
  return files;
}

export async function download(api: Api, root: string, id: string, files: Awaited<ReturnType<typeof results>>, signal: AbortSignal) {
  check(files.reduce((n, f) => n + f.bytes, 0) <= 128 * MiB, "Results exceed the MCP download limit of 128 MiB.");
  await directory(root);
  const dir = await mkdtemp(join(root, "results-" + id + "-"));
  try {
    for (const file of files) {
      await directory(dir);
      const fd = await open(join(dir, filename.parse(file.name)), "wx", 0o600);
      try {
        const res = await api.send("/v1/jobs/" + id + "/artifacts/" + encodeURIComponent(file.name) + "/content",
          "GET", undefined, undefined, signal);
        check(res.status === 200 && res.body, "Missing or incomplete result.");
        const reader = res.body.getReader();
        const hash = createHash("sha256");
        let n = 0;
        try {
          for (;;) {
            const { done, value } = await reader.read();
            if (done) break;
            n += value.length;
            check(n <= file.bytes, "Result exceeded manifest size.");
            hash.update(value);
            await fd.writeFile(value);
          }
        } finally { await reader.cancel().catch(() => {}); reader.releaseLock(); }
        check(file.bytes === n && hash.digest("hex") === file.sha256 && (await fd.stat()).size === n,
          "Result integrity check failed. Check the manifest before retrying.");
      } finally { await fd.close(); }
    }
    return { job_id: id, directory: basename(dir), relative_to: "LIXIVIANT_MCP_WORKSPACE", verified: true, files };
  } catch (e) {
    await rm(dir, {recursive: true, force: true});
    throw e;
  }
}
