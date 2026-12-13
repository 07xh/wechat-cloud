import test from "node:test";
import assert from "node:assert/strict";
import {processAttachment} from "../src/attachment-writeback.js";
function setup(){
  const item={id:"fixed",marker:"att:fixed",taskId:"task",projectId:"project",status:"pending",lease:"lease",leaseExpiresAt:9999999999};
  const log=[], comments=[];
  let attempt=false;
  const relay={claim:async()=>({...item}),read:async()=>new Uint8Array([1]),review:async()=>log.push("review"),
    beginComment:async()=>!attempt && (attempt=true), verify:async(_id,d)=>{assert.equal(d.commentId,"c1");log.push("verify");},
    cleanup:async()=>log.push("cleanup")};
  const tasks={read:async()=>({id:"task",projectId:"project",content:"Keep this"}),
    listComments:async()=>[...comments],addComment:async(_p,_t,title)=>{comments.push({title,id:"c1"});log.push("comment");}};
  return {args:{item,relay,tasks,summarize:async()=>"Print one copy.",matchSource:async()=>true},log,comments};
}
test("writes one comment and never edits the body",async()=>{
  const {args,log,comments}=setup();
  assert.deepEqual(await processAttachment(args),{status:"cleaned"});
  assert.deepEqual(log,["comment","verify","cleanup"]);
  assert.match(comments[0].title,/Print one copy/);
});
test("comment accepted then response lost: read back before cleanup, never post twice",async()=>{
  const {args,log}=setup();
  const add=args.tasks.addComment;
  args.tasks.addComment=async(...a)=>{await add(...a);throw Error("lost response");};
  assert.deepEqual(await processAttachment(args),{status:"cleaned"});
  assert.deepEqual(log,["comment","verify","cleanup"]);
});
test("ambiguous send with no visible comment: future attempts do not POST or delete",async()=>{
  const {args,log}=setup();
  args.tasks.addComment=async()=>{log.push("attempt");throw Error("timeout");};
  for(let i=0;i<2;i++) assert.deepEqual(await processAttachment(args),{status:"comment_unconfirmed"});
  assert.deepEqual(log,["attempt"]);
});
test("ambiguous association or duplicate comments require review",async()=>{
  const {args,log,comments}=setup();
  comments.push({id:"x",title:"att:fixed"},{id:"y",title:"att:fixed"});
  assert.deepEqual(await processAttachment(args),{status:"needs_confirm"});
  assert.deepEqual(log,["review"]);
});
test("already verified does not access task or comments",async()=>{
  const {args,log}=setup();args.item.status="writeback_verified";
  assert.deepEqual(await processAttachment(args),{status:"cleaned"});assert.deepEqual(log,["cleanup"]);
});
