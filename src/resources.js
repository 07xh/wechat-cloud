import { AttachmentError, validPreviewToken } from "./attachments.js";

export async function listResources(request, env, deps) {
  const token = deps.bearer(request);
  if (!validPreviewToken(env, deps, token)) {
    throw new AttachmentError(401, "attachment_reader_unauthorized");
  }
  // Upload rows are not ready to show. Do not select group, message, task, device, or bucket keys.
  const { results } = await deps.dbFor(env).prepare(`SELECT id, status, size_bytes, created_at, expires_at
    FROM wechat_attachments WHERE status <> 'uploading'
    ORDER BY created_at DESC, id DESC LIMIT 50`).bind().all();
  const now = Date.now() / 1000;
  return { resources: results.map(r => ({
    id: r.id, status: r.status, size: r.size_bytes, receivedAt: r.created_at, expiresAt: r.expires_at,
    available: r.status === "pending" && r.expires_at > now,
  })) };
}

function browser() {
  const el = id => document.getElementById(id);
  const form = el("unlock"), field = el("credential"), feedback = el("feedback");
  const panel = el("folder"), rows = el("rows"), filter = el("filter"), query = el("query");
  const labels = { pending: "待处理", needs_confirm: "待确认", writeback_verified: "已核对 · 待清理",
    cleaned: "已清理", needs_reupload: "待重传" };
  const date = new Intl.DateTimeFormat("zh-CN", { timeZone: "Asia/Shanghai", month: "numeric", day: "numeric", hour: "2-digit", minute: "2-digit", hourCycle: "h23" });
  let key = "", resources = [], current;
  const validId = id => typeof id === "string" && /^[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}$/.test(id);
  const status = item => item.status === "pending" && item.expiresAt * 1000 <= Date.now() ? "已过期" : (labels[item.status] || "未知");
  const available = item => item.available && item.expiresAt * 1000 > Date.now();
  function call(path, signal) {
    return fetch(path, { headers: { Authorization: "Bearer " + key }, cache: "no-store", credentials: "omit",
      redirect: "error", signal });
  }
  function lock() {
    current?.abort(); current = undefined; key = ""; resources = []; field.value = ""; query.value = "";
    filter.value = "all"; rows.replaceChildren(); panel.hidden = true; form.hidden = false; feedback.textContent = "";
    field.focus();
  }
  function render() {
    const term = query.value.trim().toLowerCase();
    const visible = resources.filter(r => (!term || r.id.includes(term)) && (
      filter.value === "all" || (filter.value === "available" && available(r)) ||
      (filter.value === "review" && r.status === "needs_confirm") ||
      (filter.value === "history" && !available(r) && r.status !== "needs_confirm")));
    el("count").textContent = visible.length + " 条";
    el("empty").hidden = visible.length > 0;
    el("empty").textContent = resources.length ? "没有符合当前筛选的资料。" : "暂时没有附件。已有微信任务不受影响。";
    rows.replaceChildren();
    for (const item of visible) {
      const li = document.createElement("li");
      const icon = document.createElement("span");
      icon.className = "file-icon"; icon.textContent = "PDF"; icon.setAttribute("aria-hidden", "true");
      const detail = document.createElement("div"); detail.className = "detail";
      const title = document.createElement("strong"); title.textContent = "微信附件 · " + item.id.slice(0, 8);
      const meta = document.createElement("small");
      meta.textContent = date.format(item.receivedAt * 1000) + " 收到 · " +
        (item.size >= 1024 * 1024 ? (item.size / (1024 * 1024)).toFixed(1) + " MB" : Math.max(1, Math.ceil(item.size / 1024)) + " KB") +
        (available(item) ? " · " + date.format(item.expiresAt * 1000) + " 前可下载" : "");
      const badge = document.createElement("span"); badge.className = "badge"; badge.textContent = status(item);
      detail.append(title, meta); li.append(icon, detail, badge);
      if (available(item)) {
        const button = document.createElement("button"); button.type = "button"; button.textContent = "下载";
        button.setAttribute("aria-label", "下载 " + title.textContent);
        button.addEventListener("click", () => download(item, button)); li.append(button);
      }
      rows.append(li);
    }
  }
  async function load() {
    current?.abort(); const work = current = new AbortController(); feedback.textContent = "正在读取资源夹…";
    try {
      const r = await call("/v1/resources", work.signal);
      if (work !== current) return;
      if (r.status === 401) { lock(); feedback.textContent = "凭据无效或已失效，请重新输入。"; return; }
      if (!r.ok) throw Error();
      const result = await r.json();
      if (work !== current) return;
      resources = result.resources.filter(x => validId(x.id) && Number.isFinite(x.receivedAt) && Number.isFinite(x.expiresAt));
      form.hidden = true; panel.hidden = false; feedback.textContent = ""; render();
    } catch {
      if (work === current) {
        if (panel.hidden) key = "";
        feedback.textContent = "暂时无法读取资源夹，当前记录未改动。请稍后再试。";
      }
    }
  }
  async function download(item, button) {
    const work = current;
    button.disabled = true; feedback.textContent = "";
    try {
      const r = await call("/v1/attachments/" + item.id + "/preview", work.signal);
      if (work !== current) return;
      if (r.status === 401) { lock(); feedback.textContent = "凭据已失效，请重新输入。"; return; }
      if (r.status === 410) {
        item.available = false; render(); feedback.textContent = "该 PDF 已过期、被清理或不再可下载。"; return;
      }
      if (!r.ok || r.headers.get("content-type") !== "application/pdf") throw Error();
      const bytes = await r.blob();
      if (work !== current) return;
      if (bytes.size !== item.size) throw Error();
      const url = URL.createObjectURL(bytes);
      const a = document.createElement("a");
      a.href = url; a.download = "微信附件-" + item.id.slice(0, 8) + ".pdf";
      document.body.append(a); a.click(); a.remove();
      setTimeout(() => URL.revokeObjectURL(url), 1000);
    } catch {
      if (work === current) feedback.textContent = "下载没成功，可刷新列表后重试。";
    } finally { button.disabled = false; }
  }
  form.addEventListener("submit", e => {
    e.preventDefault();
    const value = field.value.trim(); field.value = "";
    if (!/^[\x21-\x7e]{32,4096}$/.test(value)) { feedback.textContent = "请输入附件预览凭据。"; return; }
    key = value; load();
  });
  filter.addEventListener("change", render);
  query.addEventListener("input", render);
  el("refresh").addEventListener("click", load);
  el("lock").addEventListener("click", lock);
  window.addEventListener("pagehide", lock);
}

