import { createHash } from "node:crypto";
import { constants } from "node:fs";
import { lstat, mkdtemp, open, realpath, rm, type FileHandle } from "node:fs/promises";
import { basename, join } from "node:path";
import { Readable } from "node:stream";
import { z } from "zod";
import { Api, Problem, artifact, check, label, sha, size, uuid } from "./core.js";
import type { Row } from "./menu.js";

function valid(name: string) {
  return /^[A-Za-z0-9_][A-Za-z0-9_. -]{0,149}$/.test(name) &&
    !/[. ]$|\.\.|^(?:con|aux|nul|prn|com\d|lpt\d) *(?:\.|$)/i.test(name);
}
export const filename = z.string().refine(valid, "Use a plain filename inside inbox without directories.");
const fileFlags = constants.O_RDONLY | (constants.O_NOFOLLOW || 0) | (constants.O_NONBLOCK || 0);
const MiB = 1024 * 1024;
const INLINE_UPLOAD_BYTES = 16 * MiB;
export const MAX_UPLOAD_BYTES = 2048 * MiB;
export const MAX_UPLOAD_TIMEOUT_MS = 2_400_000;
export const MAX_DOWNLOAD_BYTES = 512 * MiB;

async function directory(path: string) {
  check((await lstat(path)).isDirectory() && await realpath(path) === path, "Workspace changed or points to a link.");
}

async function openVerified(root: string, file: string, limit: number) {
  await directory(root);
  await directory(join(root, "inbox"));
  const path = join(root, "inbox", filename.parse(file));
  const before = await lstat(path);
  check(before.isFile() && before.nlink === 1 && await realpath(path) === path, "Choose a regular, unlinked file in inbox.");
  const fd = await open(path, fileFlags);
  try {
    const info = await fd.stat();
    const cap = Math.min(MAX_UPLOAD_BYTES, limit);
    check(info.isFile() && info.nlink === 1 && info.dev === before.dev && info.ino === before.ino &&
      info.size > 0 && info.size <= cap, "File changed, empty, linked or larger than its role limit.");
    return { fd, info };
  } catch (e) {
    await fd.close();
    throw e;
  }
}

async function readBounded(fd: FileHandle, sizeBytes: number, mtimeMs: number) {
  const data = Buffer.alloc(sizeBytes);
  let offset = 0;
  while (offset < sizeBytes) {
    const { bytesRead } = await fd.read(data, offset, sizeBytes - offset, offset);
    check(bytesRead, "File changed. Retry with a stable copy.");
    offset += bytesRead;
  }
  const after = await fd.stat();
  check(mtimeMs === after.mtimeMs && sizeBytes === after.size && after.nlink === 1, "File changed. Retry with a stable copy.");
  return data;
}

async function hashStreamed(fd: FileHandle, sizeBytes: number, mtimeMs: number) {
  const hash = createHash("sha256");
  const chunk = Buffer.allocUnsafe(256 * 1024);
  let offset = 0;
  while (offset < sizeBytes) {
    const toRead = Math.min(chunk.length, sizeBytes - offset);
    const { bytesRead } = await fd.read(chunk, 0, toRead, offset);
    check(bytesRead, "File changed. Retry with a stable copy.");
    hash.update(chunk.subarray(0, bytesRead));
    offset += bytesRead;
  }
  const after = await fd.stat();
  check(mtimeMs === after.mtimeMs && sizeBytes === after.size && after.nlink === 1, "File changed. Retry with a stable copy.");
  return hash.digest("hex");
}

const retention = z.object({
  policy: z.object({ unused_sealed_ms: size.optional(), completed_ms: size.optional() }).optional(),
});
const slot = z.object({
  id: uuid,
  max_bytes: size,
  upload_timeout_ms: size.optional(),
  storage_retention: retention.nullish(),
});
const sealed = z.object({ version: uuid, artifact });
const imported = z.object({
  id: uuid,
  sealed_input: sealed,
  storage_retention: retention.nullish(),
});

