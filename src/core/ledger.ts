import { APP_NAME, APP_VERSION } from "../name.js";

/** "spike": the person needs research before deciding; reason holds what to find out. */
export type Verdict = "pending" | "approved" | "declined" | "amended" | "spike";
export const VERDICTS: Verdict[] = ["pending", "approved", "declined", "amended", "spike"];

export interface Findings {
  text: string;
  by: string;
  at: string;
}

export interface Decision {
  verdict: Verdict;
  amendment?: string;
  reason?: string;
  decidedAt?: string;
}

export interface LedgerEntry {
  id: string;
  line: number;
  headingPath: string[];
  text: string;
  narrative?: string;
  verdict: Verdict;
  amendment?: string;
  reason?: string;
  decidedAt?: string;
  /** A note to pivot on after the review, independent of the verdict. */
  comment?: string;
  /** Research attached to a spike (kept after the spike is resolved). */
  findings?: Findings;
  /** Who is researching this spike right now. */
  claim?: { by: string; at: string };
}

export interface Summary {
  total: number;
  approved: number;
  declined: number;
  amended: number;
  spike: number;
  pending: number;
}

export type Outcome = "approved" | "changes_requested" | "research_needed" | "incomplete";

export interface Ledger {
  tool: string;
  version: string;
  file: string;
  sourceHash: string;
  createdAt: string;
  updatedAt: string;
  status: "in_review" | "finished";
  /** Absolute path of the reviewed file (used by the cache). */
  path?: string;
  /** The person's overall comment on the document. */
  comment?: string;
  /** Statement the person was on when they last moved, to resume there. */
  cursor?: string;
  outcome: Outcome;
  summary: Summary;
  statements: LedgerEntry[];
  /**
   * Spikes from an earlier revision whose statement has since changed. Kept so research is not
   * lost when an agent rewrites the document; they do not count towards the outcome.
   */
  earlier?: LedgerEntry[];
}

export function summarize(entries: { verdict: Verdict }[]): Summary {
  const s: Summary = { total: entries.length, approved: 0, declined: 0, amended: 0, spike: 0, pending: 0 };
  for (const e of entries) s[e.verdict]++;
  return s;
}

/** Unresolved wins: pending first, then open spikes; neither is ever reported as approved. */
export function outcomeOf(s: Summary): Outcome {
  if (s.pending > 0) return "incomplete";
  if (s.spike > 0) return "research_needed";
  if (s.declined > 0 || s.amended > 0) return "changes_requested";
  return "approved";
}

/** 0 every statement approved, 1 any declined or amended, 2 any still pending, 4 open spikes. */
export function exitCodeOf(o: Outcome): number {
  return o === "approved" ? 0 : o === "changes_requested" ? 1 : o === "research_needed" ? 4 : 2;
}

export function newLedgerHeader(file: string, sourceHash: string, createdAt?: string): Omit<Ledger, "statements" | "summary" | "outcome" | "status"> {
  const now = new Date().toISOString();
  return { tool: APP_NAME, version: APP_VERSION, file, sourceHash, createdAt: createdAt ?? now, updatedAt: now };
}

/** Ledger file path for a Markdown file: notes.md -> notes.mrgn.json */
export function ledgerPathFor(mdPath: string): string {
  return mdPath.replace(/\.(md|markdown|mdx|txt)$/i, "") + ".mrgn.json";
}
