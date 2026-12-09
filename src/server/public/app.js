// myprototype web UI —— 消费服务端事件流，渲染成可读的执行过程。
//
// 三条主线：
//   1. 会话：左侧列表来自 /api/sessions；点开走 /api/sessions/select 拿日志重放；
//      刷新页面时 /api/state 给出活动会话，再 GET history 重建整段对话。
//   2. 事件：SSE 只补"历史快照之后"的帧（?since=N），不会和日志重放重复。
//   3. 渲染：助手文本走本地 Markdown；一次回复里的工具调用+结果折成"步骤"。
//
// 零依赖、无构建：全部是原生 DOM + fetch + EventSource。

// ─────────────────────── DOM ───────────────────────

const $ = (id) => document.getElementById(id);

const stream = $("stream");
const historyNoteEl = $("historyNote");
const runBtn = $("runBtn");
const stopBtn = $("stopBtn");
const composerInput = $("input");
const policySelect = $("policy");
const statusDot = $("statusDot");
const sessionLabel = $("sessionLabel");
const sessionTitle = $("sessionTitle");
const modelChip = $("modelChip");
const modelLabel = $("modelLabel");
const jumpBtn = $("swimToBottom");
const sessionListEl = $("sessionList");
const sessionCountEl = $("sessionCount");
const archivedToggleEl = $("archivedToggle");
const childrenToggleEl = $("childrenToggle");
const planBtn = $("plan-btn");
const compactBtn = $("compactBtn");
const staffSection = $("staffSection");
const staffListEl = $("staffList");
const staffCountEl = $("staffCount");
const staffViewBar = $("staffViewBar");
const staffViewName = $("staffViewName");
const staffViewBack = $("staffViewBack");
const taskCountEl = $("taskCount");
const taskListEl = $("tasks");
const triggerCountEl = $("triggerCount");
const triggerListEl = $("triggers");

// ─────────────────────── 全局状态 ───────────────────────

let activeSessionId = null;
let activeTitle = "";
let activeModel = "";
/** 最近一次成功握手的帧号；断线重连时从这里续上 */
let currentFrame = 0;
/** 服务端的会话纪元：用来丢弃过期的 reset 广播 */
let knownEpoch = 0;
let running = false;
let autoScroll = true;
let replaying = false;
/**
 * 重放期间 DOM 先攒在这个 fragment 里，跑完一次性挂进 stream。
 *
 * 为什么要这样：streamAppend 每加一条就滚动到底，而读 `scrollHeight`
 * 会**强制同步布局**。900 条历史 = 900 次全文档布局，大会话实测要卡 15 秒
 * （LayoutDuration 14.8s）。攒成 fragment 后只在收尾布局一次。
 */
let replaySink = null;
/** 正在流式输出的助手气泡（{wrap, body}） */
let liveTextEl = null;
/** 用户回答提问时"这句话就是答案"的提问 id */
const pendingQuestions = new Set();
/** 自己发起的会话操作 nonce（用来忽略服务端回给别人的 reset） */
const pendingNonces = new Set();
const handledNonces = new Set();
/** 下一次发送是否以"计划模式"开始 */
let planArmed = false;
/** 待发送的图片（附件元数据） */
const pendingImages = [];
/** 运行中发送请求还没回来：别让状态轮询把 running 又按回去 */
let sendInFlight = false;
/** sendInFlight 的开始时间：卡住超过 watchdog 就恢复（防止一次请求异常把 running 永久钉死） */
let sendStartedAt = 0;
/** 正在执行手动压缩（这时才真正禁用按钮） */
let compacting = false;
/** 侧栏当前显示的是"已归档"列表（点击标题栏的 🗄 切换） */
let showingArchived = false;
/** 侧栏是否展开子代理会话（🤖 切换）。子代理各有独立会话日志，默认收起避免刷屏 */
let showingChildren = false;
/** 长期员工：列表缓存 / 员工 id 集合（用来把员工事件挡在 leader 主时间线外） */
let staffEmployees = [];
let staffEmployeesEnabled = false;
let staffIds = new Set();
/** 团队任务板缓存（右侧面板） */
let teamTasks = [];
/** 触发层缓存（右侧面板） */
let triggerEvents = [];
/** 右侧已完成项在界面上的保留时长；到点自动隐藏，历史仍在磁盘 */
const SIDE_RETENTION_MS = 10 * 60_000;
/** 用户手动“清理”掉的任务/触发/已完成清单项（只影响右侧展示） */
const dismissedTaskIds = new Set();
const dismissedTriggerIds = new Set();
const dismissedTodoCompleted = new Set();
let lastTodos = [];
/**
 * 员工会话查看模式：非空 = 正在只读查看某个员工的独立会话。
 * 注意它**不改** activeSessionId —— 否则下一条消息会发给员工，而不是 leader。
 */
let staffView = null;

// ─────────────────────── 基础工具 ───────────────────────

const esc = (s) =>
  String(s ?? "")
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;");

function escapeHtml(s) {
  return String(s ?? "")
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;")
    .replace(/'/g, "&#39;");
}

function clampText(s, max = 160) {
  const text = String(s ?? "");
  return text.length > max ? text.slice(0, max) + "…" : text;
}

function shortJson(value, max = 140) {
  let text;
  try {
    text = JSON.stringify(value);
  } catch {
    text = String(value);
  }
  if (text === undefined) text = String(value);
  return text.length > max ? text.slice(0, max) + "…" : text;
}

function relTime(iso) {
  const t = Date.parse(iso);
  if (!Number.isFinite(t)) return "";
  const diff = Date.now() - t;
  if (diff < 60_000) return "刚刚";
  if (diff < 3_600_000) return `${Math.floor(diff / 60_000)} 分钟前`;
  if (diff < 86_400_000) return `${Math.floor(diff / 3_600_000)} 小时前`;
  if (diff < 7 * 86_400_000) return `${Math.floor(diff / 86_400_000)} 天前`;
  const d = new Date(t);
  return `${d.getMonth() + 1}/${d.getDate()}`;
}

function fmtDuration(ms) {
  if (!Number.isFinite(ms) || ms <= 0) return "";
  if (ms < 1000) return `${Math.round(ms)}ms`;
  if (ms < 10_000) return `${(ms / 1000).toFixed(1)}s`;
  return `${Math.round(ms / 1000)}s`;
}

function titleOf(preview) {
  const text = String(preview || "").replace(/\s+/g, " ").trim();
  if (!text) return "（空会话）";
  return text.length > 34 ? text.slice(0, 34) + "…" : text;
}

let toastTimer = null;
function toast(message, kind = "") {
  const el = $("toast");
  el.className = "toast" + (kind ? " " + kind : "");
  el.textContent = message;
  clearTimeout(toastTimer);
  toastTimer = setTimeout(() => el.classList.add("hidden"), 3400);
}

async function api(path, options = {}) {
  const res = await fetch(path, options);
  const body = await res.json().catch(() => ({}));
  if (!res.ok) {
    const err = new Error(body.error || `${res.status} ${res.statusText}`);
    err.status = res.status;
    err.body = body;
    throw err;
  }
  return body;
}

const postJson = (path, data) =>
  api(path, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify(data ?? {}),
  });

function makeNonce() {
  return "n" + Date.now().toString(36) + Math.random().toString(36).slice(2, 8);
}
function rememberNonce(nonce) {
  if (!nonce) return;
  pendingNonces.delete(nonce);
  handledNonces.add(nonce);
  while (handledNonces.size > 30) handledNonces.delete(handledNonces.values().next().value);
}
function isOwnNonce(nonce) {
  if (!nonce) return false;
  return pendingNonces.has(nonce) || handledNonces.has(nonce);
}

function nearBottom() {
  return stream.scrollHeight - stream.scrollTop - stream.clientHeight < 90;
}
function scrollIfNeeded() {
  // 重放期间不滚：此时 DOM 还没进文档（fragment），也没必要逐条强制布局。
  // replayHistory 收尾会统一滚到底一次。
  if (replaying) return;
  if (autoScroll) stream.scrollTop = stream.scrollHeight;
}

function imageThumb(meta, size = 64) {
  const img = document.createElement("img");
  img.className = "thumb";
  img.width = size;
  img.loading = "lazy";
  if (meta && meta.id) img.src = `/api/attachment/${encodeURIComponent(meta.id)}`;
  img.alt = "图片附件";
  img.title = "点击查看原图";
  img.addEventListener("click", () => {
    if (meta && meta.id) window.open(`/api/attachment/${encodeURIComponent(meta.id)}`, "_blank");
  });
  return img;
}

// ─────────────────────── Markdown（零依赖） ───────────────────────
//
// 安全模型：**先整体 HTML 转义，再在转义后的文本上做 Markdown 解析**。
// 所以渲染结果里不可能出现原始 HTML（用户贴的 <script> 只会显示成文本）；
// 链接只放行 http(s) 和相对路径，javascript: 之类直接降级成纯文本。

