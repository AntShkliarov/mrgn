import { cellRanges, type Segmented, type Piece, type Statement } from "./segment.js";
import type { Decision } from "./ledger.js";

/** Reason text cannot contain the closing token of a CriticMarkup comment. */
function safe(s: string): string {
  return s.replace(/<<\}/g, "<< }").replace(/~~\}/g, "~~ }").replace(/--\}/g, "-- }");
}

function comment(reason?: string): string {
  return reason && reason.trim() ? `{>>${safe(reason.trim())}<<}` : "";
}

/**
 * Write verdicts into the source as CriticMarkup.
 * Declined: {--text--}{>>reason<<}. Amended: {~~old~>new~~}{>>reason<<}.
 * Approved and pending statements stay as they are; the ledger records them.
 */
export function renderCritic(
  seg: Segmented,
  decisions: Record<string, Decision | undefined>,
  comments: Record<string, string | undefined> = {},
  docComment?: string,
): string {
  const byId = new Map(seg.statements.map((s) => [s.id, s]));
  const walk = (pieces: Piece[]): string =>
    pieces
      .map((p) => (p.kind === "text" ? p.text : p.kind === "table" || p.kind === "html" ? walk(p.parts) : withNote(byId.get(p.id)!, decisions[p.id], comments[p.id])))
      .join("");
  const head = docComment?.trim() ? `${DOC_PREFIX}${safe(docComment.trim())}<<}\n\n` : "";
  return head + walk(seg.pieces);
}

const DOC_PREFIX = "{>>mrgn review: ";
const DOC_COMMENT = /^\{>>mrgn review: [\s\S]*?<<\}\n\n/;

/** A note on prose highlights the sentence: {==text==}{>>note<<}. Notes on code and rows live in the ledger only. */
function withNote(st: Statement, d: Decision | undefined, note?: string): string {
  const out = renderOne(st, d);
  if (st.block === "code" || st.block === "row") return out;
  const parts: string[] = [];
  // A spike highlights the sentence with what to find out: {==text==}{>>spike: question<<}
  if (d?.verdict === "spike") parts.push(`{>>spike: ${safe(d.reason?.trim() || "needs research")}<<}`);
  if (note?.trim()) parts.push(`{>>${safe(note.trim())}<<}`);
  if (!parts.length) return out;
  return out === st.raw ? `{==${st.raw}==}${parts.join("")}` : out + parts.join("");
}

function renderOne(st: Statement, d: Decision | undefined): string {
  if (!d || d.verdict === "approved" || d.verdict === "pending" || d.verdict === "spike") return st.raw;
  if (d.verdict === "amended" && d.amendment === undefined) return st.raw;
  if (st.block === "row") return renderRow(st.raw, d);
  if (st.block === "code") {
    // Fences keep their own lines: the marks sit on the lines around them.
    if (d.verdict === "declined") return `{--\n${st.raw}\n--}${comment(d.reason)}`;
    return `{~~\n${st.raw}\n~>\n${d.amendment}\n~~}${comment(d.reason)}`;
  }
  if (d.verdict === "declined") return `{--${st.raw}--}${comment(d.reason)}`;
  return `{~~${st.raw}~>${d.amendment}~~}${comment(d.reason)}`;
}

/** Marks go inside the cells so the row stays a valid table row. */
function renderRow(raw: string, d: Decision): string {
  const cells = cellRanges(raw);
  const marks: string[] = [];
  if (d.verdict === "declined") {
    for (const c of cells) marks.push(c.end > c.start ? `{--${raw.slice(c.start, c.end)}--}` : "");
  } else {
    const next = d.amendment!.includes("|") ? cellRanges(d.amendment!).map((c) => d.amendment!.slice(c.start, c.end)) : [d.amendment!.trim()];
    cells.forEach((c, i) => {
      const old = raw.slice(c.start, c.end);
      const neu = next[i] ?? "";
      marks.push(old === neu ? old : !old ? `{++${neu}++}` : !neu ? `{--${old}--}` : `{~~${old}~>${neu}~~}`);
    });
    // Extra cells in the amendment are added to the last cell.
    const extra = next.slice(cells.length).filter(Boolean).join(" ");
    if (extra && marks.length) marks[marks.length - 1] += `{++ ${extra}++}`;
  }
  // Reason goes in the last non-empty cell.
  for (let i = marks.length - 1; i >= 0; i--) {
    if (marks[i]) {
      marks[i] += comment(d.reason);
      break;
    }
  }
  let out = "";
  let pos = 0;
  cells.forEach((c, i) => {
    out += raw.slice(pos, c.start) + marks[i];
    pos = c.end;
  });
  return out + raw.slice(pos);
}

const SUB = /\{~~([\s\S]*?)~>([\s\S]*?)~~\}/g;
const DEL = /\{--([\s\S]*?)--\}/g;
const INS = /\{\+\+([\s\S]*?)\+\+\}/g;
const HIL = /\{==([\s\S]*?)==\}/g;
const COM = /\{>>[\s\S]*?<<\}/g;

// Marks around a code block: "{--\n```...```\n--}" and "{~~\n```old```\n~>\n```new```\n~~}".
const CODE_DEL = /\{--\n((?:`{3,}|~{3,})[\s\S]*?)\n--\}(\{>>[\s\S]*?<<\})?/g;
const CODE_SUB = /\{~~\n((?:`{3,}|~{3,})[\s\S]*?)\n~>\n([\s\S]*?)\n~~\}(\{>>[\s\S]*?<<\})?/g;

function unwrapCode(md: string, mode: "accept" | "reject"): string {
  return md
    .replace(CODE_SUB, (_m, oldCode: string, newCode: string) => (mode === "accept" ? newCode : oldCode))
    .replace(CODE_DEL, (_m, code: string) => (mode === "accept" ? "" : code));
}

/** Reject every mark: restores the text as it was before review. */
export function rejectAll(md: string): string {
  return unwrapCode(md.replace(DOC_COMMENT, ""), "reject").replace(COM, "").replace(SUB, "$1").replace(DEL, "$1").replace(INS, "").replace(HIL, "$1");
}

/** Accept every mark: the clean, final document. */
export function acceptAll(md: string): string {
  let out = unwrapCode(md.replace(DOC_COMMENT, ""), "accept").replace(COM, "").replace(SUB, "$2").replace(INS, "$1").replace(HIL, "$1");
  // Remove deletions; keep one space between the words on either side.
  out = out.replace(DEL, "\u0000").replace(/[ \t]*\u0000(?:[ \t]*\u0000)*[ \t]*/g, (m: string, off: number, whole: string) => {
    const prev = whole[off - 1];
    const next = whole[off + m.length];
    return prev !== undefined && prev !== "\n" && next !== undefined && next !== "\n" && !/^[.,;:!?)]/.test(next) ? " " : "";
  });
  // Drop lines, list items and table rows left empty by deletions.
  out = out.replace(/^[ \t]*\|(?:[ \t]*\|)+[ \t]*$\n?/gm, "");
  out = out.replace(/^[ \t]*(?:[-*+]|\d+[.)])[ \t]*$\n?/gm, "").replace(/^[ \t]*>[ \t]*$\n(?=[ \t]*>[ \t]*$)/gm, "");
  return out.replace(/[ \t]+$/gm, "").replace(/\n{3,}/g, "\n\n");
}

export function hasCriticMarkup(md: string): boolean {
  return /\{(--|\+\+|~~|==|>>)/.test(md);
}
