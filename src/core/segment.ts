import { fromMarkdown } from "mdast-util-from-markdown";
import { gfmFromMarkdown } from "mdast-util-gfm";
import { gfm } from "micromark-extension-gfm";
import { createHash } from "node:crypto";

/** One reviewable statement: a sentence of prose, anchored in the source. */
export interface Statement {
  id: string;
  /** Exact source slice, including inline Markdown. */
  raw: string;
  /** Whitespace-normalised text, used for display in JSON and for re-anchoring. */
  text: string;
  start: number;
  end: number;
  /** 1-based source line of the first character. */
  line: number;
  headingPath: string[];
  /** Kind of block the statement sits in. */
  block: "paragraph" | "list" | "quote" | "code";
}

/** The whole document as an ordered list of pieces: non-reviewable text and statements. */
export type Piece = { kind: "text"; text: string } | { kind: "stmt"; id: string };

export interface Segmented {
  source: string;
  sourceHash: string;
  statements: Statement[];
  pieces: Piece[];
}

interface Range {
  start: number;
  end: number;
}

export function hashText(s: string): string {
  return createHash("sha256").update(s).digest("hex").slice(0, 16);
}

export function normalize(raw: string): string {
  return raw
    .replace(/\n[ \t]*(>[ \t]?)*[ \t]*/g, " ")
    .replace(/\s+/g, " ")
    .trim();
}

function fnv1a(s: string): string {
  let h = 0x811c9dc5;
  for (let i = 0; i < s.length; i++) {
    h ^= s.charCodeAt(i);
    h = Math.imul(h, 0x01000193) >>> 0;
  }
  return h.toString(36).padStart(7, "0");
}

/** Length of a YAML/TOML front matter block at the start of the file, or 0. */
function frontMatterLength(src: string): number {
  const m = /^(---|\+\+\+)[ \t]*\r?\n[\s\S]*?\r?\n\1[ \t]*(\r?\n|$)/.exec(src);
  return m ? m[0].length : 0;
}