function safeUrl(raw) {
  const url = String(raw || "").trim();
  if (!url) return null;
  if (/^https?:\/\//i.test(url)) return url;
  if (/^(\/(?!\/)|\.\/|\.\.\/|#)/.test(url)) return url;
  return null;
}

function inlineMd(escaped) {
  const codes = [];
  let s = String(escaped).replace(/`([^`\n]+)`/g, (_, code) => {
    codes.push(code);
    return `\u0000${codes.length - 1}\u0000`;
  });
  // 链接（url 里可能因为转义带 &amp;，先还原再判协议、再转义回去）
  s = s.replace(/\[([^\]\n]+)\]\(([^)\s]+)\)/g, (whole, text, href) => {
    const raw = href.replace(/&amp;/g, "&").replace(/&quot;/g, '"');
    const safe = safeUrl(raw);
    if (!safe) return `${text} (${href})`;
    return `<a href="${escapeHtml(safe)}" target="_blank" rel="noopener noreferrer">${text}</a>`;
  });
  s = s.replace(/\*\*([^*\n]+)\*\*/g, "<strong>$1</strong>");
  s = s.replace(/(^|[^\w])__([^_\n]+)__(?!\w)/g, "$1<strong>$2</strong>");
  s = s.replace(/(^|[^*\w])\*([^*\n]+)\*(?!\*)/g, "$1<em>$2</em>");
  s = s.replace(/(^|[^A-Za-z0-9_])_([^_\n]+)_(?![A-Za-z0-9_])/g, "$1<em>$2</em>");
  s = s.replace(/~~([^~\n]+)~~/g, "<del>$1</del>");
  s = s.replace(/\u0000(\d+)\u0000/g, (_, i) => `<code>${codes[Number(i)]}</code>`);
  return s;
}

const LIST_RE = /^(\s*)([-*+]|\d+[.)])\s+(.*)$/;

function isTableSeparator(line) {
  return /^\s*\|?\s*:?-{2,}:?\s*(\|\s*:?-{2,}:?\s*)+\|?\s*$/.test(line);
}

function splitTableRow(line) {
  let s = line.trim();
  if (s.startsWith("|")) s = s.slice(1);
  if (s.endsWith("|")) s = s.slice(0, -1);
  return s.split("|").map((cell) => cell.trim());
}

function codeBlockHtml(lang, code) {
  const label = lang ? escapeHtml(lang) : "code";
  return (
    '<div class="codeblock"><div class="code-head">' +
    `<span class="code-lang">${label}</span>` +
    '<button type="button" class="copy-btn">复制</button></div>' +
    `<pre><code>${escapeHtml(code)}</code></pre></div>`
  );
}

/** 列表解析（支持两级缩进：续行的缩进比当前层级深就当子列表）。 */
function renderList(lines, start) {
  const baseIndent = lines[start].match(/^\s*/)[0].length;
  const items = [];
  let i = start;
  let ordered = null;
  while (i < lines.length) {
    const line = lines[i];
    const m = LIST_RE.exec(line);
    if (!m) {
      if (!line.trim()) {
        if (i + 1 < lines.length && LIST_RE.test(lines[i + 1])) {
          i++;
          continue;
        }
        break;
      }
      const indent = line.match(/^\s*/)[0].length;
      if (items.length > 0 && indent > baseIndent) {
        items[items.length - 1].text += "\n" + line.trim();
        i++;
        continue;
      }
      break;
    }
    const indent = m[1].length;
    const isOrdered = /^\d/.test(m[2]);
    if (indent < baseIndent) break;
    if (indent > baseIndent) {
      if (items.length === 0) break;
      const sub = renderList(lines, i);
      items[items.length - 1].children.push(sub.html);
      i = sub.next;
      continue;
    }
    if (ordered === null) ordered = isOrdered;
    else if (ordered !== isOrdered) break;
    items.push({ text: m[3], children: [] });
    i++;
  }
  if (items.length === 0) return { html: "", next: start + 1 };
  const tag = ordered ? "ol" : "ul";
  const html =
    `<${tag}>` +
    items
      .map((item) => `<li>${inlineMd(escapeHtml(item.text))}${item.children.join("")}</li>`)
      .join("") +
    `</${tag}>`;
  return { html, next: i };
}

function renderMarkdown(text) {
  const src = String(text ?? "").replace(/\r\n?/g, "\n");
  const lines = src.split("\n");
  const out = [];
  let i = 0;
  while (i < lines.length) {
    const line = lines[i];
    if (!line.trim()) {
      i++;
      continue;
    }
    // 代码块
    const fence = /^\s*```(.*)$/.exec(line);
    if (fence) {
      const lang = fence[1].trim();
      const code = [];
      i++;
      while (i < lines.length && !/^\s*```\s*$/.test(lines[i])) code.push(lines[i++]);
      if (i < lines.length) i++;
      out.push(codeBlockHtml(lang, code.join("\n")));
      continue;
    }
    // 标题
    const heading = /^(#{1,6})\s+(.*)$/.exec(line);
    if (heading) {
      const level = heading[1].length;
      out.push(`<h${level}>${inlineMd(escapeHtml(heading[2].trim()))}</h${level}>`);
      i++;
      continue;
    }
    // 水平线
    if (/^\s*(?:-{3,}|\*{3,}|_{3,})\s*$/.test(line)) {
      out.push("<hr />");
      i++;
      continue;
    }
    // 引用
    if (/^\s*>/.test(line)) {
      const quoted = [];
      while (i < lines.length && /^\s*>/.test(lines[i])) quoted.push(lines[i++].replace(/^\s*>\s?/, ""));
      out.push(`<blockquote>${quoted.map((q) => inlineMd(escapeHtml(q))).join("<br />")}</blockquote>`);
      continue;
    }
    // GFM 表格
    if (line.includes("|") && i + 1 < lines.length && isTableSeparator(lines[i + 1])) {
      const header = splitTableRow(line);
      const aligns = splitTableRow(lines[i + 1]).map((cell) => {
        const c = cell.trim();
        if (/^:.*:$/.test(c)) return "center";
        if (/^:/.test(c)) return "left";
        if (/:$/.test(c)) return "right";
        return "";
      });
      i += 2;
      const rows = [];
      while (i < lines.length && lines[i].trim() && lines[i].includes("|") && !/^\s*```/.test(lines[i])) {
        rows.push(splitTableRow(lines[i]));
        i++;
      }
      const alignAttr = (idx) => (aligns[idx] ? ` style="text-align:${aligns[idx]}"` : "");
      const thead = header.map((cell, idx) => `<th${alignAttr(idx)}>${inlineMd(escapeHtml(cell))}</th>`).join("");
      const tbody = rows
        .map(
          (row) =>
            `<tr>${row.map((cell, idx) => `<td${alignAttr(idx)}>${inlineMd(escapeHtml(cell))}</td>`).join("")}</tr>`,
        )
        .join("");
      out.push(
        `<div class="md-table-wrap"><table class="md-table"><thead><tr>${thead}</tr></thead><tbody>${tbody}</tbody></table></div>`,
      );
      continue;
    }
    // 列表
    if (LIST_RE.test(line)) {
      const list = renderList(lines, i);
      if (list.html) out.push(list.html);
      i = list.next;
      continue;
    }
    // 段落（软换行 → <br>）
    const para = [line];
    i++;
    while (i < lines.length) {
      const cur = lines[i];
      if (!cur.trim()) break;
      if (/^\s*```/.test(cur)) break;
      if (/^#{1,6}\s+/.test(cur)) break;
      if (/^\s*>/.test(cur)) break;
      if (/^\s*(?:-{3,}|\*{3,}|_{3,})\s*$/.test(cur)) break;
      if (LIST_RE.test(cur)) break;
      if (cur.includes("|") && i + 1 < lines.length && isTableSeparator(lines[i + 1])) break;
      para.push(cur);
      i++;
    }
    out.push(`<p>${inlineMd(escapeHtml(para.join("\n"))).replace(/\n/g, "<br />")}</p>`);
  }
  return out.join("");
}

// ─────────────────────── 转录基础节点 ───────────────────────

function streamAppend(el) {
  $("welcome").classList.add("hidden");
  (replaySink ?? stream).appendChild(el);
  scrollIfNeeded();
  return el;
}

function hideWelcome() {
  $("welcome").classList.add("hidden");
}

function showWelcome(show) {
  $("welcome").classList.toggle("hidden", !show);
}

function sysline(html, cls = "") {
  const el = document.createElement("div");
  el.className = "sysline" + (cls ? " " + cls : "");
  el.innerHTML = html;
  return streamAppend(el);
}

function turnDivider(text) {
  const el = document.createElement("div");
  el.className = "turn-divider";
  el.textContent = text;
  return streamAppend(el);
}

function userBubble(e) {
  const wrap = document.createElement("div");
  wrap.className = "msg user";
  const body = document.createElement("div");
  body.className = "msg-body";
  body.textContent = String(e.text ?? "");
  wrap.appendChild(body);
  if (e.source) {
    const meta = document.createElement("div");
    meta.className = "msg-meta";
    meta.textContent = `(${e.source})`;
    wrap.appendChild(meta);
  }
  streamAppend(wrap);
  const metas = Array.isArray(e.imageMetas) ? e.imageMetas : [];
  if (metas.length > 0) {
    const box = document.createElement("div");
    box.className = "msg-images";
    for (const meta of metas) box.appendChild(imageThumb(meta, 110));
    const row = document.createElement("div");
    row.className = "msg user";
    row.appendChild(box);
    streamAppend(row);
  }
  return wrap;
}

function assistantBubble(opts = {}) {
  const wrap = document.createElement("div");
  wrap.className = "msg assistant" + (opts.sub ? " sub" : "");
  const body = document.createElement("div");
  body.className = "msg-body md";
  if (opts.html !== undefined) body.innerHTML = opts.html;
  else body.textContent = String(opts.text ?? "");
  wrap.appendChild(body);
  if (opts.meta) {
    const meta = document.createElement("div");
    meta.className = "msg-meta";
    meta.textContent = opts.meta;
    wrap.appendChild(meta);
  }
  streamAppend(wrap);
  return { wrap, body };
}

/** 根 agent 的流式文本：逐段追加纯文本，收尾时整体换成 Markdown。 */
function renderRootText(delta) {
  if (!liveTextEl) {
    liveTextEl = assistantBubble({ text: "" });
    liveTextEl.wrap.classList.add("msg-streaming");
  }
  liveTextEl.body.textContent += String(delta ?? "");
  scrollIfNeeded();
}

function finalizeLiveText(fullText) {
  if (!liveTextEl) return false;
  const text = fullText !== undefined ? String(fullText) : liveTextEl.body.textContent;
  liveTextEl.body.innerHTML = renderMarkdown(text);
  liveTextEl.wrap.classList.remove("msg-streaming");
  liveTextEl = null;
  scrollIfNeeded();
  return true;
}

function closeLiveText() {
  if (!liveTextEl) return;
  liveTextEl.wrap.classList.remove("msg-streaming");
  liveTextEl = null;
}

// ─────────────────────── 步骤组（工具调用折叠） ───────────────────────
//
// 折叠单位 = 一次 assistant 回复里的工具调用 + 它们的结果。
// 运行中当前步骤默认展开；新一轮步骤开始时自动收起旧步骤；run 结束全部收起。

const toolIndex = new Map(); // callId → { el, line, out, name, group, result }
const liveGroups = new Map(); // `${agent}|${turn}|${step}` → group
const agentLastGroup = new Map(); // agent → 当前正在写的 group
const agentSteps = new Map(); // agent → { turn, step }
const askCards = new Map(); // callId → { el, questions }（历史重放里的提问卡）

let replayTurnCount = 0;
let replayStep = 0;
let streamGeneration = 0;

function agentKeyOf(agent) {
  return agent ? String(agent) : "";
}

function newStepGroup(opts) {
  const el = document.createElement("section");
  el.className = "stepgroup" + (opts.open ? " open" : "");
  const head = document.createElement("button");
  head.type = "button";
  head.className = "step-head";
  head.title = "展开 / 折叠这一步的工具调用";
  head.innerHTML = '<span class="step-caret"></span><span class="step-label"></span>';
  const body = document.createElement("div");
  body.className = "stepgroup-body";
  const tools = document.createElement("div");
  tools.className = "tools";
  body.appendChild(tools);
  el.append(head, body);
  head.addEventListener("click", () => {
    el.__userToggled = true;
    el.classList.toggle("open");
  });

  const group = {
    el,
    label: head.querySelector(".step-label"),
    tools,
    items: [],
    names: new Set(),
    step: opts.step,
    agent: opts.agent || "",
    startedAt: opts.startedAt ?? Date.now(),
    endedAt: 0,
    running: opts.running === true,
  };
  streamAppend(el);
  updateGroupLabel(group);
  return group;
}

function updateGroupLabel(group) {
  const names = [...group.names].filter(Boolean);
  const count = group.items.length || names.length;
  const shown = names.slice(0, 3).join(", ");
  const more = names.length > 3 ? " 等" : "";
  const dur =
    group.endedAt && group.endedAt > group.startedAt
      ? ` · ${fmtDuration(group.endedAt - group.startedAt)}`
      : group.running
        ? " · 运行中"
        : "";
  const agentTag = group.agent ? `<span class="agent-tag">[${esc(group.agent)}]</span> ` : "";
  group.label.innerHTML =
    `${agentTag}步骤 ${group.step ?? ""} · ${count} 个工具` +
    (shown ? `（${esc(shown)}${more}）` : "") +
    dur;
  group.el.classList.toggle("running", !!group.running && !group.endedAt);
}

function collapseOtherGroups(keep) {
  for (const group of liveGroups.values()) {
    if (group === keep) continue;
    if (!group.el.__userToggled) group.el.classList.remove("open");
  }
}

function ensureLiveGroup(agent, stepInfo) {
  const key = `${agentKeyOf(agent)}|${stepInfo?.turn ?? 0}|${stepInfo?.step ?? 0}`;
  let group = liveGroups.get(key);
  if (!group) {
    collapseOtherGroups(null);
    group = newStepGroup({
      step: stepInfo?.step ?? "?",
      agent,
      open: true,
      running: true,
    });
    liveGroups.set(key, group);
  }
  return group;
}

function createToolItem(group, call) {
  const item = document.createElement("div");
  item.className = "tool running";
  const line = document.createElement("div");
  line.className = "tool-line";
  line.innerHTML =
    '<span class="tool-mark">⋯</span>' +
    `<span class="tool-name">${esc(call.name ?? "?")}</span>` +
    (call.risk ? `<span class="tool-risk">${esc(call.risk)}</span>` : "") +
    (call.input !== undefined && call.input !== null
      ? `<span class="tool-args">${esc(shortJson(call.input, 170))}</span>`
      : "");
  const out = document.createElement("div");
  out.className = "tool-output";
  item.append(line, out);
  group.tools.appendChild(item);
  const ref = {
    el: item,
    line,
    out,
    name: String(call.name ?? ""),
    input: call.input,
    result: null,
    group,
  };
  if (call.id) toolIndex.set(String(call.id), ref);
  group.items.push(ref);
  group.names.add(ref.name);
  updateGroupLabel(group);
  scrollIfNeeded();
  return ref;
}

function truncateForView(text, limit) {
  const full = String(text ?? "");
  return { shown: full.length > limit ? full.slice(0, limit) : full, full, truncated: full.length > limit };
}

function fillToolResult(ref, data) {
  ref.result = data;
  const isError = data.isError === true;
  ref.el.classList.remove("running");
  ref.el.classList.add(isError ? "err" : "ok");
  const mark = ref.line.querySelector(".tool-mark");
  if (mark) mark.textContent = isError ? "✗" : "✓";

  const view = truncateForView(data.content, 1400);
  ref.out.innerHTML = "";
  const pre = document.createElement("pre");
  pre.className = "tool-pre";
  pre.textContent = view.shown || "（空输出）";
  ref.out.appendChild(pre);
  if (view.truncated) {
    const more = document.createElement("button");
    more.type = "button";
    more.className = "tool-more";
    more.textContent = `显示全部（${view.full.length} 字符）`;
    more.addEventListener("click", () => {
      pre.textContent = view.full;
      pre.style.maxHeight = "70vh";
      more.remove();
    });
    ref.out.appendChild(more);
  }
  const metas = Array.isArray(data.imageMetas)
    ? data.imageMetas
    : Array.isArray(data.images)
      ? data.images
      : [];
  if (metas.length > 0) {
    const box = document.createElement("div");
    box.className = "tool-imgs";
    for (const meta of metas) box.appendChild(imageThumb(meta, 100));
    ref.out.appendChild(box);
  }
  if (ref.group) updateGroupLabel(ref.group);
  scrollIfNeeded();
}

/** 结果里没有 callId（现在的 emit 就没带），按"同一批调用顺序"对号入座。 */
function matchToolItem(group, name) {
  if (!group) return null;
  for (const ref of group.items) {
    if (ref.result) continue;
    if (name && ref.name !== name) continue;
    return ref;
  }
  for (const ref of group.items) if (!ref.result) return ref;
  return null;
}

function closeAgentGroup(agent) {
  const key = agentKeyOf(agent);
  const group = agentLastGroup.get(key);
  if (!group) return;
  if (!group.endedAt) group.endedAt = Date.now();
  group.running = false;
  updateGroupLabel(group);
  agentLastGroup.delete(key);
}

function closeAllRunningGroups() {
  for (const group of liveGroups.values()) {
    if (!group.endedAt) group.endedAt = Date.now();
    group.running = false;
    updateGroupLabel(group);
  }
  agentLastGroup.clear();
}

function collapseAllGroups(force = false) {
  for (const group of liveGroups.values()) {
    if (force || !group.el.__userToggled) group.el.classList.remove("open");
  }
}

function handleLiveToolResult(e) {
  const agent = agentKeyOf(e.agent);
  const id = e.id ? String(e.id) : "";
  if (id && toolIndex.has(id)) {
    fillToolResult(toolIndex.get(id), e);
    return;
  }
  // 结果事件不带 callId：按"最早一个还没结果、名字对得上"的调用对号入座。
  // 这一步也覆盖"刷新页面恰好发生在调用与结果之间"——那时调用来自重放，结果才是实时的。
  for (const ref of toolIndex.values()) {
    if (ref.result) continue;
    if (e.name && ref.name !== e.name) continue;
    if ((ref.group?.agent || "") !== agent) continue;
    fillToolResult(ref, e);
    return;
  }
  let group = agentLastGroup.get(agent) || null;
  if (!group) {
    const stepInfo = agentSteps.get(agent) || { turn: 0, step: 1 };
    group = ensureLiveGroup(agent, stepInfo);
    agentLastGroup.set(agent, group);
  }
  let ref = matchToolItem(group, e.name);
  if (!ref) ref = createToolItem(group, { name: e.name, input: undefined });
  fillToolResult(ref, e);
}

// ─────────────────────── 历史重放 ───────────────────────

function sessionPreviewOf(events) {
  for (const event of events || []) {
    if (event.type !== "user/message") continue;
    const message = event.data?.message || {};
    const text = (message.content || [])
      .filter((b) => b.type === "text")
      .map((b) => b.text || "")
      .join(" ");
    if (text.trim()) return text;
  }
  return "";
}

function resetTranscript() {
  stream.innerHTML = "";
  liveTextEl = null;
  liveGroups.clear();
  agentLastGroup.clear();
  agentSteps.clear();
  toolIndex.clear();
  subagentCards.clear();
  askCards.clear();
  questionDrafts.clear();
  pendingQuestions.clear();
  syncRunBtn();
  streamGeneration++;
}

function replayAskCard(call) {
  const questions = Array.isArray(call.input?.questions) ? call.input.questions : [];
  if (questions.length === 0) return;
  const card = document.createElement("div");
  card.className = "question-card replay";
  card.dataset.qid = String(call.id ?? "");
  card.__replay = true;
  card.innerHTML = '<div class="qhead"><strong>? 模型提问</strong><span class="qstate">历史记录</span></div>';
  for (const q of questions) {
    const row = document.createElement("div");
    row.className = "qitem";
    row.innerHTML =
      (q.header ? `<span class="qchip">${escapeHtml(q.header)}</span> ` : "") +
      escapeHtml(q.question ?? "") +
      (Array.isArray(q.options) && q.options.length > 0
        ? `<div class="qdetail">候选：${escapeHtml(q.options.map((o) => o.label).join(" / "))}</div>`
        : "");
    card.appendChild(row);
  }
  streamAppend(card);
  askCards.set(String(call.id ?? ""), { el: card, questions });
}

function fillAskCardResult(callId, data) {
  const card = askCards.get(String(callId));
  if (!card) return;
  card.el.classList.add("resolved");
  let parsed = null;
  try {
    parsed = JSON.parse(String(data.content ?? ""));
  } catch {
    parsed = null;
  }
  if (parsed && Array.isArray(parsed.answers)) {
    for (const answer of parsed.answers) {
      const q = card.questions.find((item) => item.id === answer.id);
      const label = q ? q.question : String(answer.id ?? "");
      const value =
        [...(answer.selected || []), ...(answer.custom ? [answer.custom] : [])].join(" / ") || "（跳过）";
      const row = document.createElement("div");
      row.className = "qanswer";
      row.textContent = `✓ ${label} → ${value}`;
      card.el.appendChild(row);
    }
  } else if (parsed && parsed.pending) {
    const row = document.createElement("div");
    row.className = "qstate warn";
    row.textContent = "前台超时 · 仍可回答";
    card.el.appendChild(row);
  } else if (data.isError) {
    const row = document.createElement("div");
    row.className = "qstate warn";
    row.textContent = "这次提问没有拿到回答";
    card.el.appendChild(row);
  }
}

function legacyAskCard(data) {
  const card = document.createElement("div");
  card.className = "question-card replay resolved";
  card.dataset.legacyAsk = String(data.id ?? "");
  card.innerHTML =
    '<div class="qhead"><strong>? 模型提问</strong><span class="qstate">历史记录</span></div>' +
    `<div class="qtitle">${escapeHtml(String(data.question ?? ""))}</div>` +
    (data.context ? `<div class="qdetail">${escapeHtml(String(data.context))}</div>` : "") +
    (Array.isArray(data.options) && data.options.length > 0
      ? `<div class="qdetail">候选：${escapeHtml(data.options.map((o) => o?.label ?? "").join(" / "))}</div>`
      : "");
  streamAppend(card);
  return card;
}

/**
 * 把落盘的会话日志重放成 UI。
 *
 * 日志里只有"事实"（system/user/assistant/tool 结果/todo…），没有流式增量、
 * 也没有步骤边界 —— 所以这里按 assistant/message 里的 tool-call 块重建步骤组。
 */
function replayHistory(events) {
  replaying = true;
  resetTranscript();
  // 所有节点先挂 fragment，跑完一次性入 DOM（见 replaySink 的注释）
  replaySink = document.createDocumentFragment();
  replayTurnCount = 0;
  replayStep = 0;
  let lastGroup = null;
  let lastAssistantHadCalls = false;

  try {
    for (const event of events || []) {
      const data = event.data || {};
      switch (event.type) {
        case "session/created":
        case "system/message":
        case "runtime/context":
        case "context/preamble":
        case "assistant/attempt":
        case "llm/retry":
        case "llm/retry-started":
        case "sandbox/escalation":
        case "developer/message":
          break;

        case "turn/start":
          // 日志里的 turn 每次运行都从 1 开始（一个 Agent 实例一轮 run），
          // 所以这里按"会话里第几次开轮"来数，跨 run 也能看出边界。
          replayTurnCount += 1;
          replayStep = 0;
          lastGroup = null;
          lastAssistantHadCalls = false;
          if (replayTurnCount > 1) turnDivider(`第 ${replayTurnCount} 轮`);
          break;

        case "user/message": {
          const message = data.message || {};
          const blocks = Array.isArray(message.content) ? message.content : [];
          const text = blocks
            .filter((b) => b.type === "text")
            .map((b) => b.text || "")
            .join("");
          const imageMetas = blocks.filter((b) => b.type === "image").map((b) => b.image).filter(Boolean);
          userBubble({ text, source: data.source, imageMetas });
          break;
        }

        case "assistant/message": {
          const message = data.message || {};
          const blocks = Array.isArray(message.content) ? message.content : [];
          const text = blocks
            .filter((b) => b.type === "text")
            .map((b) => b.text || "")
            .join("");
          const calls = blocks
            .filter((b) => b.type === "tool-call")
            .map((b) => ({ id: b.id, name: b.name, input: b.input }));
          if (text) assistantBubble({ html: renderMarkdown(text) });
          if (calls.length > 0) {
            replayStep += 1;
            const group = newStepGroup({ step: replayStep, agent: "", open: false, running: false });
            for (const call of calls) createToolItem(group, call);
            lastGroup = group;
            lastAssistantHadCalls = true;
            for (const call of calls) if (call.name === "ask_user") replayAskCard(call);
          } else {
            lastAssistantHadCalls = false;
          }
          break;
        }

        case "tool/result": {
          const callId = String(data.callId ?? "");
          const ref = toolIndex.get(callId);
          if (ref) {
            fillToolResult(ref, { content: data.content, isError: data.isError, images: data.images });
            if (ref.name === "ask_user") fillAskCardResult(callId, data);
          } else if (lastGroup) {
            const ref2 = createToolItem(lastGroup, { name: data.name, input: undefined });
            fillToolResult(ref2, { content: data.content, isError: data.isError, images: data.images });
          } else {
            sysline(`<span class="dim">工具结果：${esc(clampText(String(data.content ?? ""), 180))}</span>`, "dim");
          }
          break;
        }

        case "todo/write":
          renderTodos(data.todos ?? []);
          break;
        case "goal/change":
          renderGoal(data.goal ?? null);
          break;
        case "plan/mode":
          renderPlan({ active: data.active === true, ...(data.plan ? { plan: data.plan } : {}) });
          break;
        case "anchor/message":
          sysline(`🔒 约束锚点：${esc(clampText(String(data.content ?? ""), 110))}`, "dim");
          break;
        case "anchor/retract":
          sysline("⊘ 一条约束锚点已撤回", "dim");
          break;
        case "compaction/summary":
          sysline("⟲ 上下文已压缩（旧轮次收成摘要）", "dim");
          break;
        case "compaction/prune":
          sysline(`✂ 剪枝 ${esc(String(data.pruned ?? "?"))} 条工具结果`, "dim");
          break;
        // 子代理：父级日志里只有 start/settled（子代理的步骤在它自己的会话里），
        // 所以重放时先建卡片，过程点"查看完整过程"去拉。
        case "subagent/start":
          renderSubagentStart(data);
          break;
        case "subagent/settled":
          renderSubagentSettled(data);
          break;
        case "ask/required":
          legacyAskCard(data);
          break;
        case "ask/answered": {
          const scope = replaySink ?? stream;
          const card = [...scope.querySelectorAll("[data-legacy-ask]")].pop();
          if (card) {
            const answer = String(data.answer ?? "").trim();
            card.querySelector(".qstate")?.replaceChildren(document.createTextNode(answer ? "已回答" : "未回答"));
            if (answer) {
              const row = document.createElement("div");
              row.className = "qanswer";
              row.textContent = `✓ ${answer}`;
              card.appendChild(row);
            }
          }
          break;
        }
        default:
          break;
      }
    }
  } finally {
    if (lastAssistantHadCalls && lastGroup) lastGroup.el.classList.remove("open");
    collapseAllGroups(true);
    // 一次性入 DOM：重放期间所有节点都在 fragment 上（没有逐条触发布局）
    if (replaySink) {
      stream.appendChild(replaySink);
      replaySink = null;
    }
    replaying = false;
    autoScroll = true;
    // 直接落到底：CSS 里 scroll-behavior: smooth 会把这一下变成一段动画，
    // 页面看起来像"没滚到底"（实测 400ms 后还差 860px）。
    const smooth = stream.style.scrollBehavior;
    stream.style.scrollBehavior = "auto";
    stream.scrollTop = stream.scrollHeight;
    stream.style.scrollBehavior = smooth;
  }
}

// ─────────────────────── 审批卡 ───────────────────────

function rememberLabel(a) {
  if (a.rememberLabel) return a.rememberLabel;
  if (a.escapePath) {
    const i = Math.max(a.escapePath.lastIndexOf("\\"), a.escapePath.lastIndexOf("/"));
    const dir = i > 0 ? a.escapePath.slice(0, i) : a.escapePath;
    return `允许目录 ${dir}（本次会话）`;
  }
  if (a.risk === "exec") return "总是允许该命令（永久）";
  return "总是允许该工具（本次会话）";
}

function renderApproval(a) {
  if (!a || !a.id) return;
  if (stream.querySelector(`[data-apid="${a.id}"]`)) return;
  closeLiveText();

  const el = document.createElement("div");
  el.className = "card-approval";
  el.dataset.apid = a.id;
  el.innerHTML =
    '<div class="ap-head"><strong>需要确认</strong>' +
    `<span class="ap-name">${esc(a.name)}</span>` +
    `<span class="ap-risk">[${esc(a.risk)}]</span></div>` +
    (a.reason ? `<div class="ap-reason">${esc(a.reason)}</div>` : "") +
    (a.escapePath ? `<div class="ap-path">越界路径：${esc(a.escapePath)}</div>` : "") +
    `<div class="ap-input">参数 ${esc(shortJson(a.input, 300))}</div>`;

  const actions = document.createElement("div");
  actions.className = "actions";
  actions.innerHTML =
    '<button data-act="yes">批准</button>' +
    '<button data-act="no">拒绝</button>' +
    `<button data-act="always">${esc(rememberLabel(a))}</button>`;

  actions.addEventListener("click", async (ev) => {
    const btn = ev.target.closest("button");
    if (!btn || btn.disabled) return;
    const act = btn.dataset.act;
    for (const b of actions.querySelectorAll("button")) b.disabled = true;
    try {
      const r = await fetch("/api/approve", {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ id: a.id, approved: act !== "no", remember: act === "always" }),
      });
      if (!r.ok) {
        const err = await r.json().catch(() => ({ error: r.statusText }));
        el.classList.add("resolved");
        el.insertAdjacentHTML("beforeend", `<div class="sysline dim">审批已失效：${esc(err.error)}</div>`);
      }
    } catch (err) {
      el.insertAdjacentHTML("beforeend", `<div class="sysline error">提交失败：${esc(err.message)}</div>`);
    }
  });

  el.appendChild(actions);
  streamAppend(el);
}

function resolveApprovalCard(id, approved, by) {
  const el = stream.querySelector(`[data-apid="${id}"]`);
  if (!el) return;
  el.classList.add("resolved");
  el.insertAdjacentHTML(
    "beforeend",
    `<div class="${approved ? "tool-ok" : "tool-err"} sysline ${approved ? "ok" : "error"}">` +
      `${approved ? "✓ 已批准" : "✗ 已拒绝"} <span class="dim">by ${esc(by ?? "?")}</span></div>`,
  );
  for (const b of el.querySelectorAll("button")) b.disabled = true;
}

// ─────────────────────── 提问卡（ask_user） ───────────────────────

const questionDrafts = new Map(); // callId → { [questionId]: { selected:Set, custom:string } }

function draftOf(callId, questions) {
  let draft = questionDrafts.get(callId);
  if (!draft) {
    draft = {};
    for (const q of questions) draft[q.id] = { selected: new Set(), custom: "" };
    questionDrafts.set(callId, draft);
  } else {
    for (const q of questions) if (!draft[q.id]) draft[q.id] = { selected: new Set(), custom: "" };
  }
  return draft;
}

function renderQuestion(callId, questions, state) {
  const existing = stream.querySelector(`[data-qid="${callId}"]`);
  if (existing) {
    if (!existing.__replay) return;
    existing.remove(); // 历史重放出来的静态卡：现在还在等回答，换成可交互的
  }
  closeLiveText();
  pendingQuestions.add(callId);
  syncRunBtn();

  const draft = draftOf(callId, questions);
  const el = document.createElement("div");
  el.className = "question-card";
  el.dataset.qid = callId;
  el.__questions = questions;
  el.innerHTML = '<div class="qhead"><strong>模型在向你提问</strong><span class="qstate"></span></div>';

  const setStateBadge = (next) => {
    const badge = el.querySelector(".qstate");
    if (!badge) return;
    if (next === "continued") {
      badge.textContent = "前台已超时 · 仍可回答";
      badge.className = "qstate warn";
    } else {
      badge.textContent = questions.length > 1 ? `${questions.length} 道题` : "";
      badge.className = "qstate";
    }
  };
  setStateBadge(state);

  questions.forEach((q) => {
    const item = document.createElement("div");
    item.className = "qitem";
    item.innerHTML =
      `<div class="qtitle">` +
      (q.header ? `<span class="qchip">${esc(q.header)}</span> ` : "") +
      `${esc(q.question)}` +
      (q.multiSelect ? ' <span class="dim">（可多选）</span>' : "") +
      `</div>`;
    if (q.detail) {
      const d = document.createElement("div");
      d.className = "qdetail";
      d.textContent = q.detail;
      item.appendChild(d);
    }

    const opts = document.createElement("div");
    opts.className = "qopts";
    for (const option of q.options ?? []) {
      const b = document.createElement("button");
      b.type = "button";
      b.className = "qopt";
      b.dataset.label = option.label;
      b.innerHTML = `<strong>${esc(option.label)}</strong>` +
        (option.description ? ` <span class="dim">— ${esc(option.description)}</span>` : "");
      b.addEventListener("click", () => {
        const cur = draft[q.id];
        if (q.multiSelect) {
          if (cur.selected.has(option.label)) cur.selected.delete(option.label);
          else cur.selected.add(option.label);
        } else {
          const only = cur.selected.has(option.label) && cur.selected.size === 1;
          cur.selected.clear();
          if (!only) cur.selected.add(option.label);
        }
        for (const btn of opts.querySelectorAll(".qopt")) {
          btn.classList.toggle("picked", cur.selected.has(btn.dataset.label));
        }
      });
      opts.appendChild(b);
    }
    item.appendChild(opts);

    const box = document.createElement("input");
    box.type = "text";
    box.className = "qcustom";
    box.placeholder = "也可以直接写（留空 = 跳过这题）";
    box.addEventListener("input", () => {
      draft[q.id].custom = box.value;
    });
    box.addEventListener("keydown", (ev) => {
      if (ev.key === "Enter" && !ev.isComposing) {
        ev.preventDefault();
        void submitAnswers(callId, questions, el);
      }
    });
    item.appendChild(box);
    el.appendChild(item);
  });

  const actions = document.createElement("div");
  actions.className = "qactions";
  const submit = document.createElement("button");
  submit.type = "button";
  submit.className = "qsubmit";
  submit.textContent = "提交回答";
  submit.addEventListener("click", () => void submitAnswers(callId, questions, el));
  const skipAll = document.createElement("button");
  skipAll.type = "button";
  skipAll.className = "qskip";
  skipAll.textContent = "全部跳过";
  skipAll.addEventListener("click", () => {
    for (const q of questions) {
      draft[q.id].selected.clear();
      draft[q.id].custom = "";
    }
    void submitAnswers(callId, questions, el);
  });
  actions.append(submit, skipAll);
  el.appendChild(actions);

  el.__setQuestionState = setStateBadge;
  streamAppend(el);
}

async function submitAnswers(callId, questions, el) {
  const draft = draftOf(callId, questions);
  const answers = questions.map((q) => {
    const d = draft[q.id];
    const custom = String(d.custom ?? "").trim();
    return {
      id: q.id,
      selected: [...d.selected],
      ...(custom ? { custom } : {}),
    };
  });

  pendingQuestions.delete(callId);
  syncRunBtn();
  if (el) for (const b of el.querySelectorAll("button, input")) b.disabled = true;
  try {
    const r = await fetch("/api/answer", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ callId, answers }),
    });
    if (!r.ok) {
      const err = await r.json().catch(() => ({ error: r.statusText }));
      if (el) {
        el.classList.add("resolved");
        el.insertAdjacentHTML("beforeend", `<div class="sysline dim">提问已失效：${esc(err.error)}</div>`);
      }
    } else {
      questionDrafts.delete(callId);
    }
  } catch (err) {
    if (el) el.insertAdjacentHTML("beforeend", `<div class="sysline error">提交失败：${esc(err.message)}</div>`);
  }
}

function syncQuestionCards(projection) {
  const active = projection?.active ?? [];
  for (const q of active) {
    const existing = stream.querySelector(`[data-qid="${q.callId}"]`);
    if (!existing) renderQuestion(q.callId, q.questions, q.state);
    else if (existing.__replay) renderQuestion(q.callId, q.questions, q.state);
    else if (typeof existing.__setQuestionState === "function") existing.__setQuestionState(q.state);
  }
  for (const el of stream.querySelectorAll(".question-card:not(.resolved)")) {
    const callId = el.dataset.qid;
    if (!callId) continue;
    if (!active.some((q) => q.callId === callId)) {
      el.classList.add("resolved");
      for (const b of el.querySelectorAll("button, input")) b.disabled = true;
    }
  }
  const before = pendingQuestions.size;
  pendingQuestions.clear();
  for (const q of active) pendingQuestions.add(q.callId);
  if (before !== pendingQuestions.size) syncRunBtn();
}

// ─────────────────────── 侧栏卡片 ───────────────────────

function renderPlan(state) {
  const box = $("plan");
  const badge = $("planBadge");
  if (!box || !badge) return;
  const active = state && state.active === true;
  badge.textContent = active ? "开" : "关";
  if (planBtn) planBtn.classList.toggle("active", active || planArmed);
  if (active) {
    box.innerHTML = '<span class="plan-on">只读调研中：完成后调用 exit_plan_mode 提交计划</span>';
  } else if (state && state.plan) {
    const first = String(state.plan).split("\n").find((line) => line.trim()) || "";
    box.innerHTML = `<span class="dim">最近提交的计划：${esc(clampText(first, 60))}</span>`;
  } else {
    box.innerHTML = '<span class="empty">只在调研/设计阶段开启</span>';
  }
}

function renderGoal(goal) {
  const box = $("goal");
  const badge = $("goalBadge");
  if (!box || !badge) return;
  if (!goal) {
    badge.textContent = "无";
    box.innerHTML = '<span class="empty">暂无（跨轮任务时模型会建）</span>';
    return;
  }
  const phaseLabel = { active: "进行中", paused: "已暂停", blocked: "受阻", complete: "已完成" };
  badge.textContent = phaseLabel[goal.phase] ?? String(goal.phase);
  const extra = [];
  if (goal.blockedReason) extra.push(`受阻：${esc(goal.blockedReason)}`);
  if (goal.summary) extra.push(`完成依据：${esc(goal.summary)}`);
  box.innerHTML =
    `<div class="goal-objective">${esc(goal.objective)}</div>` +
    `<div class="goal-meta">轮次 ${goal.roundsStarted}/${goal.maxGoalRounds}</div>` +
    (extra.length > 0 ? `<div class="goal-extra">${extra.join("<br>")}</div>` : "");
}

function renderTodos(todos) {
  lastTodos = Array.isArray(todos) ? todos : [];
  const ul = $("todos");
  const badge = $("todoCount");
  if (!ul || !badge) return;
  const active = lastTodos.filter((t) => String(t.status ?? "pending") !== "completed");
  const completed = lastTodos
    .filter((t) => String(t.status ?? "pending") === "completed")
    .filter((t) => !dismissedTodoCompleted.has(String(t.content ?? "")));
  // 已完成项最多留 2 条提示“刚做完什么”，其余收起；清理按钮可一次隐藏。
  const shown = [...active, ...completed.slice(0, 2)];
  badge.textContent = String(active.length);
  if (shown.length === 0) {
    ul.innerHTML = '<li class="empty">暂无（模型会在多步任务里自己维护）</li>';
    return;
  }
  const label = { pending: "待办", in_progress: "进行中", completed: "已完成" };
  ul.innerHTML = shown
    .map((t) => {
      const status = String(t.status ?? "pending");
      return `<li class="todo-${esc(status)}"><span class="todo-status">${label[status] ?? esc(status)}</span> ${esc(
        String(t.content ?? ""),
      )}</li>`;
    })
    .join("");
}

// ─────────────────────── 会话栏 ───────────────────────

function setSessionLabels({ id, model, title } = {}) {
  if (id !== undefined) activeSessionId = id || null;
  if (model !== undefined) activeModel = model || "";
  if (title !== undefined) activeTitle = title || "";

  sessionLabel.textContent = activeSessionId ? activeSessionId : "未开始";
  sessionTitle.textContent = activeTitle || (activeSessionId ? `会话 ${activeSessionId}` : "新会话");
  const modelText = activeModel || "—";
  modelChip.textContent = modelText;
  modelLabel.textContent = modelText;
  document.title = activeTitle ? `${activeTitle} · myprototype` : "myprototype · agent harness";
}

function renderSessionList(data) {
  const sessions = Array.isArray(data?.sessions) ? data.sessions : [];
  const children = Array.isArray(data?.children) ? data.children : [];
  sessionCountEl.textContent = data ? `共 ${data.total ?? sessions.length}` : "";
  if (archivedToggleEl) {
    archivedToggleEl.textContent = showingArchived ? "← 返回会话" : "🗄 已归档";
    archivedToggleEl.classList.toggle("on", showingArchived);
  }
  if (childrenToggleEl) {
    const n = data?.childrenTotal ?? children.length;
    childrenToggleEl.textContent = showingChildren ? `🤖 子代理 (${n})` : "🤖 子代理";
    childrenToggleEl.classList.toggle("on", showingChildren);
    // 归档视图下不展示子代理（两个过滤条件叠在一起会让人看不懂列表）
    childrenToggleEl.style.display = showingArchived ? "none" : "";
  }
  sessionListEl.innerHTML = "";
  if (sessions.length === 0) {
    const empty = document.createElement("div");
    empty.className = "sb-empty";
    empty.innerHTML = showingArchived ? "还没有归档的会话" : "还没有会话<br>发一句话就会自动建一个";
    sessionListEl.appendChild(empty);
    return;
  }
  let activeEntry = null;
  for (const item of sessions) {
    const row = buildSessionRow(item, false);
    sessionListEl.appendChild(row);
    if (item.id === activeSessionId) activeEntry = item;
  }
  // 子代理会话：挂在最后，标出父会话，点击可像普通会话一样查看完整聊天记录
  if (showingChildren && !showingArchived && children.length > 0) {
    const sep = document.createElement("div");
    sep.className = "sb-section";
    sep.textContent = `子代理会话 · ${data?.childrenTotal ?? children.length}`;
    sessionListEl.appendChild(sep);
    for (const item of children) sessionListEl.appendChild(buildSessionRow(item, true));
  }
  if (activeEntry) {
    const preview = activeEntry.title || titleOf(activeEntry.preview);
    if (preview && preview !== "（空会话）") {
      activeTitle = preview;
      setSessionLabels({});
    }
  }
}

/** 造一行会话。isChild 时缩进并显示父会话 id（子代理会话用它）。 */
function buildSessionRow(item, isChild) {
  const row = document.createElement("div");
  row.className = "sb-item" + (item.id === activeSessionId ? " active" : "") + (isChild ? " sb-child" : "");
  row.dataset.id = item.id;
  row.title = `${item.id}\n${item.parent ? "父会话：" + item.parent + "\n" : ""}${item.preview || "（无预览）"}`;
  const main = document.createElement("div");
  main.className = "sb-item-main";
  const title = document.createElement("div");
  title.className = "sb-item-title";
  title.textContent = (isChild ? "└ " : "") + (item.title || titleOf(item.preview));
  const meta = document.createElement("div");
  meta.className = "sb-item-meta";
  meta.textContent = `${relTime(item.updatedAt)} · ${item.events} 事件${isChild && item.parent ? " · d" + (item.depth ?? "?") : ""}`;
  main.append(title, meta);

  const actions = document.createElement("div");
  actions.className = "sb-actions";

  if (!showingArchived) {
    const ren = document.createElement("button");
    ren.type = "button";
    ren.className = "sb-act sb-rename";
    ren.dataset.rename = item.id;
    ren.title = "重命名";
    ren.textContent = "✎";
    actions.appendChild(ren);
  }

  const arc = document.createElement("button");
  arc.type = "button";
  arc.className = "sb-act sb-archive";
  arc.dataset.archive = item.id;
  arc.dataset.archived = item.archived ? "1" : "";
  arc.title = item.archived ? "取消归档" : "归档（从列表隐藏）";
  arc.textContent = item.archived ? "↩" : "🗄";
  actions.appendChild(arc);

  const del = document.createElement("button");
  del.type = "button";
  del.className = "sb-del";
  del.dataset.del = item.id;
  del.title = "删除这个会话";
  del.textContent = "×";
  actions.appendChild(del);

  row.append(main, actions);
  return row;
}

async function loadSessions() {
  try {
    const params = new URLSearchParams();
    if (showingArchived) params.set("archived", "1");
    if (showingChildren) params.set("includeChildren", "1");
    const qs = params.toString();
    const data = await api(`/api/sessions${qs ? "?" + qs : ""}`);
    knownEpoch = Math.max(knownEpoch, Number(data.epoch ?? 0));
    renderSessionList(data);
  } catch {
    /* 侧栏刷新失败不打扰用户 */
  }
}

// ── 会话整理：重命名 / 归档 ──

async function renameSession(id) {
  const row = [...sessionListEl.querySelectorAll(".sb-item")].find((el) => el.dataset.id === id);
  const current = row?.querySelector(".sb-item-title")?.textContent || "";
  const next = window.prompt("给这个会话起个名字（留空 = 恢复默认）", current);
  if (next === null) return; // 取消
  try {
    await postJson("/api/sessions/rename", { id, title: next });
    toast(next.trim() ? `已重命名为「${next.trim()}」` : "已恢复默认名字");
    await loadSessions();
  } catch (err) {
    toast(`重命名失败：${err.message}`, "error");
  }
}

async function archiveSession(id, archived) {
  try {
    await postJson("/api/sessions/archive", { id, archived });
    toast(archived ? "已归档（可从「已归档」找回）" : "已取消归档");
    await loadSessions();
  } catch (err) {
    toast(`${archived ? "归档" : "取消归档"}失败：${err.message}`, "error");
  }
}

/**
 * 显示"只加载了最近 N 轮"的提示条。
 *
 * 为什么要有它：页面看不全历史时必须**明确告诉用户**，否则他会以为更早的内容丢了。
 * 日志一个字都没删，只是这次没发给页面 —— 这句话要写在提示里。
 */
function renderHistoryNote(win, sessionIdOverride) {
  if (!historyNoteEl) return;
  if (!win || !win.truncated) {
    historyNoteEl.hidden = true;
    historyNoteEl.textContent = "";
    return;
  }
  const kept = Number(win.keptTurns ?? 0);
  const total = Number(win.totalTurns ?? 0);
  historyNoteEl.hidden = false;
  historyNoteEl.textContent =
    `为保持流畅，这里只加载了最近 ${kept} 轮（会话共 ${total} 轮）。` +
    `更早的内容没有删除，完整日志在 sessions/${sessionIdOverride || activeSessionId || "<会话id>"}.jsonl，` +
    `也可以用 session_read 工具读。`;
  historyNoteEl.title = `已丢弃 ${win.droppedEvents ?? 0} 个事件的显示（原始 ${win.totalEvents ?? 0}）`;
}

async function loadHistoryFor(id, { silent = false } = {}) {
  if (!id) return null;
  replaying = true;
  try {
    const data = await api(`/api/sessions/history?id=${encodeURIComponent(id)}`);
    knownEpoch = Math.max(knownEpoch, Number(data.epoch ?? 0));
    activeSessionId = data.id;
    activeModel = data.session?.model || activeModel;
    activeTitle = titleOf(sessionPreviewOf(data.events)) || "";
    setSessionLabels({ id: data.id, model: activeModel, title: activeTitle });
    replayHistory(data.events || []);
    renderHistoryNote(data.window);
    showWelcome(stream.childElementCount === 0);
    return Number.isFinite(Number(data.frameSeq)) ? Number(data.frameSeq) : null;
  } catch (err) {
    if (!silent) toast(`恢复会话失败：${err.message}`, "error");
    return null;
  } finally {
    replaying = false;
  }
}

async function selectSession(id) {
  if (!id || id === activeSessionId) return;
  if (staffView) {
    toast("正在查看员工会话：先返回主会话再切换", "error");
    return;
  }
  if (running) {
    toast("运行中不能切换会话：先停止或等它结束", "error");
    return;
  }
  const nonce = makeNonce();
  pendingNonces.add(nonce);
  try {
    const data = await postJson("/api/sessions/select", { id, nonce });
    rememberNonce(nonce);
    knownEpoch = Math.max(knownEpoch, Number(data.epoch ?? 0));
    activeSessionId = data.id;
    activeModel = data.session?.model || activeModel;
    activeTitle = titleOf(sessionPreviewOf(data.events)) || "";
    setSessionLabels({ id: data.id, model: activeModel, title: activeTitle });
    replayHistory(data.events || []);
    renderHistoryNote(data.window);
    showWelcome(stream.childElementCount === 0);
    setRunning(false);
    currentFrame = Math.max(currentFrame, Number(data.frameSeq ?? currentFrame));
    closeDrawers();
    await loadSessions();
    void refreshState();
  } catch (err) {
    rememberNonce(nonce);
    toast(`切换会话失败：${err.message}`, "error");
  }
}

async function newSession() {
  if (running) {
    toast("运行中不能新建会话：先停止或等它结束", "error");
    return;
  }
  const nonce = makeNonce();
  pendingNonces.add(nonce);
  try {
    const data = await postJson("/api/sessions/new", { nonce });
    rememberNonce(nonce);
    knownEpoch = Math.max(knownEpoch, Number(data.epoch ?? 0));
    activeSessionId = null;
    activeTitle = "";
    setSessionLabels({ id: null, title: "" });
    resetTranscript();
    showWelcome(true);
    setRunning(false);
    closeDrawers();
    await loadSessions();
    void refreshState();
    composerInput.focus();
  } catch (err) {
    rememberNonce(nonce);
    toast(`新建会话失败：${err.message}`, "error");
  }
}

async function deleteSession(id) {
  if (!id) return;
  if (running) {
    toast("运行中不能删除会话：先停止或等它结束", "error");
    return;
  }
  if (!window.confirm(`删除会话 ${id}？\n会话文件会从 sessions/ 里删掉，不能恢复。`)) return;
  const nonce = makeNonce();
  pendingNonces.add(nonce);
  try {
    const data = await api(`/api/sessions?id=${encodeURIComponent(id)}&nonce=${encodeURIComponent(nonce)}`, {
      method: "DELETE",
    });
    rememberNonce(nonce);
    knownEpoch = Math.max(knownEpoch, Number(data.epoch ?? 0));
    if (activeSessionId === id && data.activeSessionId === null) {
      activeSessionId = null;
      activeTitle = "";
      setSessionLabels({ id: null, title: "" });
      resetTranscript();
      showWelcome(true);
    }
    toast("会话已删除");
    await loadSessions();
    void refreshState();
  } catch (err) {
    rememberNonce(nonce);
    toast(`删除失败：${err.message}`, "error");
  }
}

// ─────────────────────── 抽屉（窄屏） ───────────────────────

function openDrawer(el) {
  if (typeof closeMemoryPanel === "function") closeMemoryPanel();
  closeDrawers();
  el.classList.add("open");
  const backdrop = $("drawerBackdrop");
  backdrop.classList.remove("hidden");
  requestAnimationFrame(() => backdrop.classList.add("show"));
}

function closeDrawers() {
  $("sessionbar").classList.remove("open");
  $("sidePanel").classList.remove("open");
  const backdrop = $("drawerBackdrop");
  backdrop.classList.remove("show");
  backdrop.classList.add("hidden");
}

// ─────────────────────── 事件渲染（SSE） ───────────────────────

function handleResetEvent(e) {
  if (isOwnNonce(e.nonce)) return; // 自己发起的操作：响应里已经处理过
  const epoch = Number(e.epoch ?? 0);
  if (epoch > 0 && epoch <= knownEpoch) return; // 过期广播
  knownEpoch = Math.max(knownEpoch, epoch);
  closeDrawers();
  if (e.reason === "select" && e.activeSessionId) {
    activeSessionId = e.activeSessionId;
    void loadHistoryFor(e.activeSessionId, { silent: true });
    return;
  }
  activeSessionId = null;
  activeTitle = "";
  setSessionLabels({ id: null, title: "" });
  resetTranscript();
  showWelcome(true);
  setRunning(false);
  void loadSessions();
}

// ─────────────────────── 子代理卡片（过程与结果可见） ───────────────────────
//
// 为什么单独做卡片：子代理的事件和父级混在一条时间线上时，根本看不出谁在干什么。
// 这里按 agent 名归集：过程（步骤/工具/流式文本）进卡片，结束后把最终输出折叠展示，
// 还能按 sessionId 拉子代理自己的完整会话（子代理会话是独立落盘的）。

const subagentCards = new Map(); // name → { el, body, status, sessionId }

function saLine(text, cls = "sa-line") {
  const d = document.createElement("div");
  d.className = cls;
  if (text) d.textContent = text;
  return d;
}

function subagentCardFor(name, info = {}) {
  let card = subagentCards.get(name);
  if (card) return card;
  const el = document.createElement("section");
  el.className = "card-subagent";
  el.innerHTML =
    `<div class="sa-head"><strong>⤷ ${esc(name)}</strong>` +
    `<span class="sa-meta">${esc(info.fork ? "fork" : "spawn")} · ${esc(String(info.preset || "general"))}` +
    `${info.description ? " · " + esc(clampText(String(info.description), 90)) : ""}</span>` +
    `<span class="sa-status">运行中</span></div>` +
    `<div class="sa-body"></div>`;
  const body = el.querySelector(".sa-body");
  const status = el.querySelector(".sa-status");
  card = { el, body, status, sessionId: String(info.sessionId || ""), name };
  subagentCards.set(name, card);
  streamAppend(el);
  return card;
}

/** 卡片头上的"查看完整过程"：拉子代理自己的会话日志，压成可读文本。 */
function saAddMoreButton(card) {
  if (card.el.querySelector(".sa-more") || !card.sessionId) return;
  const btn = document.createElement("button");
  btn.type = "button";
  btn.className = "sa-more";
  btn.textContent = "查看完整过程";
  btn.addEventListener("click", () => void loadSubagentHistory(card, btn));
  card.el.querySelector(".sa-head").appendChild(btn);
}

function saHistoryLine(ev) {
  const d = ev.data || {};
  if (ev.type === "user/message") {
    const t = (d.message?.content || []).filter((b) => b.type === "text").map((b) => b.text).join("");
    if (!t) return null;
    return saLine(`👤 ${clampText(t, 400)}`, "sa-line sa-user");
  }
  if (ev.type === "assistant/message") {
    const blocks = d.message?.content || [];
    const t = blocks.filter((b) => b.type === "text").map((b) => b.text).join("");
    const calls = blocks.filter((b) => b.type === "tool-call").map((b) => b.name);
    if (!t && calls.length === 0) return null;
    const parts = [];
    if (t) parts.push(clampText(t, 600));
    if (calls.length > 0) parts.push(`⚙ ${calls.join(", ")}`);
    return saLine(`🤖 ${parts.join("  ")}`, "sa-line sa-assistant");
  }
  if (ev.type === "tool/result") {
    const c = String(d.content ?? "");
    return saLine(`↳ ${d.name || "工具"}：${clampText(c, 240)}${d.isError ? "（失败）" : ""}`, "sa-line sa-tool");
  }
  return null;
}

async function loadSubagentHistory(card, btn) {
  btn.disabled = true;
  btn.textContent = "加载中…";
  try {
    const res = await fetch(`/api/sessions/history?id=${encodeURIComponent(card.sessionId)}`);
    if (!res.ok) throw new Error(`HTTP ${res.status}`);
    const data = await res.json();
    const events = Array.isArray(data?.events) ? data.events : [];
    const wrap = document.createElement("div");
    wrap.className = "sa-history";
    let n = 0;
    for (const ev of events) {
      const line = saHistoryLine(ev);
      if (line) {
        wrap.appendChild(line);
        n++;
      }
    }
    if (n === 0) wrap.appendChild(saLine("（这个子代理会话里没有可展示的事件）", "sa-line sa-dim"));
    card.body.appendChild(wrap);
    btn.textContent = "收起";
    btn.onclick = () => {
      wrap.remove();
      btn.textContent = "查看完整过程";
      btn.onclick = () => void loadSubagentHistory(card, btn);
    };
  } catch (err) {
    card.body.appendChild(saLine(`加载失败：${err instanceof Error ? err.message : String(err)}`, "sa-line sa-err"));
    btn.textContent = "重试";
  } finally {
    btn.disabled = false;
  }
}

function renderSubagentStart(e) {
  const card = subagentCardFor(String(e.name || "?"), e);
  if (e.sessionId) card.sessionId = String(e.sessionId);
  saAddMoreButton(card);
  return card;
}

function renderSubagentSettled(e) {
  const card = subagentCards.get(String(e.name || "")) || subagentCardFor(String(e.name || "?"), e);
  if (e.sessionId) card.sessionId = String(e.sessionId);
  saAddMoreButton(card);
  card.status.textContent = `status=${String(e.status || "?")}`;
  card.el.classList.add(e.status === "completed" ? "sa-ok" : "sa-err");
  if (e.review === "flagged") card.status.textContent += " · ⚠ 审核未通过";
  const preview = String(e.outputPreview || "");
  if (preview && !card.body.querySelector("details.sa-result")) {
    const det = document.createElement("details");
    det.className = "sa-result";
    det.innerHTML =
      `<summary>最终输出（${esc(String(e.outputChars ?? preview.length))} 字符）</summary>` +
      `<pre>${esc(preview)}</pre>`;
    card.body.appendChild(det);
  }
}

/** 子代理自己的事件路由进它的卡片；返回 true 表示"已消费，不再进主时间线"。 */
function routeAgentEvent(e) {
  const name = String(e.agent || "");
  if (!name) return false;
  const card = subagentCardFor(name);
  switch (e.type) {
    case "step/start":
      card.body.appendChild(saLine(`步骤 ${String(e.step ?? "?")}`, "sa-line sa-dim"));
      break;
    case "assistant/delta": {
      let live = card.body.querySelector(".sa-live[data-live='1']");
      if (!live) {
        live = saLine("", "sa-line sa-live");
        live.dataset.live = "1";
        card.body.appendChild(live);
      }
      live.textContent += String(e.text ?? "");
      break;
    }
    case "assistant/message": {
      const text = String(e.text ?? "");
      const live = card.body.querySelector(".sa-live[data-live='1']");
      if (live) {
        delete live.dataset.live;
        if (!live.textContent && text) live.textContent = clampText(text, 800);
      } else if (text) {
        card.body.appendChild(saLine(clampText(text, 800), "sa-line sa-live"));
      }
      break;
    }
    case "tool/call":
      card.body.appendChild(saLine(`⚙ ${String(e.name ?? "工具")}`, "sa-line sa-tool"));
      break;
    default:
      // llm/request、meter、tool/result 等太吵，只留在"完整过程"里
      break;
  }
  return true;
}

/**
 * 事件入口：先分流"员工"相关事件，再进主时间线渲染。
 *
 * 三种情况：
 * 1. staff/changed：只刷新左侧员工区，不渲染；
 * 2. 正在查看员工：只渲染该员工（含它名下的子代理）的事件，主时间线事件全部忽略；
 * 3. 正常主会话：员工的事件**不进** leader 时间线（否则员工的工作会刷屏），只留一条汇报提示。
 */
function render(e) {
  // 记忆层事件（蒸馏/合成/L3 保存）只刷新看板，不进聊天时间线
  if (typeof e.type === "string" && e.type.startsWith("memory/")) {
    if (memoryOpen) void refreshMemoryPanel();
    return;
  }
  if (e.type === "staff/changed") {
    void loadStaff();
    return;
  }
  // 任务板事件只更新右侧面板（不进对话时间线，否则每步都刷屏）
  if (typeof e.type === "string" && e.type.startsWith("task/")) {
    void loadTasks();
    // 文本来自任务标题（task_create / 收件箱文件 / webhook）——外部可控，必须转义
    if (e.type === "task/notice") sysline(esc(String(e.text ?? "")), "dim");
    return;
  }
  // 触发层事件同样只更新面板
  if (typeof e.type === "string" && e.type.startsWith("trigger/")) {
    void loadTriggers();
    if (e.type === "trigger/routed" || e.type === "trigger/ignored") {
      void loadTasks();
    }
    return;
  }
  if (staffView) {
    const name = String(e.agent || "");
    if (!name) return;
    if (name === staffView.id || name.startsWith(`${staffView.id}/`)) renderTimeline(e);
    return;
  }
  const owner = String(e.agent || "").split("/")[0];
  if (owner && staffIds.has(owner)) {
    if (e.type === "staff/report") sysline(`员工 ${esc(String(e.name ?? owner))} 发来汇报（左侧点开可看）`, "ok");
    return;
  }
  // 员工/子代理事件里的 agent 名本身来自模型或用户（staff_hire 的自由文本名）
  renderTimeline(e);
}

function renderTimeline(e) {
  // 子代理的事件先路由到它自己的卡片：混进主时间线会分不清谁在干什么。
  // 员工查看模式下，事件带着"员工本人"的 agent 名（不是子代理），要当时间线渲染而不是卡片。
  if (!staffView && e.agent && routeAgentEvent(e)) return;
  switch (e.type) {
    case "hello":
      return;

    case "reset":
      handleResetEvent(e);
      return;

    case "sessions/changed":
      void loadSessions();
      return;

    case "session/start": {
      const sid = String(e.sessionId ?? "");
      const fresh = e.fresh === true;
      knownEpoch = Math.max(knownEpoch, Number(e.epoch ?? 0));
      const changed = sid && sid !== activeSessionId;
      if (changed && fresh) {
        resetTranscript();
      } else if (changed) {
        // 别的标签页接着旧会话跑了一轮：把这边也切过去（先重放落盘历史，后续事件再流进来）
        activeSessionId = sid;
        void loadHistoryFor(sid, { silent: true });
      }
      activeSessionId = sid || null;
      activeModel = String(e.model ?? activeModel ?? "");
      setSessionLabels({ id: sid || null, model: activeModel });
      showWelcome(false);
      if (!fresh) turnDivider("新一轮");
      setRunning(true);
      void loadSessions();
      return;
    }

    case "turn/start":
      closeLiveText();
      if (Number(e.turn) > 1) turnDivider(`轮次 ${e.turn}`);
      return;

    case "step/start": {
      const agent = agentKeyOf(e.agent);
      agentSteps.set(agent, { turn: Number(e.turn ?? 0), step: Number(e.step ?? 0) });
      closeAgentGroup(agent);
      return;
    }

    case "step/end":
      closeAgentGroup(e.agent);
      return;

    case "user/message":
      closeLiveText();
      userBubble({ text: e.text, source: e.source, imageMetas: e.imageMetas });
      return;

    case "llm/request":
      sysline(
        `<span class="dim">${e.agent ? `[${esc(e.agent)}] ` : ""}→ 请求 msgs=${esc(String(e.messages ?? "?"))}` +
          ` ≈${esc(String(e.estimatedTokens ?? "?"))} tok · 日志 ${esc(String(e.logLength ?? "?"))} / surface ${esc(String(e.nodeCount ?? "?"))}</span>`,
        "dim",
      );
      return;

    case "assistant/delta":
      if (!e.agent) renderRootText(e.text);
      return;

    case "assistant/message": {
      const text = e.text !== undefined ? String(e.text) : "";
      const agent = e.agent || "";
      if (agent) {
        if (text) assistantBubble({ html: renderMarkdown(text), sub: true, meta: `[${agent}]` });
      } else {
        const hadLive = finalizeLiveText(text);
        if (!hadLive && text) assistantBubble({ html: renderMarkdown(text) });
      }
      const names = Array.isArray(e.toolCalls) ? e.toolCalls : [];
      if (names.length > 0) {
        const stepInfo = agentSteps.get(agent) || { turn: 0, step: 1 };
        const group = ensureLiveGroup(agent, stepInfo);
        for (const name of names) group.names.add(String(name));
        agentLastGroup.set(agent, group);
        updateGroupLabel(group);
      }
      return;
    }

    case "tool/dispatch":
      if (Number(e.total) > 1) {
        sysline(
          `<span class="dim">⇉ 派发 ${esc(String(e.total))} 个调用（可并发 ${esc(String(e.parallel ?? "?"))} · 独占 ${esc(String(e.exclusive ?? "?"))}）</span>`,
          "dim",
        );
      }
      return;

    case "tool/call": {
      closeLiveText();
      const agent = agentKeyOf(e.agent);
      const id = e.id ? String(e.id) : "";
      const existing = id ? toolIndex.get(id) : null;
      if (existing) {
        existing.el.classList.remove("ok", "err");
        existing.el.classList.add("running");
        const group = existing.group;
        if (group) {
          agentLastGroup.set(agent, group);
          if (!group.el.__userToggled) group.el.classList.add("open");
        }
        return;
      }
      let group = agentLastGroup.get(agent);
      if (!group) {
        const stepInfo = agentSteps.get(agent) || { turn: 0, step: 1 };
        group = ensureLiveGroup(agent, stepInfo);
        agentLastGroup.set(agent, group);
      }
      if (!group.el.__userToggled) group.el.classList.add("open");
      createToolItem(group, { id, name: e.name, input: e.input, risk: e.risk });
      return;
    }

    case "tool/result":
      handleLiveToolResult(e);
      return;

    case "approval/required":
      renderApproval(e);
      return;

    case "approval/resolved":
      resolveApprovalCard(e.id, e.approved === true, e.by);
      return;

    case "web/search":
      sysline(
        `⌕ 联网搜索 <span class="dim">「${esc(clampText((e.queries || []).join(" / "), 70))}」· ${esc(String(e.sources ?? "?"))} 条来源 · ${esc(String(e.ms ?? "?"))}ms</span>`,
        "dim",
      );
      return;

    case "web/fetch":
      sysline(
        `⇣ 打开网页 <span class="dim">${esc(clampText(String(e.url ?? ""), 90))} · ${esc(String(e.chars ?? "?"))} 字符${e.cached ? " · 缓存" : ` · ${esc(String(e.ms ?? "?"))}ms`}${e.truncated ? " · 已截断" : ""}</span>`,
        "dim",
      );
      return;

    case "web/search-failed":
    case "web/fetch-failed":
      sysline(`✗ 联网失败 <span class="dim">${esc(String(e.code ?? "?"))}</span>`, "error");
      return;

    case "ask/required":
      renderQuestion(e.callId, e.questions ?? [], "open");
      return;

    case "ask/pending": {
      const el = stream.querySelector(`[data-qid="${e.callId}"]`);
      if (el && typeof el.__setQuestionState === "function") el.__setQuestionState("continued");
      return;
    }

    case "ask/answered": {
      pendingQuestions.delete(e.callId);
      syncRunBtn();
      const el = stream.querySelector(`[data-qid="${e.callId}"]`);
      if (el) {
        el.classList.add("resolved");
        el.insertAdjacentHTML(
          "beforeend",
          `<div class="sysline ok">✓ 已提交${e.late ? "（迟到回答：会作为一条用户消息送到下一轮）" : ""} ` +
            `<span class="dim">by ${esc(e.channel ?? "?")}</span></div>`,
        );
        for (const b of el.querySelectorAll("button, input")) b.disabled = true;
      }
      return;
    }

    case "ask/unavailable": {
      pendingQuestions.delete(e.callId);
      syncRunBtn();
      const el = stream.querySelector(`[data-qid="${e.callId}"]`);
      if (el) {
        el.classList.add("resolved");
        el.insertAdjacentHTML("beforeend", `<div class="sysline warn">⊘ 没有拿到回答：${esc(e.reason ?? "")}</div>`);
        for (const b of el.querySelectorAll("button, input")) b.disabled = true;
      }
      return;
    }

    case "subagent/start":
      renderSubagentStart(e);
      return;

    case "subagent/settled":
      renderSubagentSettled(e);
      return;

    case "workflow/plan": {
      const el = document.createElement("div");
      el.className = "card-plan";
      el.innerHTML =
        "<strong>▤ workflow 计划</strong><br>" +
        `阶段：${esc((e.phases || []).join(" → "))}<br>` +
        `预计：<strong>${esc(String(e.expectedAgents ?? "?"))}</strong> 个子代理 · <span class="dim">≈${esc(String(e.estimateTokens ?? "?"))} tokens</span><br>` +
        `理由：<span class="dim">${esc(String(e.reason ?? ""))}</span>`;
      streamAppend(el);
      return;
    }

    case "workflow/phase":
      sysline(`◆ 阶段 ${esc(String(e.name ?? ""))}`, "dim");
      return;

    case "workflow/agent":
      if (e.state === "start") {
        sysline(`&nbsp;· #${esc(String(e.index ?? "?"))} ${esc(String(e.label ?? ""))} <span class="dim">[${esc(String(e.phase ?? ""))}]</span>`, "dim");
      } else {
        const mark = e.outcome === "completed" ? "✓" : e.outcome === "cancelled" ? "⊘" : "✗";
        sysline(
          `&nbsp;${mark} #${esc(String(e.index ?? "?"))} ${esc(String(e.label ?? ""))} <span class="dim">${esc(String(e.outcome ?? ""))} ${esc(String(e.chars ?? "?"))} 字符</span>`,
          "dim",
        );
      }
      return;

    case "workflow/log":
      sysline(`&nbsp;| ${esc(String(e.message ?? ""))}`, "dim");
      return;

    case "workflow/end":
      sysline(
        `<strong>${e.ok ? "▤ workflow 完成" : e.stopReason === "cancelled" ? "▤ workflow 已取消" : "▤ workflow 失败"}</strong> ` +
          `<span class="dim">${esc(String(e.agents ?? "?"))} 个 · 失败 ${esc(String(e.failed ?? "?"))} · ${esc(String(e.ms ?? "?"))}ms · 实际 ≈${esc(String(e.tokens ?? "?"))} tokens</span>`,
        e.ok ? "dim" : "warn",
      );
      return;

    case "workflow/cancelled":
      sysline(`▤ workflow 已取消 <span class="dim">${esc(String(e.reason ?? ""))}</span>`, "warn");
      return;

    case "prune":
      sysline(`✂ 剪枝 ${esc(String(e.pruned ?? "?"))} 条工具结果 <span class="dim">${esc(String(e.charsBefore ?? "?"))} → ${esc(String(e.charsAfter ?? "?"))} 码点</span>`, "warn");
      return;

    case "compaction":
      sysline(
        `${e.manual ? "⟲ 手动压缩" : "⟲ 压缩"} 遮蔽 ${esc(String(e.shadowed ?? "?"))} 个节点 <span class="dim">≈${esc(String(e.tokensBefore ?? "?"))} → ≈${esc(String(e.tokensAfter ?? "?"))} tok</span>`,
        "warn",
      );
      // 手动压缩会改 surface/计量：立刻刷新侧栏（日志/surface/投影 + 上下文条）
      if (e.manual) void refreshState();
      return;

    case "anchor/hint":
      sysline("⚑ 检测到可能的长期约束，已提示模型", "dim");
      return;

    case "anchor/flushed":
      sysline(`🔒 已固化 ${esc(String(e.count ?? "?"))} 条锚点`, "dim");
      return;

    case "plan/change":
      planArmed = e.active === true;
      renderPlan({ active: e.active === true });
      sysline(e.active ? "📝 已进入计划模式（只读调研）" : "📝 已退出计划模式", "dim");
      return;

    case "plan/approved":
      planArmed = false;
      renderPlan({ active: false });
      sysline(`📝 计划已批准（${esc(String(e.chars ?? "?"))} 字符）—— 开始执行`, "dim");
      return;

    case "plan/rejected":
      renderPlan({ active: true });
      sysline(`📝 计划未通过${e.feedback ? `：${esc(String(e.feedback))}` : ""}，继续规划`, "warn");
      return;

    case "goal/change":
      renderGoal(e.goal ?? null);
      if (e.goal) {
        sysline(
          `🎯 目标更新：${esc(String(e.goal.phase ?? ""))}（轮次 ${esc(String(e.goal.roundsStarted ?? 0))}/${esc(String(e.goal.maxGoalRounds ?? 0))}）—— ${esc(String(e.goal.objective ?? ""))}`,
          "dim",
        );
      }
      return;

    case "goal/round-start":
    case "goal/round":
    case "goal/round-started":
      sysline(`🎯 goal 自动续行：第 ${esc(String(e.round ?? "?"))}/${esc(String(e.max ?? "?"))} 轮`, "dim");
      return;

    case "goal/blocked":
      sysline(`🎯 goal 受阻：${esc(String(e.reason ?? ""))}`, "warn");
      return;

    case "todo/write": {
      renderTodos(e.todos ?? []);
      const c = e.counts ?? { pending: 0, inProgress: 0, completed: 0 };
      sysline(
        `📋 任务清单已更新：${esc(String(c.pending ?? 0))} 待办 / ${esc(String(c.inProgress ?? 0))} 进行中 / ${esc(String(c.completed ?? 0))} 已完成`,
        "dim",
      );
      return;
    }

    case "notice":
      if (e.level === "info") sysline(`${e.agent ? `<span class="agent-tag">[${esc(e.agent)}]</span> ` : ""}<span class="dim">· ${esc(String(e.message ?? ""))}</span>`, "dim");
      else sysline(`${e.agent ? `<span class="agent-tag">[${esc(e.agent)}]</span> ` : ""}${e.level === "error" ? "✗" : "!"} ${esc(String(e.message ?? ""))}`, e.level === "error" ? "error" : "warn");
      return;

    case "turn/end": {
      const reason = e.reason || {};
      if (reason.kind && reason.kind !== "completed") {
        sysline(
          `turn/end: ${esc(String(reason.kind))} <span class="dim">${esc(String(reason.message ?? reason.reason ?? ""))}</span>`,
          reason.kind === "error" ? "error" : "warn",
        );
      }
      return;
    }

    case "run/done":
      finalizeLiveText();
      closeAllRunningGroups();
      collapseAllGroups(true);
      setRunning(false);
      sysline(`— 运行结束（${esc(String(e.reason ?? "completed"))}）`, "dim");
      void loadSessions();
      void refreshState();
      return;

    case "run/error":
      finalizeLiveText();
      closeAllRunningGroups();
      collapseAllGroups(true);
      setRunning(false);
      sysline(`运行出错：${esc(String(e.message ?? ""))}`, "error");
      void loadSessions();
      void refreshState();
      return;

    case "repeat/reminder":
      sysline(`↻ 重复调用提醒：${esc(String(e.tool ?? "?"))} 已连续 ${esc(String(e.count ?? "?"))} 次`, "dim");
      return;

    case "llm/retry":
      if (liveTextEl) liveTextEl.body.textContent = "";
      sysline(
        `↻ LLM 请求失败，第 ${esc(String(e.retry ?? "?"))}/${esc(String(e.maxRetries ?? "?"))} 次重试（${esc(String(e.delayMs ?? "?"))}ms 后）`,
        "warn",
      );
      return;

    case "llm/retry-give-up":
      sysline(`✗ LLM 重试放弃：${esc(String(e.code ?? ""))} ${esc(String(e.reason ?? ""))}`, "error");
      return;

    case "steering/note":
    case "agent/pre-step":
    case "meter":
    default:
      return;
  }
}

// ─────────────────────── 状态面板 ───────────────────────

function setRunning(value) {
  running = value;
  syncRunBtn();
  syncCompactBtn();
  stopBtn.disabled = !value;
  statusDot.className = "dot" + (value ? " running" : "");
  if (compactBtn) compactBtn.disabled = compacting;
}

/**
 * 压缩按钮只在"正在压缩"时禁用。
 *
 * 之前的 bug/体验问题：运行中也把按钮置灰，但灰按钮点不了、也不告诉用户为什么，
 * 只能看到"压缩"两个字点不动。现在运行中照样可点，点了给明确 toast；
 * 真正禁用只发生在压缩请求进行中（避免重复提交）。
 */
function syncCompactBtn() {
  if (!compactBtn) return;
  compactBtn.disabled = compacting;
  compactBtn.title = compacting
    ? "正在压缩…"
    : running
      ? "运行中不可压缩：等这一轮结束或先停止（点一下会提示原因）"
      : "手动压缩上下文：模型把旧消息摘要成检查点，surface 遮蔽旧节点；日志一条不删";
}

function syncRunBtn() {
  const canAnswer = pendingQuestions.size > 0;
  runBtn.disabled = Boolean(staffView) || (running && !canAnswer);
  composerInput.placeholder = staffView
    ? `正在查看员工「${staffView.name}」的会话（只读）；点「返回主会话」继续对话`
    : canAnswer
      ? "直接输入 = 回答问题，Enter 发送"
      : "输入任务，Enter 发送，Shift+Enter 换行（可以直接粘贴图片）";
}

function applyState(s) {
  if (!s || !s.stats) return;
  $("stLog").textContent = String(s.stats.logLength ?? "—");
  $("stNodes").textContent = String(s.stats.nodeCount ?? "—");
  $("stDerived").textContent = String(s.stats.derivedCount ?? "—");
  $("stSteps").textContent = String(s.steps ?? "—");

  const meter = s.meter || {};
  const budget = Number(meter.budget) || 1;
  const used = Number(meter.lastInput) || 0;
  $("ctxText").textContent = `${used} / ${budget} tok`;
  const pct = Math.min(100, Math.round((used / budget) * 100));
  const bar = $("ctxBar");
  bar.style.width = pct + "%";
  bar.style.background = pct > 80 ? "var(--red)" : pct > 55 ? "var(--yellow)" : "var(--green)";
  $("tokIn").textContent = `↑${Number(meter.totalInput) || 0}`;
  $("tokOut").textContent = `↓${Number(meter.totalOutput) || 0}`;
  const b = s.breakdown || { system: 0, tools: 0, messages: 0 };
  $("mixLine").textContent = `system ${b.system} / tools ${b.tools} / msg ${b.messages}`;

  // 锚点面板只显示**仍然生效**的锚点：撤回后的记录留在日志里可审计，
  // 但 Web 端不再显示"已撤回"残留（用户明确要求撤掉后看不到）。
  const allAnchors = Array.isArray(s.anchors) ? s.anchors : [];
  const anchors = allAnchors.filter((a) => !a.retracted);
  $("anchorCount").textContent = String(anchors.length);
  $("anchors").innerHTML =
    anchors.length === 0
      ? '<li class="empty">暂无</li>'
      : anchors
          .map((a) => `<li class="locked">🔒 ${esc(a.content)}</li>`)
          .join("");

  renderPlan(s.planMode ?? { active: false });
  renderGoal(s.goal ?? null);
  renderTodos(s.todos ?? []);

  const agents = Array.isArray(s.agents) ? s.agents : [];
  $("agents").innerHTML =
    agents.length === 0
      ? '<li class="empty">暂无</li>'
      : agents
          .map((a) => `<li class="${esc(a.state)}">${esc(a.name)} <span class="dim">${esc(a.state)}</span></li>`)
          .join("");

  // 页面刷新后恢复还在等处理的审批卡
  const approvals = Array.isArray(s.approvals) ? s.approvals : [];
  for (const a of approvals) renderApproval(a);
  for (const el of stream.querySelectorAll(".card-approval:not(.resolved)")) {
    if (!approvals.some((a) => a.id === el.dataset.apid)) {
      el.classList.add("resolved");
      for (const btn of el.querySelectorAll("button")) btn.disabled = true;
    }
  }

  // 提问卡按投影同步（刷新后照样恢复）
  syncQuestionCards(s.questions);

  if (s.sessionMeta?.model) {
    activeModel = String(s.sessionMeta.model);
    setSessionLabels({});
  }
  if (!sendInFlight) setRunning(s.running === true);
  // 手动压缩只在"正在压缩"时禁用；运行中/无会话也允许点，点了给明确提示，而不是灰着一个按钮让人猜。
  syncCompactBtn();
  $("ctxBadge").textContent = s.sessionMeta?.id ? "已载入" : "—";
}

// ─────────────────────── 手动压缩 ───────────────────────
//
// 和自动压缩是同一套机制：服务端让模型把旧消息摘要成检查点（compaction/summary），
// 再加一条带 replace 的 user/message 把旧节点从 surface 遮蔽。**日志只追加不删**，
// 所以这里只发请求、提示结果；侧栏的 日志/surface/投影 数字由 /api/state 轮询刷新，
// 能直接看到"日志不变、surface/投影变短"。

async function compactNowUI() {
  if (running) {
    toast("运行中不能压缩：等这一轮结束或先停止", "warn");
    return;
  }
  if (!activeSessionId) {
    toast("当前没有活动会话：先在左侧选一个会话", "warn");
    return;
  }
  const label = compactBtn ? compactBtn.textContent : "";
  compacting = true;
  if (compactBtn) {
    compactBtn.textContent = "压缩中…";
    syncCompactBtn();
  }
  try {
    const r = await postJson("/api/compact", {});
    if (r.compacted) {
      toast(
        `已压缩：遮蔽 ${r.shadowed} 个节点，日志 ${r.logLength} 条不变，` +
          `surface ${r.nodesBefore}→${r.nodesAfter}，≈${r.tokensBefore}→≈${r.tokensAfter} tok`,
      );
    } else {
      toast(`压缩跳过：${r.reason || "没有可压缩的区间"}`, "warn");
    }
    void refreshState();
  } catch (err) {
    toast(`压缩失败：${err.message}`, "error");
  } finally {
    compacting = false;
    if (compactBtn) compactBtn.textContent = label;
    syncCompactBtn();
  }
}

async function refreshState() {
  try {
    const s = await api("/api/state");
    // 看门狗：/api/run 的请求若异常悬挂，sendInFlight 会把 running 永久钉死 → 压缩/停止按钮都没法用。
    // 超过 30s 且服务端已空闲，就强制恢复本地状态（真实运行中时 server.running 仍为 true，会再被同步回去）。
    if (sendInFlight && sendStartedAt > 0 && Date.now() - sendStartedAt > 30_000 && s.running !== true) {
      sendInFlight = false;
      sendStartedAt = 0;
      setRunning(false);
    }
    knownEpoch = Math.max(knownEpoch, Number(s.epoch ?? 0));
    // 活动会话变了（另一个标签页切换/清理）→ 跟上
    if (!replaying && !sendInFlight) {
      const sid = s.activeSessionId ?? s.sessionId ?? null;
      if (sid && sid !== activeSessionId && !s.running) {
        await loadHistoryFor(sid, { silent: true });
      } else if (!sid && activeSessionId && !s.running) {
        activeSessionId = null;
        activeTitle = "";
        setSessionLabels({ id: null, title: "" });
        resetTranscript();
        showWelcome(true);
      }
    }
    applyState(s);
  } catch {
    /* 网络抖动忽略 */
  }
}

// ─────────────────────── 发送 / 输入区 ───────────────────────

function autosizeComposer() {
  composerInput.style.height = "auto";
  composerInput.style.height = Math.min(composerInput.scrollHeight, 220) + "px";
}

async function uploadImage(file) {
  const data = await new Promise((resolve, reject) => {
    const reader = new FileReader();
    reader.onload = () => resolve(String(reader.result ?? ""));
    reader.onerror = () => reject(new Error("读取图片失败"));
    reader.readAsDataURL(file);
  });
  const r = await fetch("/api/attach", {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ data, name: file.name || "paste" }),
  });
  const body = await r.json().catch(() => ({}));
  if (!r.ok) throw new Error(body.error ?? `上传失败（${r.status}）`);
  return body.image;
}

