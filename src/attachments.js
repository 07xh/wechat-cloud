export class AttachmentError extends Error {
  constructor(status, code) { super(code); this.status = status; this.code = code; }
}
const fail = (status, code) => { throw new AttachmentError(status, code); };
const MAX = 5 * 1024 * 1024;
const RETENTION = 7 * 24 * 3600;
const UPLOAD_LEASE = 300;
const TASK_LEASE = 300;
const now = () => Math.floor(Date.now() / 1000);
const hex = async (bytes) => Array.from(new Uint8Array(await crypto.subtle.digest("SHA-256", bytes)), x => x.toString(16).padStart(2, "0")).join("");
const str = new TextEncoder();
export const validPreviewToken = (env, deps, token) => !!env.ATTACHMENTS_PREVIEW_TOKEN &&
  !deps.constantTimeEqual(env.ATTACHMENTS_PREVIEW_TOKEN, env.ATTACHMENTS_DOT_TOKEN ?? "") &&
  deps.constantTimeEqual(token, env.ATTACHMENTS_PREVIEW_TOKEN);
const info = (r) => ({ id:r.id, status:r.status, marker:r.marker, projectId:r.ticktick_project_id,
  taskId:r.ticktick_task_id, commentAttempted:r.comment_attempt_at!=null, sourceMessageAt:r.source_message_at, expiresAt:r.expires_at, size:r.size_bytes });
const MAX_HINT = 128;

async function readBounded(request, max) {
  const length = request.headers.get("content-length");
  if (length !== null && Number(length) > max) fail(413, "body_too_large");
  if (!request.body) fail(400, "body_required");
  const reader = request.body.getReader();
  const chunks = [];
  let size = 0;
  try {
    for (;;) {
      const {done,value} = await reader.read();
      if (done) break;
      size += value.length;
      if (size > max) { await reader.cancel().catch(() => {}); fail(413, "body_too_large"); }
      chunks.push(value);
    }
  } finally { reader.releaseLock(); }
  const bytes = new Uint8Array(size);
  let i = 0;
  for (const c of chunks) { bytes.set(c, i); i += c.length; }
  return bytes;
}
function hint(request, name) {
  const value = request.headers.get("x-attachment-"+name);
  if (!value || !/^[A-Za-z0-9_@.:-]+$/.test(value) || value.length > MAX_HINT) fail(400,"invalid_attachment_metadata");
  return value;
}
async function acknowledgement(request) {
  if (request.headers.get("content-type")?.split(";")[0] !== "application/json") fail(415,"json_required");
  const raw = await readBounded(request, 2048);
  try {
    const body = JSON.parse(new TextDecoder().decode(raw));
    if (!body || typeof body !== "object" || Array.isArray(body)) fail(400,"invalid_ack");
    return body;
  } catch { fail(400,"invalid_ack"); }
}

