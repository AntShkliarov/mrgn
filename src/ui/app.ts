import { App } from "@modelcontextprotocol/ext-apps/app-with-deps";

type Verdict = "pending" | "approved" | "declined" | "amended" | "spike";
interface Findings {
  text: string;
  by: string;
  at: string;
}
interface Spike {
  /** Empty while the spike exists only on this page: the server has not confirmed it. */
  key: string;
  status: "open" | "claimed" | "answered";
  id: string;
  text: string;
  question: string;
  claim?: { by: string; at: string };
  findings?: Findings;
  brief: string;
  earlier?: boolean;
}
interface St {
  id: string;
  block?: string;
  raw: string;
  line: number;
  headingPath: string[];
  narrative?: string;
  verdict: Verdict;
  amendment?: string;
  reason?: string;
  comment?: string;
  findings?: Findings;
}
type Piece = { kind: "text"; text: string } | { kind: "stmt"; id: string } | { kind: "table"; parts: Piece[] };
declare const __MRGN_VERSION__: string;

interface State {
  /** Missing from servers older than 0.3.6. */
  version?: string;
  cursor?: string;
  comment?: string;
  sessionId: string;
  file: string;
  path: string;
  finished: boolean;
  pieces: Piece[];
  statements: St[];
  spikes: Spike[];
  elsewhere?: { file: string; total: number; answered: number }[];
}
interface Backend {
  mode: "http" | "mcp";
  load(): Promise<State>;
  decide(ids: string[], verdict: Verdict, amendment?: string, reason?: string): Promise<void>;
  finish(st: State, comment: string): Promise<void>;
  comment(id: string | undefined, text: string): Promise<void>;
  cursor(id: string): Promise<void>;
  /** Hand a spike to an agent. Returns how it was handed over. */
  dispatch(sp: Spike): Promise<"sent" | "copied" | "failed">;
}

const $ = <T extends HTMLElement>(id: string) => document.getElementById(id) as T;
const docEl = $("doc");
const scrollEl = $("scroll");
const barEl = $("bar");
const toastEl = $("toast");
const helpEl = $("help");
const narrEl = $("narr");

let state: State;
let byId = new Map<string, St>();
let order: string[] = [];
let cur = 0;
/** Where a Shift+arrow selection started; null when nothing is selected. */
let anchor: number | null = null;
let backend: Backend;
let editing = false;
let finishArmed = false;
let queue: { position: number; total: number } | undefined;
/** Set when the review server stops answering: changes made since then are not saved. */
let offline = false;
/** Set when the server answers but refuses a change; cleared by the next save that works. */
let saveError: string | undefined;
const undo: { ids: string[]; prev: Pick<St, "verdict" | "amendment" | "reason">[]; cur: number }[] = [];

// ---------- backends ----------

function httpBackend(api: string): Backend {
  const post = async (path: string, body: unknown) => {
    const r = await fetch(api + path, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify(body) });
    if (!r.ok) throw new Error((await r.json()).error ?? r.statusText);
    return r.json();
  };
  return {
    mode: "http",
    load: async () => {
      const r = await fetch(api + "/state");
      if (!r.ok) throw new Error((await r.json().catch(() => ({}))).error ?? r.statusText);
      return r.json();
    },
    decide: async (ids, verdict, amendment, reason) => void (await post("/decide", { ids, verdict, amendment, reason })),
    finish: async (_st, comment) => void (await post("/finish", { comment })),
    comment: async (id, text) => void (await post("/comment", { id, text })),
    dispatch: async (sp) => ((await copy(sp.brief)) ? "copied" : "failed"),
    cursor: async (id) => void (await post("/cursor", { id })),
  };
}

function mcpBackend(): Promise<Backend> {
  const app = new App({ name: "mrgn", version: __MRGN_VERSION__ }, {});
  let sessionId = "";
  let toolPrefix = "mrgn";
  return new Promise((resolveBackend) => {
    const make = (): Backend => ({
      mode: "mcp",
      load: async () => {
        const r = await app.callServerTool({ name: `${toolPrefix}_ui_state`, arguments: { session_id: sessionId } });
        if (r.isError || !r.structuredContent) throw new Error(String((r.content?.[0] as any)?.text ?? "Review not found"));
        return r.structuredContent as unknown as State;
      },
      decide: async (ids, verdict, amendment, reason) => {
        const r = await app.callServerTool({ name: `${toolPrefix}_ui_decide`, arguments: { session_id: sessionId, ids, verdict, amendment, reason } });
        if (r.isError) throw new Error(String((r.content?.[0] as any)?.text ?? "Could not save"));
      },
      cursor: async (id) => void (await app.callServerTool({ name: `${toolPrefix}_ui_cursor`, arguments: { session_id: sessionId, id } })),
      comment: async (id, text) => void (await app.callServerTool({ name: `${toolPrefix}_ui_comment`, arguments: { session_id: sessionId, id, text } })),
      dispatch: async (sp) => {
        try {
          const r = await app.sendMessage({
            role: "user",
            content: [{ type: "text", text: `Please research this spike, ideally with a sub-agent, and attach the findings with ${toolPrefix}_spike_findings.\n\n${sp.brief}` }],
          });
          if (!(r as { isError?: boolean })?.isError) return "sent";
        } catch {
          /* fall back to the clipboard */
        }
        return (await copy(sp.brief)) ? "copied" : "failed";
      },
      finish: async (st, comment) => {
        await app.callServerTool({ name: `${toolPrefix}_ui_finish`, arguments: { session_id: sessionId, comment } });
        const s = summary();
        try {
          await app.sendMessage({
            role: "user",
            content: [
              {
                type: "text",
                text: `I finished reviewing ${st.path}: ${s.approved} approved, ${s.declined} declined, ${s.amended} amended, ${s.pending} pending.${comment.trim() ? ` My overall comment: ${comment.trim()}` : ""} Get the verdicts and my notes with ${toolPrefix}_result and apply them.`,
              },
            ],
          });
        } catch {
          /* host may not allow messages; the agent can still poll */
        }
      },
    });
    app.ontoolresult = (p) => {
      const sc = p.structuredContent as { sessionId?: string } | undefined;
      if (sc?.sessionId) {
        sessionId = sc.sessionId;
        resolveBackend(make());
      }
    };
    app.onhostcontextchanged = (ctx) => applyTheme(ctx?.theme);
    app.connect().then(() => {
      applyTheme(app.getHostContext()?.theme);
      const name = app.getHostContext()?.toolInfo?.tool?.name;
      if (name && name.endsWith("_open")) toolPrefix = name.slice(0, -"_open".length);
    });
  });
}

