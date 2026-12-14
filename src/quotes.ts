import { randomInt } from "node:crypto";
import { setTimeout as pause } from "node:timers/promises";
import type { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { z } from "zod";
import { Api, Problem, artifact, check, label, sha, size, uuid } from "./core.js";
import type { Upload } from "./files.js";
import { Menu, liveContract } from "./menu.js";

export function supportsApproval(server: McpServer) {
  const e = server.server.getClientCapabilities()?.elicitation;
  return !!e && (e.form !== undefined || Object.keys(e).length === 0);
}

export async function approve(
  server: McpServer,
  message: string,
  signal: AbortSignal,
  requestId: string | number,
  fallbackHint = "",
) {
  check(
    supportsApproval(server),
    "No change made. This MCP client does not support interactive form approval (MCP elicitation)." +
      (fallbackHint ? " " + fallbackHint : ""),
  );
  const code = String(randomInt(100000, 1000000));
  const result = await server.server.elicitInput({
    mode: "form", message: message + "\nTo approve this action, type " + code + " here. Otherwise decline.",
    requestedSchema: {
      type: "object",
      properties: { approval: { type: "string", title: "Approval digits" } },
      required: ["approval"],
    },
  }, { signal, timeout: 90000, relatedRequestId: requestId })
    .catch(() => { throw new Problem("Approval unavailable or timed out. No change made."); });
  check(!signal.aborted && result.action === "accept" && result.content?.approval === code,
    "Approval declined or incorrect. No change made.");
}

const quote = z.object({
  id: uuid, expires_at_unix: size, status: z.enum(["issued", "accepted", "expired"]), job: uuid.nullish(),
  terms: z.object({
    amount: size, denomination: z.literal("lixiviant_credit"), workflow: label, workflow_version: label,
    resources: z.object({ deadline_ms: size, output_bytes: size }),
    inputs: z.object({
      module: z.object({ input_names: z.array(label), options: z.record(z.string(), z.unknown()).default({}) }),
      inputs: z.array(z.object({ version: uuid, artifact })),
    }),
  }),
});
type Quote = z.infer<typeof quote>;

const operation = z.object({
  id: uuid, status: z.enum(["queued", "inspecting", "refused", "quoted"]),
  quote: z.object({ id: uuid }).nullish(),
  refusal: z.object({
    code: z.string().nullish(),
    reason: z.string().nullish(),
    retryable: z.boolean().optional(),
    retry_after_seconds: size.nullish(),
  }).nullish(),
});

// Explain known validation failures locally. Never forward raw free-text provider messages or file data.
const refusalHints = new Map([
  ["invalid_columns", "Check the header, delimiter, table orientation and identifier column. Table intake defaults to observation_id and one observation per row."],
  ["unique_metadata_id_column_required", "Select a metadata identifier column with unique values using metadata_id_column."],
  ["raw_nonnegative_int64_counts_required", "Check the table for missing, fractional or negative counts."],
  ["table_row_width", "Check each row has the same number of fields as the header."],
  ["table_gzip", "Use a valid gzip file or the original uncompressed table."],
  ["invalid_options", "Compare option names and value types with get_workflow_schema."],
  ["invalid_json", "Check JSON syntax and encoding in the uploaded file."],
  ["unsupported_profile", "Check the required input roles and formats in get_workflow_schema."],
  ["structural_evidence_bound", "The input exceeds this workflow's declared structural or row/feature bounds. Check the workflow documentation."],
]);

function canonical(value: unknown): string {
  return JSON.stringify(value, (_key, v) => {
    if (v && typeof v === "object" && !Array.isArray(v)) {
      return Object.fromEntries(Object.keys(v).sort().map(k => [k, v[k]]));
    }
    return v;
  });
}

function summary(q: Quote) {
  return {
    quote_id: q.id, status: q.status, workflow: q.terms.workflow, version: q.terms.workflow_version,
    credits: q.terms.amount, expires_at_unix: q.expires_at_unix, job_id: q.job, resources: q.terms.resources,
    inputs: q.terms.inputs.inputs.map((i, n) => ({ role: q.terms.inputs.module.input_names[n], ...i.artifact })),
  };
}

function matchesRoleSet(roles: string[], sets: string[][]) {
  const target = [...roles].sort().join("\0");
  return sets.some(set => [...set].sort().join("\0") === target);
}

export class Quotes {
  readonly uploads = new Map<string, Upload>();
  private readonly expected = new Map<string, { workflow: string; inputs: Record<string, string>; options: string }>();
  private readonly verifiedTerms = new Map<string, string>();
  constructor(private readonly api: Api, private readonly menu: Menu) {}

  private async read(id: string, signal: AbortSignal, strictVersion = true) {
    const q = quote.parse((await this.api.json("/v1/quotes/" + id, "GET", undefined, undefined, signal)).data);
    const row = await this.menu.find(q.terms.workflow);
    check(
      q.id === id &&
      (!strictVersion || q.terms.workflow_version === row.version) &&
      q.terms.inputs.module.input_names.length === q.terms.inputs.inputs.length,
      "Quote or contract mismatch. Do not submit.",
    );
    return q;
  }

  async inspect(id: string, signal: AbortSignal) { return summary(await this.read(id, signal, false)); }

  async request(workflow: string, inputs: Record<string, string>, options: Record<string, unknown>, signal: AbortSignal) {
    const row = await this.menu.find(workflow);
    const roles = Object.keys(inputs);
    check(roles.length > 0 && roles.every(role => row.inputs.some(i => i.role === role)),
      "Check the input roles with get_workflow_schema.");
    const spec = await liveContract(this.api, row);
    if (spec.input_role_sets?.length) {
      check(
        matchesRoleSet(roles, spec.input_role_sets),
        "Supplied roles do not match a valid input_role_sets combination. Allowed sets: " +
          spec.input_role_sets.map(s => "[" + s.join(", ") + "]").join(" or ") + ".",
      );
    } else {
      check(
        row.inputs.every(i => !i.required || Object.hasOwn(inputs, i.role)),
        "Missing required input role(s). Check get_workflow_schema.",
      );
    }
    let n = 0;
    for (const role of roles) {
      const input = this.uploads.get(inputs[role]!);
      check(input && input.workflow === workflow && input.role === role,
        "Use upload IDs from this session (upload_input_file or import_input_source) for the same workflow and role.");
      n += input.bytes;
    }
    const json = canonical(options);
    check(n <= spec.max_total_input_bytes, "Combined inputs exceed max_total_input_bytes for this workflow.");
    check(spec.accepts_options || json === "{}",
      "This workflow does not accept quote options. Omit options and supply parameters in its request input file.");
    check(Buffer.byteLength(json) <= spec.max_options_bytes,
      "Options exceed max_options_bytes for this workflow. Check get_workflow_schema.");
    const body = canonical({ workflow, inputs, options });
    const response = await this.api.json("/v1/quotes", "POST", JSON.parse(body), "quote-" + sha(body), signal);
    const op = operation.parse(response.data);
    this.expected.set(op.id, { workflow, inputs, options: json });
    return this.poll(op.id, signal, response);
  }

  async poll(id: string, signal: AbortSignal, initial?: { data: unknown; retry: number }) {
    const path = "/v1/quote-requests/" + id;
    const deadline = Date.now() + 15000;
    let response = initial ?? await this.api.json(path, "GET", undefined, undefined, signal);
    for (;;) {
      const op = operation.parse(response.data);
      check(op.id === id, "Quote request identifier mismatch.");
      if (op.status === "refused") {
        const code = op.refusal?.code;
        const rawReason = op.refusal?.reason;
        const safeReason = rawReason && label.safeParse(rawReason).success ? rawReason : undefined;
        const hint = safeReason ? refusalHints.get(safeReason) : undefined;
        const category = code && /^(?:invalid_input|invalid_request|unsupported_format|input_too_large|invalid_options|inspection_failed|rate_limited|insufficient_credits|workflow_unavailable|input_outside_supported_domain)$/.test(code) ? code : undefined;
        return {
          request_id: id, status: op.status, charged: false, code: category, reason: safeReason,
          retryable: op.refusal?.retryable,
          retry_after_seconds: op.refusal?.retry_after_seconds ?? response.retry,
          next: hint ?? (op.refusal?.retryable ? "Wait for the retry interval and use fresh uploads." :
            "Check the file format, required roles and options in get_workflow_schema before requesting a fresh quote."),
        };
      }
      if (op.status === "quoted") {
        check(op.quote, "No quote returned. Check the request status.");
        const q = await this.read(op.quote.id, signal, true);
        const expected = this.expected.get(id);
        if (expected) {
          const data = q.terms.inputs;
          const names = data.module.input_names;
          check(
            expected.workflow === q.terms.workflow &&
            canonical(data.module.options) === expected.options &&
            names.length === Object.keys(expected.inputs).length &&
            new Set(names).size === names.length &&
            data.inputs.every((input, i) => {
              const upload = this.uploads.get(input.version);
              return upload && expected.inputs[names[i]!] === input.version &&
                input.artifact.sha256 === upload.sha256 && input.artifact.bytes === upload.bytes;
            }),
            "Quote does not match the supplied files or options. No job submitted.",
          );
          this.verifiedTerms.set(q.id, sha(canonical(q)));
        }
        return { request_id: id, ...summary(q), charged: false };
      }
      const wait = Math.max(1, response.retry);
      if (Date.now() + wait * 1000 >= deadline) {
        return { request_id: id, status: op.status, retry_after_seconds: wait, next: "Call get_quote with request_id after the delay." };
      }
      await pause(wait * 1000, undefined, { signal });
      response = await this.api.json(path, "GET", undefined, undefined, signal);
    }
  }

  async accept(
    id: string,
    price: number,
    limit: number,
    signal: AbortSignal,
    prompt: (message: string, fallbackHint: string) => Promise<void>,
  ) {
    const q = await this.read(id, signal, true);
    if (q.status === "accepted" && q.job) return { ...summary(q), already_accepted: true };
    const validate = (current: Quote) => {
      check(current.status === "issued" && !current.job && current.expires_at_unix > Date.now() / 1000,
        "This quote is no longer available. Check get_quote.");
      check(price === current.terms.amount && limit > 0 && price <= limit,
        "Check expected_credits against get_quote and the per-job LIXIVIANT_MCP_MAX_CREDITS limit. No job submitted.");
      check(this.verifiedTerms.get(id) === sha(canonical(current)),
        "Use an unchanged quote verified by request_quote in this session. No job submitted.");
    };
    validate(q);
    const promptMsg = "Spend " + price + " Lixiviant credit(s) for " + q.terms.workflow + " v" + q.terms.workflow_version +
      "?\nQuote " + id + "\nExpires " + new Date(q.expires_at_unix * 1000).toISOString() + "\n" +
      summary(q).inputs.map(i => i.role + " " + i.bytes + " bytes SHA-256 " + i.sha256).join("\n");
    const fallback = "Quote " + id + " (" + price + " credit(s)) is issued and unchanged. Approve it from an elicitation-capable MCP client or accept it directly via the Lixiviant API.";
    await prompt(promptMsg, fallback);
    const current = await this.read(id, signal, true);
    if (current.job && current.status === "accepted") return { ...summary(current), already_accepted: true };
    validate(current);
    try {
      const response = await this.api.json("/v1/jobs", "POST", { quote: id }, "accept-" + sha(id), signal);
      const job = z.object({ id: uuid, status: label, quote: uuid, workflow: label }).parse(response.data);
      check(job.quote === id && job.workflow === q.terms.workflow, "Job receipt mismatch.");
      return { quote_id: id, job_id: job.id, status: job.status, credits: price };
    } catch (e) {
      // Do not turn a definitive rejection into an ambiguous submission.
      if (e instanceof Problem && e.status === 402 && e.code === "insufficient_balance") {
        throw new Problem("Insufficient available credits. This attempt was declined. Check available and held credits in the console. Review https://lixiviant.ai/pricing/ with the user before any purchase. Check get_quote before retrying.");
      }
      if (e instanceof Problem && [400, 401, 402, 403, 404, 410, 422, 429].includes(e.status)) throw e;
      // A timeout after commit is possible. Never start a replacement job here.
      const receipt = await this.read(id, signal, false).catch(() => undefined);
      if (receipt?.status === "accepted" && receipt.job) return { ...summary(receipt), recovered: true };
      throw new Problem("Submission unconfirmed. Check get_quote with this quote_id before retrying. Do not create a replacement.");
    }
  }
}
