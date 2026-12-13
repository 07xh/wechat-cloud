// Trusted Dot-side orchestration. The adapter must supply exact task and comment reads.
export async function processAttachment({item,relay,tasks,summarize,matchSource,clock=Date.now}) {
  if(item.status==="writeback_verified"){await relay.cleanup(item.id);return {status:"cleaned"};}
  if(item.status!=="pending")return {status:item.status};
  const a=await relay.claim(item.id);
  const key=[a.projectId,a.taskId];
  const review=async()=>{await relay.review(a.id,{lease:a.lease});return {status:"needs_confirm"};};
  const valid=t=>t?.id===a.taskId&&t?.projectId===a.projectId;
  const find=async()=>{
    const comments=await tasks.listComments(...key);
    if(!Array.isArray(comments))throw Error("attachment_comment_list_unavailable");
    return comments.filter(c=>typeof c?.id==="string"&&c.id&&typeof c.title==="string"&&c.title.split(/\r?\n/).includes(a.marker));
  };
  const before=await tasks.read(...key);
  if(!valid(before)||!await matchSource(before,a))return review();
  let found=await find();
  if(found.length>1)return review();
  if(!found.length){
    if(a.commentAttempted)return {status:"comment_unconfirmed"};
    const bytes=await relay.read(a.id,a.lease);
    const summary=await summarize(bytes,{id:a.id});
    if(typeof summary!=="string"||!summary.trim()||summary.includes(a.marker))return review();
    const title="附件摘要：\n"+summary.trim()+"\n"+a.marker;
    if(title.length>1024)return review();
    if(Math.floor(clock()/1000)+15>=a.leaseExpiresAt)throw Error("attachment_lease_near_expiry");
    // Reserve the *one* submission before making the external call. If its outcome is
    // ambiguous, only read back on later runs; never assume absence proves failure.
    if(!await relay.beginComment(a.id,{lease:a.lease}))return {status:"comment_unconfirmed"};
    try { await tasks.addComment(...key,title); } catch { /* reconcile through readback */ }
    found=await find();
    if(found.length>1)return review();
    if(!found.length)return {status:"comment_unconfirmed"};
  }
  const verified=await tasks.read(...key);
  if(!valid(verified)||!await matchSource(verified,a))return review();
  await relay.verify(a.id,{lease:a.lease,projectId:a.projectId,taskId:a.taskId,marker:a.marker,commentId:found[0].id});
  await relay.cleanup(a.id);
  return {status:"cleaned"};
}
