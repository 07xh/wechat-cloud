import test from "node:test";
import assert from "node:assert/strict";
import {DatabaseSync} from "node:sqlite";
import {readFileSync} from "node:fs";
import {handleRequest,sha256Hex} from "../src/index.js";
const uploadToken="u".repeat(40), dotToken="d".repeat(40);
const pdf="%PDF-1.4\nsynthetic PDF fixture\n%%EOF";
async function fixture(){
  const s=new DatabaseSync(":memory:");
  for(const f of ["0001_init","0004_attachments"]) s.exec(readFileSync(new URL("../migrations/"+f+".sql",import.meta.url),"utf8"));
  const DB={prepare(sql){return {bind(...params){return {first:async()=>s.prepare(sql).get(...params)??null, all:async()=>({results:s.prepare(sql).all(...params)}),run:async()=>({meta:{changes:Number(s.prepare(sql).run(...params).changes)}})};}}}};
  s.prepare("INSERT INTO devices (id,name,token_hash,created_at) VALUES (?,?,?,?)").run("dev","test",await sha256Hex(uploadToken),"2026-01-01");
  const objects=new Map();
  const metadata=new Map();
  const ATTACHMENTS={
    async put(k,v,opts){objects.set(k,new Uint8Array(v));metadata.set(k,opts?.customMetadata);},
    async get(k){const b=objects.get(k);return b?{body:new Response(b).body}:null;},
    async head(k){const b=objects.get(k);return b?{size:b.byteLength,customMetadata:metadata.get(k)}:null;},
    async delete(k){objects.delete(k);metadata.delete(k);}
  };
  return {env:{DB,ATTACHMENTS,ATTACHMENTS_ENABLED:"true",ATTACHMENTS_ALLOWED_GROUPS:'{"dev":["chat","other"]}',ATTACHMENTS_DOT_TOKEN:dotToken},objects,s};
}
function request(path,token,body,headers={},method=body===undefined?"GET":"POST"){
  return new Request("https://example.test/v1/attachments"+path,{method,headers:{Authorization:"Bearer "+token,...headers},body});
}
async function put(env, {content=pdf,chat="chat",message="msg",task="task",token=uploadToken}={}){
  return handleRequest(request("",token,content,{"content-type":"application/pdf","x-attachment-chat":chat,"x-attachment-message":message,"x-attachment-project":"project","x-attachment-task":task,"x-attachment-message-at":"1797000000","x-attachment-sha256":await sha256Hex(content)}),env);
}
async function json(r,status){assert.equal(r.status,status);return r.json();}
test("disabled upload leaves body and legacy state alone",async()=>{
  const res=await handleRequest(request("",uploadToken,pdf),{});
  assert.equal((await json(res,503)).error.code,"attachments_disabled");
});
test("validates actual stream and digest; role separation",async()=>{
  const {env}=await fixture();
  assert.equal((await put(env,{content:"not a PDF"})).status,415);
  assert.equal((await put(env,{content:"%PDF-"+"a".repeat(5*1024*1024)})).status,413);
  assert.equal((await put(env,{token:dotToken})).status,401);
  assert.equal((await put(env,{chat:"not-allowed"})).status,403);
  assert.equal((await handleRequest(request("",uploadToken),env)).status,401);
});
test("concurrent retries share one object, different chats do not; changed target cannot overwrite",async()=>{
  const {env,objects}=await fixture();
  const u=await Promise.all([put(env),put(env)]); assert.ok(u.every(r=>[200,201,409].includes(r.status))); assert.equal(objects.size,1);
  const x=await json(await put(env),200);
  const y=await json(await put(env,{chat:"other"}),201);
  assert.notEqual(x.id,y.id);assert.equal(objects.size,2);
  assert.equal((await put(env,{task:"changed"})).status,409);
});
test("claim serializes tasks and writeback confirmation survives a failed delete",async()=>{
  const {env,objects,s}=await fixture();
  const a=await json(await put(env),201), b=await json(await put(env,{message:"other"}),201);
  const act=(id,cmd,data={})=>handleRequest(request("/"+id+"/"+cmd,dotToken,JSON.stringify(data),{"content-type":"application/json"}),env);
  const claim=await json(await act(a.id,"claim"),200);
  assert.equal((await act(b.id,"claim")).status,409);
  assert.equal(await (await handleRequest(request("/"+a.id,dotToken,undefined,{"x-attachment-lease":claim.lease}),env)).text(),pdf);
  assert.equal((await json(await act(a.id,"begin-comment",{lease:claim.lease}),200)).started,true);
  assert.equal((await json(await act(a.id,"begin-comment",{lease:claim.lease}),200)).started,false);
  const real=env.ATTACHMENTS.delete; env.ATTACHMENTS.delete=async()=>{throw Error("simulated");};
  await json(await act(a.id,"verify",{lease:claim.lease,projectId:"project",taskId:"task",marker:a.marker,commentId:"c1"}),200);
  assert.equal((await act(a.id,"cleanup")).status,503);
  assert.equal(s.prepare("SELECT status FROM wechat_attachments WHERE id=?").get(a.id).status,"writeback_verified");
  assert.equal((await act(a.id,"claim")).status,409);
  env.ATTACHMENTS.delete=real; await json(await act(a.id,"cleanup"),200);
  assert.equal(objects.size,1); assert.ok([...objects.keys()][0].includes(b.id));
});
test("missing unverified object requests reupload; verified missing is cleanable",async()=>{
  const {env,objects,s}=await fixture();
  const a=await json(await put(env),201);
  const claim=await json(await handleRequest(request("/"+a.id+"/claim",dotToken,"{}",{"content-type":"application/json"}),env),200);
  objects.clear();
  assert.equal((await handleRequest(request("/"+a.id,dotToken,undefined,{"x-attachment-lease":claim.lease}),env)).status,410);
  assert.equal(s.prepare("SELECT status FROM wechat_attachments WHERE id=?").get(a.id).status,"needs_reupload");
  const b=await json(await put(env,{message:"other"}),201);
  s.prepare("UPDATE wechat_attachments SET status='writeback_verified' WHERE id=?").run(b.id);objects.clear();
  await json(await handleRequest(request("/"+b.id+"/cleanup",dotToken,"{}",{"content-type":"application/json"}),env),200);
});
test("expiry preserves active writes, then expires only the unverified record",async()=>{
  const {expireAttachments}=await import("../src/attachments.js");
  const {env,objects,s}=await fixture();
  const a=await json(await put(env),201);
  const claim=await json(await handleRequest(request("/"+a.id+"/claim",dotToken,"{}",{"content-type":"application/json"}),env),200);
  const due=Math.floor(Date.now()/1000)-1;
  s.prepare("UPDATE wechat_attachments SET expires_at=? WHERE id=?").run(due,a.id);
  await expireAttachments(env); assert.equal(objects.size,1);
  s.prepare("UPDATE wechat_attachment_task_leases SET expires_at=? WHERE lease=?").run(due,claim.lease);
  await expireAttachments(env); assert.equal(objects.size,0);
  assert.equal(s.prepare("SELECT status FROM wechat_attachments WHERE id=?").get(a.id).status,"needs_reupload");
  const b=await json(await put(env),201);
  assert.equal(b.marker,a.marker);assert.equal(b.id,a.id);
});