export async function upload(
  api: Api,
  root: string,
  row: Row,
  role: string,
  file: string,
  signal: AbortSignal,
  inlineLimit = INLINE_UPLOAD_BYTES,
) {
  const spec = row.inputs.find(i => i.role === role);
  check(spec, "Unknown role. Use get_workflow_schema.");
  const { fd, info } = await openVerified(root, file, spec.max_bytes);
  try {
    const inline = info.size <= inlineLimit;
    const inlineData = inline ? await readBounded(fd, info.size, info.mtimeMs) : undefined;
    const digest = inlineData ? sha(inlineData) : await hashStreamed(fd, info.size, info.mtimeMs);
    const expected = { bytes: info.size, sha256: digest };

    let session;
    try {
      session = await api.json("/v1/uploads/profiled", "POST", { workflow: row.id, input: role }, undefined, signal);
    } catch (e) {
      if (!(e instanceof Problem && e.status === 400 && e.code === "input_profile_unavailable")) throw e;
      session = await api.json("/v1/uploads", "POST", undefined, undefined, signal);
    }
    const s = slot.parse(session.data);
    check(expected.bytes <= s.max_bytes, "The file exceeds the upload slot limit.");
    const path = "/v1/uploads/" + s.id;
    const timeoutMs = Math.min(MAX_UPLOAD_TIMEOUT_MS, Math.max(120_000, s.upload_timeout_ms ?? (inline ? 120_000 : 300_000)));
    if (inlineData) {
      const put = await api.send(path + "/content", "PUT", inlineData, undefined, signal, timeoutMs);
      await put.body?.cancel();
    } else {
      const nodeStream = fd.createReadStream({
        start: 0, end: info.size - 1, autoClose: false, highWaterMark: 256 * 1024,
      });
      const webStream = Readable.toWeb(nodeStream) as ReadableStream<Uint8Array>;
      const put = await api.send(
        path + "/content",
        "PUT",
        { kind: "stream", length: info.size, stream: webStream, timeoutMs },
        undefined,
        signal,
        timeoutMs,
      );
      await put.body?.cancel();
      const after = await fd.stat();
      check(info.mtimeMs === after.mtimeMs && info.size === after.size && after.nlink === 1,
        "File changed during upload. Retry with a stable copy.");
    }
    const receipt = sealed.parse((await api.json(path + "/complete", "POST", expected, undefined, signal)).data);
    check(receipt.version === s.id && receipt.artifact.bytes === expected.bytes && receipt.artifact.sha256 === expected.sha256,
      "Upload integrity check failed. Upload a fresh copy.");
    return {
      workflow: row.id, role, upload_id: s.id, ...expected,
      unused_sealed_ms: s.storage_retention?.policy?.unused_sealed_ms,
    };
  } finally {
    await fd.close();
  }
}

export interface PublishedSourceInput {
  job_id: string;
  artifact_id: string;
  sha256: string;
  selector?: unknown;
}

export async function importSource(
  api: Api,
  row: Row,
  role: string,
  params: { source?: PublishedSourceInput; installed?: string },
  signal: AbortSignal,
) {
  const spec = row.inputs.find(i => i.role === role);
  check(spec, "Unknown role. Use get_workflow_schema.");
  check(Boolean(params.source) !== Boolean(params.installed), "Supply exactly one of source or installed.");
  const payload: Record<string, unknown> = { workflow: row.id, input: role };
  if (params.installed) {
    payload.installed = label.parse(params.installed);
  } else if (params.source) {
    const src: Record<string, unknown> = {
      job: params.source.job_id,
      artifact_id: params.source.artifact_id,
      sha256: params.source.sha256,
    };
    if (params.source.selector !== undefined) src.selector = params.source.selector;
    payload.source = src;
  }
  const res = await api.json("/v1/uploads/profiled", "POST", payload, undefined, signal);
  const receipt = imported.parse(res.data);
  check(receipt.sealed_input.version === receipt.id, "Imported source identifier mismatch.");
  if (params.source && params.source.selector === undefined) {
    check(receipt.sealed_input.artifact.sha256 === params.source.sha256,
      "Imported artifact SHA-256 did not match expected source digest.");
  }
  return {
    workflow: row.id,
    role,
    upload_id: receipt.id,
    bytes: receipt.sealed_input.artifact.bytes,
    sha256: receipt.sealed_input.artifact.sha256,
    unused_sealed_ms: receipt.storage_retention?.policy?.unused_sealed_ms,
  };
}

export type Upload = Awaited<ReturnType<typeof upload>>;

const manifest = z.object({
  artifacts: z.array(z.object({
    object: uuid.optional(),
    name: filename,
    artifact,
  })).min(1).max(512),
});

export async function results(api: Api, id: string) {
  const doc = manifest.parse((await api.json("/v1/jobs/" + id + "/results")).data);
  const files = doc.artifacts.map(a => ({
    name: a.name,
    ...(a.object ? { artifact_id: a.object } : {}),
    ...a.artifact,
  }));
  check(new Set(files.map(f => f.name.toLowerCase())).size === files.length, "Conflicting result names.");
  return files;
}

export async function download(api: Api, root: string, id: string, files: Awaited<ReturnType<typeof results>>, signal: AbortSignal) {
  check(files.reduce((n, f) => n + f.bytes, 0) <= MAX_DOWNLOAD_BYTES, "Results exceed the MCP download limit of 512 MiB.");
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
    await rm(dir, { recursive: true, force: true });
    throw e;
  }
}