export async function attachmentRoute(request, env, deps) {
  const { pathname } = new URL(request.url);
  const relative = pathname.slice("/v1/attachments".length);
  const upload = relative === "" && request.method === "POST";
  if (upload && env.ATTACHMENTS_ENABLED !== "true") fail(503,"attachments_disabled");
  const method = request.method;
  const match = /^\/([0-9a-f-]{36})(?:\/(claim|verify|cleanup|needs-confirm|begin-comment|preview))?$/.exec(relative);
  const list = relative === "" && method === "GET";
  if (!upload && !list && (!match || (["claim","verify","cleanup","needs-confirm","begin-comment"].includes(match[2]) ? method !== "POST" : method !== "GET"))) fail(404,"not_found");
  const device = upload ? await deps.requireDevice(request, env) : null;
  const token=upload?"":deps.bearer(request);
  const preview=match?.[2]==="preview";
  const previewReader=(list||preview) && validPreviewToken(env,deps,token);
  if (preview ? !previewReader : !upload && !previewReader && (!env.ATTACHMENTS_DOT_TOKEN || !deps.constantTimeEqual(token,env.ATTACHMENTS_DOT_TOKEN))) fail(401,"attachment_reader_unauthorized");
  const db = deps.dbFor(env);
  const bucket = env.ATTACHMENTS;
  if (!bucket) fail(503,"attachment_storage_not_configured");
  const sql = (statement,...parameters) => db.prepare(statement).bind(...parameters);
  const row = id => sql("SELECT * FROM wechat_attachments WHERE id=?",id).first();
  const changes = result => Number(result.meta?.changes ?? 0);
  const wrap = (payload,status=200) => ({payload,status});
  const time = now();
  if (upload) {
    const chat=hint(request,"chat"), msg=hint(request,"message"), project=hint(request,"project"), task=hint(request,"task");
    let groups;
    try {
      const all = JSON.parse(env.ATTACHMENTS_ALLOWED_GROUPS || "{}");
      groups = Object.hasOwn(all, device.id) && all[device.id];
    } catch { fail(503,"attachment_scope_not_configured"); }
    if (!Array.isArray(groups) || !groups.includes(chat)) fail(403,"attachment_group_not_allowed");
    const messageAt=Number(hint(request,"message-at"));
    if(!Number.isSafeInteger(messageAt)||messageAt<=0||messageAt>time+300) fail(400,"invalid_attachment_metadata");
    const expected=hint(request,"sha256");
    if(!/^[0-9a-f]{64}$/.test(expected)) fail(400,"invalid_attachment_metadata");
    if(request.headers.get("content-type")?.split(";")[0]!=="application/pdf") fail(415,"pdf_required");
    const bytes=await readBounded(request,MAX);
    if(bytes.length<5||String.fromCharCode(...bytes.subarray(0,5))!=="%PDF-") fail(415,"pdf_required");
    const sha=await hex(bytes);
    if(sha!==expected) fail(422,"attachment_hash_mismatch");
    const dedup=await hex(str.encode(JSON.stringify([device.id,chat,msg,sha])));
    const id=crypto.randomUUID();
    const generation=crypto.randomUUID();
    let key="tmp/"+id+"/"+generation+".pdf";
    let lease=changes(await sql(`INSERT INTO wechat_attachments
      (id,dedup_key,device_id,chat_id,msg_id,source_message_at,file_sha256,size_bytes,r2_key,ticktick_project_id,ticktick_task_id,marker,status,created_at,expires_at,upload_until)
      VALUES(?,?,?,?,?,?,?,?,?,?,?,?, 'uploading',?,?,?) ON CONFLICT(dedup_key) DO NOTHING`,
      id,dedup,device.id,chat,msg,messageAt,sha,bytes.length,key,project,task,"att:"+id,time,time+RETENTION,time+UPLOAD_LEASE).run());
    let current=await sql("SELECT * FROM wechat_attachments WHERE dedup_key=?",dedup).first();
    if (current.ticktick_project_id!==project || current.ticktick_task_id!==task) fail(409,"attachment_target_conflict");
    if (!lease) {
      key="tmp/"+current.id+"/"+generation+".pdf";
      lease=changes(await sql(`UPDATE wechat_attachments SET status='uploading',r2_key=?,upload_until=?,expires_at=?,last_error=NULL
        WHERE id=? AND (status='needs_reupload' OR (status='uploading' AND upload_until<=?))`,
        key,time+UPLOAD_LEASE,time+RETENTION,current.id,time).run());
      if (!lease) {
        current=await row(current.id);
        if(current.status==="uploading") fail(409,"attachment_upload_in_progress");
        // A duplicate row alone cannot prove that the object still exists.
        let stored=false;
        try {
          const existing=await bucket.head(current.r2_key);
          stored=!!existing && existing.size===current.size_bytes
            && existing.customMetadata?.sha256===current.file_sha256;
        } catch { /* keep an unverified receipt */ }
        return wrap({...info(current),duplicate:true,sha256:current.file_sha256,stored});
      }
    }
    try { await bucket.put(key, bytes, {httpMetadata:{contentType:"application/pdf"},customMetadata:{sha256:sha}}); }
    catch { await sql("UPDATE wechat_attachments SET upload_until=0 WHERE id=? AND r2_key=? AND status='uploading'",current.id,key).run(); fail(503,"attachment_upload_failed"); }
    const committed=changes(await sql("UPDATE wechat_attachments SET status='pending',upload_until=NULL WHERE id=? AND r2_key=? AND status='uploading'",current.id,key).run());
    if(!committed) { await bucket.delete(key).catch(()=>{}); fail(409,"attachment_upload_lease_lost"); }
    return wrap({...info(await row(current.id)),sha256:sha,stored:true},201);
  }
  if (list) {
    const {results}=await sql(`SELECT * FROM wechat_attachments WHERE status='writeback_verified'
      OR (status='pending' AND expires_at>?) ORDER BY status='writeback_verified' DESC,created_at LIMIT 50`,time).all();
    return wrap({attachments:results.map(info)});
  }
  const id=match[1];
  const op=match[2];
  let r=await row(id);
  if(!r) fail(404,"attachment_not_found");
  if(preview){
    if(r.status!=="pending"||r.expires_at<=time) fail(410,"attachment_preview_unavailable");
    const obj=await bucket.get(r.r2_key);
    if(!obj) fail(410,"attachment_object_missing");
    return {body:obj.body,size:r.size_bytes,sha256:r.file_sha256};
  }
  const release=lease=>sql("DELETE FROM wechat_attachment_task_leases WHERE attachment_id=? AND lease=?",id,lease).run();
  const active=lease=>sql("SELECT lease FROM wechat_attachment_task_leases WHERE attachment_id=? AND lease=? AND expires_at>?",id,lease ?? "",now()).first();
  if(op==="cleanup"){
    if(r.status==="cleaned")return wrap(info(r));
    if(r.status!=="writeback_verified")fail(409,"writeback_not_verified");
    try{await bucket.delete(r.r2_key);}catch{fail(503,"attachment_cleanup_failed");}
    await sql("UPDATE wechat_attachments SET status='cleaned',cleaned_at=? WHERE id=? AND status='writeback_verified'",now(),id).run();
    return wrap(info(await row(id)));
  }
  if(op==="claim"){
    if(r.status!=="pending") fail(409,"attachment_not_pending");
    if(r.expires_at<=time) fail(410,"attachment_expired");
    const lease=crypto.randomUUID();
    const scope=JSON.stringify([r.ticktick_project_id,r.ticktick_task_id]);
    const deadline=time+TASK_LEASE;
    const acquired=changes(await sql(`INSERT INTO wechat_attachment_task_leases(task_id,attachment_id,lease,expires_at)
      SELECT ?,id,?,? FROM wechat_attachments WHERE id=? AND status='pending' AND expires_at>?
      ON CONFLICT(task_id) DO UPDATE SET attachment_id=excluded.attachment_id,lease=excluded.lease,expires_at=excluded.expires_at
      WHERE wechat_attachment_task_leases.expires_at<=?`,scope,lease,deadline,id,time,time).run());
    if(!acquired) fail(409,"attachment_task_busy");
    return wrap({...info(r),lease,leaseExpiresAt:deadline});
  }
  if(!op){
    const lease=request.headers.get("x-attachment-lease");
    if(r.status!=="pending"||!await active(lease)) fail(409,"attachment_lease_required");
    if(r.expires_at<=time) fail(410,"attachment_expired");
    const obj=await bucket.get(r.r2_key);
    if(!obj){
      await sql(`UPDATE wechat_attachments SET status='needs_reupload',last_error='object_missing'
        WHERE id=? AND status='pending' AND r2_key=? AND EXISTS
        (SELECT 1 FROM wechat_attachment_task_leases WHERE attachment_id=? AND lease=? AND expires_at>?)`,id,r.r2_key,id,lease,now()).run();
      await release(lease);
      fail(410,"attachment_object_missing");
    }
    return {body:obj.body,size:r.size_bytes};
  }
  const body=await acknowledgement(request);
  const lease=typeof body.lease==="string"?body.lease:"";
  if(op==="verify" && (body.marker!==r.marker||body.taskId!==r.ticktick_task_id||body.projectId!==r.ticktick_project_id)) fail(409,"attachment_ack_mismatch");
  if(op==="verify" && ["writeback_verified","cleaned"].includes(r.status)) {
    if(body.commentId!==r.verified_comment_id) fail(409,"attachment_comment_receipt_mismatch");
    return wrap(info(r));
  }
  if(r.status!=="pending"||!await active(lease)) fail(409,"attachment_lease_required");
  if(op==="begin-comment"){
    const reserved=await sql(`UPDATE wechat_attachments SET comment_attempt_at=?
      WHERE id=? AND status='pending' AND comment_attempt_at IS NULL AND expires_at>?
        AND EXISTS (SELECT 1 FROM wechat_attachment_task_leases WHERE attachment_id=? AND lease=? AND expires_at>?)`,
      now(),id,now(),id,lease,now()).run();
    return wrap({started:!!changes(reserved)});
  }
  if(op==="verify" && (!r.comment_attempt_at || typeof body.commentId!=="string" || !/^[A-Za-z0-9_-]{1,128}$/.test(body.commentId))) fail(409,"attachment_comment_receipt_required");
  const update=op==="verify"
    ? await sql(`UPDATE wechat_attachments SET status='writeback_verified',verified_at=?,verified_comment_id=?
      WHERE id=? AND status='pending' AND EXISTS (SELECT 1 FROM wechat_attachment_task_leases WHERE attachment_id=? AND lease=? AND expires_at>?)`,now(),body.commentId,id,id,lease,now()).run()
    : await sql(`UPDATE wechat_attachments SET status='needs_confirm',last_error='task_conflict'
      WHERE id=? AND status='pending' AND EXISTS (SELECT 1 FROM wechat_attachment_task_leases WHERE attachment_id=? AND lease=? AND expires_at>?)`,id,id,lease,now()).run();
  if(!changes(update))fail(409,"attachment_lease_lost");
  await release(lease);
  return wrap(info(await row(id)));
}