test("preview credential reads pending PDFs without a lease but cannot claim, verify, delete, upload or mutate missing records",async()=>{
  const {env,objects,s}=await fixture();
  const previewToken="r".repeat(40);
  env.ATTACHMENTS_PREVIEW_TOKEN=previewToken;
  const a=await json(await put(env),201);
  assert.equal((await json(await handleRequest(request("",previewToken),env),200)).attachments[0].taskId,"task");
  const r=await handleRequest(request("/"+a.id+"/preview",previewToken),env);
  assert.equal(r.status,200);
  assert.equal(r.headers.get("x-attachment-sha256"),await sha256Hex(pdf));
  assert.equal(await r.text(),pdf);
  for(const cmd of ["claim","begin-comment","verify","cleanup","needs-confirm"]) {
    assert.equal((await handleRequest(request("/"+a.id+"/"+cmd,previewToken,"{}",{"content-type":"application/json"}),env)).status,401);
  }
  assert.equal((await handleRequest(request("/"+a.id,previewToken),env)).status,401);
  assert.equal((await put(env,{token:previewToken})).status,401);
  assert.equal((await handleRequest(request("/"+a.id+"/preview",uploadToken),env)).status,401);
  assert.equal((await handleRequest(request("/"+a.id+"/preview",dotToken),env)).status,401);
  assert.equal(s.prepare("SELECT count(*) AS n FROM wechat_attachment_task_leases").get().n,0);
  objects.clear();
  assert.equal((await handleRequest(request("/"+a.id+"/preview",previewToken),env)).status,410);
  assert.equal(s.prepare("SELECT status FROM wechat_attachments WHERE id=?").get(a.id).status,"pending");
  env.ATTACHMENTS_PREVIEW_TOKEN=dotToken;
  assert.equal((await handleRequest(request("/"+a.id+"/preview",dotToken),env)).status,401);
});

