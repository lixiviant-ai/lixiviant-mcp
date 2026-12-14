import { z } from "zod";
import { Api, Problem, VERSION, bytes, check, label, size } from "./core.js";

// Canonical public module slugs published on https://lixiviant.ai/workflows.json.
const publicModules = new Set([
  "sequence",
  "variant",
  "expression",
  "functional",
  "proteomics",
  "metabolomics",
  "epigenomics",
  "perturb-seq",
  "systems-biology",
  "phylogenetics",
  "construct",
]);

const safeText = (max: number) =>
  z.string().min(1).max(max).refine(s => !/[\u0000-\u001f\u007f]/.test(s), "Control characters are not allowed.");

const input = z.object({
  role: label,
  format: safeText(200),
  media_type: safeText(160),
  max_bytes: size,
  gzip: z.boolean().nullish(),
  required: z.boolean(),
});

const rawRow = z.object({
  id: label,
  version: label,
  module: label,
  credits: size,
  module_name: safeText(100),
  title: safeText(200),
  summary: safeText(600),
  docs_url: z.string().max(300).startsWith("https://lixiviant.ai/docs/modules/"),
  inputs: z.array(input).max(32),
  replaces_or_audits_tools: z.array(safeText(80)).max(25).optional(),
});

export interface Row {
  id: string;
  version: string;
  domain: string;
  credits: number;
  module_name: string;
  title: string;
  summary: string;
  docs_url: string;
  inputs: z.infer<typeof input>[];
  replaces_or_audits_tools: string[];
  actions_supported: boolean;
}

function parseRow(raw: unknown): Row | undefined {
  const parsed = rawRow.safeParse(raw);
  if (!parsed.success) return;
  const r = parsed.data;
  if (!publicModules.has(r.module)) return;
  return {
    id: r.id,
    version: r.version,
    domain: r.module,
    credits: r.credits,
    module_name: r.module_name,
    title: r.title,
    summary: r.summary,
    docs_url: r.docs_url,
    inputs: r.inputs,
    replaces_or_audits_tools: r.replaces_or_audits_tools ?? [],
    actions_supported: true,
  };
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
      .parse(JSON.parse((await bytes(res, 2 * 1024 * 1024)).toString("utf8")));
    if (doc.workflow_count !== doc.workflows.length) throw new Error();
    const result: Row[] = [];
    const seen = new Set<string>();
    for (const raw of doc.workflows) {
      const idCheck = z.object({ id: label, credits: size }).safeParse(raw);
      if (!idCheck.success || seen.has(idCheck.data.id)) throw new Error();
      seen.add(idCheck.data.id);
      const parsed = parseRow(raw);
      if (parsed) result.push(parsed);
    }
    if (doc.workflows.length && !result.length) throw new Error();
    return result;
  }

  async load() {
    if (this.pending) return this.pending;
    const unavailable = new Problem("Website workflow index unavailable or invalid. Wait one minute before retrying.");
    if (this.now() < this.expires) {
      if (this.cache) return this.cache;
      throw unavailable;
    }
    this.cache = undefined;
    this.pending = this.read().catch(() => { throw unavailable; });
    try { return this.cache = await this.pending; }
    finally { this.pending = undefined; this.expires = this.now() + 60000; }
  }

  async find(id: string) {
    const row = (await this.load()).find(r => r.id === id);
    check(row, "Unknown or unavailable workflow. Search list_workflows for its current id.");
    return row;
  }
}

const contract = z.object({
  workflow: z.object({ id: label, version: label }),
  credits: size,
  inputs: z.array(z.object({ name: label, max_bytes: size, media_type: z.string() })).max(32),
  input_role_sets: z.array(z.array(label)).max(32).nullish(),
  published_input_only_roles: z.array(label).max(32).nullish(),
  max_total_input_bytes: size,
  max_options_bytes: size,
  max_artifacts: size.nullish(),
  request_schema: z.record(z.string(), z.unknown()),
});

export type LiveContract = {
  workflow: { id: string; version: string };
  credits: number;
  inputs: { name: string; max_bytes: number; media_type: string }[];
  input_role_sets?: string[][];
  published_input_only_roles?: string[];
  max_total_input_bytes: number;
  max_options_bytes: number;
  accepts_options: boolean;
  max_artifacts?: number;
  request_schema: Record<string, unknown>;
};

export async function liveContract(api: Api, row: Row, includeExamples = false): Promise<LiveContract> {
  const data = contract.parse((await api.json("/v1/workflows/" + encodeURIComponent(row.id))).data);
  check(
    data.workflow.id === row.id &&
    data.workflow.version === row.version &&
    data.inputs.length === row.inputs.length &&
    row.inputs.every(i => data.inputs.some(j => j.name === i.role && j.max_bytes === i.max_bytes)),
    "The live API workflow contract does not match the current website menu. Wait a minute for the menu cache to refresh and retry.",
  );
  let request_schema = data.request_schema;
  if (!includeExamples && Object.hasOwn(request_schema, "examples")) {
    const { examples: _examples, ...rest } = request_schema;
    request_schema = rest;
  }
  return {
    workflow: data.workflow,
    credits: data.credits,
    inputs: data.inputs,
    input_role_sets: data.input_role_sets?.length ? data.input_role_sets : undefined,
    published_input_only_roles: data.published_input_only_roles?.length ? data.published_input_only_roles : undefined,
    max_total_input_bytes: data.max_total_input_bytes,
    max_options_bytes: data.max_options_bytes,
    accepts_options: data.max_options_bytes > 2,
    max_artifacts: data.max_artifacts ?? undefined,
    request_schema,
  };
}

// Local keyword aliases so plain-English biological queries match cleanly.
const equivalents = new Map([
  ["expression.intake.tsv", "count matrix check validate"],
  ["expression.complete.bulk", "differential expression bulk rna-seq"],
  ["expression.complete.explore", "single cell scrna-seq scanpy anndata"],
  ["expression.complete.pseudobulk", "single cell pseudobulk differential expression"],
  ["proteomics.logical-fdr.v1", "false discovery rate"],
  ["proteomics.mnar-sign-test.v1", "missing data"],
  ["proteomics.raw-protein-table.v2", "maxquant diann fragpipe protein groups"],
  ["sequence.fastq-qc.v2", "fastq quality control reads adapter"],
  ["functional.gsea-certified.v1", "gene set enrichment analysis pathway"],
  ["functional.ora.launch_v2", "over representation enrichment pathway"],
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
  const fields = [
    row.id,
    row.module_name,
    title,
    row.summary,
    equivalents.get(row.id) ?? "",
    ...row.inputs.map(i => i.role + " " + i.format),
    ...row.replaces_or_audits_tools,
  ];
  const haystack = words(fields.join(" "));
  const parts = words(q).split(" ").filter(w => !["my", "the", "a", "an", "for", "please"].includes(w));
  return parts.length && parts.every(w => haystack.includes(w)) ? 2 : 0;
}
