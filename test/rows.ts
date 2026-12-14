export function fixtureRow(id: string, module = "expression", credits = 1) {
  return {
    id,
    module,
    credits,
    version: "1",
    module_name: "Expression",
    title: "Example workflow",
    summary: "A demonstration workflow",
    docs_url: "https://lixiviant.ai/docs/modules/" + module + "/",
    inputs: [{ role: "request", format: "JSON document", media_type: "application/json", max_bytes: 1048576, gzip: false, required: true }],
    replaces_or_audits_tools: ["DESeq2"],
  };
}

export const reviewRow = {
  id: "qsp.audit-sbml-structure.v1",
  version: "1",
  module: "systems-biology",
  credits: 1,
  module_name: "Quantitative Systems Biology",
  title: "Audit an SBML model's structure",
  summary: "Reads the reaction graph of an SBML model and reports its net stoichiometry, rational rank and conservation laws.",
  docs_url: "https://lixiviant.ai/docs/modules/systems-biology/audit-sbml-structure/",
  inputs: [{
    role: "request",
    format: "SBML Core XML (UTF-8 or UTF-16), reaction DSL (UTF-8), or JSON model-input wrapper",
    media_type: "application/xml",
    max_bytes: 1048576,
    gzip: false,
    required: true,
  }],
  replaces_or_audits_tools: ["COPASI", "libSBML"],
};

export const exploreRow = {
  id: "expression.complete.explore",
  version: "2",
  module: "expression",
  credits: 25,
  module_name: "Expression",
  title: "Explore single-cell expression",
  summary: "Audits single-cell count matrices or H5AD files.",
  docs_url: "https://lixiviant.ai/docs/modules/expression/complete-explore/",
  inputs: [
    { role: "matrix", format: "Matrix Market (.mtx or .mtx.gz)", media_type: "text/plain", max_bytes: 134217728, gzip: true, required: false },
    { role: "features", format: "TSV (.tsv or .tsv.gz)", media_type: "text/tab-separated-values", max_bytes: 4194304, gzip: true, required: false },
    { role: "barcodes", format: "TSV (.tsv or .tsv.gz)", media_type: "text/tab-separated-values", max_bytes: 4194304, gzip: true, required: false },
    { role: "metadata", format: "TSV (.tsv or .tsv.gz)", media_type: "text/tab-separated-values", max_bytes: 8388608, gzip: true, required: false },
    { role: "h5ad", format: "AnnData H5AD", media_type: "application/x-hdf5", max_bytes: 134217728, gzip: false, required: false },
  ],
  replaces_or_audits_tools: ["Scanpy", "Seurat"],
};

export const handoffRow = {
  id: "variant.audit_low_vaf_and_quality",
  version: "1",
  module: "variant",
  credits: 5,
  module_name: "Variant",
  title: "Audit low-VAF and quality",
  summary: "Audits low-VAF variant calls from a request or upstream sequence handoff.",
  docs_url: "https://lixiviant.ai/docs/modules/variant/audit-low-vaf-and-quality/",
  inputs: [
    { role: "request", format: "JSON document", media_type: "application/json", max_bytes: 1048576, gzip: false, required: true },
    { role: "sequence_handoff", format: "Published JSON handoff", media_type: "application/json", max_bytes: 1048576, gzip: false, required: false },
  ],
  replaces_or_audits_tools: ["Mutect2", "bcftools"],
};
