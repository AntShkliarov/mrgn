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
type Piece = { kind: "text"; text: string } | { kind: "stmt"; id: string } | { kind: "table" | "html"; parts: Piece[] };
declare const __MRGN_VERSION__: string;

interface State {
  /** Missing from servers older than 0.3.6. */
  version?: string;
  cursor?: string;
  comment?: string;
  sessionId: string;
  file: string;
  path: string;
  /** Missing from servers older than 0.3.7. */
  ledgerPath?: string;
  finished: boolean;
  pieces: Piece[];
  statements: St[];
  spikes: Spike[];
  elsewhere?: { file: string; total: number; answered: number }[];
  /** A plan reviewed in rounds (the plan hooks): what changed since the last round. */
  round?: Round;
}
interface RoundItem {
  verdict: "declined" | "amended" | "spike";
  text: string;
  amendment?: string;
  reason?: string;
  status: "honoured" | "ignored" | "changed";
  now?: string;
}
interface Round {
  n: number;
  changed: string[];
  kept: string[];
  feedback: RoundItem[];
  lastComment?: string;
}
/** What the page showed before a change; the server refuses the change if another tab changed it first. */
interface Expected {
  verdict: Verdict;
  amendment?: string;
  reason?: string;
}
/** A change on its way to the server. Changes wait here, in order, until the server has them. */
type Op =
  | { kind: "decide"; ids: string[]; verdict: Verdict; amendment?: string; reason?: string; expect?: (Expected | null)[] }
  | { kind: "comment"; id?: string; text: string; expect?: string };

/** Why a save did not go through: nothing answered, another tab changed it first, or the server said no. */
class SaveFailure extends Error {
  constructor(
    message: string,
    readonly kind: "offline" | "conflict" | "refused",
  ) {
    super(message);
  }
}
const NO_SERVER = "the review server is not answering";
/** The server's conflict message starts with this (see ConflictError). */
const CONFLICT = "Changed in another tab or window";