function renderPendingImages() {
  const tray = $("attach-tray");
  if (!tray) return;
  tray.innerHTML = "";
  for (const [index, meta] of pendingImages.entries()) {
    const cell = document.createElement("span");
    cell.className = "attachment";
    cell.appendChild(imageThumb(meta, 44));
    const x = document.createElement("button");
    x.type = "button";
    x.textContent = "×";
    x.title = "移除";
    x.addEventListener("click", () => {
      pendingImages.splice(index, 1);
      renderPendingImages();
    });
    cell.appendChild(x);
    tray.appendChild(cell);
  }
  tray.classList.toggle("hidden", pendingImages.length === 0);
}

async function send() {
  const task = composerInput.value.trim();
  if (!task) return;
  if (staffView) {
    toast(`正在查看员工「${staffView.name}」的会话（只读）；点「返回主会话」后再发消息`, "error");
    return;
  }

  // 有提问在等回答：输入框里这句话就是答案（详情见原实现的注释）
  if (pendingQuestions.size > 0) {
    const [callId] = [...pendingQuestions];
    const el = stream.querySelector(`[data-qid="${callId}"]`);
    const items = el ? [...el.querySelectorAll(".qitem")] : [];
    if (items.length === 1) {
      composerInput.value = "";
      autosizeComposer();
      const box = items[0].querySelector(".qcustom");
      if (box) {
        box.value = task;
        box.dispatchEvent(new Event("input"));
      }
      sysline("（有提问在等回答，这句话作为回答）", "dim");
      void submitAnswers(callId, el?.__questions ?? [], el);
    } else {
      sysline("（这次提问有好几道题，请在卡片里逐题作答）", "dim");
    }
    return;
  }

  // 运行中再发送 = 排队到下一轮（不打断当前执行）。
  // 以前这里走 /api/steer，会把话插进当前轮的下一个 step，容易让模型中途换题；
  // 现在单独排队，当前轮结束后宿主自动用这句话开下一轮。
  if (running) {
    composerInput.value = "";
    autosizeComposer();
    try {
      const r = await fetch("/api/queue", {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({
          task,
          policy: policySelect.value,
          planMode: planArmed,
          images: pendingImages.map((m) => m),
        }),
      });
      const data = await r.json().catch(() => ({}));
      if (!r.ok) {
        sysline(`排队失败：${esc(data.error ?? r.statusText)}`, "error");
        composerInput.value = task;
        autosizeComposer();
      } else {
        sysline(`已排队到下一轮（当前执行结束后自动提交，位置 ${data.position ?? "?"}）：${esc(task.slice(0, 100))}`, "dim");
        pendingImages.length = 0;
        renderPendingImages();
      }
    } catch (err) {
      sysline(`排队失败：${esc(err.message)}`, "error");
      composerInput.value = task;
      autosizeComposer();
    }
    return;
  }

  composerInput.value = "";
  autosizeComposer();
  autoScroll = true;
  jumpBtn.classList.add("hidden");
  setRunning(true);
  sendInFlight = true;
  sendStartedAt = Date.now();

  try {
    const images = pendingImages.map((m) => m);
    const data = await postJson("/api/run", {
      task,
      policy: policySelect.value,
      images,
      planMode: planArmed,
    });
    knownEpoch = Math.max(knownEpoch, Number(data.epoch ?? 0));
    if (data.sessionId) {
      const changed = String(data.sessionId) !== activeSessionId;
      activeSessionId = String(data.sessionId);
      if (changed && data.fresh) resetTranscript();
      setSessionLabels({ id: activeSessionId });
      showWelcome(false);
    }
    if (planArmed) {
      planArmed = false;
      planBtn?.classList.remove("active");
    }
    pendingImages.length = 0;
    renderPendingImages();
    void loadSessions();
  } catch (err) {
    const body = err.body || {};
    sysline(`无法启动：${esc(err.message)}${body.hint ? `（${esc(body.hint)}）` : ""}`, "error");
    setRunning(false);
  } finally {
    sendInFlight = false;
    sendStartedAt = 0;
    setRunning(running);
  }
}