/** Copy to the clipboard; false when the browser refused both ways. */
async function copy(text: string): Promise<boolean> {
  try {
    await navigator.clipboard.writeText(text);
    return true;
  } catch {
    const ta = document.createElement("textarea");
    ta.value = text;
    document.body.appendChild(ta);
    ta.select();
    const ok = document.execCommand("copy");
    ta.remove();
    scrollEl.focus();
    return ok;
  }
}

function applyTheme(t?: string): void {
  if (t === "dark" || t === "light") document.documentElement.dataset.theme = t;
}

// ---------- rendering ----------

function esc(s: string): string {
  return s.replace(/[&<>"]/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;" })[c]!);
}

/** Show inline Markdown as plain text with its syntax dimmed, the way iA Writer does. */
function inline(raw: string): string {
  return esc(raw)
    .replace(/(`+)([^`]+?)\1/g, '<span class="mk">$1</span>$2<span class="mk">$1</span>')
    .replace(/(\*\*|__)(?=\S)([\s\S]+?)(?<=\S)\1/g, '<span class="mk">$1</span><b>$2</b><span class="mk">$1</span>')
    .replace(/(^|[^*_])([*_])(?=\S)([^*_\n]+?)(?<=\S)\2/g, '$1<span class="mk">$2</span><i>$3</i><span class="mk">$2</span>')
    .replace(/(!?\[)([^\]]*)(\]\()([^)]*)(\))/g, '<span class="mk">$1</span>$2<span class="mk">$3$4$5</span>');
}

