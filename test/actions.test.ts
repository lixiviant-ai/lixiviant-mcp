import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { link, mkdir, mkdtemp, readFile, readdir, realpath, rm, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";
import { ElicitRequestSchema } from "@modelcontextprotocol/sdk/types.js";
import { createPublicServer } from "../src/public.js";
import { delay, sha } from "../src/core.js";
import { score } from "../src/menu.js";
import { reviewRow as row, fixtureRow } from "./rows.js";

const workflow = row.id;
const job_id = randomUUID(), quote_id = randomUUID(), upload_id = randomUUID(), request_id = randomUUID();
const key = randomUUID(), content = Buffer.from("example");
const artifact = {bytes:content.length,sha256:sha(content)};
const pay = {quote_id,expected_credits:1,confirm_spend:true};
const quoteArgs = {workflow, inputs:{request:upload_id}};
const fileArgs = {workflow,role:"request",file_path:"sample.txt"};
const cancel = {job_id,confirm_cancel:true};

async function setup(t: test.TestContext, mode = "interactive", creditLimit = 1) {
  // Match stdio startup. Windows runners may return an 8.3 alias for TEMP.
  const root = await realpath(await mkdtemp(join(tmpdir(),"mcp-")));
  const inbox = join(root,"inbox");
  await mkdir(inbox);
  await writeFile(join(inbox,"sample.txt"),content);
  const jobs = Array.from({length:4},(_,i)=>({
    id:i ? randomUUID():job_id, workflow:i===3?"hidden.value":workflow, workflow_version:"1", status:"running",
    created_at:new Date().toISOString(), charge:{credits:1,state:"held"}, output:"private-marker", quote:quote_id,
  }));
  const input = {version:upload_id,artifact:{...artifact}};
  const q = {id:quote_id,status:"issued",job:null as string|null,expires_at_unix:Math.floor(Date.now()/1000)+500,
    terms:{workflow,workflow_version:"1",denomination:"lixiviant_credit",amount:1,
      resources:{deadline_ms:500,output_bytes:9000},inputs:{module:{input_names:["request"],options:{}},inputs:[input]}}};
  const state = {submitted:0,cancelled:0,asked:0,choice:"decline",status:"quoted",uploadCount:0,
    rejectedStatus:0, badSeal:false, lostResponse:false, badSchema:false, badMenu:false, unauthorized:false, badContent:false,
    names:["sample.txt"],headers:[] as string[],requests:[] as string[],balanceDenied:false};
  const fake: typeof fetch = async (url, init) => {
    const u = new URL(String(url)), h = new Headers(init?.headers);
    assert.equal(init?.redirect,"error");
    assert.equal(init?.credentials,"omit");
    assert.ok(init?.signal);
    if (u.origin === "https://lixiviant.ai") {
      assert.equal(h.has("authorization"),false);
      return Response.json({schema_version:"1.0",workflow_count:3,workflows:[
        state.badMenu ? {...row,summary:"private-marker"}:row,fixtureRow("demo.two"),{...row,id:"hidden.value"}]});
    }
    assert.equal(u.origin,"https://api.lixiviant.ai");
    if (u.pathname === "/health/ready") {
      assert.ok(!h.has("authorization"));
      return Response.json({status:"ready",commercial_admission:true});
    }
    assert.equal(h.get("authorization"),"Bearer "+key);
    const path = init?.method+" "+u.pathname;
    state.requests.push(path);
    if (state.unauthorized) return Response.json({message:"private-marker"},{status:401});
    switch(path) {
      case "GET /v1/me": return Response.json({scopes:["read","submit"],tenant:"private-marker"});
      case "GET /v1/balance": return state.balanceDenied ? Response.json({},{status:403}) :
        Response.json({available:4,held:1,consumed:2,can_submit_jobs:true,payment_review:false,denomination:"lixiviant_credit"});
      case "GET /v1/workflows/"+workflow: return Response.json({
        workflow:{id:workflow,version:"1"},credits:1,inputs:[{name:"request",max_bytes:1048576,media_type:"application/xml"}],
        max_total_input_bytes:1048576,max_options_bytes:64,request_schema:state.badSchema ? {type:"unreviewed"} : {"contentMediaType": "application/xml", "description": "Upload original UTF-8 or UTF-16 SBML XML, UTF-8 reaction DSL, or a JSON model-input wrapper. The legacy request transport label is application/xml. Use the SHA-256 and byte length of the actual uploaded bytes.", "type": "string"},implementation:"private-marker"});
      case "POST /v1/uploads/profiled": return Response.json({error:{code:"input_profile_unavailable"}},{status:400});
      case "POST /v1/uploads": state.uploadCount++; return Response.json({id:upload_id,max_bytes:100});
      case "PUT /v1/uploads/"+upload_id+"/content":
        assert.equal(h.get("content-encoding"),"identity");
        assert.deepEqual(init?.body,content);
        return new Response(null,{status:204});
      case "POST /v1/uploads/"+upload_id+"/complete":
        assert.deepEqual(JSON.parse(String(init?.body)),artifact);
        return Response.json({version:upload_id,artifact:state.badSeal?{...artifact,bytes:999}:artifact});
      case "POST /v1/quotes":
        assert.deepEqual(JSON.parse(String(init?.body)),{...quoteArgs,options:{}});
        state.headers.push(h.get("idempotency-key")!);
        return Response.json({id:request_id,status:state.status,quote:{id:quote_id},refusal:{code:'input_outside_supported_domain',reason:'invalid_columns',message:'private-marker'}},{headers:{"Retry-After":"300"}});
      case "GET /v1/quote-requests/"+request_id: return Response.json({id:request_id,status:"quoted",quote:{id:quote_id}});
      case "GET /v1/quotes/"+quote_id: return Response.json(q);
      case "POST /v1/jobs":
        assert.deepEqual(JSON.parse(String(init?.body)),{quote:quote_id});
        assert.ok(h.get("idempotency-key"));
        if (state.rejectedStatus) return Response.json({
          code:state.rejectedStatus===402 ? "insufficient_balance" : "account_restricted",message:"private-marker",
        },{status:state.rejectedStatus});
        state.submitted++;q.status="accepted";q.job=job_id;
        if (state.lostResponse) throw new Error("private-marker");
        return Response.json(jobs[0]);
      case "GET /v1/jobs": {
        const after = u.searchParams.get("after");
        return Response.json({jobs:jobs.slice(after?jobs.findIndex(j=>j.id===after)+1:0),next_cursor:null});
      }
      case "GET /v1/jobs/"+job_id: return Response.json(jobs[0]);
      case "POST /v1/jobs/"+job_id+"/cancel":
        state.cancelled++;jobs[0]!.status="cancellation_requested";return Response.json({});
      case "GET /v1/jobs/"+job_id+"/results": return Response.json({artifacts:state.names.map(name=>({name,artifact}))});
      case "GET /v1/jobs/"+job_id+"/artifacts/sample.txt/content":return new Response(state.badContent?"invalid":content);
      default: throw new Error("Unexpected request");
    }
  };
  const server = createPublicServer(fake,Date.now,{key,workspace:mode==="account"?undefined:root,creditLimit});
  const client = new Client({name:"test",version:"1"}, {capabilities:mode==="interactive"?{elicitation:{form:{}}}:{}});
  if (mode==="interactive") client.setRequestHandler(ElicitRequestSchema,async req=>{
    state.asked++;
    const code=req.params.message.match(/type (\d{6}) here/)?.[1];
    if (state.choice==="decline") return {action:"decline"};
    if (state.choice==="change") q.terms.amount++;
    return {action:"accept", content:{approval:state.choice==="wrong"?"wrong":code!}};
  });
  const [s,c] = InMemoryTransport.createLinkedPair();
  await Promise.all([server.connect(s),client.connect(c)]);
  t.after(async()=>{await client.close();await server.close();await rm(root,{recursive:true,force:true});});
  async function call(name:string,args:Record<string,unknown>={},fail=false) {
    const res=await client.callTool({name,arguments:args});
    assert.doesNotMatch(JSON.stringify(res),/private-marker|hidden\.value/);
    assert.ok(!JSON.stringify(res).includes(key));
    assert.equal(Boolean(res.isError),fail, name+" "+JSON.stringify(res.content).slice(0,180));
    if (fail) return {error: (res.content as {text:string}[])[0]!.text};
    const body=JSON.parse((res.content as {text:string}[])[0]!.text);
    assert.deepEqual(res.structuredContent,body);
    return body;
  }
  const prepare=async()=>{await call("upload_input_file",fileArgs);return call("request_quote",quoteArgs);};
  return {call,client,prepare,root,inbox,state,jobs,q,input};
}

test("common language finds supported entries without broadening unrelated queries",()=>{
  const example = { ...row, actions_supported:true, domain:row.module };
  for (const [id,query] of [
    ["proteomics.logical-fdr.v1","false discovery rate"],
    ["proteomics.mnar-sign-test.v1","missing data"],
    ["expression.intake.tsv","check my count table"],
    ["expression.intake.tsv","count matrix"],
  ] as const) {
    const item = {...example,id,title:id==="expression.intake.tsv"?"Count table":"Example"};
    assert.ok(score(item,query)>0);
    assert.equal(score({...item,actions_supported:false},query),0);
  }
  assert.ok(score(example,"XML")>0);
  assert.equal(score(example,"totally unrelated request"),0);
});

test("real menu fingerprint, title and keyword search, tamper and visibility boundaries",async t=>{
  const {call,state,client}=await setup(t);
  assert.equal((await client.listTools()).tools.length,13);
  for(const query of [row.title,workflow,"structure audit","conservation laws","Quantitative Systems Biology"]){
    const list=await call("list_workflows",{query});
    assert.equal(list.total_matching,1);
    assert.equal(list.workflows[0].id,workflow);
  }
  assert.equal((await call("list_workflows",{actions_only:true})).total_matching,1);
  assert.equal((await call("get_workflow_schema",{workflow})).inputs[0].required,true);
  state.badSchema=true;
  await call("get_workflow_schema",{workflow},true);
  await call("upload_input_file",fileArgs,true);
  await call("upload_input_file",{...fileArgs,workflow:"demo.two"},true);
  await call("get_workflow_schema",{workflow:"hidden.value"},true);
  const status=await call("get_service_status");
  assert.equal(status.form_approval,true);
  assert.equal(status.pricing_url,"https://lixiviant.ai/pricing/");
  assert.equal(status.setup_url,"https://lixiviant.ai/docs/mcp/#access");
  const discovery=await call("get_workflow_schema",{workflow:"demo.two"});
  assert.equal(discovery.actions_supported,false);
  assert.match(discovery.scope,/API availability is separate/);
  assert.match(discovery.scope,/Buying credits.*will not enable/);
  const b=await setup(t);b.state.badMenu=true;
  assert.equal((await b.call("list_workflows")).total_matching,1);
  assert.equal(state.uploadCount,0);
});

test("account mode omits writes, filters account data, reports missing scope and suppresses remote errors",async t=>{
  const {client,call,state}=await setup(t,"account");
  const tools=(await client.listTools()).tools;
  assert.equal(tools.length,8);
  assert.ok(tools.every(t=>t.annotations?.readOnlyHint));
  await call("accept_quote",pay,true);
  assert.equal((await call("get_account_balance")).available,4);
  state.balanceDenied=true;
  const hidden=await call("get_account_balance");
  assert.equal(hidden.balance_visible,false);
  assert.match(hidden.next,/billing:read/);
  state.unauthorized=true;
  await call("get_account_balance",{},true);
});

test("partial pages continue after the last displayed job without skipping or revealing unpublished metadata",async t=>{
  const {call,jobs}=await setup(t);
  const first=await call("list_jobs",{limit:2});
  const second=await call("list_jobs",{limit:2,after:first.next_after});
  assert.deepEqual(first.jobs.concat(second.jobs).map((j:{id:string})=>j.id),jobs.map(j=>j.id));
  assert.equal(second.next_after,null);
  assert.equal(second.jobs[1].actions_supported,false);
});

test("blocked input names, links, bad seals and unrelated uploads cannot reach a quote",async t=>{
  const {call,state,inbox}=await setup(t);
  for(const file_path of ["../sample.txt","..\\sample.txt","aux.txt","a:b","/etc/passwd",".env","NUL","a."]){
    await call("upload_input_file",{...fileArgs,file_path},true);
  }
  if(process.platform!=="win32"){
    await symlink(join(inbox,"sample.txt"),join(inbox,"linked"));
    await call("upload_input_file",{...fileArgs,file_path:"linked"},true);
  }
  await link(join(inbox,"sample.txt"),join(inbox,"other"));
  await call("upload_input_file",fileArgs,true);
  assert.equal(state.uploadCount,0);
  await rm(join(inbox,"other"));
  state.badSeal=true;
  await call("upload_input_file",fileArgs,true);
  await call("request_quote",quoteArgs,true);
  assert.equal(state.requests.includes("POST /v1/quotes"),false);
});

test("free quote polling, stable retries, refusal and mismatched input receipt",async t=>{
  const {call,state,input,prepare}=await setup(t);
  state.status="queued";
  assert.equal((await prepare()).retry_after_seconds,300);
  assert.equal((await call("get_quote",{request_id})).quote_id,quote_id);
  state.status="refused";
  const refusal=await call("request_quote",quoteArgs);
  assert.equal(refusal.charged,false);
  assert.equal(refusal.reason,"invalid_columns");
  assert.match(refusal.next,/identifier column/);
  assert.ok(state.headers[0] && state.headers[0]===state.headers[1]);
  state.status="quoted";input.artifact.sha256=sha("tampered");
  await call("request_quote",quoteArgs,true);
  assert.equal(state.submitted,0);
  assert.equal(delay(new Headers({"retry-after":"2"})),2);
  assert.ok(delay(new Headers({"retry-after":new Date(Date.now()+60000).toUTCString()}))>=58);
});

test("no approval on missing flag, price mismatch, unsupported client, zero cap or expired quote",async t=>{
  for(const [mode,cap] of [["headless",1],["interactive",0],["interactive",1]] as const){
    const {prepare,call,state,q}=await setup(t,mode,cap);
    await prepare();
    await call("accept_quote",{quote_id,expected_credits:1},true);
    await call("accept_quote",{...pay,expected_credits:0},true);
    if(mode==="interactive"&&cap)q.expires_at_unix=1;
    await call("accept_quote",pay,true);
    assert.equal(state.submitted+state.asked,0);
  }
});

test("decline, wrong form response and changed quote all block submission",async t=>{
  const {prepare,call,state}=await setup(t);
  await prepare();
  for(const choice of ["decline","wrong","change"]){
    state.choice=choice;await call("accept_quote",pay,true);
  }
  assert.equal(state.asked,3);
  assert.equal(state.submitted,0);
});

test("explicit approval, lost response recovery and duplicate acceptance never submit twice",async t=>{
  for(const lost of [true,false]){
    const {prepare,call,state}=await setup(t);
    await prepare();state.choice="approve";state.lostResponse=lost;
    assert.equal((await call("accept_quote",pay)).job_id,job_id);
    assert.equal((await call("accept_quote",pay)).already_accepted,true);
    assert.equal(state.submitted,1);assert.equal(state.asked,1);
  }
});

test("explicit payment and access refusals remain distinct from a lost response",async t=>{
  const {prepare,call,state}=await setup(t);
  await prepare();
  state.choice="approve";
  for(const status of [402,403,429]){
    state.rejectedStatus=status;
    const {error}=await call("accept_quote",pay,true);
    assert.match(error, status===402 ? /Insufficient available credits.*declined.*get_quote/ : new RegExp("HTTP "+status));
    assert.doesNotMatch(error,/unconfirmed/);
    assert.equal((await call("get_quote",{quote_id})).status,"issued");
  }
  assert.equal(state.submitted,0);
  assert.equal(state.asked,3);
});

test("cancel requires approval and distinguishes pending hold from release",async t=>{
  const {call,state}=await setup(t);
  await call("cancel_job",cancel,true);
  assert.equal(state.cancelled,0);
  state.choice="approve";
  const after=await call("cancel_job",cancel);
  assert.equal(after.status,"cancellation_requested");
  assert.equal(after.credit_hold_released,false);
  await call("cancel_job",cancel);
  assert.equal(state.cancelled,1);
});

test("download rejects collisions and traversal, cleans a corrupt batch, and never overwrites files",async t=>{
  const {call,state,root,jobs}=await setup(t);
  await call("list_results",{job_id},true);
  jobs[0]!.status="succeeded";
  for(const names of [["../file"],["sample.txt","SAMPLE.txt"],["nul.txt"]]){
    state.names=names;await call("download_results",{job_id},true);
  }
  state.names=["sample.txt"];state.badContent=true;
  await call("download_results",{job_id},true);
  assert.deepEqual(await readdir(root),["inbox"]);
  state.badContent=false;
  const a=await call("download_results",{job_id}),b=await call("download_results",{job_id});
  assert.notEqual(a.directory,b.directory);
  assert.deepEqual(await readFile(join(root,a.directory,"sample.txt")),content);
});