// ─────────────────────── 复制按钮（代码块） ───────────────────────

async function copyText(text) {
  if (navigator.clipboard && navigator.clipboard.writeText) {
    try {
      await navigator.clipboard.writeText(text);
      return;
    } catch {
      // 无权限 / 非安全上下文：降级到老办法，别把"复制"变成"报错"
    }
  }
  const ta = document.createElement("textarea");
  ta.value = text;
  ta.style.position = "fixed";
  ta.style.opacity = "0";
  document.body.appendChild(ta);
  ta.select();
  const ok = document.execCommand("copy");
  ta.remove();
  if (!ok) throw new Error("浏览器不允许剪贴板操作");
}

// ─────────────────────── UI 绑定 ───────────────────────

function wireUI() {
  runBtn.addEventListener("click", () => void send());

  composerInput.addEventListener("input", autosizeComposer);
  composerInput.addEventListener("keydown", (ev) => {
    if (ev.key === "Enter" && !ev.shiftKey && !ev.isComposing) {
      ev.preventDefault();
      void send();
    }
  });
  composerInput.addEventListener("paste", async (ev) => {
    const files = [...(ev.clipboardData?.files ?? [])].filter((f) => f.type.startsWith("image/"));
    if (files.length === 0) return;
    ev.preventDefault();
    for (const file of files) {
      try {
        pendingImages.push(await uploadImage(file));
      } catch (err) {
        sysline(`图片上传失败：${esc(err.message)}`, "error");
      }
    }
    renderPendingImages();
  });

  planBtn?.addEventListener("click", () => {
    planArmed = !planArmed;
    planBtn.classList.toggle("active", planArmed);
    sysline(planArmed ? "📝 下一次发送将以计划模式开始（只读调研）" : "📝 已取消计划模式标记", "dim");
  });

  compactBtn?.addEventListener("click", () => void compactNowUI());

  const attachBtn = $("attach-btn");
  const attachInput = $("attach-input");
  attachBtn?.addEventListener("click", () => attachInput?.click());
  attachInput?.addEventListener("change", async () => {
    for (const file of [...(attachInput.files ?? [])]) {
      try {
        pendingImages.push(await uploadImage(file));
      } catch (err) {
        sysline(`图片上传失败：${esc(err.message)}`, "error");
      }
    }
    attachInput.value = "";
    renderPendingImages();
  });

  stopBtn.addEventListener("click", async () => {
    try {
      await fetch("/api/stop", { method: "POST" });
    } catch {
      /* 忽略 */
    }
  });

  stream.addEventListener("scroll", () => {
    autoScroll = nearBottom();
    jumpBtn.classList.toggle("hidden", autoScroll);
  });
  jumpBtn.addEventListener("click", () => {
    autoScroll = true;
    jumpBtn.classList.add("hidden");
    stream.scrollTop = stream.scrollHeight;
  });

  // 代码块复制
  stream.addEventListener("click", (ev) => {
    const btn = ev.target.closest(".copy-btn");
    if (!btn) return;
    const block = btn.closest(".codeblock");
    const code = block ? block.querySelector("code") : null;
    if (!code) return;
    copyText(code.textContent || "")
      .then(() => {
        btn.textContent = "已复制";
        setTimeout(() => {
          btn.textContent = "复制";
        }, 1200);
      })
      .catch(() => toast("复制失败", "error"));
  });

  $("sessionList").addEventListener("click", (ev) => {
    const del = ev.target.closest(".sb-del");
    if (del) {
      ev.stopPropagation();
      void deleteSession(del.dataset.del);
      return;
    }
    const ren = ev.target.closest(".sb-rename");
    if (ren) {
      ev.stopPropagation();
      void renameSession(ren.dataset.rename);
      return;
    }
    const arc = ev.target.closest(".sb-archive");
    if (arc) {
      ev.stopPropagation();
      void archiveSession(arc.dataset.archive, arc.dataset.archived !== "1");
      return;
    }
    const row = ev.target.closest(".sb-item");
    if (row) void selectSession(row.dataset.id);
  });

  archivedToggleEl?.addEventListener("click", () => {
    showingArchived = !showingArchived;
    void loadSessions();
  });

  childrenToggleEl?.addEventListener("click", () => {
    showingChildren = !showingChildren;
    void loadSessions();
  });

  $("newSessionBtn").addEventListener("click", () => void newSession());
  staffViewBack?.addEventListener("click", () => void exitStaffView());
  $("menuBtn").addEventListener("click", () => openDrawer($("sessionbar")));
  $("sideToggle").addEventListener("click", () => openDrawer($("sidePanel")));
  $("drawerBackdrop").addEventListener("click", () => {
    closeDrawers();
    closeMemoryPanel();
  });
}