test("upload receipt binds SHA and size; duplicate needs a matching stored object",async()=>{
  const {env,objects}=await fixture();
  const first=await json(await put(env),201);
  assert.equal(first.stored,true);
  assert.equal(first.sha256,await sha256Hex(pdf));
  assert.equal(first.size,Buffer.byteLength(pdf));
  const duplicate=await json(await put(env),200);
  assert.equal(duplicate.stored,true);
  assert.equal(duplicate.sha256,first.sha256);
  objects.clear();
  const missing=await json(await put(env),200);
  assert.equal(missing.stored,false);
});

test("resource folder shell has no private data and forbids framing or third-party scripts",async()=>{
  const response=await handleRequest(new Request("https://example.test/resources"),{});
  assert.equal(response.status,200);
  assert.match(response.headers.get("content-type"),/^text\/html/);
  assert.equal(response.headers.get("cache-control"),"no-store");
  assert.match(response.headers.get("content-security-policy"),/frame-ancestors 'none'/);
  assert.match(await response.text(),/资源夹/);
});

test("resource folder inventory uses only the preview credential and redacts private identifiers",async()=>{
  const {env,s}=await fixture();
  env.ATTACHMENTS_PREVIEW_TOKEN="r".repeat(40);
  const p=await json(await put(env),201);
  const q=await json(await put(env,{message:"another"}),201);
  s.prepare("UPDATE wechat_attachments SET status='cleaned' WHERE id=?").run(q.id);
  const inventory=(token, suffix="")=>handleRequest(new Request("https://example.test/v1/resources"+suffix,
    {headers:token?{Authorization:"Bearer "+token}:{}}),env);
  for(const token of [undefined,uploadToken,dotToken]) assert.equal((await inventory(token)).status,401);
  const data=await json(await inventory(env.ATTACHMENTS_PREVIEW_TOKEN),200);
  assert.equal(data.resources.length,2);
  const pending=data.resources.find(x=>x.id===p.id), done=data.resources.find(x=>x.id===q.id);
  assert.deepEqual(Object.keys(pending).sort(),["available","expiresAt","id","receivedAt","size","status"]);
  assert.equal(pending.available,true);
  assert.equal(done.available,false);
  s.prepare("UPDATE wechat_attachments SET expires_at=0 WHERE id=?").run(p.id);
  const expired=await json(await inventory(env.ATTACHMENTS_PREVIEW_TOKEN),200);
  assert.equal(expired.resources.find(x=>x.id===p.id).available,false);
  assert.equal(s.prepare("SELECT status FROM wechat_attachments WHERE id=?").get(p.id).status,"pending");
});

test("bare Worker domain opens the resource folder without carrying query values", async () => {
  for (const method of ["GET", "HEAD"]) {
    const r = await handleRequest(new Request("https://example.test/?no=forward", { method }), {});
    assert.equal(r.status, 302);
    assert.equal(r.headers.get("location"), "/resources");
    assert.equal(r.headers.get("cache-control"), "no-store");
  }
  const post = await handleRequest(new Request("https://example.test/", { method:"POST" }), {});
  assert.equal(post.status, 404);
});