const ABBREV = /(?:^|[\s(])(?:Dr|Mr|Mrs|Ms|Mx|Prof|Sr|Jr|St|Mt|vs|etc|Inc|Ltd|Corp|Fig|Figs|cf|approx|Gen|Col|Lt|Sgt|Rev|Hon|Dept|Univ|Vol|pp|Eq|Sec|Ch|[A-Z])\.$/;

const segmenter = new Intl.Segmenter("en", { granularity: "sentence" });

/** Split a prose range into sentence ranges, never cutting inside protected inline ranges. */
function splitSentences(src: string, range: Range, protectedRanges: Range[]): Range[] {
  const slice = src.slice(range.start, range.end);
  const raw: Range[] = [];
  for (const seg of segmenter.segment(slice)) {
    raw.push({ start: range.start + seg.index, end: range.start + seg.index + seg.segment.length });
  }
  // Merge a boundary that falls inside inline code, a link, an image or inline HTML.
  const merged: Range[] = [];
  for (const r of raw) {
    const prev = merged[merged.length - 1];
    const cutInside = prev && protectedRanges.some((p) => p.start < prev.end && p.end > prev.end);
    // A fragment without letters (a stray number, an emoji) joins its neighbour.
    const noLetters = prev && !/\p{L}/u.test(src.slice(r.start, r.end));
    // "Dr. Smith", "J. Doe", "Fig. 2": an abbreviation is not the end of a sentence.
    const abbrev = prev && ABBREV.test(src.slice(prev.start, prev.end).trimEnd());
    if (prev && (cutInside || noLetters || abbrev)) prev.end = r.end;
    else merged.push({ ...r });
  }
  // Trim whitespace at both ends so it stays outside the statement.
  const out: Range[] = [];
  for (const r of merged) {
    let s = r.start;
    let e = r.end;
    while (s < e && /\s/.test(src[s])) s++;
    while (e > s && /\s/.test(src[e - 1])) e--;
    if (e > s && /\p{L}|\p{N}/u.test(src.slice(s, e))) out.push({ start: s, end: e });
  }
  return out;
}

type MdNode = {
  type: string;
  depth?: number;
  children?: MdNode[];
  value?: string;
  position?: { start: { offset?: number }; end: { offset?: number } };
};

function nodeText(n: MdNode): string {
  if (typeof n.value === "string") return n.value;
  return (n.children ?? []).map(nodeText).join("");
}

function collectProtected(n: MdNode, base: number, out: Range[]): void {
  for (const c of n.children ?? []) {
    if (["inlineCode", "link", "image", "html", "linkReference", "imageReference", "footnoteReference", "inlineMath"].includes(c.type)) {
      const s = c.position?.start.offset;
      const e = c.position?.end.offset;
      if (s !== undefined && e !== undefined) out.push({ start: base + s, end: base + e });
    } else collectProtected(c, base, out);
  }
}

/** Split Markdown into reviewable statements. Deterministic: same input, same ids. */
export function segment(source: string): Segmented {
  const fm = frontMatterLength(source);
  const body = source.slice(fm);
  const tree = fromMarkdown(body, { extensions: [gfm()], mdastExtensions: [gfmFromMarkdown()] }) as unknown as MdNode;

  const ranges: (Range & { headingPath: string[]; block: Statement["block"] })[] = [];
  const pathNow = () => headingStack.filter((h) => h !== undefined);
  const headingStack: string[] = [];

  const visit = (n: MdNode, ctx: Statement["block"]): void => {
    if (n.type === "heading") {
      const depth = n.depth ?? 1;
      headingStack.length = depth - 1;
      headingStack[depth - 1] = nodeText(n).trim();
      return;
    }
    if (n.type === "paragraph") {
      const s = n.position?.start.offset;
      const e = n.position?.end.offset;
      if (s === undefined || e === undefined) return;
      const prot: Range[] = [];
      collectProtected(n, fm, prot);
      const path = headingStack.filter((h) => h !== undefined);
      for (const r of splitSentences(source, { start: fm + s, end: fm + e }, prot)) {
        ranges.push({ ...r, headingPath: [...path], block: ctx });
      }
      return;
    }
    // A fenced or indented code block is one item, reviewed as a whole.
    if (n.type === "code") {
      const s = n.position?.start.offset;
      const e = n.position?.end.offset;
      if (s !== undefined && e !== undefined && body.slice(s, e).trim()) ranges.push({ start: fm + s, end: fm + e, headingPath: [...pathNow()], block: "code" });
      return;
    }
    // Tables, HTML, math, definitions and thematic breaks are not reviewed.
    if (["table", "html", "math", "definition", "footnoteDefinition", "thematicBreak", "yaml", "toml"].includes(n.type)) return;
    const next: Statement["block"] = n.type === "blockquote" ? "quote" : n.type === "listItem" ? "list" : ctx;
    for (const c of n.children ?? []) visit(c, next);
  };
  visit(tree, "paragraph");

  // Line numbers.
  const lineStarts = [0];
  for (let i = 0; i < source.length; i++) if (source[i] === "\n") lineStarts.push(i + 1);
  const lineOf = (off: number): number => {
    let lo = 0;
    let hi = lineStarts.length - 1;
    while (lo < hi) {
      const mid = (lo + hi + 1) >> 1;
      if (lineStarts[mid] <= off) lo = mid;
      else hi = mid - 1;
    }
    return lo + 1;
  };

  const seen = new Map<string, number>();
  const statements: Statement[] = ranges.map((r) => {
    const raw = source.slice(r.start, r.end);
    const text = r.block === "code" ? raw.trim() : normalize(raw);
    const base = "s" + fnv1a(text);
    const n = (seen.get(base) ?? 0) + 1;
    seen.set(base, n);
    return {
      id: n === 1 ? base : `${base}-${n}`,
      raw,
      text,
      start: r.start,
      end: r.end,
      line: lineOf(r.start),
      headingPath: r.headingPath,
      block: r.block,
    };
  });

  const pieces: Piece[] = [];
  let pos = 0;
  for (const st of statements) {
    if (st.start > pos) pieces.push({ kind: "text", text: source.slice(pos, st.start) });
    pieces.push({ kind: "stmt", id: st.id });
    pos = st.end;
  }
  if (pos < source.length) pieces.push({ kind: "text", text: source.slice(pos) });

  return { source, sourceHash: hashText(source), statements, pieces };
}