// ─────────────────────── 长期员工（左侧） ───────────────────────

async function loadStaff() {
  try {
    const data = await api("/api/staff");
    staffEmployeesEnabled = data.enabled === true;
    staffEmployees = Array.isArray(data.employees) ? data.employees : [];
    staffIds = new Set(staffEmployees.map((e) => e.id));
    renderStaff();
  } catch {
    // 老版本宿主没有 /api/staff：静默（功能不存在，不是错误）
  }
}

function renderStaff() {
  if (!staffSection) return;
  // 有员工就显示（即使本宿主没启用 staff —— 员工可能是 CLI 里雇的，仍然可以只读查看历史）
  const show = staffEmployees.length > 0;
  staffSection.classList.toggle("hidden", !show);
  if (!show) {
    staffListEl.innerHTML = "";
    return;
  }
  staffCountEl.textContent = String(staffEmployees.length);
  staffListEl.innerHTML = staffEmployees
    .map((e) => {
      const active = staffView && staffView.id === e.id ? " active" : "";
      const task = e.currentTask ? clampText(e.currentTask, 26) : e.status === "working" ? "工作中…" : "空闲";
      const tip = `${e.name} · ${e.roleLabel} · ${e.status}${e.currentTask ? " · " + e.currentTask : ""}`;
      return `<div class="staff-row${active}" data-id="${esc(e.id)}" title="${esc(tip)}">
        <span class="staff-dot ${esc(e.status)}"></span>
        <span class="staff-name">${esc(e.name)}</span>
        <span class="staff-role">${esc(e.roleLabel)}</span>
        <span class="staff-task">${esc(task)}</span>
      </div>`;
    })
    .join("");
  for (const row of staffListEl.querySelectorAll(".staff-row")) {
    row.addEventListener("click", () => {
      const emp = staffEmployees.find((x) => x.id === row.dataset.id);
      if (emp) void viewStaff(emp);
    });
  }
}