interface Backend {
  mode: "http" | "mcp";
  load(): Promise<State>;
  decide(ids: string[], verdict: Verdict, amendment?: string, reason?: string, expect?: (Expected | null)[]): Promise<void>;
  /** "sent" when the agent was also told in its chat. */
  finish(st: State, comment: string): Promise<"sent" | "saved">;
  comment(id: string | undefined, text: string, expect?: string): Promise<void>;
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
const outlineEl = $("outline");
const roundEl = $("round");

let state: State;
let byId = new Map<string, St>();
let order: string[] = [];
let cur = 0;
/** Where a Shift+arrow selection started; null when nothing is selected. */
let anchor: number | null = null;
let backend: Backend;
let editing = false;
let queue: { position: number; total: number } | undefined;
/** Set when the review server stops answering: changes made since then are not saved. */
let offline = false;
/** Set when the server answers but refuses a change; cleared by the next save that works. */
let saveError: string | undefined;
/** Statements whose last change the server refused: the page keeps showing them as the person left them. */
const refused = new Set<string>();
/** Bumped on every change made here, so a state loaded meanwhile is not mistaken for another tab's. */
let edits = 0;
/** Tells other tabs on this review that something was saved, so they show it at once. */
let channel: BroadcastChannel | undefined;
const undo: { ids: string[]; prev: Pick<St, "verdict" | "amendment" | "reason">[]; cur: number }[] = [];

// ---------- backends ----------

function httpBackend(api: string): Backend {
  const req = async (path: string, body?: unknown) => {
    let r: Response;
    try {
      r = await fetch(api + path, body === undefined ? undefined : { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify(body) });
    } catch {
      // fetch throws when nothing answers: the server stopped, or the machine is asleep or offline.
      throw new SaveFailure(NO_SERVER, "offline");
    }
    const j = await r.json().catch(() => ({}));
    // A newer mrgn took this review over: its page lives at another address now.
    if (r.status === 410 && typeof j.movedTo === "string") {
      location.replace(j.movedTo);
      throw new SaveFailure("This review moved to a newer mrgn; opening it there", "refused");
    }
    if (!r.ok) throw new SaveFailure(j.error ?? r.statusText, r.status === 409 ? "conflict" : "refused");
    return j;
  };
  const post = (path: string, body: unknown) => req(path, body);
  return {
    mode: "http",
    load: () => req("/state"),
    decide: async (ids, verdict, amendment, reason, expect) => void (await post("/decide", { ids, verdict, amendment, reason, expect })),
    finish: async (_st, comment) => (await post("/finish", { comment }), "saved"),
    comment: async (id, text, expect) => void (await post("/comment", { id, text, expect })),
    dispatch: async (sp) => ((await copy(sp.brief)) ? "copied" : "failed"),
    cursor: async (id) => void (await post("/cursor", { id })),
  };
}

/** Only an MCP Apps host loads the SDK; the browser page is built without it (see build-ui.mjs). */
async function mcpBackend(): Promise<Backend> {
  const { App } = await import("@modelcontextprotocol/ext-apps/app-with-deps");
  const app = new App({ name: "mrgn", version: __MRGN_VERSION__ }, {});
  let sessionId = "";
  let toolPrefix = "mrgn";
  return new Promise((resolveBackend) => {
    const tool = async (name: string, args: Record<string, unknown>, fallback: string) => {
      let r: Awaited<ReturnType<typeof app.callServerTool>>;
      try {
        r = await app.callServerTool({ name: `${toolPrefix}_${name}`, arguments: { session_id: sessionId, ...args } });
      } catch {
        throw new SaveFailure(NO_SERVER, "offline");
      }
      if (r.isError) {
        const t = String((r.content?.[0] as any)?.text ?? fallback);
        throw new SaveFailure(t, t.includes(CONFLICT) ? "conflict" : "refused");
      }
      return r;
    };
    const make = (): Backend => ({
      mode: "mcp",
      load: async () => {
        const r = await tool("ui_state", {}, "Review not found");
        if (!r.structuredContent) throw new SaveFailure("Review not found", "refused");
        return r.structuredContent as unknown as State;
      },
      decide: async (ids, verdict, amendment, reason, expect) => void (await tool("ui_decide", { ids, verdict, amendment, reason, expect }, "Could not save")),
      cursor: async (id) => void (await tool("ui_cursor", { id }, "Could not save the position")),
      comment: async (id, text, expect) => void (await tool("ui_comment", { id, text, expect }, "Could not save the comment")),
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
        await tool("ui_finish", { comment }, "Could not finish");
        const s = summary();
        try {
          const r = await app.sendMessage({
            role: "user",
            content: [
              {
                type: "text",
                text: `I finished reviewing ${st.path}: ${s.approved} approved, ${s.declined} declined, ${s.amended} amended, ${s.pending} pending.${comment.trim() ? ` My overall comment: ${comment.trim()}` : ""} Get the verdicts and my notes with ${toolPrefix}_result and apply them.`,
              },
            ],
          });
          if (!(r as { isError?: boolean })?.isError) return "sent";
        } catch {
          /* host may not allow messages; the agent can still poll */
        }
        return "saved";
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
    refocus();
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
    .replace(/(^|[^*_])(\*)(?=\S)([^*_\n]+?)(?<=\S)\2/g, '$1<span class="mk">$2</span><i>$3</i><span class="mk">$2</span>')
    // An underscore inside a word, as in too_large, is not emphasis.
    .replace(/(^|[^\p{L}\p{N}*_])(_)(?=\S)([^*_\n]+?)(?<=\S)_(?![\p{L}\p{N}_])/gu, '$1<span class="mk">$2</span><i>$3</i><span class="mk">$2</span>')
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

/** In a later round of a plan: kept statements recede, new and rewritten ones are marked. */
function roundCls(id: string): string {
  const r = state.round;
  if (!r || r.n < 2) return "";
  if (r.changed.includes(id)) return " fresh";
  if (r.feedback.some((f) => f.status === "ignored" && f.now === id)) return " again";
  return r.kept.includes(id) && byId.get(id)?.verdict === "approved" ? " kept" : "";
}

/** What a screen reader hears with a statement: its verdict, and in a later round what became of it. */
function describe(id: string): string {
  const v = VERDICT_WORD[byId.get(id)!.verdict];
  const rc = roundCls(id);
  return rc === " fresh" ? `new or rewritten, ${v}` : rc === " again" ? `asked again, the agent kept it, ${v}` : rc === " kept" ? `kept from the last round, ${v}` : v;
}

function stmtHtml(s: St): string {
  if (s.block === "row") return rowHtml(s);
  if (s.block === "code") {
    const why = (s.reason && s.verdict !== "spike" ? `\n<span class="why">(${esc(s.reason)})</span>` : "") + (noteHtml(s) ? "\n" + noteHtml(s).trim() : "");
    if (asDiagram(s)) return diagramHtml(s, why);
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
    rows.push(`<tr class="st ${s.verdict}${roundCls(s.id)}" data-id="${s.id}" tabindex="-1" aria-description="${describe(s.id)}">${rowHtml(s)}</tr>`);
  }
  return `<table class="md"><thead class="ctx"><tr>${th.join("")}</tr></thead><tbody>${rows.join("")}</tbody></table>`;
}

function stSpan(s: St): string {
  return `<span class="st ${s.verdict}${s.block === "code" ? " code" : ""}${asDiagram(s) ? " mmd" : ""}${roundCls(s.id)}" data-id="${s.id}" tabindex="-1" aria-description="${describe(s.id)}">${stmtHtml(s)}</span>`;
}

// ---------- XML-style tags ----------

/** Tags that sit inside a sentence, and tags that never have a closing tag: neither one nests the lines after it. */
const INLINE_TAGS = new Set("a abbr b bdi bdo br cite code data del dfn em i img ins kbd mark q s samp small span strong sub sup time u var wbr".split(" "));
const VOID_TAGS = new Set("area base br col embed hr img input link meta source track wbr".split(" "));
const TAG_RE = /<!--[\s\S]*?-->|<\/?([A-Za-z][\w.:-]*)(?:[^<>"']|"[^"]*"|'[^']*')*>/g;

/** Context text with its tags set small and faint, so the words between them carry the page. */
function tagText(t: string): string {
  let out = "";
  let at = 0;
  for (const m of t.matchAll(TAG_RE)) {
    out += esc(t.slice(at, m.index)) + `<span class="tg">${esc(m[0])}</span>`;
    at = m.index! + m[0].length;
  }
  return out + esc(t.slice(at));
}

/** An HTML block lays out line by line only where it starts a line; inside a list item or quote it flows inline. */
function isBlock(k: number): boolean {
  const prev = state.pieces[k - 1];
  return !prev || (prev.kind === "text" ? /\n[ \t]*$/.test(prev.text) : prev.kind === "table");
}

/**
 * A raw HTML block, such as the XML-style tags of a prompt file. Each source line is one line on the
 * page, indented by how deep its tags nest (or by the source's own indent, where the author indented),
 * with a hanging indent so wrapped text stays under its line. The source itself is untouched.
 */
function htmlBlock(parts: Piece[], block: boolean): string {
  if (!block)
    return parts.map((p) => (p.kind === "text" ? `<span class="ctx">${tagText(p.text)}</span>` : p.kind === "stmt" ? stSpan(byId.get(p.id)!) : "")).join("");
  type Line = { html: string; ctx: string; lead: string; stmtFirst: boolean };
  const lines: Line[] = [{ html: "", ctx: "", lead: "", stmtFirst: false }];
  for (const p of parts) {
    if (p.kind === "text")
      p.text.split("\n").forEach((seg, j) => {
        if (j) lines.push({ html: "", ctx: "", lead: "", stmtFirst: false });
        const l = lines[lines.length - 1];
        if (!l.html && !l.ctx) {
          l.lead = /^[ \t]*/.exec(seg)![0];
          seg = seg.slice(l.lead.length);
        }
        l.ctx += seg;
        if (seg) l.html += `<span class="ctx">${tagText(seg)}</span>`;
      });
    else if (p.kind === "stmt") {
      const l = lines[lines.length - 1];
      if (!l.html) l.stmtFirst = true;
      l.html += stSpan(byId.get(p.id)!);
    }
  }
  const authored = lines.slice(1).some((l) => l.lead);
  let depth = 0;
  const out = lines.map((l) => {
    const d = Math.max(0, depth - (!l.stmtFirst && /^<\//.test(l.ctx) ? 1 : 0));
    for (const m of l.ctx.matchAll(TAG_RE)) {
      const name = m[1]?.toLowerCase();
      if (!name || INLINE_TAGS.has(name) || VOID_TAGS.has(name) || m[0].endsWith("/>")) continue;
      depth = m[0][1] === "/" ? Math.max(0, depth - 1) : depth + 1;
    }
    const pad = authored ? [...l.lead].reduce((w, c) => w + (c === "\t" ? 4 : 1), 0) : 2 * d;
    return `<div class="xl"${pad ? ` style="padding-left:${pad}ch"` : ""}>${l.html || "<br>"}</div>`;
  });
  return `<div class="xml">${out.join("")}</div>`;
}

// ---------- Mermaid diagrams ----------

/** A fenced code block whose info string is mermaid. */
function isMermaid(s: St): boolean {
  return s.block === "code" && /^[ \t]*(`{3,}|~{3,})[ \t]*mermaid\b/i.test(s.raw);
}

/** The diagram source: the code block without its fences. */
function mermaidSource(raw: string): string {
  const lines = raw.replace(/\s+$/, "").split("\n");
  if (/^[ \t]*(`{3,}|~{3,})/.test(lines[0] ?? "")) lines.shift();
  if (lines.length && /^[ \t]*(`{3,}|~{3,})[ \t]*$/.test(lines[lines.length - 1])) lines.pop();
  return lines.join("\n");
}

/** Diagrams the reviewer switched to their source with V. */
const sourceShown = new Set<string>();
/** Mermaid comes from the review server on first use; an MCP host's inline view shows the source. */
let mermaidLib: Promise<MermaidApi> | null = null;
let mermaidFailed = false;
type MermaidApi = { initialize(c: object): void; render(id: string, src: string): Promise<{ svg: string }> };
const drawn = new Map<string, string | Error>();
let diagramSeq = 0;

function diagramsOn(): boolean {
  return backend?.mode === "http" && !mermaidFailed;
}

function asDiagram(s: St): boolean {
  return isMermaid(s) && diagramsOn() && !sourceShown.has(s.id);
}

function loadMermaid(): Promise<MermaidApi> {
  mermaidLib ??= new Promise<MermaidApi>((res, rej) => {
    const tag = document.createElement("script");
    tag.src = "/vendor/mermaid.min.js";
    tag.onload = () => ((window as unknown as { mermaid?: MermaidApi }).mermaid ? res((window as unknown as { mermaid: MermaidApi }).mermaid) : rej(new Error("no mermaid")));
    tag.onerror = () => rej(new Error("could not load mermaid"));
    document.head.append(tag);
  });
  return mermaidLib;
}

/** The page's colours and font, so a diagram reads like the text around it, in light and dark. */
function diagramTheme(): { key: string; config: object } {
  const cs = getComputedStyle(document.documentElement);
  const v = (n: string) => cs.getPropertyValue(n).trim();
  const bg = v("--bg");
  const ink = v("--ink");
  const soft = v("--soft");
  const font = getComputedStyle(document.body).fontFamily;
  // Edge labels sit on the focused block's tint: blend it over the page to a solid colour.
  const c = document.createElement("canvas").getContext("2d")!;
  c.fillStyle = bg;
  c.fillRect(0, 0, 1, 1);
  c.fillStyle = v("--sel");
  c.fillRect(0, 0, 1, 1);
  const [r, g, b] = c.getImageData(0, 0, 1, 1).data;
  const label = `rgb(${r},${g},${b})`;
  const dark = document.documentElement.dataset.theme === "dark" || (document.documentElement.dataset.theme !== "light" && matchMedia("(prefers-color-scheme: dark)").matches);
  return {
    key: colourKey(),
    config: {
      startOnLoad: false,
      securityLevel: "strict",
      theme: "base",
      fontFamily: font,
      flowchart: { curve: "basis", padding: 14, nodeSpacing: 34, rankSpacing: 42 },
      themeVariables: {
        darkMode: dark, background: bg, primaryColor: bg, primaryBorderColor: soft, primaryTextColor: ink, lineColor: soft,
        secondaryColor: bg, tertiaryColor: bg, edgeLabelBackground: label, fontSize: "15px", textColor: ink, nodeTextColor: ink, clusterBkg: bg,
      },
    },
  };
}

let themeKey = "";
/** Changes with the page's colours. */
function colourKey(): string {
  const cs = getComputedStyle(document.documentElement);
  return cs.getPropertyValue("--bg").trim() + cs.getPropertyValue("--ink").trim();
}
/** Render one diagram source; results are kept per theme. */
async function drawDiagram(src: string): Promise<string | Error> {
  const lib = await loadMermaid();
  const t = diagramTheme();
  if (t.key !== themeKey) {
    themeKey = t.key;
    drawn.clear();
    lib.initialize(t.config);
  }
  const hit = drawn.get(src);
  if (hit) return hit;
  let out: string | Error;
  try {
    out = (await lib.render(`mrgn-diagram-${++diagramSeq}`, src)).svg;
  } catch (e) {
    out = e instanceof Error ? e : new Error(String(e));
    document.getElementById(`dmrgn-diagram-${diagramSeq}`)?.remove(); // mermaid leaves its scratch element behind on errors
  }
  drawn.set(src, out);
  return out;
}

/** Fill in every diagram on the page that has not been drawn yet. */
function drawDiagrams(): void {
  if (!diagramsOn()) return;
  for (const box of docEl.querySelectorAll<HTMLElement>(".st.mmd .dia:not(.ok)")) {
    const src = box.dataset.src ?? "";
    box.classList.add("ok");
    drawDiagram(src).then(
      (out) => {
        if (!box.isConnected) return;
        if (out instanceof Error) {
          box.innerHTML = `<span class="derr">This diagram did not draw: ${esc(out.message.split("\n")[0])}</span><span class="c">${esc(src)}</span>`;
          box.classList.add("bad");
        } else box.innerHTML = out;
        gutter();
      },
      () => {
        // No Mermaid (offline, or an older server): show every diagram as its source.
        mermaidFailed = true;
        for (const id of order) if (isMermaid(byId.get(id)!)) rerender(id);
      },
    );
  }
}

/** Redraw diagrams when the theme changes. */
function watchTheme(): void {
  const again = () => {
    if (!diagramsOn()) return;
    for (const id of order) if (isMermaid(byId.get(id)!)) rerender(id);
  };
  new MutationObserver(again).observe(document.documentElement, { attributes: true, attributeFilter: ["data-theme"] });
  matchMedia("(prefers-color-scheme: dark)").addEventListener("change", again);
}

function diagramHtml(s: St, why: string): string {
  const src = mermaidSource(s.verdict === "amended" ? (s.amendment ?? s.raw) : s.raw);
  const hit = themeKey === colourKey() && drawn.get(src);
  const inner = typeof hit === "string" ? hit : "";
  const what = s.verdict === "amended" ? "mermaid, amended" : s.verdict === "declined" ? "mermaid, declined" : "mermaid";
  return `<span class="dia${inner ? " ok" : ""}" data-src="${esc(src)}">${inner}</span><span class="dmeta"><span>${what}</span><span><kbd>V</kbd> source&nbsp;&nbsp;<kbd>E</kbd> amend the source</span></span>${why}`;
}

function render(): void {
  const html: string[] = [];
  const pieces = state.pieces;
  for (let k = 0; k < pieces.length; k++) {
    const p = pieces[k];
    if (p.kind === "table") html.push(tableHtml(p.parts));
    else if (p.kind === "html") html.push(htmlBlock(p.parts, isBlock(k)));
    else if (p.kind === "text") {
      // A table is a block: drop the line breaks that touch it. An HTML block that starts a line is one too, but it has no
      // margins: keep the blank line before it, and drop the line break that only ends its last line.
      let t = p.text;
      if (pieces[k + 1]?.kind === "table") t = t.replace(/\n[ \t]*$/, "");
      if (pieces[k - 1]?.kind === "table" || (pieces[k - 1]?.kind === "html" && isBlock(k - 1))) t = t.replace(/^\n/, "");
      html.push(`<span class="ctx">${contextText(t)}</span>`);
    } else {
      html.push(stSpan(byId.get(p.id)!));
    }
  }
  docEl.innerHTML = html.join("");
  drawDiagrams();
  gutter();
  $("empty").style.display = order.length ? "none" : "block";
  if (!order.length) $("empty").textContent = "No statements to review in this document.";
  focusCur(false);
}

// ---------- the margin ----------

/** One mark per decided statement, in the margin beside its first line, the same marks as the end page. */
const GUTTER: Record<Verdict, string> = { approved: "=", declined: "-", amended: "~", spike: "?", pending: "" };
let gutterFrame = 0;

/** Redraw the margin on the next frame; many changes in one frame draw once. */
function gutter(): void {
  if (gutterFrame) return;
  gutterFrame = requestAnimationFrame(() => {
    gutterFrame = 0;
    paintGutter();
  });
}

function paintGutter(): void {
  const box = docEl.getBoundingClientRect();
  const lines = new Map<number, { top: number; h: number; marks: string[]; caret?: boolean }>();
  const current = order[cur];
  for (const id of order) {
    const s = byId.get(id)!;
    // In a later round of a plan, until decided: + new or rewritten, ! your feedback the agent did not act on.
    const rc = s.verdict === "pending" ? roundCls(id) : "";
    const fresh = rc === " fresh";
    const again = rc === " again";
    const mark = GUTTER[s.verdict] + (s.comment ? "✎" : "") + (fresh ? "+" : "") + (again ? "!" : "");
    if (!mark && id !== current) continue;
    const r = el(id)?.getClientRects()[0];
    if (!r) continue;
    const top = Math.round(r.top - box.top);
    const line = lines.get(top) ?? { top, h: r.height, marks: [] };
    if (mark) line.marks.push(`<span class="${s.verdict}">${esc(GUTTER[s.verdict])}</span>${s.comment ? '<span class="nt">✎</span>' : ""}${fresh ? '<span class="fresh">+</span>' : ""}${again ? '<span class="again">!</span>' : ""}`);
    if (id === current) line.caret = true;
    lines.set(top, line);
  }
  let g = docEl.querySelector<HTMLElement>("#gutter");
  if (!g) {
    g = document.createElement("div");
    g.id = "gutter";
    g.setAttribute("aria-hidden", "true");
    docEl.appendChild(g);
  }
  // The focus caret sits nearest the text, after the marks; CSS shows it only under keyboard focus.
  g.innerHTML = [...lines.values()].map((l) => `<div style="top:${l.top}px;height:${l.h}px">${l.marks.join("")}${l.caret ? '<span class="caret">›</span>' : ""}</div>`).join("");
}

function el(id: string): HTMLElement | null {
  return docEl.querySelector(`.st[data-id="${CSS.escape(id)}"]`);
}

function rerender(id: string): void {
  const s = byId.get(id)!;
  const e = el(id);
  if (!e) return;
  e.setAttribute("aria-description", describe(id));
  e.className = `st ${s.verdict}${s.block === "code" ? " code" : ""}${asDiagram(s) ? " mmd" : ""}${roundCls(id)}${id === order[cur] ? " cur" : ""}${anchor !== null && selection().includes(id) ? " sel" : ""}`;
  gutter();
  if (s.block === "row") return void (e.innerHTML = rowHtml(s));
  e.innerHTML = stmtHtml(s);
  drawDiagrams();
}

/** How a verdict is read out: assistive tech hears it with the statement, and when it changes. */
const VERDICT_WORD: Record<Verdict, string> = { pending: "pending", approved: "approved", declined: "declined", amended: "amended", spike: "spike, needs research" };

/** Say something to screen readers without showing it. Repeated text is still announced. */
function announce(msg: string): void {
  const sr = $("sr");
  sr.textContent = "";
  requestAnimationFrame(() => (sr.textContent = msg));
}

function focusCur(smooth = true): void {
  docEl.querySelectorAll(".st.cur").forEach((e) => {
    e.classList.remove("cur");
    e.removeAttribute("aria-current");
  });
  docEl.querySelectorAll(".st.narr").forEach((e) => e.classList.remove("narr"));
  const id = order[cur];
  const e = id && el(id);
  if (!e) return bar();
  e.classList.add("cur");
  e.setAttribute("aria-current", "true");
  // Keyboard focus follows the current statement, so a screen reader reads it as you move.
  if (!editing && !document.querySelector(".overlay.on, #done.on")) e.focus({ preventScroll: true });
  // The current statement shows its reason and notes inline, which can move the lines after it.
  gutter();
  const n = byId.get(id)!.narrative;
  if (n) for (const s of state.statements) if (s.narrative === n && s.id !== id) el(s.id)?.classList.add("narr");
  e.scrollIntoView({ block: "center", behavior: smooth && !REDUCED.matches ? "smooth" : "auto" });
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

/** Where the current statement sits: its section, without the document title when there is a deeper heading. */
function wherePath(st?: St): string {
  const hp = st?.headingPath ?? [];
  return (hp.length > 1 ? hp.slice(1) : hp).slice(-2).join(" › ");
}

/**
 * The bar has three fixed zones, so nothing jumps as counts appear: where you are on the left,
 * progress in the middle, and on the right the one thing that matters most right now.
 */
function bar(): void {
  const s = summary();
  const done = s.total - s.pending - s.spike;
  const st = byId.get(order[cur]);
  const where = wherePath(st);
  const left = [`<span>${esc(state.file)}</span>`, where ? `<span class="hp">${esc(where)}</span>` : "", st?.narrative ? `<span class="nv">“${esc(st.narrative)}”</span>` : ""];
  const mid = [
    `<span><b>${done}</b> of ${s.total}</span>`,
    s.declined ? `<span>${s.declined} declined</span>` : "",
    s.amended ? `<span class="acc">${s.amended} amended</span>` : "",
    s.spike ? `<span class="spkc">${count(s.spike, "spike")}${state.spikes.some((x) => x.status === "answered") ? ", findings in" : ""}</span>` : "",
    notes() ? `<span>✎ ${notes()}</span>` : "",
    queue ? `<span>doc ${queue.position} of ${queue.total}</span>` : "",
    state.round && state.round.n > 1 ? `<span class="rnd">round ${state.round.n}${state.round.changed.length ? ` · ${state.round.changed.length} new or changed` : ""}</span>` : "",
  ];
  const right = offline
    ? `<span class="warn">Not connected${outbox.length ? ` · ${count(outbox.length, "change")} waiting to save` : ", trying again"}</span>`
    : saveError
      ? `<span class="warn">Not saved: ${esc(saveError)}</span>`
      : state.version !== __MRGN_VERSION__
        ? `<span class="warn">Server runs mrgn ${esc(state.version ?? "older than 0.3.6")}, page ${__MRGN_VERSION__}: restart the review</span>`
        : anchor !== null
          ? `<span class="acc">${selection().length} selected · A D E S X apply to all · Esc clears</span>`
          : state.finished
            ? `<span class="acc">${backend.mode === "mcp" ? "Finished and sent to the agent" : "Finished. You can close this tab"}</span>`
            : s.pending === 0 && s.total
              ? `<span class="acc">${s.spike ? "Only spikes left · ⇧S research · ⇧Enter finish" : "All reviewed · ⇧Enter to finish"}</span>`
              : `<span class="keys"><b>A</b> approve <b>D</b> decline <b>E</b> amend <b>?</b> more</span>`;
  barEl.innerHTML = `<div class="in"><div class="l">${left.filter(Boolean).join("")}</div><div class="m">${mid.filter(Boolean).join("")}</div><div class="r">${right}</div></div>`;
}

function reorient(lead: string): void {
  const s = summary();
  const where = wherePath(byId.get(order[cur]));
  toast([`${lead} ${cur + 1} of ${s.total}`, where, s.declined ? `${s.declined} declined` : "", s.pending ? `${s.pending} pending` : "all reviewed"].filter(Boolean).join(" · "), 4000);
}

/** After an editor or overlay closes, focus goes back to the statement you were on. */
function refocus(): void {
  const e = order[cur] ? el(order[cur]) : null;
  (e ?? scrollEl).focus({ preventScroll: true });
}

function toast(msg: string, ms = 2200): void {
  toastEl.textContent = msg;
  toastEl.classList.add("on");
  clearTimeout((toast as any).t);
  (toast as any).t = setTimeout(() => toastEl.classList.remove("on"), ms);
}

// ---------- actions ----------

let cursorTimer: ReturnType<typeof setTimeout> | undefined;

/** Update the screen at once; saves go out in order behind it. */
function apply(ids: string[], verdict: Verdict, amendment?: string, reason?: string, record = true): void {
  const prev = ids.map((i) => pick(byId.get(i)!));
  if (record) undo.push({ ids, prev, cur });
  for (const i of ids) {
    const s = byId.get(i)!;
    s.verdict = verdict;
    s.amendment = verdict === "amended" ? amendment : undefined;
    s.reason = verdict === "pending" ? undefined : reason || undefined;
    rerender(i);
  }
  state.finished = false;
  if (verdict !== "spike") state.spikes = state.spikes.filter((x) => !ids.includes(x.id));
  bar();
  announce(ids.length > 1 ? `${ids.length} statements ${VERDICT_WORD[verdict]}` : VERDICT_WORD[verdict]);
  // A statement whose last change the server refused has no known server version to check against.
  queueSave({ kind: "decide", ids, verdict, amendment, reason, expect: prev.map((p, i) => (refused.has(ids[i]) ? null : p)) });
  // A new or changed spike gets its key and brief from the server.
  if (verdict === "spike") void idle().then(refresh);
}

// ---------- saving ----------

/**
 * Changes not yet on the server, oldest first. A change leaves only when the server has it, or
 * refuses it. While the server does not answer, changes wait here and go out when it is back.
 */
const outbox: Op[] = [];
let sending = false;
let retryTimer: ReturnType<typeof setTimeout> | undefined;
let retryIn = 1000;
let idleWaiters: (() => void)[] = [];

function queueSave(op: Op): void {
  edits++;
  outbox.push(op);
  void pump();
}

function opIds(op: Op): string[] {
  return op.kind === "decide" ? op.ids : op.id ? [op.id] : [];
}

function failure(e: unknown): SaveFailure {
  return e instanceof SaveFailure ? e : new SaveFailure(String((e as Error)?.message ?? e), "refused");
}

/** Send what is waiting, in order. Stops at the first change nothing answered and tries again later. */
async function pump(): Promise<void> {
  if (sending || !outbox.length) return;
  clearTimeout(retryTimer);
  sending = true;
  let reconnected = false;
  while (outbox.length) {
    const op = outbox[0];
    try {
      await (op.kind === "decide" ? backend.decide(op.ids, op.verdict, op.amendment, op.reason, op.expect) : backend.comment(op.id, op.text, op.expect));
      outbox.shift();
      opIds(op).forEach((id) => refused.delete(id));
      saveError = undefined;
      retryIn = 1000;
      if (offline) reconnected = true;
      offline = false;
      channel?.postMessage("saved");
    } catch (e) {
      const f = failure(e);
      if (f.kind === "offline") {
        if (!offline) toast("Lost the review server. Your changes stay on this page and save when it answers again", 5000);
        offline = true;
        retryTimer = setTimeout(() => void pump(), retryIn);
        retryIn = Math.min(retryIn * 2, 15000);
        break;
      }
      outbox.shift();
      if (f.kind === "conflict") {
        toast("Another tab changed this statement first. This page now shows that version; your change was not saved", 6000);
        await backend.load().then(adopt, () => {});
      } else {
        opIds(op).forEach((id) => refused.add(id));
        saveError = f.message;
        toast(`Not saved: ${f.message}`, 5000);
      }
    }
    bar();
  }
  sending = false;
  if (reconnected && !outbox.length) toast("Reconnected. Every change is saved");
  bar();
  idleWaiters.splice(0).forEach((w) => w());
}

/** Resolves once nothing is being sent: everything is saved, or the server is not answering. */
function idle(): Promise<void> {
  return sending ? new Promise((r) => idleWaiters.push(r)) : Promise.resolve();
}

/**
 * Show what another tab or window saved. Statements with a change of this page's own still
 * unsaved keep the page's version. Returns how many statements changed.
 */
function adopt(fresh: State): number {
  const mine = new Set([...outbox.flatMap(opIds), ...refused]);
  let n = 0;
  for (const f of fresh.statements) {
    const s = byId.get(f.id);
    if (!s || mine.has(f.id)) continue;
    const same = s.verdict === f.verdict && (s.amendment ?? "") === (f.amendment ?? "") && (s.reason ?? "") === (f.reason ?? "") && (s.comment ?? "") === (f.comment ?? "");
    if (same) continue;
    s.verdict = f.verdict;
    s.amendment = f.amendment;
    s.reason = f.reason;
    s.comment = f.comment;
    rerender(s.id);
    n++;
  }
  if (!outbox.some((o) => o.kind === "comment" && !o.id)) state.comment = fresh.comment;
  if (fresh.finished) state.finished = true;
  bar();
  return n;
}

function count(n: number, word: string): string {
  return `${n} ${word}${n === 1 ? "" : "s"}`;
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

/**
 * Inline one-line prompt, placed right after the statement. With a hint, a line under it says what
 * Enter and Esc do. Resolves to the text on Enter, or null on Esc: Esc never commits anything.
 */
function askReason(anchor: HTMLElement, initial = "", placeholder = "reason, optional (Enter to save, Esc to skip)", hint?: string, okLabel = "Save"): Promise<string | null> {
  editing = true;
  return new Promise((res) => {
    const inp = document.createElement("input");
    inp.className = "reason";
    inp.placeholder = placeholder;
    inp.setAttribute("aria-label", placeholder.replace(/\s*\(.*\)$/, ""));
    inp.value = initial;
    const remove = placeAfter(anchor, editorBox(inp, hint ?? "", okLabel));
    inp.focus();
    let closed = false;
    const done = (v: string | null) => {
      if (closed) return;
      closed = true;
      remove();
      editing = false;
      refocus();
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
    // A code block is edited as it is shown: same font and size, lines never wrapped.
    if (code) {
      ta.classList.add("code");
      ta.wrap = "off";
    }
    const hint = code ? `${MOD}Enter save · Enter new line · Esc cancel` : "Enter save · ⇧Enter new line · Esc cancel";
    const box = editorBox(ta, hint);
    // A diagram is amended as source, with the drawing following as you type.
    if (isMermaid(s) && diagramsOn()) {
      const pre = document.createElement("div");
      pre.className = "dpre";
      pre.innerHTML = `<div class="live">preview</div><div class="dia"></div>`;
      const dia = pre.querySelector<HTMLElement>(".dia")!;
      let timer = 0;
      let seq = 0;
      const draw = () => {
        const n = ++seq;
        void drawDiagram(mermaidSource(ta.value)).then((out) => {
          if (n !== seq) return;
          if (out instanceof Error) pre.querySelector(".live")!.textContent = `preview: ${out.message.split("\n")[0]}`;
          else {
            pre.querySelector(".live")!.textContent = "preview";
            dia.innerHTML = out;
          }
        }, () => pre.remove());
      };
      ta.addEventListener("input", () => {
        clearTimeout(timer);
        timer = window.setTimeout(draw, 250);
      });
      draw();
      box.append(pre);
    }
    const remove = placeAfter(e, box);
    const fit = () => {
      ta.style.height = "auto";
      ta.style.height = ta.scrollHeight + "px";
    };
    fit();
    ta.addEventListener("input", fit);
    ta.focus();
    // In a fenced block the caret goes before the closing fence, at the end of the last line of code.
    const fence = code ? /\n[ \t]*(`{3,}|~{3,})[ \t]*$/.exec(ta.value) : null;
    const at = fence ? fence.index : ta.value.length;
    ta.setSelectionRange(at, at);
    const done = (v: string | null) => {
      remove();
      e.style.display = "";
      editing = false;
      refocus();
      res(v);
    };
    ta.addEventListener("keydown", (ev) => {
      ev.stopPropagation();
      // Cmd/Ctrl+Enter saves in every editor. Prose: Enter saves too, Shift+Enter is a new line. Code: Enter is a new line.
      const save = ev.key === "Enter" && (ev.metaKey || ev.ctrlKey || (!code && !ev.shiftKey));
      if (save) {
        ev.preventDefault();
        const v = ta.value.trim();
        done(v && v !== s.raw ? v : null);
      } else if (ev.key === "Escape") done(null);
    });
  });
}

const REDUCED = matchMedia("(prefers-reduced-motion: reduce)");
/** A finger is the main pointer: lists select on tap and act through their buttons. */
const COARSE = matchMedia("(pointer: coarse)");
const MAC = /Mac|iPhone|iPad/.test(navigator.platform || navigator.userAgent);
const MOD = MAC ? "⌘" : "Ctrl+";

/**
 * A field with a line under it that says which keys save and cancel. On a touch screen, where there
 * is no Esc and no ⌘Enter, the line carries Cancel and Save buttons instead. They press the same
 * keys on the field, so every editor keeps one way of saving and cancelling.
 */
let hintSeq = 0;
function editorBox(ta: HTMLElement, hint: string, okLabel = "Save"): HTMLElement {
  const box = document.createElement("div");
  box.className = "editbox";
  const h = document.createElement("div");
  h.className = "edithint";
  const keys = document.createElement("span");
  keys.className = "keyhint";
  keys.textContent = hint;
  // The field's description is the line that says what Enter and Esc do.
  if (hint) {
    keys.id = `hint-${++hintSeq}`;
    ta.setAttribute("aria-describedby", keys.id);
  }
  const btn = (label: string, init: KeyboardEventInit, cls: string) => {
    const b = document.createElement("button");
    b.type = "button";
    b.className = cls;
    b.textContent = label;
    // pointerdown, not click: keep the field focused, so its blur does not decide first.
    b.addEventListener("pointerdown", (ev) => {
      ev.preventDefault();
      ta.dispatchEvent(new KeyboardEvent("keydown", { ...init, bubbles: true, cancelable: true }));
    });
    return b;
  };
  const acts = document.createElement("span");
  acts.className = "acts";
  acts.append(btn("Cancel", { key: "Escape" }, "cancel"), btn(okLabel, { key: "Enter", ctrlKey: true, metaKey: true }, "ok"));
  h.append(keys, acts);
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
      refocus();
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

/** Mark the statements a whole-narrative action is about to change, so the person sees them before Enter. */
function showScope(ids: string[]): void {
  docEl.querySelectorAll(".st.scope").forEach((e) => e.classList.remove("scope"));
  for (const id of ids) el(id)?.classList.add("scope");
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
  if (ev.code === "BracketLeft" && !ev.shiftKey) return "[";
  if (ev.code === "BracketRight" && !ev.shiftKey) return "]";
  return ev.key;
}

async function onKey(ev: KeyboardEvent): Promise<void> {
  if (editing || ev.metaKey || ev.ctrlKey || ev.altKey) return;
  if (doneEl.classList.contains("on")) return doneKey(ev);
  if (helpEl.classList.contains("on")) {
    if (ev.key === "Tab" || ev.key === "Shift") return; // moving focus inside the dialog
    // Esc or ? only close the help; any other key closes it and still does its job.
    helpEl.classList.remove("on");
    if (ev.key === "Escape" || keyOf(ev) === "?") return void ev.preventDefault();
  }
  if (narrEl.classList.contains("on")) return narrKey(ev);
  if (outlineEl.classList.contains("on")) return outlineKey(ev);
  if (roundEl.classList.contains("on")) return roundKey(ev);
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
    case "o":
      ev.preventDefault();
      return openOutline();
    case "[":
    case "]":
      ev.preventDefault();
      return jumpSection(k === "]" ? 1 : -1);
    case "w":
      ev.preventDefault();
      return openRound();
    case "a":
      if (many) {
        apply(sel, "approved");
        toast(`Approved ${sel.length} · U undoes`);
        afterSelection(sel);
        return nextPending();
      }
      apply([s.id], "approved", undefined, s.verdict === "approved" ? s.reason : undefined);
      return nextPending();
    case "A":
    case "D": {
      // The whole narrative: show which statements first, then Enter acts on all of them and Esc changes nothing.
      ev.preventDefault();
      const approve = k === "A";
      const one = approve ? "A approves" : "D declines";
      if (!s.narrative)
        return toast(state.statements.some((x) => x.narrative) ? `This statement is in no narrative. ${one} just this one; G lists the narratives` : `This review has no narratives. ${one} just this statement`, 5000);
      const ids = narrativeIds(s);
      showScope(ids);
      const verb = approve ? "approve" : "decline";
      const reason = await askReason(el(s.id)!, "", "reason, optional", `${approve ? "Approve" : "Decline"} ${count(ids.length, "statement")} in “${s.narrative}” · Enter ${verb}s ${ids.length > 1 ? "all" : "it"} · Esc cancels`, `${approve ? "Approve" : "Decline"} ${ids.length}`);
      showScope([]);
      if (reason === null) return focusCur();
      apply(ids, approve ? "approved" : "declined", undefined, reason || undefined);
      toast(`${approve ? "Approved" : "Declined"} ${ids.length} in “${s.narrative}” · U undoes`, 4000);
      return nextPending();
    }
    case "d": {
      ev.preventDefault();
      const reason = await askReason(lastEl, !many && s.verdict === "declined" ? s.reason ?? "" : "", "reason, optional", many ? `Decline ${sel.length} selected · Enter declines all · Esc cancels` : "Enter declines · Esc cancels", "Decline");
      if (reason === null) return focusCur();
      apply(sel, "declined", undefined, reason || undefined);
      if (many) toast(`Declined ${sel.length} · U undoes`);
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
        const was = s.comment ?? "";
        s.comment = text || undefined;
        rerender(s.id);
        bar();
        queueSave({ kind: "comment", id: s.id, text, expect: was });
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
    case "v": {
      if (!isMermaid(s)) return toast("V switches a Mermaid diagram between the drawing and its source");
      if (!diagramsOn()) return toast(backend.mode === "mcp" ? "Diagrams are drawn in the browser review; here you see the source" : "Mermaid did not load; diagrams show their source");
      ev.preventDefault();
      if (!sourceShown.delete(s.id)) sourceShown.add(s.id);
      rerender(s.id);
      return focusCur(false);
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
  // A verdict made a moment ago is usually still on its way: wait for it rather than refuse.
  if (outbox.length && !offline) await idle();
  if (outbox.length) {
    void pump();
    return toast(waitingToSave(), 6000);
  }
  // The finish screen is the check: it shows the tally, what is still pending, and every decline, amendment and note.
  await overallComment(true);
}

function clip(t: string, n = 90): string {
  const one = t.replace(/\s+/g, " ").trim();
  return one.length > n ? one.slice(0, n - 1) + "…" : one;
}

/** What the agent will get: the tally, then each statement that asks for a change or carries a note. */
function tallyHtml(): string {
  const s = summary();
  const parts = [
    `${s.approved} approved`,
    s.declined ? `<span class="v-declined">${s.declined} declined</span>` : "",
    s.amended ? `<span class="v-amended">${s.amended} amended</span>` : "",
    s.spike ? `<span class="v-spike">${count(s.spike, "spike")}</span>` : "",
    s.pending ? `<span class="warn">${s.pending} still pending</span>` : "",
  ].filter(Boolean);
  return `${count(s.total, "statement")} · ${parts.join(" · ")}`;
}

function finishSummaryHtml(): string {
  const label: Partial<Record<Verdict, string>> = { declined: "declined", amended: "amended", spike: "spike" };
  const rows = order
    .map((id) => byId.get(id)!)
    .filter((x) => label[x.verdict] || x.comment)
    .map((x) => {
      const v = label[x.verdict] ?? "note";
      const change = x.verdict === "amended" ? ` <span class="v-amended">→ ${esc(clip(x.amendment ?? ""))}</span>` : "";
      const why = x.reason ? ` <span class="muted">· ${esc(clip(x.reason, 120))}</span>` : "";
      const note = x.comment ? ` <span class="v-note">✎ ${esc(clip(x.comment, 120))}</span>` : "";
      return `<div class="fin"><span class="v-${label[x.verdict] ? x.verdict : "note"}">${v}</span><span>${esc(clip(x.raw))}${change}${why}${note}</span></div>`;
    });
  return `<p class="tally">${tallyHtml()}</p>${rows.length ? `<div class="fins">${rows.join("")}</div>` : ""}`;
}

function waitingToSave(): string {
  const n = count(outbox.length, "change");
  return offline ? `Can't finish yet: ${n} waiting for the review server. They save as soon as it answers` : `Can't finish yet: ${n} still saving. Try again in a moment`;
}

/**
 * The overall comment: what the agent should do next. On finish it is the finish screen: the tally
 * and every change above it. Enter is a new line; Cmd/Ctrl+Enter saves or finishes; Esc goes back.
 */
function overallComment(finishing: boolean): Promise<void> {
  editing = true;
  const box = $("overall");
  const ta = $<HTMLTextAreaElement>("overallText");
  // A plan goes back to the agent that wrote it: the action says what it does.
  const plan = finishing && state.round ? planAction() : undefined;
  $("overallTitle").textContent = plan?.title ?? (finishing ? "Finish the review" : "Overall comment");
  $("overallSummary").innerHTML = finishing ? finishSummaryHtml() : "";
  toastEl.classList.remove("on");
  $("overallLead").textContent = finishing ? "Overall comment, optional: what should happen next with this document? The agent reads it first." : "What should happen next with this document? Optional; the agent reads it first.";
  $("overallHint").textContent = plan
    ? `${MOD}Enter ${plan.verb} · Enter new line · Esc back to the review`
    : finishing
      ? `${MOD}Enter finishes the review · Enter new line · Esc back to the review`
      : `${MOD}Enter saves · Enter new line · Esc cancels`;
  if (plan?.lead) $("overallLead").textContent = plan.lead;
  // Touch: the same two keys as buttons.
  const press = (init: KeyboardEventInit) => (ev: Event) => {
    ev.preventDefault();
    ta.dispatchEvent(new KeyboardEvent("keydown", { ...init, bubbles: true, cancelable: true }));
  };
  $("overallOk").textContent = plan?.title ?? (finishing ? "Finish the review" : "Save");
  $("overallBack").textContent = finishing ? "Back to the review" : "Cancel";
  $("overallOk").onpointerdown = press({ key: "Enter", ctrlKey: true, metaKey: true });
  $("overallBack").onpointerdown = press({ key: "Escape" });
  ta.value = state.comment ?? "";
  box.classList.add("on");
  ta.focus();
  return new Promise((res) => {
    const close = () => {
      box.classList.remove("on");
      ta.onkeydown = null;
      editing = false;
      refocus();
      res();
    };
    ta.onkeydown = (ev) => {
      ev.stopPropagation();
      if (ev.key === "Escape") return close();
      if (ev.key !== "Enter" || !(ev.metaKey || ev.ctrlKey)) return;
      ev.preventDefault();
      const text = ta.value.trim();
      state.comment = text || undefined;
      close();
      if (finishing) void doFinish(text);
      else queueSave({ kind: "comment", text });
    };
  });
}

async function doFinish(comment: string): Promise<void> {
  await idle();
  if (outbox.length) return toast(waitingToSave(), 6000);
  try {
    const how = await backend.finish(state, comment);
    state.finished = true;
    bar();
    channel?.postMessage("saved");
    await showDone(how);
  } catch (e) {
    const f = failure(e);
    if (f.kind === "offline") {
      offline = true;
      bar();
      return toast("Could not finish: the review server is not answering. Everything is kept on this page; press ⇧Enter again once it answers", 6000);
    }
    toast(`Could not finish: ${f.message}`, 6000);
  }
}

// ---------- the end of a review ----------

/** The finish of a plan review is a choice: let the agent build, or send the plan back. */
function planAction(): { title: string; verb: string; lead?: string } {
  const s = summary();
  if (s.pending) return { title: "Finish the review", verb: "finishes the review", lead: `${count(s.pending, "statement")} still pending: nothing goes to the agent until every statement has a verdict. Your verdicts are kept for the next round.` };
  if (!s.declined && !s.amended && !s.spike) return { title: "Approve the plan", verb: "approves the plan", lead: "The agent goes ahead with the plan. An approval carries no message, so a comment here stays in mrgn." };
  return { title: "Send it back", verb: "sends it back" };
}

/** One mark per statement in document order, in CriticMarkup's spirit: = kept, - declined, ~ amended. */
const MARK: Record<Verdict, string> = { approved: "=", declined: "-", amended: "~", spike: "?", pending: "." };

/**
 * The review is done: the document gives way to a receipt. What was decided, where it was
 * written, who has it now, and what comes next. Nothing moves on until the person says so.
 */
async function showDone(how: "sent" | "saved"): Promise<void> {
  // The folder recedes; the file name is what the eye looks for.
  const name = (p: string) => {
    const i = Math.max(p.lastIndexOf("/"), p.lastIndexOf("\\")) + 1;
    return `<span class="muted">${esc(p.slice(0, i))}</span>${esc(p.slice(i))}`;
  };
  const ledger = state.ledgerPath ?? state.path.replace(/(\.md|\.markdown)?$/i, ".mrgn.json");
  const s0 = summary();
  const planOutcome = !state.round ? undefined : s0.pending ? "unsent" : !s0.declined && !s0.amended && !s0.spike ? "approved" : "sent";
  $("doneTitle").textContent = state.round ? `Plan, round ${state.round.n}: ${planOutcome === "approved" ? "approved" : planOutcome === "sent" ? "sent back" : "not sent"}` : `${state.file} is reviewed`;
  $("doneTally").innerHTML = tallyHtml();
  $("doneStrip").innerHTML = order.map((id) => byId.get(id)!.verdict).map((v) => `<span class="${v}">${MARK[v]}</span>`).join("");
  const who = planOutcome === "approved"
    ? "The agent goes ahead with the plan."
    : planOutcome === "sent"
      ? `The agent has your verdicts and revises the plan; the new version opens here as round ${state.round!.n + 1}.`
      : planOutcome === "unsent"
        ? `Nothing was sent: ${count(s0.pending, "statement")} had no verdict. The agent asks you in the terminal; your verdicts are kept for the next round.`
        : backend.mode === "mcp"
      ? how === "sent"
        ? "Sent to the agent in this chat."
        : "The agent reads it with mrgn_result."
      : queue
        ? "The queue run prints every result when it ends."
        : "The mrgn command that opened this review has printed the result.";
  $("doneWhere").innerHTML = state.round
    ? `<p class="muted">${who}</p>`
    : `<div class="where"><div class="p">${name(state.path)}</div><div class="muted">your verdicts, written into the file as CriticMarkup</div></div>` +
    `<div class="where"><div class="p">${name(ledger)}</div><div class="muted">the ledger: every verdict, reason and note</div></div>` +
    `<p class="muted">${who}</p>`;
  $("doneComment").innerHTML = !state.comment
    ? ""
    : planOutcome && planOutcome !== "sent"
      ? `Your note stays in mrgn: “${esc(clip(state.comment, 240))}”`
      : `Your note to the agent: “${esc(clip(state.comment, 240))}”`;
  let next = "You can close this tab.";
  if (backend.mode === "mcp") next = "<kbd>Esc</kbd> back to the review, if you want to change a verdict";
  else if (queue) {
    const peek = await fetch(`/queue/next?done=${encodeURIComponent(state.path)}`)
      .then((r) => r.json())
      .catch(() => ({}));
    next = peek.file
      ? `Next in the queue: <b>${esc(peek.file)}</b>${peek.waiting > 1 ? ` <span class="muted">and ${peek.waiting - 1} more</span>` : ""}<br><kbd>Enter</kbd> opens it`
      : "That was the last document in the queue. You can close this tab.";
  }
  $("doneNext").innerHTML = next;
  doneEl.classList.add("on");
  document.body.classList.add("done");
  document.title = `${state.file} · reviewed · mrgn`;
  requestAnimationFrame(() => requestAnimationFrame(() => doneEl.classList.add("in")));
}

const doneEl = $("done");

function doneKey(ev: KeyboardEvent): void {
  if (ev.key === "Enter" && queue) {
    ev.preventDefault();
    return location.assign("/queue");
  }
  if (ev.key === "Escape" && backend.mode === "mcp") {
    doneEl.classList.remove("on", "in");
    document.body.classList.remove("done");
    document.title = `${state.file} · mrgn`;
    focusCur(false);
  }
}

// ---------- spikes view ----------

const spikesEl = $("spikes");
let spikeSel = 0;

async function openSpikes(): Promise<void> {
  // Load fresh: an agent may have added findings, or another tab or process changed spikes.
  // Wait for saves still on their way, so a spike marked a moment ago is on the server too.
  await idle();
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
  $("spikePBtn").textContent = backend.mode === "mcp" ? "Send to agent" : "Copy brief";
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
  refocus();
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
    queueSave({ kind: "decide", ids: [sp.id], verdict: "pending" });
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
  const before = edits;
  try {
    const fresh = await backend.load();
    // The server answers again: send what waited. Without anything waiting, the page is simply back.
    if (outbox.length) void pump();
    else if (offline) offline = false;
    // Verdicts that differ with nothing of this page's in flight were saved by another tab or window.
    if (!outbox.length && !sending && edits === before) {
      const n = adopt(fresh);
      if (n) toast(`Another tab changed ${count(n, "statement")}. This page now shows them`);
    }
    state.spikes = reconcileSpikes(fresh.spikes ?? []);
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
  list.querySelectorAll<HTMLElement>(".row").forEach((r) =>
    r.addEventListener("click", () => {
      if (!COARSE.matches) return jumpNarr(Number(r.dataset.i));
      narrSel = Number(r.dataset.i);
      paintNarr();
    }),
  );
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

// ---------- outline ----------

/** One heading of the document, with the statements directly under it and everything nested below it. */
interface Sec {
  key: string;
  title: string;
  depth: number;
  direct: St[];
  all: St[];
}

const MARKS = 24; // a section longer than this shows its first marks, then a count

/** The headings in document order, built from the statements' heading paths. */
function sections(): Sec[] {
  const out: Sec[] = [];
  const byKey = new Map<string, Sec>();
  for (const id of order) {
    const st = byId.get(id)!;
    const hp = st.headingPath;
    for (let d = 0; d <= hp.length; d++) {
      if (d === 0 && hp.length) continue; // statements before the first heading get a row of their own
      const key = hp.slice(0, d).join("\u0000");
      let sec = byKey.get(key);
      if (!sec) {
        sec = { key, title: d ? hp[d - 1] : "Before the first heading", depth: Math.max(0, d - 1), direct: [], all: [] };
        byKey.set(key, sec);
        out.push(sec);
      }
      sec.all.push(st);
      if (d === hp.length) sec.direct.push(st);
    }
  }
  return out;
}

function secOf(st: St | undefined, secs: Sec[]): number {
  if (!st) return -1;
  const key = st.headingPath.join("\u0000");
  return secs.findIndex((x) => x.key === key);
}

let outlineSel = 0;
let outlineSecs: Sec[] = [];

function openOutline(): void {
  outlineSecs = sections();
  if (!outlineSecs.length) return toast("This document has no headings");
  if (outlineSecs.length === 1 && !outlineSecs[0].title) return toast("This document has no headings");
  const here = secOf(byId.get(order[cur]), outlineSecs);
  const list = $("outlineList");
  list.innerHTML = outlineSecs
    .map((x, i) => {
      const marks = x.direct.slice(0, MARKS).map((st) => `<span class="${st.verdict}">${MARK[st.verdict]}</span>`).join("");
      const more = x.direct.length > MARKS ? `<span class="more">+${x.direct.length - MARKS}</span>` : "";
      const left = x.all.filter((st) => st.verdict === "pending").length;
      const done = x.all.length > 0 && left === 0;
      const label = `${x.title}, ${done ? "all decided" : `${left} pending`}${i === here ? ", you are here" : ""}`;
      return `<div class="row d${Math.min(x.depth, 4)}${i === here ? " here" : ""}${done ? " done" : ""}" data-i="${i}" role="option" aria-label="${esc(label)}"><span class="t">${esc(x.title)}${i === here ? `<span class="you">you are here</span>` : ""}</span><span class="s" aria-hidden="true">${marks}${more}</span></div>`;
    })
    .join("");
  outlineSel = Math.max(0, here);
  paintOutline();
  outlineEl.classList.add("on");
  list.querySelectorAll<HTMLElement>(".row").forEach((r) =>
    r.addEventListener("click", () => {
      if (!COARSE.matches) return jumpOutline(Number(r.dataset.i));
      outlineSel = Number(r.dataset.i);
      paintOutline();
    }),
  );
}

function paintOutline(): void {
  $("outlineList").querySelectorAll<HTMLElement>(".row").forEach((r, i) => {
    r.classList.toggle("sel", i === outlineSel);
    r.setAttribute("aria-selected", String(i === outlineSel));
    if (i === outlineSel) r.scrollIntoView({ block: "nearest" });
  });
}

/** Into a section: its first pending statement, or its first statement when all are decided. */
function jumpOutline(i: number): void {
  outlineEl.classList.remove("on");
  const sec = outlineSecs[i];
  if (!sec) return focusCur();
  clearSelection();
  const target = sec.all.find((st) => st.verdict === "pending") ?? sec.all[0];
  cur = order.indexOf(target.id);
  focusCur();
}

function outlineKey(ev: KeyboardEvent): void {
  ev.preventDefault();
  const k = keyOf(ev);
  if (ev.key === "Escape" || k === "o") outlineEl.classList.remove("on");
  else if (ev.key === "ArrowDown" || k === "j") outlineSel = Math.min(outlineSecs.length - 1, outlineSel + 1);
  else if (ev.key === "ArrowUp" || k === "k") outlineSel = Math.max(0, outlineSel - 1);
  else if (ev.key === "Enter") return jumpOutline(outlineSel);
  paintOutline();
}

/** [ and ]: to the first statement of the previous or next heading that has statements of its own. */
function jumpSection(d: number): void {
  const secs = sections().filter((x) => x.direct.length);
  const st = byId.get(order[cur]);
  let i = secOf(st, secs);
  // [ inside a section goes to its own start first, as in an editor.
  if (d < 0 && i >= 0 && secs[i].direct[0] !== st) i++;
  const next = secs[i + d];
  if (!next) return toast(d > 0 ? "This is the last section" : "This is the first section");
  clearSelection();
  cur = order.indexOf(next.direct[0].id);
  focusCur();
}

// ---------- plan rounds ----------

let roundSel = 0;
/** The list's rows in display order, as indexes into the round's feedback. */
let roundOrder: number[] = [];

const ROUND_STATUS: Record<RoundItem["status"], [string, string]> = {
  honoured: ["✓", "done"],
  ignored: ["!", "still in the plan"],
  changed: ["+", "rewritten, check the new text"],
};

/** W: last round's feedback and what the agent did with each piece. */
function openRound(): void {
  const r = state.round;
  if (!r || r.n < 2) return toast(r ? "This is the first round of the plan; W shows what changed from round 2 on" : "W is for plans reviewed in rounds, through the plan hook");
  const list = $("roundList");
  $("roundTitle").textContent = `Round ${r.n}: what became of your feedback from round ${r.n - 1}`;
  const verb = { declined: "declined", amended: "amended", spike: "spike" } as const;
  const rows = r.feedback.map((f, i) => {
    const [mark, word] = ROUND_STATUS[f.status];
    const change = f.verdict === "amended" ? ` <span class="v-amended">→ ${esc(clip(f.amendment ?? ""))}</span>` : "";
    const why = f.reason ? ` <span class="muted">· ${esc(clip(f.reason, 100))}</span>` : "";
    return `<div class="row ${f.status}${f.now ? "" : " gone"}" data-i="${i}" id="round-opt-${i}" role="option" aria-label="${esc(`${verb[f.verdict]}: ${clip(f.text)}: ${word}`)}"><span class="m" aria-hidden="true">${mark}</span><span class="t"><span class="v-${f.verdict}">${verb[f.verdict]}</span> ${esc(clip(f.text))}${change}${why}<span class="st-${f.status}">${word}</span></span></div>`;
  });
  const lead = `${count(r.changed.length, "statement")} new or rewritten, ${r.kept.length} kept from round ${r.n - 1} and still approved.`;
  // What still needs you comes first: feedback the agent kept, then rewrites, then what is done.
  const rank = { ignored: 0, changed: 1, honoured: 2 } as const;
  roundOrder = r.feedback.map((_, i) => i).sort((a, b) => rank[r.feedback[a].status] - rank[r.feedback[b].status] || a - b);
  $("roundLead").innerHTML = `<p class="muted">${lead}</p>${rows.length ? "" : `<p class="muted">You approved everything you decided in round ${r.n - 1}.</p>`}`;
  list.innerHTML = roundOrder.map((i) => rows[i]).join("");
  $("roundNote").innerHTML = r.lastComment ? `<p class="muted">Your comment in round ${r.n - 1}: “${esc(clip(r.lastComment, 240))}”</p>` : "";
  // Start on the first row that leads somewhere.
  roundSel = Math.max(0, roundOrder.findIndex((i) => r.feedback[i].now));
  paintRound();
  roundEl.classList.add("on");
  list.querySelectorAll<HTMLElement>(".row").forEach((x) =>
    x.addEventListener("click", () => {
      if (!COARSE.matches) return jumpRound(Number(x.dataset.i));
      roundSel = roundOrder.indexOf(Number(x.dataset.i));
      paintRound();
    }),
  );
}

function paintRound(): void {
  $("roundList").querySelectorAll<HTMLElement>(".row").forEach((x, i) => {
    x.classList.toggle("sel", i === roundSel);
    x.setAttribute("aria-selected", String(i === roundSel));
    if (i === roundSel) {
      x.scrollIntoView({ block: "nearest" });
      $("roundList").setAttribute("aria-activedescendant", x.id);
    }
  });
}

/** To the statement that carries the feedback now; feedback that is simply done has none. */
function jumpRound(i: number): void {
  const f = state.round?.feedback[i];
  if (f && !f.now) return toast("Gone from the plan: nothing to look at");
  roundEl.classList.remove("on");
  if (!f?.now || !order.includes(f.now)) return focusCur();
  clearSelection();
  cur = order.indexOf(f.now);
  focusCur();
}

function roundKey(ev: KeyboardEvent): void {
  ev.preventDefault();
  const k = keyOf(ev);
  const n = state.round?.feedback.length ?? 0;
  if (ev.key === "Escape" || k === "w") roundEl.classList.remove("on");
  else if (ev.key === "ArrowDown" || k === "j") roundSel = Math.min(Math.max(0, n - 1), roundSel + 1);
  else if (ev.key === "ArrowUp" || k === "k") roundSel = Math.max(0, roundSel - 1);
  else if (ev.key === "Enter") return jumpRound(roundOrder[roundSel]);
  paintRound();
}

// ---------- dialogs ----------

/**
 * The overlays are modal dialogs: opening one moves focus into it, Tab stays inside, and closing
 * it puts focus back on the statement. Watching the class keeps every open and close path covered.
 */
function wireDialogs(): void {
  const focusables = (d: HTMLElement) => [...d.querySelectorAll<HTMLElement>("textarea, input, button, [tabindex]:not([tabindex='-1'])")].filter((x) => x.offsetParent !== null);
  for (const d of document.querySelectorAll<HTMLElement>(".overlay")) {
    new MutationObserver(() => {
      const open = d.classList.contains("on");
      if (open === (d.dataset.open === "1")) return;
      d.dataset.open = open ? "1" : "";
      if (open) {
        toastEl.classList.remove("on"); // a dialog takes the stage; a notice would sit on its title
        const box = d.querySelector<HTMLElement>(".box")!;
        if (!d.contains(document.activeElement)) (focusables(d)[0] ?? box).focus({ preventScroll: true });
      } else if (!editing) refocus();
    }).observe(d, { attributes: true, attributeFilter: ["class"] });
  }
  document.addEventListener(
    "keydown",
    (ev) => {
      if (ev.key !== "Tab") return;
      const d = document.querySelector<HTMLElement>(".overlay.on");
      if (!d) return;
      const f = focusables(d);
      ev.preventDefault();
      if (!f.length) return d.querySelector<HTMLElement>(".box")!.focus();
      const i = f.indexOf(document.activeElement as HTMLElement);
      f[(i + (ev.shiftKey ? -1 : 1) + f.length) % f.length].focus();
    },
    true,
  );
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
  const flat = (ps: Piece[]): string[] => ps.flatMap((p) => (p.kind === "stmt" ? [p.id] : p.kind === "table" || p.kind === "html" ? flat(p.parts) : []));
  order = flat(state.pieces);
  document.title = `${state.file} · mrgn`;
  state.spikes ??= [];
  const firstPending = order.findIndex((id) => byId.get(id)!.verdict === "pending" || (byId.get(id)!.verdict === "spike" && !!byId.get(id)!.findings));
  const resume = state.cursor ? order.indexOf(state.cursor) : -1;
  cur = resume >= 0 ? resume : firstPending >= 0 ? firstPending : 0;
  render();
  watchTheme();
  wireDialogs();
  refocus();
  new ResizeObserver(gutter).observe(docEl);
  void document.fonts?.ready.then(gutter);
  if (resume >= 0) reorient("Back at");
  if (state.round && state.round.n > 1) {
    $("helpRound").hidden = false;
    // A new round opens on what became of the last one: the reason to look again.
    if (resume < 0 && state.round.feedback.length) openRound();
  }
  document.addEventListener("keydown", (e) => void onKey(e));
  // Another tab on this review says it saved something: show it now rather than at the next check.
  try {
    channel = new BroadcastChannel(`mrgn:${state.sessionId}`);
    channel.onmessage = () => void (!editing && refresh());
  } catch {
    /* no BroadcastChannel (some embedded hosts): the regular check below still catches up */
  }
  // Check every few seconds for findings from agents and for changes made in another tab. In an
  // MCP host each check is a tool call, so there it runs only while something is expected.
  setInterval(() => {
    if (state.finished || editing || document.hidden) return;
    if (backend.mode === "http" || offline || state.spikes.some((x) => x.status !== "answered")) void refresh();
  }, 4000);
  // Coming back after a while: say where you are before you have to look for it.
  let hiddenAt = 0;
  document.addEventListener("visibilitychange", () => {
    if (document.hidden) return void (hiddenAt = Date.now());
    if (hiddenAt && Date.now() - hiddenAt > 5 * 60_000 && !state.finished) reorient("Still at");
    if (!editing && !state.finished) void refresh();
  });
  window.addEventListener("online", () => void pump());
  // Closing the tab with changes still waiting would lose them: ask first.
  window.addEventListener("beforeunload", (e) => {
    if (!outbox.length) return;
    e.preventDefault();
    e.returnValue = "";
  });
  // Touch: the buttons in the spikes and narratives dialogs press the same keys a keyboard would.
  document.addEventListener("click", (e) => {
    const b = (e.target as HTMLElement).closest<HTMLButtonElement>(".overlay .acts button[data-key], .overlay .acts button[data-narr]");
    if (!b) return;
    if (b.dataset.narr) {
      // Whole narrative: go to it, then ⇧A or ⇧D shows the scope and asks, as on a keyboard.
      const k = b.dataset.narr;
      jumpNarr(narrSel);
      return void onKey(new KeyboardEvent("keydown", { key: k, code: "Key" + k, shiftKey: true, cancelable: true }));
    }
    const key = b.dataset.key!;
    void onKey(new KeyboardEvent("keydown", { key, code: key.length === 1 ? "Key" + key.toUpperCase() : "", cancelable: true }));
  });
  barEl.addEventListener("click", (e) => {
    const t = e.target as HTMLElement;
    if (t.closest(".spkc")) void openSpikes();
    else if (t.closest(".nv")) openNarratives();
    else if (t.closest(".hp")) openOutline();
    else if (t.closest(".rnd")) openRound();
  });
  // The thumb bar on touch screens presses the same keys a keyboard would.
  $("touch").addEventListener("click", (e) => {
    const b = (e.target as HTMLElement).closest<HTMLButtonElement>("button[data-key]");
    if (!b) return;
    const [key, shift] = [b.dataset.key!, b.dataset.shift === "1"];
    const code = key.length === 1 ? "Key" + key.toUpperCase() : "";
    void onKey(new KeyboardEvent("keydown", { key: shift && key.length === 1 ? key.toUpperCase() : key, code, shiftKey: shift, cancelable: true }));
  });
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
  $("empty").textContent =
    failure(e).kind === "offline"
      ? "Could not load the review: the review server is not answering. If mrgn has stopped, run it again on this file."
      : `Could not load the review: ${e?.message ?? e}`;
});
