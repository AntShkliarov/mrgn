import type { Segmented } from "./segment.js";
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
export function renderCritic(seg: Segmented, decisions: Record<string, Decision | undefined>): string {
  const byId = new Map(seg.statements.map((s) => [s.id, s]));
  let out = "";
  for (const p of seg.pieces) {
    if (p.kind === "text") {
      out += p.text;
      continue;
    }
    const st = byId.get(p.id)!;
    const d = decisions[p.id];
    if (d?.verdict === "declined") out += `{--${st.raw}--}${comment(d.reason)}`;
    else if (d?.verdict === "amended" && d.amendment !== undefined) out += `{~~${st.raw}~>${d.amendment}~~}${comment(d.reason)}`;
    else out += st.raw;
  }
  return out;
}

const SUB = /\{~~([\s\S]*?)~>([\s\S]*?)~~\}/g;
const DEL = /\{--([\s\S]*?)--\}/g;
const INS = /\{\+\+([\s\S]*?)\+\+\}/g;
const HIL = /\{==([\s\S]*?)==\}/g;
const COM = /\{>>[\s\S]*?<<\}/g;

/** Reject every mark: restores the text as it was before review. */
export function rejectAll(md: string): string {
  return md.replace(COM, "").replace(SUB, "$1").replace(DEL, "$1").replace(INS, "").replace(HIL, "$1");
}

/** Accept every mark: the clean, final document. */
export function acceptAll(md: string): string {
  let out = md.replace(COM, "").replace(SUB, "$2").replace(INS, "$1").replace(HIL, "$1");
  // Remove deletions; keep one space between the words on either side.
  out = out.replace(DEL, "\u0000").replace(/[ \t]*\u0000(?:[ \t]*\u0000)*[ \t]*/g, (m: string, off: number, whole: string) => {
    const prev = whole[off - 1];
    const next = whole[off + m.length];
    return prev !== undefined && prev !== "\n" && next !== undefined && next !== "\n" && !/^[.,;:!?)]/.test(next) ? " " : "";
  });
  // Drop lines and list items left empty by deletions.
  out = out.replace(/^[ \t]*(?:[-*+]|\d+[.)])[ \t]*$\n?/gm, "").replace(/^[ \t]*>[ \t]*$\n(?=[ \t]*>[ \t]*$)/gm, "");
  return out.replace(/[ \t]+$/gm, "").replace(/\n{3,}/g, "\n\n");
}

export function hasCriticMarkup(md: string): boolean {
  return /\{(--|\+\+|~~|==|>>)/.test(md);
}