/** 只读查看某个员工的独立会话：重放它的日志；**不改活动会话**。 */
async function viewStaff(emp) {
  if (running) {
    toast("运行中先不要切换查看：等这一轮结束（或先停止）", "error");
    return;
  }
  if (staffView && staffView.id === emp.id) return;
  try {
    const data = await api(`/api/sessions/history?id=${encodeURIComponent(emp.sessionId)}&turns=200`);
    staffView = emp;
    resetTranscript();
    replayHistory(data.events || []);
    renderHistoryNote(data.window, emp.sessionId);
    showWelcome(stream.childElementCount === 0);
    if (Number.isFinite(Number(data.frameSeq))) currentFrame = Math.max(currentFrame, Number(data.frameSeq));
    staffViewBar?.classList.remove("hidden");
    if (staffViewName) staffViewName.textContent = `${emp.name}（${emp.roleLabel}）`;
    composerInput.disabled = true;
    composerInput.placeholder = `正在查看员工「${emp.name}」的会话（只读）；点「返回主会话」继续对话`;
    syncRunBtn();
    renderStaff();
  } catch (err) {
    toast(`打开员工会话失败：${err.message}`, "error");
  }
}

/** 返回 leader 主会话（重新拉它当前的活动会话，避免看到过期画面）。 */
async function exitStaffView() {
  if (!staffView) return;
  staffView = null;
  staffViewBar?.classList.add("hidden");
  composerInput.disabled = false;
  syncRunBtn();
  renderStaff();
  try {
    const st = await api("/api/state");
    const id = st.activeSessionId || st.sessionId;
    if (id) await loadHistoryFor(id, { silent: true });
    else {
      resetTranscript();
      showWelcome(true);
    }
  } catch {
    /* 拉不到就保持原样；用户可以手动点会话列表 */
  }
}

// ─────────────────────── 团队任务板（右侧） ───────────────────────

const TASK_ICON = {
  pending: "⏳",
  claimed: "📥",
  working: "🔨",
  waiting_human: "🙋",
  review: "🔍",
  completed: "✅",
  failed: "⚠️",
  canceled: "🚫",
  dead: "💀",
};
const TASK_ORDER = { working: 0, claimed: 1, review: 2, pending: 3, waiting_human: 4, failed: 5, dead: 6, completed: 7, canceled: 8 };

async function loadTasks() {
  try {
    const data = await api("/api/tasks");
    teamTasks = Array.isArray(data.tasks) ? data.tasks : [];
    renderTasks();
  } catch {
    // 老版本宿主没有 /api/tasks：静默
  }
}

function renderTasks() {
  if (!taskListEl) return;
  const now = Date.now();
  const active = teamTasks.filter((t) => !["completed", "canceled"].includes(t.status));
  if (taskCountEl) taskCountEl.textContent = String(active.length);
  const visible = teamTasks.filter((t) => {
    if (dismissedTaskIds.has(t.id)) return false;
    if (!["completed", "canceled"].includes(t.status)) return true;
    const ts = Date.parse(t.completedAt ?? t.updatedAt ?? t.createdAt ?? "");
    return Number.isFinite(ts) && now - ts < SIDE_RETENTION_MS;
  });
  const rows = [...visible].sort((a, b) => {
    const oa = TASK_ORDER[a.status] ?? 9;
    const ob = TASK_ORDER[b.status] ?? 9;
    return oa - ob || a.priority - b.priority || String(a.createdAt).localeCompare(String(b.createdAt));
  }).slice(0, 12);
  taskListEl.innerHTML =
    rows.length === 0
      ? '<li class="empty">暂无（leader 会用 task_create 建任务）</li>'
      : rows
          .map((t) => {
            const icon = TASK_ICON[t.status] ?? "•";
            const owner = t.ownerName ? ` <span class="dim">→ ${esc(t.ownerName)}</span>` : "";
            const attempts = t.attempts > 1 ? ` <span class="dim">(${t.attempts}/${t.maxAttempts})</span>` : "";
            const deps = t.dependencies && t.dependencies.length > 0 ? ` <span class="dim">⟵ ${esc(t.dependencies.join(","))}</span>` : "";
            return `<li class="${esc(t.status)}" title="${esc(t.title)} · ${esc(t.status)}">${icon} ${esc(clampText(t.title, 34))}${owner}${attempts}${deps}</li>`;
          })
          .join("");
  taskListEl.scrollTop = 0;
}

// ─────────────────────── 触发层（右侧） ───────────────────────

async function loadTriggers() {
  try {
    const data = await api("/api/triggers");
    triggerEvents = Array.isArray(data.events) ? data.events : [];
    renderTriggers();
  } catch {
    // 老版本宿主没有 /api/triggers：静默
  }
}