export async function expireAttachments(env) {
  if(!env.DB||!env.ATTACHMENTS)return;
  const time=now();
  const {results}=await env.DB.prepare(`SELECT id,r2_key,status FROM wechat_attachments a
    WHERE (a.status='writeback_verified' OR ((a.status IN ('pending','needs_confirm','uploading') OR (a.status='needs_reupload' AND a.upload_until IS NOT -1)) AND a.expires_at<=?))
    AND NOT EXISTS (SELECT 1 FROM wechat_attachment_task_leases l WHERE l.attachment_id=a.id AND l.expires_at>?)
    ORDER BY a.expires_at LIMIT 50`).bind(time,time).all();
  for(const a of results){
    if(a.status==="writeback_verified"){
      try{await env.ATTACHMENTS.delete(a.r2_key);}catch{continue;}
      await env.DB.prepare("UPDATE wechat_attachments SET status='cleaned',cleaned_at=? WHERE id=? AND status='writeback_verified'").bind(now(),a.id).run();
      continue;
    }
    const out=await env.DB.prepare(`UPDATE wechat_attachments SET status='needs_reupload', last_error='attachment_expired'
      WHERE id=? AND r2_key=? AND status IN ('pending','needs_confirm','uploading') AND expires_at<=?
        AND NOT EXISTS (SELECT 1 FROM wechat_attachment_task_leases WHERE attachment_id=? AND expires_at>?)`)
      .bind(a.id,a.r2_key,time,a.id,time).run();
    if(Number(out.meta?.changes??0)||a.status==="needs_reupload"){
      try{await env.ATTACHMENTS.delete(a.r2_key);}catch{continue;}
      await env.DB.prepare("UPDATE wechat_attachments SET upload_until=-1 WHERE id=? AND r2_key=? AND status='needs_reupload'").bind(a.id,a.r2_key).run();
    }
  }
}