function contextText(t: string): string {
  return esc(t).replace(/^(#{1,6} .*)$/gm, '<span class="h">$1</span>');
}

/** Split a Markdown table row into cell contents. */
function cells(row: string): string[] {
  let r = row.trim();
  if (r.startsWith("|")) r = r.slice(1);
  if (r.endsWith("|") && !r.endsWith("\\|")) r = r.slice(0, -1);
  const out: string[] = [];
  let cur = "";
  let code = false;
  for (let i = 0; i < r.length; i++) {
    const c = r[i];
    if (c === "\\" && i + 1 < r.length) {
      cur += c + r[++i];
      continue;
    }
    if (c === "`") code = !code;
    if (c === "|" && !code) {
      out.push(cur.trim());
      cur = "";
    } else cur += c;
  }
  out.push(cur.trim());
  return out;
}

function noteHtml(s: St): string {
  let h = s.comment ? ` <span class="note">✎<span class="t"> ${esc(s.comment)}</span></span>` : "";
  if (s.verdict === "spike") {
    h += ` <span class="spk">?<span class="t"> ${esc(s.reason || "needs research")}</span></span>`;
    if (s.findings) h += `<span class="found"><b>Findings</b> <span class="muted">by ${esc(s.findings.by)}</span>\n${esc(s.findings.text)}</span>`;
  }
  return h;
}

function rowHtml(s: St): string {
  const old = cells(s.raw);
  const neu = s.verdict === "amended" && s.amendment !== undefined ? (s.amendment.includes("|") ? cells(s.amendment) : [s.amendment.trim()]) : undefined;
  const align = tableAlign.get(s.id) ?? [];
  const n = Math.max(align.length, old.length, neu?.length ?? 0);
  const tds: string[] = [];
  for (let i = 0; i < n; i++) {
    const o = old[i] ?? "";
    const w = neu?.[i] ?? (neu ? "" : o);
    tds.push(neu && o !== w ? `<span class="old">${inline(o)}</span>${o && w ? " " : ""}<span class="new">${inline(w)}</span>` : inline(o));
  }
  const why = (s.reason && s.verdict !== "spike" ? ` <span class="why">(${esc(s.reason)})</span>` : "") + noteHtml(s);
  return tds.map((t, i) => `<td style="text-align:${align[i] ?? "left"}"><span class="c">${t}</span>${i === n - 1 ? why : ""}</td>`).join("");
}

const tableAlign = new Map<string, string[]>();

function stmtHtml(s: St): string {
  if (s.block === "row") return rowHtml(s);
  if (s.block === "code") {
    const why = (s.reason && s.verdict !== "spike" ? `\n<span class="why">(${esc(s.reason)})</span>` : "") + (noteHtml(s) ? "\n" + noteHtml(s).trim() : "");
    if (s.verdict === "amended") return `<span class="old">${esc(s.raw)}</span>\n<span class="new">${esc(s.amendment ?? "")}</span>${why}`;
    return `<span class="c">${esc(s.raw)}</span>${why}`;
  }
  const why = (s.reason && s.verdict !== "spike" ? ` <span class="why">(${esc(s.reason)})</span>` : "") + noteHtml(s);
  if (s.verdict === "amended") return `<span class="old">${inline(s.raw)}</span> <span class="new">${inline(s.amendment ?? "")}</span>${why}`;
  return `<span class="c">${inline(s.raw)}</span>${why}`;
}

function tableHtml(parts: Piece[]): string {
  const head = parts[0]?.kind === "text" ? parts[0].text : "";
  const [headerLine = "", delimLine = ""] = head.split("\n");
  const align = cells(delimLine).map((c) => (c.startsWith(":") && c.endsWith(":") ? "center" : c.endsWith(":") ? "right" : "left"));
  const th = cells(headerLine).map((c, i) => `<th style="text-align:${align[i] ?? "left"}">${inline(c)}</th>`);
  const rows: string[] = [];
  for (const p of parts) {
    if (p.kind !== "stmt") continue;
    const s = byId.get(p.id)!;
    tableAlign.set(s.id, cells(headerLine).map((_, i) => align[i] ?? "left"));
    rows.push(`<tr class="st ${s.verdict}" data-id="${s.id}">${rowHtml(s)}</tr>`);
  }
  return `<table class="md"><thead class="ctx"><tr>${th.join("")}</tr></thead><tbody>${rows.join("")}</tbody></table>`;
}

function render(): void {
  const html: string[] = [];
  const pieces = state.pieces;
  for (let k = 0; k < pieces.length; k++) {
    const p = pieces[k];
    if (p.kind === "table") html.push(tableHtml(p.parts));
    else if (p.kind === "text") {
      // A table is a block: drop the line breaks that touch it.
      let t = p.text;
      if (pieces[k + 1]?.kind === "table") t = t.replace(/\n[ \t]*$/, "");
      if (pieces[k - 1]?.kind === "table") t = t.replace(/^\n/, "");
      html.push(`<span class="ctx">${contextText(t)}</span>`);
    } else {
      const s = byId.get(p.id)!;
      html.push(`<span class="st ${s.verdict}${s.block === "code" ? " code" : ""}" data-id="${s.id}">${stmtHtml(s)}</span>`);
    }
  }
  docEl.innerHTML = html.join("");
  $("empty").style.display = order.length ? "none" : "block";
  if (!order.length) $("empty").textContent = "No statements to review in this document.";
  focusCur(false);
}

function el(id: string): HTMLElement | null {
  return docEl.querySelector(`.st[data-id="${CSS.escape(id)}"]`);
}

function rerender(id: string): void {
  const s = byId.get(id)!;
  const e = el(id);
  if (!e) return;
  e.className = `st ${s.verdict}${s.block === "code" ? " code" : ""}${id === order[cur] ? " cur" : ""}${anchor !== null && selection().includes(id) ? " sel" : ""}`;
  if (s.block === "row") return void (e.innerHTML = rowHtml(s));
  e.innerHTML = stmtHtml(s);
}

function focusCur(smooth = true): void {
  docEl.querySelectorAll(".st.cur").forEach((e) => e.classList.remove("cur"));
  docEl.querySelectorAll(".st.narr").forEach((e) => e.classList.remove("narr"));
  const id = order[cur];
  const e = id && el(id);
  if (!e) return bar();
  e.classList.add("cur");
  const n = byId.get(id)!.narrative;
  if (n) for (const s of state.statements) if (s.narrative === n && s.id !== id) el(s.id)?.classList.add("narr");
  e.scrollIntoView({ block: "center", behavior: smooth ? "smooth" : "auto" });
  bar();
  // Save the position, at most once a second, so a reopened review resumes here.
  clearTimeout(cursorTimer);
  cursorTimer = setTimeout(() => backend.cursor(id).catch(() => {}), 1000);
}

function summary() {
  const s = { total: order.length, approved: 0, declined: 0, amended: 0, spike: 0, pending: 0 };
  for (const st of state.statements) s[st.verdict]++;
  return s;
}

function notes(): number {
  return state.statements.filter((x) => x.comment).length + (state.comment ? 1 : 0);
}

function bar(): void {
  const s = summary();
  const done = s.total - s.pending - s.spike;
  const st = byId.get(order[cur]);
  const parts = [
    `<span>${esc(state.file)}</span>`,
    `<span><b>${done}</b> of ${s.total} reviewed</span>`,
    anchor !== null ? `<span class="acc">${selection().length} selected · A D E S X apply to all · Esc clears</span>` : "",
    s.declined ? `<span>${s.declined} declined</span>` : "",
    s.amended ? `<span class="acc">${s.amended} amended</span>` : "",
    notes() ? `<span>✎ ${notes()}</span>` : "",
    offline
      ? `<span class="warn">Not connected: changes are not saved</span>`
      : saveError
        ? `<span class="warn">Not saved: ${esc(saveError)}</span>`
        : state.version !== __MRGN_VERSION__
          ? `<span class="warn">Server runs mrgn ${esc(state.version ?? "older than 0.3.6")}, page ${__MRGN_VERSION__}: restart the review</span>`
          : "",
    s.spike ? `<span class="spkc">? ${s.spike} spike${s.spike > 1 ? "s" : ""}${state.spikes.some((x) => x.status === "answered") ? ", findings in" : ""}</span>` : "",
    queue ? `<span>queue ${queue.position} of ${queue.total}</span>` : "",
    st?.narrative ? `<span>${esc(st.narrative)}</span>` : "",
    state.finished
      ? `<span class="acc">${backend.mode === "mcp" ? "Finished and sent to the agent" : queue ? "Finished. Opening the next document…" : "Finished. You can close this tab"}</span>`
      : s.pending === 0 && s.total
        ? `<span class="acc">${s.spike ? "Only spikes left. ⇧S to send them for research, ⇧Enter to finish" : "All reviewed. ⇧Enter to finish"}</span>`
        : `<span><b>A</b> approve  <b>D</b> decline  <b>E</b> amend  <b>C</b> comment  <b>S</b> spike  <b>?</b> all keys</span>`,
  ];
  barEl.innerHTML = parts.filter(Boolean).join("");
}

function toast(msg: string, ms = 2200): void {
  toastEl.textContent = msg;
  toastEl.classList.add("on");
  clearTimeout((toast as any).t);
  (toast as any).t = setTimeout(() => toastEl.classList.remove("on"), ms);
}

// ---------- actions ----------

let cursorTimer: ReturnType<typeof setTimeout> | undefined;
let saving: Promise<void> = Promise.resolve();

/** Update the screen at once; saves go out in order behind it. */
function apply(ids: string[], verdict: Verdict, amendment?: string, reason?: string, record = true): void {
  if (record) undo.push({ ids, prev: ids.map((i) => ({ ...pick(byId.get(i)!) })), cur });
  for (const i of ids) {
    const s = byId.get(i)!;
    s.verdict = verdict;
    s.amendment = verdict === "amended" ? amendment : undefined;
    s.reason = verdict === "pending" ? undefined : reason || undefined;
    rerender(i);
  }
  state.finished = false;
  finishArmed = false;
  if (verdict !== "spike") state.spikes = state.spikes.filter((x) => !ids.includes(x.id));
  bar();
  save(() => backend.decide(ids, verdict, amendment, reason));
  // A new or changed spike gets its key and brief from the server.
  if (verdict === "spike") saving = saving.then(refresh);
}

function notSaved(e: unknown): void {
  const msg = (e as Error).message;
  // fetch throws a TypeError when nothing answers; anything else is the server refusing the change.
  if (e instanceof TypeError) offline = true;
  else saveError = msg;
  bar();
  toast(`Not saved: ${msg}`, 4000);
}

/** Send a change; a refusal or a lost server shows in the bar until a save goes through. */
function save(op: () => Promise<void>): void {
  saving = saving
    .then(op)
    .then(() => {
      if (saveError) {
        saveError = undefined;
        bar();
      }
    })
    .catch(notSaved);
}

function pick(s: St) {
  return { verdict: s.verdict, amendment: s.amendment, reason: s.reason };
}

function nextPending(from = cur): void {
  for (let k = 1; k <= order.length; k++) {
    const i = (from + k) % order.length;
    if (byId.get(order[i])!.verdict === "pending") {
      cur = i;
      return focusCur();
    }
  }
  focusCur();
}

function move(d: number): void {
  clearSelection();
  cur = Math.max(0, Math.min(order.length - 1, cur + d));
  focusCur();
}

/** The selected statement ids in document order: the Shift+arrow range, or just the current one. */
function selection(): string[] {
  if (anchor === null) return [order[cur]];
  const [a, b] = anchor < cur ? [anchor, cur] : [cur, anchor];
  return order.slice(a, b + 1);
}

function extendTo(i: number): void {
  if (anchor === null) anchor = cur;
  cur = Math.max(0, Math.min(order.length - 1, i));
  if (cur === anchor) anchor = null;
  paintSelection();
  focusCur();
}

function paintSelection(): void {
  docEl.querySelectorAll(".st.sel").forEach((e) => e.classList.remove("sel"));
  if (anchor === null) return;
  for (const id of selection()) el(id)?.classList.add("sel");
}

function clearSelection(): void {
  if (anchor === null) return;
  anchor = null;
  paintSelection();
  bar();
}

/** After acting on a selection, continue from its last statement. */
function afterSelection(ids: string[]): void {
  const last = order.indexOf(ids[ids.length - 1]);
  clearSelection();
  if (last >= 0) cur = last;
}

/** Put an editor right after a statement; inside a table it gets its own full-width row. */
function placeAfter(anchor: HTMLElement, node: HTMLElement): () => void {
  if (anchor.tagName === "TR") {
    const tr = document.createElement("tr");
    const td = document.createElement("td");
    td.colSpan = anchor.children.length || 1;
    td.appendChild(node);
    tr.appendChild(td);
    anchor.after(tr);
    return () => tr.remove();
  }
  anchor.after(node);
  return () => node.remove();
}

/** Inline one-line prompt for a reason, placed right after the statement. */
function askReason(anchor: HTMLElement, initial = "", placeholder = "reason, optional (Enter to save, Esc to skip)"): Promise<string | null> {
  editing = true;
  return new Promise((res) => {
    const inp = document.createElement("input");
    inp.className = "reason";
    inp.placeholder = placeholder;
    inp.value = initial;
    const remove = placeAfter(anchor, inp);
    inp.focus();
    let closed = false;
    const done = (v: string | null) => {
      if (closed) return;
      closed = true;
      remove();
      editing = false;
      scrollEl.focus();
      res(v);
    };
    inp.addEventListener("keydown", (ev) => {
      ev.stopPropagation();
      if (ev.key === "Enter") done(inp.value.trim());
      else if (ev.key === "Escape") done(null);
    });
    inp.addEventListener("blur", () => done(inp.value.trim() || null));
  });
}

function amendInPlace(s: St): Promise<string | null> {
  const e = el(s.id)!;
  editing = true;
  return new Promise((res) => {
    const ta = document.createElement("textarea");
    ta.className = "edit";
    ta.value = s.amendment ?? s.raw;
    e.style.display = "none";
    const code = s.block === "code";
    const hint = code ? `⇧Enter or ${MAC ? "⌘" : "Ctrl+"}Enter save · Enter new line · Esc cancel` : "Enter save · ⇧Enter new line · Esc cancel";
    const remove = placeAfter(e, editorBox(ta, hint));
    const fit = () => {
      ta.style.height = "auto";
      ta.style.height = ta.scrollHeight + "px";
    };
    fit();
    ta.addEventListener("input", fit);
    ta.focus();
    ta.setSelectionRange(ta.value.length, ta.value.length);
    const done = (v: string | null) => {
      remove();
      e.style.display = "";
      editing = false;
      scrollEl.focus();
      res(v);
    };
    ta.addEventListener("keydown", (ev) => {
      ev.stopPropagation();
      // Prose: Enter saves, Shift+Enter is a new line. Code: Enter is a new line; Shift+Enter or Cmd/Ctrl+Enter saves.
      const save = ev.key === "Enter" && (code ? ev.shiftKey || ev.metaKey || ev.ctrlKey : !ev.shiftKey);
      if (save) {
        ev.preventDefault();
        const v = ta.value.trim();
        done(v && v !== s.raw ? v : null);
      } else if (ev.key === "Escape") done(null);
    });
  });
}

const MAC = /Mac|iPhone|iPad/.test(navigator.platform || navigator.userAgent);

/** A textarea with a line under it that says which keys save and cancel. */
function editorBox(ta: HTMLTextAreaElement, hint: string): HTMLElement {
  const box = document.createElement("div");
  box.className = "editbox";
  const h = document.createElement("div");
  h.className = "edithint";
  h.textContent = hint;
  box.append(ta, h);
  return box;
}

/** Edit several selected statements as one passage; the editor replaces them on the page. */
function amendPassage(list: St[]): Promise<string | null> {
  const els = list.map((x) => el(x.id)!);
  const original = list.map((x) => x.amendment ?? x.raw).join(" ");
  editing = true;
  return new Promise((res) => {
    const ta = document.createElement("textarea");
    ta.className = "edit";
    ta.value = original;
    els.forEach((e) => (e.style.display = "none"));
    const remove = placeAfter(els[els.length - 1], editorBox(ta, "Enter save · ⇧Enter new line · Esc cancel"));
    const fit = () => {
      ta.style.height = "auto";
      ta.style.height = ta.scrollHeight + "px";
    };
    fit();
    ta.addEventListener("input", fit);
    ta.focus();
    ta.setSelectionRange(ta.value.length, ta.value.length);
    const done = (v: string | null) => {
      remove();
      els.forEach((e) => (e.style.display = ""));
      editing = false;
      scrollEl.focus();
      res(v);
    };
    ta.addEventListener("keydown", (ev) => {
      ev.stopPropagation();
      if (ev.key === "Enter" && !ev.shiftKey) {
        ev.preventDefault();
        const v = ta.value.trim();
        done(v && v !== original ? v : null);
      } else if (ev.key === "Escape") done(null);
    });
  });
}

/** One undo step for several changes made together. */
function snapshot(ids: string[]): void {
  undo.push({ ids, prev: ids.map((i) => ({ ...pick(byId.get(i)!) })), cur });
}

function narrativeIds(s: St): string[] {
  if (!s.narrative) return [s.id];
  return state.statements.filter((x) => x.narrative === s.narrative && x.verdict === "pending").map((x) => x.id).concat(s.verdict === "pending" ? [] : [s.id]);
}

/**
 * The key as if the keyboard were in a Latin layout. Shortcuts follow the physical key
 * (ev.code), so A/D/E keep working with Ukrainian, Russian, Greek or any other layout.
 */
function keyOf(ev: KeyboardEvent): string {
  const m = /^Key([A-Z])$/.exec(ev.code);
  if (m) return ev.shiftKey ? m[1] : m[1].toLowerCase();
  if (ev.code === "Slash" && ev.shiftKey) return "?";
  return ev.key;
}

async function onKey(ev: KeyboardEvent): Promise<void> {
  if (editing || ev.metaKey || ev.ctrlKey || ev.altKey) return;
  if (helpEl.classList.contains("on")) {
    helpEl.classList.remove("on");
    ev.preventDefault();
    return;
  }
  if (narrEl.classList.contains("on")) return narrKey(ev);
  if (spikesEl.classList.contains("on")) return spikesKey(ev);
  const s = byId.get(order[cur]);
  const k = keyOf(ev);
  if (k === "?") return void helpEl.classList.add("on");
  if (k === "Enter" && ev.shiftKey) {
    ev.preventDefault();
    return finish();
  }
  if (!s) return;
  if (k === "Escape" && anchor !== null) return clearSelection();
  const down = k === "J" || ((k === "ArrowDown" || k === "ArrowRight") && ev.shiftKey);
  const up = k === "K" || ((k === "ArrowUp" || k === "ArrowLeft") && ev.shiftKey);
  if (down || up) {
    ev.preventDefault();
    return extendTo(cur + (down ? 1 : -1));
  }
  const sel = selection();
  const many = sel.length > 1;
  const lastEl = el(sel[sel.length - 1])!;
  switch (k) {
    case "j":
    case "ArrowDown":
    case "ArrowRight":
      ev.preventDefault();
      return move(1);
    case "k":
    case "ArrowUp":
    case "ArrowLeft":
      ev.preventDefault();
      return move(-1);
    case "n":
      return nextPending();
    case "f":
      document.body.classList.toggle("focus");
      return;
    case "g":
      return openNarratives();
    case "a":
      if (many) {
        apply(sel, "approved");
        toast(`Approved ${sel.length} statements`);
        afterSelection(sel);
        return nextPending();
      }
      apply([s.id], "approved", undefined, s.verdict === "approved" ? s.reason : undefined);
      return nextPending();
    case "A": {
      const ids = narrativeIds(s);
      apply(ids, "approved");
      if (ids.length > 1) toast(`Approved ${ids.length} statements in “${s.narrative}”`);
      return nextPending();
    }
    case "d":
    case "D": {
      ev.preventDefault();
      const ids = k === "D" ? narrativeIds(s) : sel;
      const reason = await askReason(k === "D" ? el(s.id)! : lastEl, !many && s.verdict === "declined" ? s.reason : "");
      apply(ids, "declined", undefined, reason ?? undefined);
      if (k === "D" && ids.length > 1) toast(`Declined ${ids.length} statements in “${s.narrative}”`);
      else if (many) toast(`Declined ${ids.length} statements`);
      afterSelection(sel);
      return nextPending();
    }
    case "e": {
      ev.preventDefault();
      if (many) {
        const list = sel.map((i) => byId.get(i)!);
        if (list.some((x) => x.block === "code" || x.block === "row")) return toast("Amend code blocks and table rows one at a time");
        const text = await amendPassage(list);
        if (text === null) return focusCur();
        // The first statement carries the new passage; the rest fold into it.
        snapshot(sel);
        apply([sel[0]], "amended", text, undefined, false);
        apply(sel.slice(1), "declined", undefined, "merged into the amended passage", false);
        const reason = await askReason(el(sel[0])!, "");
        if (reason) apply([sel[0]], "amended", text, reason, false);
        toast(`Rewrote ${sel.length} statements as one passage`);
        afterSelection(sel);
        return nextPending();
      }
      const text = await amendInPlace(s);
      if (text === null) return focusCur();
      apply([s.id], "amended", text);
      const reason = await askReason(el(s.id)!, "");
      if (reason) apply([s.id], "amended", text, reason, false);
      return nextPending();
    }
    case "c": {
      ev.preventDefault();
      const text = await askReason(el(s.id)!, s.comment ?? "", "comment to pivot on after the review (Enter to save, Esc to cancel)");
      if (text !== null) {
        s.comment = text || undefined;
        rerender(s.id);
        bar();
        save(() => backend.comment(s.id, text));
      }
      return focusCur();
    }
    case "C":
      ev.preventDefault();
      return void overallComment(false);
    case "s": {
      ev.preventDefault();
      const q = await askReason(lastEl, !many && s.verdict === "spike" ? s.reason ?? "" : "", `spike${many ? ` for ${sel.length} statements` : ""}: what needs to be found out before you can decide? (Enter to save, Esc to cancel)`);
      if (q === null) return focusCur();
      apply(sel, "spike", undefined, q || "needs research");
      afterSelection(sel);
      void refresh();
      return nextPending();
    }
    case "S":
      ev.preventDefault();
      return openSpikes();
    case "r": {
      if (s.verdict === "pending") return toast("Decide first, then add a reason");
      ev.preventDefault();
      const reason = await askReason(el(s.id)!, s.reason ?? "");
      if (reason !== null) apply([s.id], s.verdict, s.amendment, reason);
      return focusCur();
    }
    case "x":
    case "Backspace":
      ev.preventDefault();
      apply(sel, "pending");
      return clearSelection();
    case "u": {
      const last = undo.pop();
      if (!last) return toast("Nothing to undo");
      for (let i = 0; i < last.ids.length; i++) {
        const p = last.prev[i];
        apply([last.ids[i]], p.verdict, p.amendment, p.reason, false);
      }
      cur = last.cur;
      return focusCur();
    }
  }
}

async function finish(): Promise<void> {
  const s = summary();
  if (s.pending > 0 && !finishArmed) {
    finishArmed = true;
    return toast(`${s.pending} still pending. ⇧Enter again to finish anyway`);
  }
  finishArmed = false;
  await overallComment(true);
}

/** The overall comment: what the agent should do next. On finish, Enter also finishes the review. */
function overallComment(finishing: boolean): Promise<void> {
  editing = true;
  const box = $("overall");
  const ta = $<HTMLTextAreaElement>("overallText");
  $("overallHint").textContent = finishing ? "Enter finishes the review · Shift+Enter new line · Esc back to the review" : "Enter saves · Shift+Enter new line · Esc cancels";
  ta.value = state.comment ?? "";
  box.classList.add("on");
  ta.focus();
  return new Promise((res) => {
    const close = () => {
      box.classList.remove("on");
      ta.onkeydown = null;
      editing = false;
      scrollEl.focus();
      res();
    };
    ta.onkeydown = (ev) => {
      ev.stopPropagation();
      if (ev.key === "Escape") return close();
      if (ev.key !== "Enter" || ev.shiftKey) return;
      ev.preventDefault();
      const text = ta.value.trim();
      state.comment = text || undefined;
      close();
      if (finishing) void doFinish(text);
      else save(() => backend.comment(undefined, text));
    };
  });
}

async function doFinish(comment: string): Promise<void> {
  try {
    await saving;
    await backend.finish(state, comment);
    state.finished = true;
    bar();
    toast("Review finished");
    if (queue) setTimeout(() => location.assign("/queue"), 900);
  } catch (e) {
    toast(`Could not finish: ${(e as Error).message}`);
  }
}

// ---------- spikes view ----------

const spikesEl = $("spikes");
let spikeSel = 0;

async function openSpikes(): Promise<void> {
  // Load fresh: an agent may have added findings, or another tab or process changed spikes.
  // Wait for saves still on their way, so a spike marked a moment ago is on the server too.
  await saving;
  await refresh();
  state.spikes = reconcileSpikes(state.spikes);
  if (!state.spikes.length) {
    const other = state.elsewhere ?? [];
    if (!other.length) return toast("No spikes. Press S on a statement that needs research.");
    const n = other.reduce((a, x) => a + x.total, 0);
    $("spikeList").innerHTML =
      `<p>No spikes in this document. ${n} in other document${n > 1 ? "s" : ""}:</p>` +
      other.map((x) => `<div class="spike"><div class="txt">${esc(x.file)}</div><div class="muted">${x.total} spike${x.total > 1 ? "s" : ""}${x.answered ? `, ${x.answered} with findings` : ""} · open it with <code>mrgn ${esc(x.file)}</code></div></div>`).join("");
    $("spikeHint").textContent = "Esc close · mrgn spikes lists them all";
    spikesEl.classList.add("on");
    spikesEl.classList.add("elsewhere");
    return;
  }
  spikesEl.classList.remove("elsewhere");
  $("spikeHint").innerHTML = spikeHintHtml;
  spikeSel = Math.max(0, state.spikes.findIndex((x) => x.id === order[cur]));
  // Only an MCP Apps host can take the brief straight into the agent's chat; a browser tab copies it.
  $("spikeP").textContent = backend.mode === "mcp" ? "P send to the agent" : "P copy research brief";
  paintSpikes();
  spikesEl.classList.add("on");
}

const spikeHintHtml = document.getElementById("spikeHint")?.innerHTML ?? "";

/**
 * The spikes view lists exactly the statements marked as spikes on this page, the same ones the
 * counter counts, in document order. The server adds keys, briefs, claims and findings; a spike
 * it has not confirmed (a save that failed, a review server that stopped) is still listed.
 * Spikes from an earlier revision come only from the server and go last.
 */
function reconcileSpikes(server: Spike[]): Spike[] {
  const known = new Map(server.filter((x) => !x.earlier).map((x) => [x.id, x]));
  const here = order
    .map((id) => byId.get(id)!)
    .filter((s) => s.verdict === "spike")
    .map((s): Spike => {
      const sp = known.get(s.id);
      const question = s.reason ?? sp?.question ?? "";
      return sp ? { ...sp, question } : { key: "", status: "open", id: s.id, text: s.raw, question, brief: "", findings: s.findings };
    });
  return [...here, ...server.filter((x) => x.earlier)];
}

function paintSpikes(): void {
  const label = { open: "open", claimed: "being researched", answered: "findings in" };
  $("spikeList").innerHTML = state.spikes
    .map((sp, i) => {
      const who = sp.status === "claimed" ? ` by ${esc(sp.claim?.by ?? "")}` : sp.status === "answered" ? ` by ${esc(sp.findings?.by ?? "")}` : "";
      const found = sp.findings && i === spikeSel ? `<div class="found">${esc(sp.findings.text)}</div>` : "";
      const old = sp.earlier ? `<span class="old">earlier revision · the statement has changed</span> · ` : "";
      return `<div class="spike${i === spikeSel ? " sel" : ""}${sp.earlier ? " earlier" : ""}" data-i="${i}">
        <div class="q">? ${esc(sp.question || "needs research")}</div>
        <div class="txt">${esc(sp.text)}</div>
        <div class="muted">${old}${sp.key ? `<span class="st-${sp.status}">${label[sp.status]}</span>${who} · ${sp.key}` : `<span class="warn">not saved yet</span>`}</div>${found}</div>`;
    })
    .join("");
  $("spikeList").querySelectorAll<HTMLElement>(".spike").forEach((r) =>
    r.addEventListener("click", () => {
      spikeSel = Number(r.dataset.i);
      paintSpikes();
    }),
  );
  $("spikeList").querySelector(".sel")?.scrollIntoView({ block: "nearest" });
}

function closeSpikes(): void {
  spikesEl.classList.remove("on");
  scrollEl.focus();
}

function jumpTo(id: string): void {
  const i = order.indexOf(id);
  if (i >= 0) cur = i;
  closeSpikes();
  focusCur();
}

async function spikesKey(ev: KeyboardEvent): Promise<void> {
  ev.preventDefault();
  const k = keyOf(ev);
  const sp = state.spikes[spikeSel];
  if (ev.key === "Escape" || k === "S") return closeSpikes();
  if (ev.key === "ArrowDown" || k === "j") spikeSel = Math.min(state.spikes.length - 1, spikeSel + 1);
  else if (ev.key === "ArrowUp" || k === "k") spikeSel = Math.max(0, spikeSel - 1);
  else if (!sp) return;
  else if (sp.earlier && (ev.key === "Enter" || k === "a" || k === "d" || k === "e"))
    return toast("This spike is from an earlier revision and its statement has changed. Read its findings, then X to drop it", 4000);
  else if (sp.earlier && k === "x") {
    state.spikes.splice(spikeSel, 1);
    spikeSel = Math.max(0, Math.min(spikeSel, state.spikes.length - 1));
    save(() => backend.decide([sp.id], "pending"));
    toast("Earlier spike dropped");
    bar();
    if (!state.spikes.length) return closeSpikes();
  } else if (ev.key === "Enter") return jumpTo(sp.id);
  else if (k === "p") {
    if (!sp.key) return toast(`This spike is not saved yet, so an agent could not report back. Run mrgn ${state.file} again to reconnect`, 6000);
    const how = await backend.dispatch(sp);
    toast(
      how === "sent"
        ? "Sent to the agent in this chat. Findings will appear here"
        : how === "copied"
          ? "Research brief copied. Paste it into Claude Code, Cursor or any agent; the findings will show up here"
          : `Could not copy. Run: mrgn spike brief ${sp.key}`,
      how === "sent" ? undefined : 6000,
    );
  } else if (k === "a" || k === "d" || k === "x") {
    // Decide right here, with the findings in view. X drops the spike back to pending.
    const verdict: Verdict = k === "a" ? "approved" : k === "d" ? "declined" : "pending";
    const reason = k === "d" && sp.findings ? `Per findings: ${sp.findings.text.split("\n")[0].slice(0, 160)}` : undefined;
    apply([sp.id], verdict, undefined, reason);
    state.spikes.splice(spikeSel, 1);
    spikeSel = Math.min(spikeSel, state.spikes.length - 1);
    toast(k === "a" ? "Approved" : k === "d" ? "Declined" : "Spike dropped");
    if (!state.spikes.length) return closeSpikes();
  } else if (k === "e") {
    jumpTo(sp.id);
    const st = byId.get(sp.id)!;
    const text = await amendInPlace(st);
    if (text !== null) apply([st.id], "amended", text, sp.findings ? "Amended after research" : undefined);
    return focusCur();
  } else return;
  paintSpikes();
}

/** Pick up findings and claims that agents add while the page is open. */
async function refresh(): Promise<void> {
  try {
    const fresh = await backend.load();
    state.spikes = reconcileSpikes(fresh.spikes ?? []);
    if (offline) {
      offline = false;
      bar();
    }
    for (const f of fresh.statements) {
      const s = byId.get(f.id);
      if (!s || (s.findings?.at ?? "") === (f.findings?.at ?? "")) continue;
      s.findings = f.findings;
      rerender(s.id);
      if (f.findings && s.verdict === "spike") toast(`Findings in for: ${s.raw.slice(0, 60)}…`);
    }
    if (spikesEl.classList.contains("on") && !spikesEl.classList.contains("elsewhere")) paintSpikes();
    bar();
  } catch {
    // The server stopped or lost this review. Keep what is on the page, say so, try again on the next tick.
    if (!offline) {
      offline = true;
      bar();
    }
  }
}

// ---------- narratives overview ----------

let narrSel = 0;
let narrNames: string[] = [];

function openNarratives(): void {
  const groups = new Map<string, St[]>();
  for (const s of state.statements) if (s.narrative) groups.set(s.narrative, [...(groups.get(s.narrative) ?? []), s]);
  narrNames = [...groups.keys()];
  if (!narrNames.length) return toast("No narratives tagged in this review");
  const list = $("narrList");
  list.innerHTML = narrNames
    .map((n, i) => {
      const g = groups.get(n)!;
      const c = (v: Verdict) => g.filter((x) => x.verdict === v).length;
      return `<div class="row" data-i="${i}"><span>${esc(n)}</span><span class="muted">${g.length} · ${c("pending")} pending · ${c("declined")} declined</span></div>`;
    })
    .join("");
  narrSel = Math.max(0, narrNames.indexOf(byId.get(order[cur])?.narrative ?? ""));
  paintNarr();
  narrEl.classList.add("on");
  list.querySelectorAll<HTMLElement>(".row").forEach((r) => r.addEventListener("click", () => jumpNarr(Number(r.dataset.i))));
}

function paintNarr(): void {
  $("narrList").querySelectorAll(".row").forEach((r, i) => r.classList.toggle("sel", i === narrSel));
}

function jumpNarr(i: number): void {
  narrEl.classList.remove("on");
  const n = narrNames[i];
  const idx = order.findIndex((id) => byId.get(id)!.narrative === n && byId.get(id)!.verdict === "pending");
  cur = idx >= 0 ? idx : order.findIndex((id) => byId.get(id)!.narrative === n);
  focusCur();
}

function narrKey(ev: KeyboardEvent): void {
  ev.preventDefault();
  const k = keyOf(ev);
  if (ev.key === "Escape" || k === "g") narrEl.classList.remove("on");
  else if (ev.key === "ArrowDown" || k === "j") narrSel = Math.min(narrNames.length - 1, narrSel + 1);
  else if (ev.key === "ArrowUp" || k === "k") narrSel = Math.max(0, narrSel - 1);
  else if (ev.key === "Enter") return jumpNarr(narrSel);
  paintNarr();
}

// ---------- boot ----------

async function boot(): Promise<void> {
  const b = (window as any).__MRGN_BOOT__;
  if (b?.empty) {
    document.title = "mrgn";
    $("empty").style.display = "block";
    $("empty").textContent = b.watch ? "The review queue is empty. Waiting for new documents…" : "The review queue is empty. You can close this tab.";
    if (b.watch) setTimeout(() => location.reload(), 3000);
    return;
  }
  if (b?.queue && typeof b.queue === "object") queue = b.queue;
  backend = b?.api ? httpBackend(b.api) : await mcpBackend();
  state = await backend.load();
  byId = new Map(state.statements.map((s) => [s.id, s]));
  const flat = (ps: Piece[]): string[] => ps.flatMap((p) => (p.kind === "stmt" ? [p.id] : p.kind === "table" ? flat(p.parts) : []));
  order = flat(state.pieces);
  document.title = `${state.file} · mrgn`;
  state.spikes ??= [];
  const firstPending = order.findIndex((id) => byId.get(id)!.verdict === "pending" || (byId.get(id)!.verdict === "spike" && !!byId.get(id)!.findings));
  const resume = state.cursor ? order.indexOf(state.cursor) : -1;
  cur = resume >= 0 ? resume : firstPending >= 0 ? firstPending : 0;
  render();
  scrollEl.focus();
  document.addEventListener("keydown", (e) => void onKey(e));
  // While spikes are open, check for findings from agents every few seconds.
  setInterval(() => {
    if (!state.finished && !editing && (offline || state.spikes.some((x) => x.status !== "answered"))) void refresh();
  }, 4000);
  docEl.addEventListener("click", (e) => {
    const t = (e.target as HTMLElement).closest(".st") as HTMLElement | null;
    if (!t || editing) return;
    const i = order.indexOf(t.dataset.id!);
    if ((e as MouseEvent).shiftKey) return extendTo(i);
    clearSelection();
    cur = i;
    focusCur();
  });
}

boot().catch((e) => {
  $("empty").style.display = "block";
  $("empty").textContent = `Could not load the review: ${e?.message ?? e}`;
});