export function resourcePage() {
  const nonce = crypto.randomUUID().replaceAll("-", "");
  const html = `<!doctype html><html lang="zh-CN"><head><meta charset="utf-8">
<meta name="viewport" content="width=device-width,initial-scale=1">
<title>资源夹 | 微信云端</title><style nonce="${nonce}">
:root{font:16px/1.55 system-ui,"Microsoft YaHei UI",sans-serif;color:#18312f;background:#f2f6f4;color-scheme:light}
*{box-sizing:border-box} body{margin:0} main{width:min(100% - 2rem,52rem);margin:auto;padding:2rem 0 4rem}
.brand{display:flex;align-items:center;gap:.65rem;font-weight:750;color:#18564a}.brand span{height:.65rem;width:.65rem;border-radius:50%;background:#27846c}
header{margin:2.5rem 0 1.4rem;border-top:1px solid #cadbd4;padding-top:1.7rem}
.tag{color:#2e6256;font-size:.8rem;font-weight:750;letter-spacing:.14em}h1{font-size:clamp(2.3rem,7vw,3.8rem);line-height:1.12;letter-spacing:-.035em;margin:.25rem 0 .55rem}
p{margin:.35rem 0;color:#4c625c}.card{padding:1.25rem;border:1px solid #cadbd4;border-radius:1rem;background:#fff}
label{display:block;font-size:.88rem;font-weight:650;margin-bottom:.35rem} input,select,button{font:inherit;color:inherit;border:1px solid #a9c2b8;border-radius:.55rem;min-height:2.65rem;padding:.45rem .75rem;background:#fff}button{cursor:pointer;font-weight:650}button:hover{background:#e5f1ec}button:disabled{opacity:.6;cursor:wait}
:focus-visible{outline:3px solid #287a68;outline-offset:2px}.primary{background:#18564a;color:white;border-color:#18564a}.primary:hover{background:#104539}
.controls{display:flex;flex-wrap:wrap;gap:.55rem;align-items:center}.controls input{flex:1;min-width:12rem}.actions{display:flex;align-items:center;gap:.45rem;flex-wrap:wrap;margin-bottom:.8rem}
.count{margin-inline-end:auto;color:#4c625c;font-size:.88rem}ul{list-style:none;margin:.6rem 0 0;padding:0}li{display:grid;grid-template-columns:auto minmax(0,1fr) auto auto;align-items:center;gap:.7rem;padding:.8rem .1rem;border-top:1px solid #dae6e1}
.file-icon{display:grid;place-items:center;width:2.4rem;height:2.8rem;color:#18564a;background:#e2f1eb;border-radius:.45rem;font:700 .7rem monospace}.detail strong,.detail small{display:block;overflow-wrap:anywhere}
.detail small{color:#4c625c}.badge{background:#eaf2ee;color:#31584e;border-radius:.35rem;padding:.16rem .4rem;font-size:.75rem;white-space:nowrap}
#feedback:not(:empty){padding:.55rem .1rem;color:#614719}footer{color:#4c625c;font-size:.83rem;margin-top:1rem}[hidden]{display:none!important}
@media(max-width:560px){main{padding-top:1.3rem}header{margin-top:1.5rem}.card{padding:.85rem}.controls input{min-width:0;width:100%;flex-basis:100%}li{grid-template-columns:auto minmax(0,1fr) auto;gap:.4rem .55rem}li .badge{grid-column:2;justify-self:start}li button{grid-column:3;grid-row:1 / span 2} }
</style></head><body><main><div class="brand"><span></span>微信云端</div>
<header><div class="tag">私人资料 · PDF 临时中转</div><h1>资源夹</h1><p>查看已匹配到微信任务的附件。验收后清理的文件只保留状态，不提供下载。</p></header>
<form id="unlock" class="card" autocomplete="off"><label for="credential">附件预览凭据</label>
<div class="controls"><input id="credential" type="password" autocomplete="off" maxlength="4096" required>
<button type="submit" class="primary">打开资源夹</button></div></form>
<section class="card" id="folder" aria-label="附件列表" hidden>
<div class="actions"><span id="count" class="count"></span><button id="refresh" type="button">刷新</button><button id="lock" type="button">锁定</button></div>
<div class="controls"><select id="filter" aria-label="按状态筛选"><option value="all">全部</option><option value="available">可下载</option><option value="review">待确认</option><option value="history">其他状态</option></select>
<input id="query" type="search" placeholder="搜索附件编号" aria-label="搜索附件编号"></div>
<ul id="rows"></ul><p id="empty" hidden></p></section>
<p id="feedback" role="status" aria-live="polite"></p>
<footer>最多显示最近 50 条记录。只读，不会修改滴答、删除文件或改变微信同步设置。</footer>
<script nonce="${nonce}">(${browser.toString()})();</script></main></body></html>`;
  return new Response(html, { headers: {
    "Content-Type": "text/html; charset=utf-8", "Cache-Control": "no-store",
    "Content-Security-Policy": `default-src 'none'; script-src 'nonce-${nonce}'; style-src 'nonce-${nonce}'; connect-src 'self'; base-uri 'none'; frame-ancestors 'none'; form-action 'none'`,
    "X-Content-Type-Options": "nosniff", "Referrer-Policy": "no-referrer",
    "X-Robots-Tag": "noindex, nofollow",
  } });
}
