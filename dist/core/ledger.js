import { APP_NAME, APP_VERSION } from "../name.js";
export const VERDICTS = ["pending", "approved", "declined", "amended", "spike"];
export function summarize(entries) {
    const s = { total: entries.length, approved: 0, declined: 0, amended: 0, spike: 0, pending: 0 };
    for (const e of entries)
        s[e.verdict]++;
    return s;
}
/** Unresolved wins: pending first, then open spikes; neither is ever reported as approved. */
export function outcomeOf(s) {
    if (s.pending > 0)
        return "incomplete";
    if (s.spike > 0)
        return "research_needed";
    if (s.declined > 0 || s.amended > 0)
        return "changes_requested";
    return "approved";
}
/** 0 every statement approved, 1 any declined or amended, 2 any still pending, 4 open spikes. */
export function exitCodeOf(o) {
    return o === "approved" ? 0 : o === "changes_requested" ? 1 : o === "research_needed" ? 4 : 2;
}
export function newLedgerHeader(file, sourceHash, createdAt) {
    const now = new Date().toISOString();
    return { tool: APP_NAME, version: APP_VERSION, file, sourceHash, createdAt: createdAt ?? now, updatedAt: now };
}
/** Ledger file path for a Markdown file: notes.md -> notes.mrgn.json */
export function ledgerPathFor(mdPath) {
    return mdPath.replace(/\.(md|markdown|mdx|txt)$/i, "") + ".mrgn.json";
}
