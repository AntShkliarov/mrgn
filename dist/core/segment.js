import { fromMarkdown } from "mdast-util-from-markdown";
import { gfmFromMarkdown } from "mdast-util-gfm";
import { gfm } from "micromark-extension-gfm";
import { createHash } from "node:crypto";
/** Content ranges of each cell in one table row, relative to the row. */
export function cellRanges(row) {
    const out = [];
    let i = 0;
    while (i < row.length && /[ \t]/.test(row[i]))
        i++;
    if (row[i] === "|")
        i++;
    let start = i;
    let inCode = false;
    const push = (end) => {
        let s = start;
        let e = end;
        while (s < e && /\s/.test(row[s]))
            s++;
        while (e > s && /\s/.test(row[e - 1]))
            e--;
        out.push({ start: s, end: e });
    };
    for (; i < row.length; i++) {
        const c = row[i];
        if (c === "\\") {
            i++;
            continue;
        }
        if (c === "`")
            inCode = !inCode;
        if (c === "|" && !inCode) {
            push(i);
            start = i + 1;
        }
    }
    // Text after the last pipe is a cell only when the row has no closing pipe.
    const tail = row.slice(start);
    if (tail.trim())
        push(row.length);
    return out;
}
export function hashText(s) {
    return createHash("sha256").update(s).digest("hex").slice(0, 16);
}
export function normalize(raw) {
    return raw
        .replace(/\n[ \t]*(>[ \t]?)*[ \t]*/g, " ")
        .replace(/\s+/g, " ")
        .trim();
}
function fnv1a(s) {
    let h = 0x811c9dc5;
    for (let i = 0; i < s.length; i++) {
        h ^= s.charCodeAt(i);
        h = Math.imul(h, 0x01000193) >>> 0;
    }
    return h.toString(36).padStart(7, "0");
}
/** Length of a YAML/TOML front matter block at the start of the file, or 0. */
function frontMatterLength(src) {
    const m = /^(---|\+\+\+)[ \t]*\r?\n[\s\S]*?\r?\n\1[ \t]*(\r?\n|$)/.exec(src);
    return m ? m[0].length : 0;
}
const ABBREV = /(?:^|[\s(])(?:Dr|Mr|Mrs|Ms|Mx|Prof|Sr|Jr|St|Mt|vs|etc|Inc|Ltd|Corp|Fig|Figs|cf|approx|Gen|Col|Lt|Sgt|Rev|Hon|Dept|Univ|Vol|pp|Eq|Sec|Ch|[A-Z])\.$/;
const segmenter = new Intl.Segmenter("en", { granularity: "sentence" });
/** Split a prose range into sentence ranges, never cutting inside protected inline ranges. */
function splitSentences(src, range, protectedRanges) {
    const slice = src.slice(range.start, range.end);
    const raw = [];
    for (const seg of segmenter.segment(slice)) {
        raw.push({ start: range.start + seg.index, end: range.start + seg.index + seg.segment.length });
    }
    // Merge a boundary that falls inside inline code, a link, an image or inline HTML.
    const merged = [];
    for (const r of raw) {
        const prev = merged[merged.length - 1];
        const cutInside = prev && protectedRanges.some((p) => p.start < prev.end && p.end > prev.end);
        // A fragment without letters (a stray number, an emoji) joins its neighbour.
        const noLetters = prev && !/\p{L}/u.test(src.slice(r.start, r.end));
        // "Dr. Smith", "J. Doe", "Fig. 2": an abbreviation is not the end of a sentence.
        const abbrev = prev && ABBREV.test(src.slice(prev.start, prev.end).trimEnd());
        if (prev && (cutInside || noLetters || abbrev))
            prev.end = r.end;
        else
            merged.push({ ...r });
    }
    // Trim whitespace at both ends so it stays outside the statement.
    const out = [];
    for (const r of merged) {
        let s = r.start;
        let e = r.end;
        while (s < e && /\s/.test(src[s]))
            s++;
        while (e > s && /\s/.test(src[e - 1]))
            e--;
        if (e > s && /\p{L}|\p{N}/u.test(src.slice(s, e)))
            out.push({ start: s, end: e });
    }
    return out;
}
function nodeText(n) {
    if (typeof n.value === "string")
        return n.value;
    return (n.children ?? []).map(nodeText).join("");
}
function collectProtected(n, base, out) {
    for (const c of n.children ?? []) {
        if (["inlineCode", "link", "image", "html", "linkReference", "imageReference", "footnoteReference", "inlineMath"].includes(c.type)) {
            const s = c.position?.start.offset;
            const e = c.position?.end.offset;
            if (s !== undefined && e !== undefined)
                out.push({ start: base + s, end: base + e });
        }
        else
            collectProtected(c, base, out);
    }
}
/** Inline elements stay inside the sentence around them; every other tag ends a run of text. */
const INLINE_TAGS = new Set("a abbr b bdi bdo br cite code data del dfn em i img ins kbd mark q s samp small span strong sub sup time u var wbr".split(" "));
/** Elements whose content is not prose. */
const OPAQUE = /^<(script|style|pre|textarea)\b[^>]*>[\s\S]*?<\/\1\s*>/i;
const TAG = /^(<!--[\s\S]*?-->|<!\[CDATA\[[\s\S]*?\]\]>|<[?!][^>]*>|<\/?([A-Za-z][\w.:-]*)(?:[^<>"']|"[^"]*"|'[^']*')*>)/;
const LINE_START = /^[ \t]*(?:[-*+][ \t]+|\d{1,9}[.)][ \t]+|#{1,6}[ \t]+|>[ \t]?)/;
/** Ranges of prose inside a raw HTML block, each with its inline tags protected from sentence splits. */
function htmlTextRuns(src, start, end) {
    const out = [];
    let run = null;
    const close = (at) => {
        if (run) {
            run.end = at;
            out.push(run);
        }
        run = null;
    };
    let i = start;
    while (i < end) {
        const rest = src.slice(i, end);
        const opaque = OPAQUE.exec(rest);
        if (opaque) {
            close(i);
            i += opaque[0].length;
            continue;
        }
        const tag = src[i] === "<" ? TAG.exec(rest) : null;
        if (tag) {
            const name = tag[2]?.toLowerCase();
            if (name && INLINE_TAGS.has(name) && run)
                run.protect.push({ start: i, end: i + tag[0].length });
            else if (name && INLINE_TAGS.has(name) && !run)
                run = { start: i, end: i, protect: [{ start: i, end: i + tag[0].length }] };
            else
                close(i);
            i += tag[0].length;
            continue;
        }
        // A Markdown list item, heading or quote line inside the block starts a new run, without its marker.
        if (i === start || src[i - 1] === "\n") {
            const m = LINE_START.exec(rest);
            if (m) {
                close(i);
                i += m[0].length;
                run = { start: i, end: i, protect: [] };
                continue;
            }
            if (src[i] === "\n" || /^[ \t]*\r?\n/.test(rest))
                close(i);
        }
        if (!run)
            run = { start: i, end: i, protect: [] };
        i++;
    }
    close(end);
    // A run counts only when it has words outside its tags.
    return out.filter((r) => {
        let text = "";
        let p = r.start;
        for (const t of r.protect) {
            text += src.slice(p, t.start);
            p = t.end;
        }
        return /\p{L}|\p{N}/u.test(text + src.slice(p, r.end));
    });
}
/** Split Markdown into reviewable statements. Deterministic: same input, same ids. */
export function segment(source) {
    const fm = frontMatterLength(source);
    const body = source.slice(fm);
    const tree = fromMarkdown(body, { extensions: [gfm()], mdastExtensions: [gfmFromMarkdown()] });
    const ranges = [];
    const tables = [];
    const htmls = [];
    const pathNow = () => headingStack.filter((h) => h !== undefined);
    const headingStack = [];
    const visit = (n, ctx) => {
        if (n.type === "heading") {
            const depth = n.depth ?? 1;
            headingStack.length = depth - 1;
            headingStack[depth - 1] = nodeText(n).trim();
            return;
        }
        if (n.type === "paragraph") {
            const s = n.position?.start.offset;
            const e = n.position?.end.offset;
            if (s === undefined || e === undefined)
                return;
            const prot = [];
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
            if (s !== undefined && e !== undefined && body.slice(s, e).trim())
                ranges.push({ start: fm + s, end: fm + e, headingPath: [...pathNow()], block: "code" });
            return;
        }
        // A table: the header stays context, each body row is one item.
        if (n.type === "table") {
            const rows = (n.children ?? []).slice(1);
            const ts = n.position?.start.offset;
            const te = n.position?.end.offset;
            if (!rows.length || ts === undefined || te === undefined)
                return;
            const t = tables.push({ start: fm + ts, end: fm + te }) - 1;
            for (const r of rows) {
                const s = r.position?.start.offset;
                const e = r.position?.end.offset;
                if (s !== undefined && e !== undefined && /\p{L}|\p{N}/u.test(body.slice(s, e)))
                    ranges.push({ start: fm + s, end: fm + e, headingPath: [...pathNow()], block: "row", table: t });
            }
            return;
        }
        // A raw HTML block, such as the XML-style tags of a prompt file: the text between the tags is reviewed.
        if (n.type === "html") {
            const s = n.position?.start.offset;
            const e = n.position?.end.offset;
            if (s === undefined || e === undefined)
                return;
            htmls.push({ start: fm + s, end: fm + e });
            const path = pathNow();
            for (const run of htmlTextRuns(source, fm + s, fm + e))
                for (const r of splitSentences(source, run, run.protect))
                    ranges.push({ ...r, headingPath: [...path], block: ctx });
            return;
        }
        // Math, definitions and thematic breaks are not reviewed.
        if (["html", "math", "definition", "footnoteDefinition", "thematicBreak", "yaml", "toml"].includes(n.type))
            return;
        const next = n.type === "blockquote" ? "quote" : n.type === "listItem" ? "list" : ctx;
        for (const c of n.children ?? [])
            visit(c, next);
    };
    visit(tree, "paragraph");
    // Line numbers.
    const lineStarts = [0];
    for (let i = 0; i < source.length; i++)
        if (source[i] === "\n")
            lineStarts.push(i + 1);
    const lineOf = (off) => {
        let lo = 0;
        let hi = lineStarts.length - 1;
        while (lo < hi) {
            const mid = (lo + hi + 1) >> 1;
            if (lineStarts[mid] <= off)
                lo = mid;
            else
                hi = mid - 1;
        }
        return lo + 1;
    };
    const seen = new Map();
    const statements = ranges.map((r) => {
        const raw = source.slice(r.start, r.end);
        const text = r.block === "code" ? raw.trim() : r.block === "row" ? cellRanges(raw).map((c) => normalize(raw.slice(c.start, c.end))).join(" | ") : normalize(raw);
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
            table: r.table,
        };
    });
    const pieces = [];
    let pos = 0;
    let i = 0;
    const emitText = (into, from, to) => {
        if (to > from)
            into.push({ kind: "text", text: source.slice(from, to) });
    };
    // Tables and HTML blocks are groups: their text and statements go into one piece.
    const groups = [...tables.map((r) => ({ ...r, kind: "table" })), ...htmls.map((r) => ({ ...r, kind: "html" }))].sort((a, b) => a.start - b.start);
    let g = 0;
    while (i < statements.length || g < groups.length) {
        const st = statements[i];
        const gr = groups[g];
        if (gr && (!st || gr.start <= st.start)) {
            emitText(pieces, pos, gr.start);
            const parts = [];
            let p = gr.start;
            while (i < statements.length && statements[i].start < gr.end) {
                emitText(parts, p, statements[i].start);
                parts.push({ kind: "stmt", id: statements[i].id });
                p = statements[i].end;
                i++;
            }
            emitText(parts, p, gr.end);
            pieces.push({ kind: gr.kind, parts });
            pos = gr.end;
            g++;
            continue;
        }
        emitText(pieces, pos, st.start);
        pieces.push({ kind: "stmt", id: st.id });
        pos = st.end;
        i++;
    }
    emitText(pieces, pos, source.length);
    return { source, sourceHash: hashText(source), statements, pieces };
}