function triggerLabel(e) {
  const payload = e.payload;
  if (payload && typeof payload === "object") {
    const title = payload.title ?? (payload.task && typeof payload.task === "object" ? payload.task.title : undefined);
    if (title) return clampText(String(title), 30);
  }
  if (typeof payload === "string") {
    const first = payload.split(/\r?\n/).map((s) => s.trim()).find(Boolean) ?? "";
    return clampText(first.replace(/^#+\s*/, ""), 30);
  }
  return clampText(String(e.source), 20);
}

function renderTriggers() {
  if (!triggerListEl) return;
  const now = Date.now();
  const active = triggerEvents.filter((e) => e.status === "new").length;
  if (triggerCountEl) triggerCountEl.textContent = String(active);
  const visible = triggerEvents.filter((e) => {
    if (dismissedTriggerIds.has(e.id)) return false;
    if (e.status === "new") return true;
    const ts = Date.parse(e.receivedAt ?? e.at ?? "");
    return Number.isFinite(ts) && now - ts < SIDE_RETENTION_MS;
  });
  const rows = visible.slice(0, 10);
  triggerListEl.innerHTML =
    rows.length === 0
      ? '<li class="empty">暂无（sessions/inbox 投文件 / webhook / 定时器）</li>'
      : rows
          .map((e) => {
            const icon = e.status === "routed" ? "✅" : e.status === "ignored" ? "⛔" : e.status === "failed" ? "⚠️" : "•";
            const reason = e.reason ? ` <span class="dim">· ${esc(clampText(e.reason, 40))}</span>` : "";
            const task = e.taskId ? ` <span class="dim">→ ${esc(e.taskId)}</span>` : "";
            return `<li class="${esc(e.status)}" title="${esc(e.source)}/${esc(e.kind)} · ${esc(e.status)}${e.reason ? " · " + esc(e.reason) : ""}">${icon} ${esc(triggerLabel(e))}${task}${reason}</li>`;
          })
          .join("");
}

// ─────────────────────── 记忆看板 ───────────────────────
//
// 右侧覆盖面板：L3 身份（可编辑）/ L2 场景 / L1 关键词+结论 / 技能沉淀 / 员工。
// 数据走 /api/memory/*；级联是 L2.sourceL1Ids → L1.id → L1.sourceSeqs → L0 原文。
// 面板打开时才拉数据，15s 刷新；memory/* 事件到达时也刷新（不进聊天时间线）。

const memoryPanelEl = $("memoryPanel");
const memoryBodyEl = $("memoryBody");
const memoryScopeEl = $("memoryScope");
const memoryScopeLabelEl = $("memoryScopeLabel");

let memoryOpen = false;
let memoryTab = "l3";
let memoryScope = "team";
let memoryStateData = null;
let memoryL1Loaded = false;
let memoryCraftLoaded = false;
let memoryL1Items = [];
let memoryL1Counts = null;
let memoryL1Query = "";
let memoryL1Kind = "";
let memoryL1Status = "all";
let memorySceneId = null;
let memorySceneData = null;
let memoryTraceId = null;
let memoryTraceData = null;
let memoryCraftItems = [];
let memoryCraftEntry = null;
let memoryCraftQuery = "";
let memorySessions = [];

function memoryEsc(value) {
  return escapeHtml(value);
}

function memoryChip(value, attr = "data-mem-kw") {
  const text = String(value ?? "").trim();
  if (!text) return "";
  return `<span class="mem-chip" ${attr}="${memoryEsc(text)}">${esc(text)}</span>`;
}

function memoryKindBadge(item) {
  return item.kind === "keyword"
    ? '<span class="mem-badge">关键词</span>'
    : '<span class="mem-badge ok">结论</span>';
}

function memoryStatusBadges(item) {
  const out = [];
  if (item.candidate) out.push('<span class="mem-badge warn">候选</span>');
  if (item.absorbed) out.push('<span class="mem-badge">已吸收</span>');
  if (item.invalid) out.push('<span class="mem-badge bad">已失效</span>');
  return out.join("");
}

function memoryTraceBox(id) {
  if (!memoryTraceData || memoryTraceId !== id) return "";
  const data = memoryTraceData;
  const l1Part =
    data.layer === "l2" && Array.isArray(data.l1) && data.l1.length
      ? `<div class="mem-meta">L1 来源（${data.l1.length} 条，${data.cascade === "client-fallback" ? "旧数据按 client 回退关联" : "id 级联"}）</div>` +
        data.l1
          .map(
            (item) =>
              `<div class="mem-card"><div class="mem-row">${memoryKindBadge(item)}<span>${esc(item.text)}</span></div>` +
              (item.keywords && item.keywords.length
                ? `<div class="mem-chips">${item.keywords.map((k) => memoryChip(k)).join("")}</div>`
                : "") +
              `</div>`,
          )
          .join("")
      : "";
  const spans = Array.isArray(data.l0) ? data.l0 : [];
  const l0Part = spans.length
    ? spans
        .map((span) => {
          const lines = (span.lines || [])
            .map((line) => `[${line.seq}] ${line.type}: ${line.text}`)
            .join("\n");
          return (
            `<div class="mem-trace"><div class="mem-meta">L0 · ${esc(span.session)} · seq ${span.start}..${span.end}` +
            `${span.missing ? "（会话文件缺失）" : ""}${span.truncated ? "（已截断）" : ""}</div>` +
            `<pre class="mem-pre">${esc(lines || "（这个区间没有可读的文本事件）")}</pre></div>`
          );
        })
        .join("")
    : '<div class="mem-meta">没有可读的 L0 原文（可能只包含工具调用，或会话文件已被删除）。</div>';
  return `<div class="mem-trace"><div class="mem-meta">溯源：${esc(data.layer)} · ${esc(data.id)}</div>${l1Part}${l0Part}</div>`;
}

function renderMemoryLoading() {
  memoryBodyEl.innerHTML = '<div class="memory-empty">加载中…</div>';
}

function renderMemoryError(message) {
  memoryBodyEl.innerHTML = `<div class="memory-empty">读取失败：${esc(message)}</div>`;
}

function renderMemoryL3() {
  const data = memoryStateData;
  if (!data) return renderMemoryLoading();
  const l3 = data.l3 || { text: "", chars: 0, maxChars: 1200, history: [] };
  const history = (l3.history || [])
    .map((entry) => `<div class="mem-meta">${esc(entry.at)} · ${entry.chars} 字 · ${esc(entry.reason || "")}</div>`)
    .join("");
  memoryBodyEl.innerHTML =
    `<div class="mem-row"><span class="mem-meta">L3 身份与当前阶段 · ${l3.chars} / ${l3.maxChars} 字 · 保存即写入 L3-history</span></div>` +
    `<textarea id="memL3Text" class="mem-textarea" spellcheck="false">${esc(l3.text || "")}</textarea>` +
    `<div class="mem-actions">` +
    `<button id="memL3Save" class="btn ghost" type="button">保存 L3</button>` +
    `<span id="memL3Msg" class="mem-hint"></span>` +
    `</div>` +
    `<div class="mem-hint">画像只写「我是谁 / 我们是什么关系 / 当前在哪个阶段」；细节放 L2，硬规则放 anchor。甲维斯有权通过 memory_write_l3 直接更新。</div>` +
    (history ? `<div class="mem-meta" style="margin-top:12px">最近改动</div>${history}` : "");
}

function renderMemorySceneDetail() {
  const data = memorySceneData;
  if (!data) return renderMemoryLoading();
  const meta = data.meta || {};
  const keywords = (meta.keywords || []).map((k) => memoryChip(k)).join("");
  const linked = (data.l1 || [])
    .map((item) => {
      const chips = (item.keywords || []).map((k) => memoryChip(k)).join("");
      return (
        `<div class="mem-card"><div class="mem-row">${memoryKindBadge(item)}<span class="mem-title">${esc(item.text)}</span>` +
        `${memoryStatusBadges(item)}<span style="flex:1"></span>` +
        `<button class="btn ghost" type="button" data-mem-trace="${memoryEsc(item.id)}">回溯 L0</button></div>` +
        (item.note ? `<div class="mem-meta">${esc(item.note)}</div>` : "") +
        (chips ? `<div class="mem-chips">${chips}</div>` : "") +
        (memoryTraceId === item.id ? memoryTraceBox(item.id) : "") +
        `</div>`
      );
    })
    .join("");
  memoryBodyEl.innerHTML =
    `<div class="mem-actions" style="margin-top:0"><button class="btn ghost" type="button" data-mem-back-l2="1">← 返回场景列表</button></div>` +
    `<div class="mem-row" style="margin-top:8px"><span class="mem-title">${esc(meta.title || meta.id)}</span>` +
    `<span class="mem-badge">r${esc(meta.revision ?? 1)}</span>` +
    `${meta.retiredAt ? '<span class="mem-badge warn">已退役</span>' : ""}` +
    `<span class="mem-meta">${esc(meta.role || "")} / ${esc(meta.client || "")} · 更新 ${esc(meta.updatedAt || "")}</span></div>` +
    (keywords ? `<div class="mem-chips">${keywords}</div>` : "") +
    `<div class="mem-meta">${data.cascade === "client-fallback" ? "来源 L1：旧数据没有 sourceL1Ids，按 role+client 回退关联（非 id 级联）" : `来源 L1：${(data.l1 || []).length} 条 id 级联`}</div>` +
    `<div class="mem-pre" style="font-family:inherit;white-space:normal">${renderMarkdown(data.content || "")}</div>` +
    `<div class="mem-meta" style="margin-top:10px">关联 L1（点击「回溯 L0」看原文）</div>` +
    `<div class="mem-list">${linked || '<div class="mem-hint">这篇场景没有可关联的 L1。</div>'}</div>`;
}

function renderMemoryL2() {
  const data = memoryStateData;
  if (!data) return renderMemoryLoading();
  if (memorySceneId) return renderMemorySceneDetail();
  const scenes = data.scenes || [];
  if (!scenes.length) {
    memoryBodyEl.innerHTML = '<div class="memory-empty">这个作用域还没有 L2 场景记忆。压缩后会从关键词/结论自动合成。</div>';
    return;
  }
  memoryBodyEl.innerHTML =
    `<div class="mem-meta">L2 场景 ${scenes.length} 篇 · 点卡片看正文与来源 L1</div>` +
    `<div class="mem-list">` +
    scenes
      .map(
        (scene) =>
          `<div class="mem-card click" data-mem-scene="${memoryEsc(scene.id)}">` +
          `<div class="mem-row"><span class="mem-title">${esc(scene.title)}</span>` +
          `<span class="mem-badge">r${esc(scene.revision ?? 1)}</span>` +
          `${scene.retiredAt ? '<span class="mem-badge warn">已退役</span>' : ""}` +
          `<span class="mem-meta">${esc(scene.role)} / ${esc(scene.client)} · 来源 L1 ${scene.sourceL1Count} 条</span></div>` +
          `<div class="mem-summary">${esc(scene.summary || "（无摘要）")}</div>` +
          ((scene.keywords || []).length
            ? `<div class="mem-chips">${scene.keywords.map((k) => memoryChip(k)).join("")}</div>`
            : (scene.tags || []).length
              ? `<div class="mem-chips">${scene.tags.map((k) => memoryChip(k)).join("")}</div>`
              : "") +
          `</div>`,
      )
      .join("") +
    `</div>`;
}

function memoryKeywordCloud() {
  const counts = new Map();
  for (const item of memoryL1Items) {
    for (const kw of item.keywords || []) {
      const key = String(kw || "").trim();
      if (!key) continue;
      counts.set(key, (counts.get(key) || 0) + 1);
    }
  }
  for (const item of memoryL1Items) {
    if (item.kind === "keyword" && item.text) counts.set(item.text, (counts.get(item.text) || 0) + 2);
  }
  const top = [...counts.entries()].sort((a, b) => b[1] - a[1]).slice(0, 28);
  if (!top.length) return "";
  return `<div class="mem-kw-cloud">${top
    .map(([kw]) => `<span class="mem-chip${memoryL1Query === kw ? " on" : ""}" data-mem-kw="${memoryEsc(kw)}">${esc(kw)}</span>`)
    .join("")}</div>`;
}

function renderMemoryL1() {
  if (!memoryStateData) return renderMemoryLoading();
  const counts = memoryL1Counts || memoryStateData.l1 || {};
  const items = memoryL1Items || [];
  const kindOptions = [
    ["", "全部类型"],
    ["keyword", "关键词"],
    ["conclusion", "结论"],
  ]
    .map(([value, label]) => `<option value="${value}"${memoryL1Kind === value ? " selected" : ""}>${label}</option>`)
    .join("");
  const statusOptions = [
    ["all", "全部状态"],
    ["active", "正式现行"],
    ["candidate", "候选"],
    ["invalid", "已失效"],
    ["absorbed", "已吸收"],
  ]
    .map(([value, label]) => `<option value="${value}"${memoryL1Status === value ? " selected" : ""}>${label}</option>`)
    .join("");
  const list = items
    .map((item) => {
      const chips = (item.keywords || []).map((k) => memoryChip(k)).join("");
      const tags = (item.tags || []).length
        ? `<div class="mem-meta">标签：${item.tags.map((t) => esc(t)).join(" · ")}</div>`
        : "";
      return (
        `<div class="mem-card">` +
        `<div class="mem-row">${memoryKindBadge(item)}<span class="mem-title">${esc(item.text)}</span>` +
        `${memoryStatusBadges(item)}<span class="mem-meta">${esc(item.role || "team")}${item.client ? " / " + esc(item.client) : ""}</span>` +
        `<span style="flex:1"></span><button class="btn ghost" type="button" data-mem-trace="${memoryEsc(item.id)}">回溯 L0</button></div>` +
        (item.note ? `<div class="mem-meta">${esc(item.note)}</div>` : "") +
        (chips ? `<div class="mem-chips">${chips}</div>` : "") +
        tags +
        (memoryTraceId === item.id ? memoryTraceBox(item.id) : "") +
        `</div>`
      );
    })
    .join("");
  memoryBodyEl.innerHTML =
    `<div class="mem-meta">L1 现行 ${counts.active ?? 0} 条（关键词 ${counts.keywords ?? 0} / 结论 ${counts.conclusions ?? 0}）· 候选 ${counts.candidates ?? 0} 条 · 失效 ${counts.invalid ?? 0} 条</div>` +
    ((counts.keywords ?? 0) === 0 && (counts.active ?? 0) > 0
      ? '<div class="mem-hint">旧数据没有 keywords 字段（关键词数显示为 0）；新的压缩蒸馏会产出独立关键词条目。</div>'
      : "") +
    `<div class="mem-toolbar">` +
    `<input id="memL1Query" class="mem-input" value="${memoryEsc(memoryL1Query)}" placeholder="按关键词/结论/客户搜索…" />` +
    `<select id="memL1Kind" class="mem-select">${kindOptions}</select>` +
    `<select id="memL1Status" class="mem-select">${statusOptions}</select>` +
    `<button id="memL1Search" class="btn ghost" type="button">搜索</button>` +
    `</div>` +
    memoryKeywordCloud() +
    `<div class="mem-list">${list || '<div class="mem-hint">没有匹配的 L1；换个关键词或状态试试。</div>'}</div>`;
}

function renderMemoryCraft() {
  if (memoryCraftEntry) {
    const entry = memoryCraftEntry;
    const kinds = ["command", "howto", "path", "env", "skill", "note"]
      .map((kind) => `<option value="${kind}"${(entry.kind || "note") === kind ? " selected" : ""}>${kind}</option>`)
      .join("");
    memoryBodyEl.innerHTML =
      `<div class="mem-actions" style="margin-top:0"><button class="btn ghost" type="button" data-mem-craft-back="1">← 返回沉淀列表</button></div>` +
      `<div class="mem-meta" style="margin:8px 0 6px">${entry.id ? `编辑 ${esc(entry.id)}` : "新建沉淀"}</div>` +
      `<div class="mem-toolbar"><input id="memCraftTitle" class="mem-input" value="${memoryEsc(entry.title || "")}" placeholder="标题（一句话）" />` +
      `<select id="memCraftKind" class="mem-select">${kinds}</select></div>` +
      `<div class="mem-toolbar"><input id="memCraftKeywords" class="mem-input" value="${memoryEsc((entry.keywords || []).join(", "))}" placeholder="关键词（逗号分隔）" /></div>` +
      `<textarea id="memCraftBody" class="mem-textarea" spellcheck="false" placeholder="命令 / 步骤 / 路径 / 注意事项…">${esc(entry.body || "")}</textarea>` +
      `<div class="mem-actions"><button id="memCraftSave" class="btn ghost" type="button">保存</button><span id="memCraftMsg" class="mem-hint"></span></div>`;
    return;
  }
  const items = memoryCraftItems || [];
  memoryBodyEl.innerHTML =
    `<div class="mem-meta">技能沉淀：命令 / 做事方式 / 常用路径 / 环境事实 / 现有技能索引。只在需要时读取，不占每轮上下文。</div>` +
    `<div class="mem-toolbar"><input id="memCraftQuery" class="mem-input" value="${memoryEsc(memoryCraftQuery)}" placeholder="搜索沉淀…" />` +
    `<button id="memCraftSearch" class="btn ghost" type="button">搜索</button>` +
    `<button id="memCraftNew" class="btn ghost" type="button">+ 新建</button></div>` +
    `<div class="mem-list">` +
    (items.length
      ? items
          .map(
            (item) =>
              `<div class="mem-card click" data-mem-craft="${memoryEsc(item.id)}">` +
              `<div class="mem-row"><span class="mem-badge">${esc(item.kind)}</span><span class="mem-title">${esc(item.title)}</span>` +
              `<span class="mem-meta">更新 ${esc(item.updatedAt || "")}</span></div>` +
              (item.keywords && item.keywords.length
                ? `<div class="mem-chips">${item.keywords.map((k) => `<span class="mem-chip static">${esc(k)}</span>`).join("")}</div>`
                : "") +
              `<div class="mem-summary">${esc(item.preview || "")}</div></div>`,
          )
          .join("")
      : '<div class="mem-hint">还没有沉淀条目。可以让甲维斯用 craft_write 记，或点「新建」。</div>') +
    `</div>`;
}

function renderMemoryStaff() {
  if (!memoryStateData) return renderMemoryLoading();
  const employees = memoryStateData.employees || [];
  if (!employees.length) {
    memoryBodyEl.innerHTML = '<div class="memory-empty">还没有员工。甲维斯可以用 staff_hire 雇佣；员工记忆会按员工 id 分层。</div>';
    return;
  }
  const sessionOptions = (current) => {
    const options = [`<option value="active"${!current ? " selected" : ""}>跟随当前会话（新会话自动跟过去）</option>`];
    const seen = new Set();
    for (const session of memorySessions) {
      if (!session || !session.id) continue;
      seen.add(session.id);
      options.push(
        `<option value="${memoryEsc(session.id)}"${current === session.id ? " selected" : ""}>${esc(session.title || session.id)}（${esc(session.id)}）</option>`,
      );
    }
    if (current && !seen.has(current)) {
      options.push(`<option value="${memoryEsc(current)}" selected>${esc(current)}（不在当前会话列表）</option>`);
    }
    return options.join("");
  };
  memoryBodyEl.innerHTML =
    `<div class="mem-meta">员工记忆按员工 id 分层（L3/L2/L1 与主 agent 分开，不混合）。汇报对象可在这里改。</div>` +
    employees
      .map((employee) => {
        const mem = employee.memory || {};
        return (
          `<div class="mem-staff-card">` +
          `<div class="mem-row"><span class="mem-title">${esc(employee.name)}</span>` +
          `<span class="mem-badge">${esc(employee.roleLabel || employee.role || "员工")}</span>` +
          `<span class="mem-badge ${employee.status === "working" ? "ok" : ""}">${esc(employee.status || "idle")}</span>` +
          `<span class="mem-meta">${esc(employee.currentTask || "空闲")}</span></div>` +
          `<div class="mem-staff-mem">L3 ${mem.l3Chars ?? 0} 字 · L2 ${mem.scenes ?? 0} 篇 · L1 ${mem.activeFacts ?? mem.facts ?? 0} 条（关键词 ${mem.keywords ?? 0} / 结论 ${mem.conclusions ?? 0}）· 候选 ${mem.candidates ?? 0} 条</div>` +
          `<div class="mem-row"><span class="mem-meta">汇报对象</span>` +
          `<select class="mem-select" data-mem-report="${memoryEsc(employee.name)}">${sessionOptions(employee.reportTo)}</select>` +
          `<button class="btn ghost" type="button" data-mem-view-employee="${memoryEsc(employee.id)}">查看记忆</button></div>` +
          (mem.l3Text ? `<pre class="mem-pre" style="max-height:160px">${esc(mem.l3Text)}</pre>` : '<div class="mem-hint">尚未建立岗位 L3（用户/leader 可在「L3 身份」里编辑）</div>') +
          `</div>`
        );
      })
      .join("");
}

function renderMemory() {
  if (!memoryPanelEl) return;
  if (memoryScopeLabelEl) memoryScopeLabelEl.textContent = memoryStateData?.scopeLabel || "甲维斯";
  for (const button of document.querySelectorAll("#memoryTabs .memory-tab")) {
    button.classList.toggle("on", button.dataset.tab === memoryTab);
  }
  if (memoryTab === "l3") return renderMemoryL3();
  if (memoryTab === "l2") return renderMemoryL2();
  if (memoryTab === "l1") return renderMemoryL1();
  if (memoryTab === "craft") return renderMemoryCraft();
  return renderMemoryStaff();
}

function renderMemoryScopeOptions() {
  if (!memoryScopeEl) return;
  const data = memoryStateData;
  if (!data) return;
  const employees = new Map((data.employees || []).map((employee) => [employee.id, employee.name]));
  const roles = Array.isArray(data.roles) ? data.roles.slice() : ["team"];
  if (!roles.includes("team")) roles.unshift("team");
  if (!roles.includes(memoryScope)) memoryScope = "team";
  memoryScopeEl.innerHTML = roles
    .map((role) => {
      const label =
        role === "team"
          ? "甲维斯（团队）"
          : employees.has(role)
            ? `员工 · ${employees.get(role)}`
            : role;
      return `<option value="${memoryEsc(role)}"${role === memoryScope ? " selected" : ""}>${esc(label)}</option>`;
    })
    .join("");
}

async function loadMemoryState() {
  try {
    const data = await api(`/api/memory/state?scope=${encodeURIComponent(memoryScope)}`);
    memoryStateData = data;
    memoryScope = data.scope || memoryScope;
    renderMemoryScopeOptions();
    if (memoryTab === "l1" && !memoryL1Loaded) void loadMemoryFacts();
    if (memoryTab === "craft" && !memoryCraftLoaded) void loadMemoryCraft();
    renderMemory();
  } catch (err) {
    renderMemoryError(err.message);
  }
}

async function loadMemoryFacts() {
  const input = $("memL1Query");
  if (input) memoryL1Query = input.value || "";
  try {
    const params = new URLSearchParams({ scope: memoryScope, status: memoryL1Status, limit: "80" });
    if (memoryL1Query) params.set("q", memoryL1Query);
    if (memoryL1Kind) params.set("kind", memoryL1Kind);
    const data = await api(`/api/memory/l1?${params.toString()}`);
    memoryL1Items = data.items || [];
    memoryL1Counts = data.counts || null;
    memoryL1Loaded = true;
    if (memoryTab === "l1") renderMemory();
  } catch (err) {
    if (memoryTab === "l1") renderMemoryError(err.message);
  }
}

async function loadMemoryCraft() {
  const input = $("memCraftQuery");
  if (input) memoryCraftQuery = input.value || "";
  try {
    const params = new URLSearchParams({ limit: "100" });
    if (memoryCraftQuery) params.set("q", memoryCraftQuery);
    const data = await api(`/api/memory/craft?${params.toString()}`);
    memoryCraftItems = data.items || [];
    memoryCraftLoaded = true;
    if (memoryTab === "craft") renderMemory();
  } catch (err) {
    if (memoryTab === "craft") renderMemoryError(err.message);
  }
}

async function loadMemorySessions() {
  try {
    const data = await api("/api/sessions");
    memorySessions = Array.isArray(data.sessions) ? data.sessions : [];
    if (memoryTab === "staff") renderMemory();
  } catch {
    /* 会话列表失败不影响员工记忆展示 */
  }
}

async function openMemoryScene(id) {
  memorySceneId = id;
  memoryTraceId = null;
  memoryTraceData = null;
  memorySceneData = null;
  renderMemoryLoading();
  try {
    memorySceneData = await api(`/api/memory/l2?id=${encodeURIComponent(id)}`);
  } catch (err) {
    memorySceneData = null;
    memorySceneId = null;
    renderMemoryError(err.message);
    return;
  }
  if (memoryTab === "l2") renderMemory();
}

async function toggleMemoryTrace(id) {
  if (memoryTraceId === id) {
    memoryTraceId = null;
    memoryTraceData = null;
    renderMemory();
    return;
  }
  try {
    memoryTraceData = await api(`/api/memory/trace?id=${encodeURIComponent(id)}`);
    memoryTraceId = id;
  } catch (err) {
    memoryTraceData = null;
    memoryTraceId = null;
    toast(`溯源失败：${err.message}`, "error");
  }
  renderMemory();
}

function selectMemoryTab(tab) {
  memoryTab = tab;
  if (tab === "l1" && !memoryL1Loaded) void loadMemoryFacts();
  if (tab === "craft" && !memoryCraftLoaded) void loadMemoryCraft();
  if (tab === "staff") void loadMemorySessions();
  renderMemory();
}

function openMemoryPanel() {
  if (!memoryPanelEl) return;
  closeDrawers();
  memoryOpen = true;
  memoryPanelEl.classList.add("open");
  memoryPanelEl.setAttribute("aria-hidden", "false");
  const backdrop = $("drawerBackdrop");
  if (backdrop) {
    backdrop.classList.remove("hidden");
    requestAnimationFrame(() => backdrop.classList.add("show"));
  }
  void loadMemoryState();
  void loadMemorySessions();
}

function closeMemoryPanel() {
  if (!memoryPanelEl) return;
  memoryOpen = false;
  memoryPanelEl.classList.remove("open");
  memoryPanelEl.setAttribute("aria-hidden", "true");
  const backdrop = $("drawerBackdrop");
  const stillOpen = $("sessionbar")?.classList.contains("open") || $("sidePanel")?.classList.contains("open");
  if (backdrop && !stillOpen) {
    backdrop.classList.remove("show");
    backdrop.classList.add("hidden");
  }
}

function refreshMemoryPanel() {
  if (!memoryOpen) return;
  void loadMemoryState();
  if (memoryTab === "l1") void loadMemoryFacts();
  if (memoryTab === "craft") void loadMemoryCraft();
  if (memoryTab === "staff") void loadMemorySessions();
}

async function saveMemoryL3() {
  const textarea = $("memL3Text");
  const msg = $("memL3Msg");
  if (!textarea) return;
  const content = textarea.value;
  if (msg) msg.textContent = "保存中…";
  try {
    await postJson("/api/memory/l3", {
      scope: memoryScope,
      content,
      reason: "web 记忆看板手动编辑",
    });
    if (msg) msg.textContent = "已保存；原版本已写入 L3-history。";
    toast("L3 已保存");
    await loadMemoryState();
  } catch (err) {
    if (msg) msg.textContent = `保存失败：${err.message}`;
    toast(`L3 保存失败：${err.message}`, "error");
  }
}

async function saveMemoryCraft() {
  const title = $("memCraftTitle")?.value || "";
  const kind = $("memCraftKind")?.value || "note";
  const keywords = ($("memCraftKeywords")?.value || "")
    .split(/[,，]/)
    .map((k) => k.trim())
    .filter(Boolean);
  const body = $("memCraftBody")?.value || "";
  const msg = $("memCraftMsg");
  if (msg) msg.textContent = "保存中…";
  try {
    const payload = { title, kind, keywords, body };
    if (memoryCraftEntry && memoryCraftEntry.id) payload.id = memoryCraftEntry.id;
    await postJson("/api/memory/craft", payload);
    toast("沉淀已保存");
    memoryCraftEntry = null;
    await loadMemoryCraft();
    renderMemory();
  } catch (err) {
    if (msg) msg.textContent = `保存失败：${err.message}`;
    toast(`沉淀保存失败：${err.message}`, "error");
  }
}

function wireMemoryPanel() {
  $("memoryBtn")?.addEventListener("click", openMemoryPanel);
  $("memoryClose")?.addEventListener("click", closeMemoryPanel);
  $("memoryRefresh")?.addEventListener("click", () => refreshMemoryPanel());
  memoryScopeEl?.addEventListener("change", () => {
    memoryScope = memoryScopeEl.value || "team";
    memorySceneId = null;
    memorySceneData = null;
    memoryTraceId = null;
    memoryTraceData = null;
    memoryL1Loaded = false;
    void loadMemoryState();
  });
  for (const button of document.querySelectorAll("#memoryTabs .memory-tab")) {
    button.addEventListener("click", () => selectMemoryTab(button.dataset.tab || "l3"));
  }
  memoryBodyEl?.addEventListener("click", (event) => {
    const target = event.target;
    if (!(target instanceof Element)) return;
    if (target.id === "memL3Save") return void saveMemoryL3();
    if (target.id === "memCraftSave") return void saveMemoryCraft();
    if (target.id === "memL1Search") {
      memoryL1Query = $("memL1Query")?.value || "";
      return void loadMemoryFacts();
    }
    if (target.id === "memCraftSearch") {
      memoryCraftQuery = $("memCraftQuery")?.value || "";
      return void loadMemoryCraft();
    }
    if (target.id === "memCraftNew") {
      memoryCraftEntry = { kind: "note", title: "", keywords: [], body: "" };
      return renderMemory();
    }
    const scene = target.closest("[data-mem-scene]");
    if (scene) return void openMemoryScene(scene.dataset.memScene);
    if (target.closest("[data-mem-back-l2]")) {
      memorySceneId = null;
      memorySceneData = null;
      memoryTraceId = null;
      memoryTraceData = null;
      return renderMemory();
    }
    const trace = target.closest("[data-mem-trace]");
    if (trace) return void toggleMemoryTrace(trace.dataset.memTrace);
    const kw = target.closest("[data-mem-kw]");
    if (kw) {
      memoryL1Query = kw.dataset.memKw || "";
      memoryL1Kind = "";
      memoryL1Status = "all";
      memoryTab = "l1";
      memoryL1Loaded = false;
      void loadMemoryFacts();
      return renderMemory();
    }
    const craft = target.closest("[data-mem-craft]");
    if (craft) {
      const entry = memoryCraftItems.find((item) => item.id === craft.dataset.memCraft);
      if (entry) {
        void api(`/api/memory/craft?id=${encodeURIComponent(entry.id)}`)
          .then((data) => {
            if (data.entry) {
              memoryCraftEntry = data.entry;
              renderMemory();
            }
          })
          .catch((err) => toast(`读取沉淀失败：${err.message}`, "error"));
      }
      return;
    }
    if (target.closest("[data-mem-craft-back]")) {
      memoryCraftEntry = null;
      return renderMemory();
    }
    const employee = target.closest("[data-mem-view-employee]");
    if (employee) {
      memoryScope = employee.dataset.memViewEmployee || "team";
      memorySceneId = null;
      memorySceneData = null;
      memoryTraceId = null;
      memoryTraceData = null;
      memoryL1Loaded = false;
      memoryTab = "l3";
      void loadMemoryState();
      return;
    }
  });
  memoryBodyEl?.addEventListener("change", (event) => {
    const target = event.target;
    if (!(target instanceof HTMLSelectElement)) return;
    if (target.id === "memL1Kind") {
      memoryL1Kind = target.value;
      return void loadMemoryFacts();
    }
    if (target.id === "memL1Status") {
      memoryL1Status = target.value || "all";
      return void loadMemoryFacts();
    }
    if (target.dataset.memReport) {
      const name = target.dataset.memReport;
      const value = target.value || "active";
      void postJson("/api/staff/report-target", { name, target: value })
        .then(() => {
          toast(value === "active" ? "已改为跟随当前会话" : `已改为汇报到 ${value}`);
          return loadMemoryState();
        })
        .catch((err) => toast(`改绑失败：${err.message}`, "error"));
    }
  });
  memoryBodyEl?.addEventListener("keydown", (event) => {
    if (event.key !== "Enter") return;
    const target = event.target;
    if (target instanceof HTMLInputElement && target.id === "memL1Query") {
      event.preventDefault();
      memoryL1Query = target.value || "";
      void loadMemoryFacts();
    }
    if (target instanceof HTMLInputElement && target.id === "memCraftQuery") {
      event.preventDefault();
      memoryCraftQuery = target.value || "";
      void loadMemoryCraft();
    }
  });
}

// ─────────────────────── SSE ───────────────────────

let eventSource = null;
let reconnectTimer = null;

function connectEvents(since) {
  if (eventSource) {
    eventSource.close();
    eventSource = null;
  }
  const base = Number.isFinite(since) ? since : 0;
  const es = new EventSource(`/api/events?since=${base}`);
  eventSource = es;
  es.onmessage = (msg) => {
    let event;
    try {
      event = JSON.parse(msg.data);
    } catch {
      return;
    }
    if (typeof event._f === "number" && event._f > currentFrame) currentFrame = event._f;
    try {
      render(event);
    } catch (err) {
      console.error("渲染事件失败", event, err);
    }
  };
  es.onerror = () => {
    es.close();
    if (eventSource === es) eventSource = null;
    clearTimeout(reconnectTimer);
    reconnectTimer = setTimeout(() => connectEvents(currentFrame), 1500);
  };
}

// ─────────────────────── 启动 ───────────────────────

// ─────────────────────── 人工在场心跳 ───────────────────────
//
// 定时任务的 requireIdle 靠宿主判断"用户是不是离开了"。只看"上次发消息"不够：
// 用户可能只是在读答案（页面开着、偶尔滚动），30 分钟后就被误判成离开
// （2026-12-03 的真实事故）。所以：
//   - 页面**可见**时每 60s 打一次心跳；
//   - 指针/键盘/滚轮交互再补一次（15s 节流）；
//   - 切到后台 / 最小化就停止打点 —— 这时才算真的离开。
// 这个是跨进程的（宿主写 sessions/human-activity.json），CLI 里的活动同样算在场。

let lastActivityReportAt = 0;

function reportActivity(kind) {
  void fetch("/api/activity", {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ kind }),
    keepalive: true,
  }).catch(() => {});
}

