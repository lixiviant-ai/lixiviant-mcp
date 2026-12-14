import { z } from "zod";
import { Api, Problem, VERSION, bytes, check, label, sha, size } from "./core.js";
import { fingerprints } from "./reviewed.js";

// Only reviewed data checks and statistical analyses can use file and job actions.
const actions = new Map([
  ["qsp.audit-sbml-structure.v1", "1"],
  ["expression.intake.tsv", "2"],
  ["proteomics.paired-randomization.v1", "1.0.0"],
  ["proteomics.logical-fdr.v1", "1.0.0"],
  ["proteomics.mnar-sign-test.v1", "1.0.0"],
]);
const input = z.object({
  role: label, format: z.string(), media_type: z.string(), max_bytes: size,
  gzip: z.boolean().nullish(), required: z.boolean(),
});
const base = z.object({ id: label, version: label, module: label, credits: size });
const detail = z.object({
  module_name: z.string(), title: z.string(), summary: z.string(),
  docs_url: z.string().startsWith("https://lixiviant.ai/docs/modules/"),
  inputs: z.array(input),
});
type Base = z.infer<typeof base>;
type Detail = z.infer<typeof detail>;
export type Row = Omit<Base, "module"> & Detail & { domain: string; actions_supported: boolean };

function reviewed(row: Base, raw: unknown) {
  const value = detail.safeParse(raw);
  if (!value.success) return;
  const d = value.data;
  const fields = [row.id, row.version, row.module, d.module_name, d.title, d.summary, d.docs_url,
    d.inputs.map(i => [i.role, i.format, i.media_type, i.max_bytes, i.gzip, i.required])];
  if (fingerprints.get(row.id) === sha(JSON.stringify(fields))) return d;
}

export class Menu {
  private pending?: Promise<Row[]>;
  private cache?: Row[];
  private expires = 0;
  constructor(private readonly request: typeof fetch, private readonly now = Date.now) {}

  private async read() {
    const res = await this.request("https://lixiviant.ai/workflows.json", {
      method: "GET", redirect: "error", credentials: "omit", signal: AbortSignal.timeout(15000),
      headers: { Accept: "application/json", "User-Agent": "lixiviant-mcp/" + VERSION },
    });
    if (res.status !== 200 || res.headers.get("content-type")?.split(";")[0]?.trim().toLowerCase() !== "application/json") {
      await res.body?.cancel();
      throw new Error();
    }
    const doc = z.object({ schema_version: z.literal("1.0"), workflow_count: size, workflows: z.array(z.unknown()).max(5000) })
      .parse(JSON.parse((await bytes(res, 2 * 1024 * 1024)).toString()));
    const rows = doc.workflows.map(r => base.parse(r));
    if (doc.workflow_count !== rows.length || new Set(rows.map(r => r.id)).size !== rows.length) throw new Error();
    const result: Row[] = [];
    rows.forEach((row, i) => {
      const d = reviewed(row, doc.workflows[i]);
      if (d) result.push({ id: row.id, version: row.version, domain: row.module, credits: row.credits,
        ...d, actions_supported: actions.get(row.id) === row.version });
    });
    if (rows.length && !result.length) throw new Error();
    return result;
  }
  async load() {
    if (this.pending) return this.pending;
    const unavailable = new Problem("Website index unavailable or changed. Wait one minute and check for an MCP update.");
    if (this.now() < this.expires) {
      if (this.cache) return this.cache;
      throw unavailable;
    }
    this.cache = undefined;
    this.pending = this.read().catch(() => { throw unavailable; });
    try { return this.cache = await this.pending; }
    finally { this.pending = undefined; this.expires = this.now() + 60000; }
  }
  async find(id: string, action = false) {
    const row = (await this.load()).find(r => r.id === id);
    check(row, "Unknown or unavailable workflow. Search list_workflows for its current id.");
    check(!action || row.actions_supported, "This MCP cannot run that entry. API availability is separate. Filter list_workflows with actions_only.");
    return row;
  }
}

// Exclude examples from tool responses and fail closed on a changed API schema.
const schemaHashes = new Map([
  ["qsp.audit-sbml-structure.v1", "639f71a1f03af3c01e6ab728551e08e63a6a727a2d3d40a6c282758eae981e15"],
  ["expression.intake.tsv", "85fcb5a24affc59c55bf697b12c1cdec1ecf777d5b342ddc6a20903472988c04"],
  ["proteomics.paired-randomization.v1", "60eb93d1692e98d8c17f497b3c682a0ad907298361d06e809121938bae928f24"],
  ["proteomics.logical-fdr.v1", "4bfcc622d217795b2fefea4c314cdfb4055e70b55ceea418b2cf60ffd005d2ca"],
  ["proteomics.mnar-sign-test.v1", "407b89b677f494781a7e9d27af28ab6446cff8a91a9fca74258bd7341ec04578"],
]);
const contract = z.object({
  workflow: z.object({ id: label, version: label }), credits: size,
  inputs: z.array(z.object({ name: label, max_bytes: size, media_type: z.string() })),
  max_total_input_bytes: size, max_options_bytes: size, request_schema: z.record(z.string(), z.unknown()),
});
export async function liveContract(api: Api, row: Row) {
  check(row.actions_supported, "Discovery only.");
  const data = contract.parse((await api.json("/v1/workflows/" + row.id)).data);
  const { examples: _examples, ...request_schema } = data.request_schema;
  check(sha(JSON.stringify(request_schema)) === schemaHashes.get(row.id) && data.workflow.id === row.id && data.workflow.version === row.version &&
    data.inputs.length === row.inputs.length &&
    row.inputs.every(i => data.inputs.some(j => j.name === i.role && j.max_bytes === i.max_bytes)),
    "The current API contract has changed. Check for a newer MCP version.");
  return { ...data, request_schema };
}

// Keep keyword matching local and limit format searches to supported actions.
const equivalents = new Map([
  ["expression.intake.tsv", "count matrix check validate"],
  ["proteomics.logical-fdr.v1", "false discovery rate"],
  ["proteomics.mnar-sign-test.v1", "missing data"],
]);
function words(s: string) { return s.toLowerCase().replace(/[^\p{N}\p{L}]+/gu, " ").trim(); }
export function score(row: Row, query: string) {
  const q = query.trim().toLowerCase();
  if (!q) return 1;
  if (row.id === q || row.title.toLowerCase() === q) return 5;
  if (row.id.includes(q) || row.domain.includes(q)) return 4;
  if (words(q).length < 2) return 0;
  const title = words(row.title);
  if (title.includes(words(q))) return 3;
  const fields = [row.id, row.module_name, title, row.summary];
  if (row.actions_supported) fields.push(equivalents.get(row.id) ?? "", ...row.inputs.map(i => i.format));
  const haystack = words(fields.join(" "));
  const parts = words(q).split(" ").filter(w => !["my","the","a","an","for","please"].includes(w));
  return parts.length && parts.every(w => haystack.includes(w)) ? 2 : 0;
}
