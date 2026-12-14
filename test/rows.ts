import { fingerprints } from "../src/reviewed.js";
import { sha } from "../src/core.js";

export function fixtureRow(id: string, module = "demo", credits = 1) {
  const row = {id, module, credits, version:"1", module_name:"Example", title:"Example",
    summary:"A demonstration", docs_url:"https://lixiviant.ai/docs/modules/demo/", inputs:[]};
  if (id.startsWith("demo.") && module === "demo") {
    fingerprints.set(id, sha(JSON.stringify([id,"1",module,row.module_name,row.title,row.summary,row.docs_url,[]])));
  }
  return row;
}

export const reviewRow = {
  id: "qsp.audit-sbml-structure.v1", version: "1", module: "systems-biology", credits: 1,
  module_name: "Quantitative Systems Biology", title: "Audit an SBML model's structure",
  summary: "Reads the reaction graph of an SBML model and reports its net stoichiometry, rational rank and conservation laws.",
  docs_url: "https://lixiviant.ai/docs/modules/systems-biology/audit-sbml-structure/",
  inputs: [{role:"request",format:"SBML Core XML (UTF-8 or UTF-16), reaction DSL (UTF-8), or JSON model-input wrapper",
    media_type:"application/xml",max_bytes:1048576,gzip:false,required:true}],
};