function reportActivityThrottled() {
  const now = Date.now();
  if (now - lastActivityReportAt < 15_000) return;
  lastActivityReportAt = now;
  reportActivity("input");
}

function wireHumanPresence() {
  const heartbeat = () => {
    if (document.visibilityState !== "visible") return;
    lastActivityReportAt = Date.now();
    reportActivity("heartbeat");
  };
  heartbeat(); // 页面打开先打一次
  setInterval(heartbeat, 60_000);
  document.addEventListener("visibilitychange", () => {
    if (document.visibilityState === "visible") {
      lastActivityReportAt = Date.now();
      reportActivity("visible");
    }
  });
  window.addEventListener("focus", reportActivityThrottled);
  for (const ev of ["pointerdown", "keydown", "wheel", "touchstart"]) {
    window.addEventListener(ev, reportActivityThrottled, { passive: true, capture: true });
  }
}

function wireSidebarCleanup() {
  $("todoClear")?.addEventListener("click", () => {
    for (const t of lastTodos) {
      if (String(t.status ?? "pending") === "completed") dismissedTodoCompleted.add(String(t.content ?? ""));
    }
    renderTodos(lastTodos);
  });
  $("taskClear")?.addEventListener("click", () => {
    for (const t of teamTasks) {
      if (["completed", "canceled"].includes(t.status)) dismissedTaskIds.add(t.id);
    }
    renderTasks();
  });
  $("triggerClear")?.addEventListener("click", () => {
    for (const e of triggerEvents) {
      if (e.status !== "new") dismissedTriggerIds.add(e.id);
    }
    renderTriggers();
  });
}

async function boot() {
  wireUI();
  wireSidebarCleanup();
  wireMemoryPanel();
  wireHumanPresence();
  setSessionLabels({});
  showWelcome(true);
  autosizeComposer();

  try {
    const state = await api("/api/state");
    knownEpoch = Math.max(knownEpoch, Number(state.epoch ?? 0));
    currentFrame = Number(state.frameSeq ?? 0);

    if (state.activeSessionId || state.sessionId) {
      const frame = await loadHistoryFor(state.activeSessionId || state.sessionId, { silent: true });
      if (Number.isFinite(frame)) currentFrame = Math.max(currentFrame, frame);
      showWelcome(stream.childElementCount === 0);
    }

    applyState(state);
    if (!state.activeSessionId && !state.sessionId) showWelcome(true);
    void loadSessions();
    void loadStaff();
    void loadTasks();
    void loadTriggers();
    connectEvents(currentFrame);
  } catch (err) {
    toast(`无法连接服务：${err.message}`, "error");
    connectEvents(currentFrame);
  }

  setInterval(() => void refreshState(), 1500);
  // 完成项按 10 分钟窗口自动消失；定期刷新让窗口到点的行及时退场。
  setInterval(() => {
    void loadTasks();
    void loadTriggers();
    if (memoryOpen) void refreshMemoryPanel();
  }, 15_000);
}

void boot();
