import { existsSync, readFileSync, writeFileSync, renameSync } from "node:fs";
import { basename, resolve } from "node:path";
import { randomBytes, createHash } from "node:crypto";
import { mkdirSync } from "node:fs";
import { join } from "node:path";
import { homeDir } from "./queue.js";
import { segment, type Segmented, type Statement, type Piece } from "./segment.js";
import { renderCritic, rejectAll, hasCriticMarkup, acceptAll } from "./critic.js";
import {
  type Decision,
  type Ledger,
  type LedgerEntry,
  type Verdict,
  type Summary,
  type Outcome,
  summarize,
  outcomeOf,
  exitCodeOf,
  newLedgerHeader,
  ledgerPathFor,
} from "./ledger.js";

export type Narratives = Record<string, string>;

export interface OpenOptions {
  /** Statement id -> narrative tag, usually written by an agent after `segment`. */
  narratives?: Narratives;
  /** Start over: ignore any existing ledger and marks. */
  fresh?: boolean;
}

export interface UiStatement {
  id: string;
  raw: string;
  line: number;
  headingPath: string[];
  block: Statement["block"];
  narrative?: string;
  verdict: Verdict;
  amendment?: string;
  reason?: string;
  comment?: string;
}

export interface UiState {
  sessionId: string;
  file: string;
  path: string;
  finished: boolean;
  cursor?: string;
  comment?: string;
  pieces: Piece[];
  statements: UiStatement[];
  summary: Summary;
}

export interface AgentResult {
  file: string;
  ledger: string;
  status: Ledger["status"];
  outcome: Outcome;
  exitCode: number;
  summary: Summary;
  /** Every declined or amended statement: what the agent has to act on. */
  changes: LedgerEntry[];
  pending: { id: string; line: number; text: string }[];
  /** The person's overall comment: what to do next with this document. */
  comment?: string;
  /** Every statement the person left a note on, whatever its verdict. */
  notes: LedgerEntry[];
  next: string;
}

function atomicWrite(path: string, data: string): void {
  const tmp = `${path}.tmp-${process.pid}`;
  writeFileSync(tmp, data);
  renameSync(tmp, path);
}

/** Every ledger is mirrored to ~/.mrgn/cache, so a review survives a deleted or moved sidecar. */
function cachePathFor(mdPath: string): string {
  const dir = join(homeDir(), "cache");
  mkdirSync(dir, { recursive: true });
  return join(dir, createHash("sha256").update(mdPath).digest("hex").slice(0, 24) + ".json");
}

function readLedger(path: string): Ledger | undefined {
  if (!existsSync(path)) return undefined;
  try {
    return JSON.parse(readFileSync(path, "utf8")) as Ledger;
  } catch {
    return undefined;
  }
}

export class ReviewSession {
  readonly id = randomBytes(6).toString("hex");
  readonly path: string;
  readonly ledgerPath: string;
  readonly seg: Segmented;
  private decisions: Record<string, Decision> = {};
  private comments: Record<string, string> = {};
  docComment?: string;
  private narratives: Narratives = {};
  private createdAt?: string;
  finished = false;
  cursor?: string;
  private waiters: (() => void)[] = [];
  private listeners: ((s: ReviewSession) => void)[] = [];

  private constructor(path: string, seg: Segmented) {
    this.path = path;
    this.ledgerPath = ledgerPathFor(path);
    this.seg = seg;
  }

  static open(file: string, opts: OpenOptions = {}): ReviewSession {
    const path = resolve(file);
    if (!existsSync(path)) throw new Error(`File not found: ${path}`);
    const current = readFileSync(path, "utf8");
    const prior = opts.fresh ? undefined : (readLedger(ledgerPathFor(path)) ?? readLedger(cachePathFor(path)));
    // Marks in the file are ours if a ledger exists: undo them to get the text under review.
    const original = prior && hasCriticMarkup(current) ? rejectAll(current) : current;
    const s = new ReviewSession(path, segment(original));
    if (prior) {
      s.createdAt = prior.createdAt;
      s.cursor = prior.cursor;
      s.docComment = prior.comment;
      const ids = new Set(s.seg.statements.map((x) => x.id));
      // Re-anchor by text: ids are hashes of the normalised statement text.
      for (const e of prior.statements ?? []) {
        if (!ids.has(e.id)) continue;
        if (e.verdict !== "pending") s.decisions[e.id] = { verdict: e.verdict, amendment: e.amendment, reason: e.reason, decidedAt: e.decidedAt };
        if (e.narrative) s.narratives[e.id] = e.narrative;
        if (e.comment) s.comments[e.id] = e.comment;
      }
    }
    if (opts.narratives) Object.assign(s.narratives, opts.narratives);
    return s;
  }

  get statements(): Statement[] {
    return this.seg.statements;
  }

  verdictOf(id: string): Verdict {
    return this.decisions[id]?.verdict ?? "pending";
  }

  summary(): Summary {
    return summarize(this.seg.statements.map((s) => ({ verdict: this.verdictOf(s.id) })));
  }

  onChange(fn: (s: ReviewSession) => void): void {
    this.listeners.push(fn);
  }

  /** Record a verdict for one or more statements. Pending clears a verdict (undo). */
  decide(ids: string[], verdict: Verdict, amendment?: string, reason?: string): void {
    const known = new Set(this.seg.statements.map((s) => s.id));
    for (const id of ids) {
      if (!known.has(id)) throw new Error(`Unknown statement id: ${id}`);
      if (verdict === "amended" && (amendment === undefined || amendment.trim() === "")) throw new Error("An amendment needs the new text.");
      if (verdict === "pending") delete this.decisions[id];
      else
        this.decisions[id] = {
          verdict,
          amendment: verdict === "amended" ? amendment : undefined,
          reason: reason?.trim() || undefined,
          decidedAt: new Date().toISOString(),
        };
    }
    this.finished = false;
    this.saveLedger();
    this.listeners.forEach((f) => f(this));
  }

  /** A note on a statement; empty text removes it. */
  comment(id: string, text: string): void {
    if (!this.seg.statements.some((s) => s.id === id)) throw new Error(`Unknown statement id: ${id}`);
    if (text.trim()) this.comments[id] = text.trim();
    else delete this.comments[id];
    this.saveLedger();
    this.listeners.forEach((f) => f(this));
  }

  /** The overall comment on the document; empty text removes it. */
  setDocComment(text: string): void {
    this.docComment = text.trim() || undefined;
    this.saveLedger();
  }

  /** Remember where the person is, so a reopened review resumes there. */
  setCursor(id: string): void {
    if (!this.seg.statements.some((s) => s.id === id) || id === this.cursor) return;
    this.cursor = id;
    this.saveLedger();
  }

  setNarratives(n: Narratives): void {
    Object.assign(this.narratives, n);
    this.saveLedger();
  }

  ledger(): Ledger {
    const statements: LedgerEntry[] = this.seg.statements.map((s) => {
      const d = this.decisions[s.id];
      return {
        id: s.id,
        line: s.line,
        headingPath: s.headingPath,
        text: s.text,
        narrative: this.narratives[s.id],
        verdict: d?.verdict ?? "pending",
        amendment: d?.amendment,
        reason: d?.reason,
        decidedAt: d?.decidedAt,
        comment: this.comments[s.id],
      };
    });
    const summary = summarize(statements);
    return {
      ...newLedgerHeader(basename(this.path), this.seg.sourceHash, this.createdAt),
      status: this.finished ? "finished" : "in_review",
      path: this.path,
      comment: this.docComment,
      cursor: this.cursor,
      outcome: outcomeOf(summary),
      summary,
      statements,
    };
  }

  saveLedger(): void {
    const l = this.ledger();
    this.createdAt = l.createdAt;
    const json = JSON.stringify(l, null, 2) + "\n";
    atomicWrite(this.ledgerPath, json);
    try {
      atomicWrite(cachePathFor(this.path), json);
    } catch {
      /* the sidecar is the source of truth; the cache is a backup */
    }
  }

  /** The document with verdicts written in as CriticMarkup. */
  markedDocument(): string {
    return renderCritic(this.seg, this.decisions, this.comments, this.docComment);
  }

  /** End the review: write CriticMarkup into the file and the ledger beside it. */
  finish(): AgentResult {
    this.finished = true;
    atomicWrite(this.path, this.markedDocument());
    this.saveLedger();
    const w = this.waiters;
    this.waiters = [];
    w.forEach((f) => f());
    this.listeners.forEach((f) => f(this));
    return this.result();
  }

  waitFinished(timeoutMs: number): Promise<boolean> {
    if (this.finished) return Promise.resolve(true);
    return new Promise((res) => {
      const t = setTimeout(() => {
        this.waiters = this.waiters.filter((x) => x !== done);
        res(false);
      }, timeoutMs);
      const done = (): void => {
        clearTimeout(t);
        res(true);
      };
      this.waiters.push(done);
    });
  }

  uiState(): UiState {
    return {
      sessionId: this.id,
      file: basename(this.path),
      path: this.path,
      finished: this.finished,
      cursor: this.cursor,
      comment: this.docComment,
      pieces: this.seg.pieces,
      statements: this.seg.statements.map((s) => {
        const d = this.decisions[s.id];
        return {
          id: s.id,
          raw: s.raw,
          line: s.line,
          headingPath: s.headingPath,
          block: s.block,
          narrative: this.narratives[s.id],
          verdict: d?.verdict ?? "pending",
          amendment: d?.amendment,
          reason: d?.reason,
          comment: this.comments[s.id],
        };
      }),
      summary: this.summary(),
    };
  }

  result(): AgentResult {
    return resultFromLedger(this.ledger(), this.path, this.ledgerPath);
  }
}

export function resultFromLedger(l: Ledger, path: string, ledgerPath: string): AgentResult {
  const outcome = outcomeOf(l.summary);
  const changes = l.statements.filter((s) => s.verdict === "declined" || s.verdict === "amended");
  const pending = l.statements.filter((s) => s.verdict === "pending").map((s) => ({ id: s.id, line: s.line, text: s.text }));
  const notes = l.statements.filter((s) => s.comment);
  const pivot = l.comment || notes.length ? " Read the overall comment and the notes first: they say where to take the document next." : "";
  const next =
    (outcome === "approved"
      ? "Every statement was approved. Nothing to change."
      : outcome === "changes_requested"
        ? "Apply the changes: drop declined statements, use the amendment text for amended ones, and treat each reason as an instruction for any rewrite. The file already carries these as CriticMarkup; run finalize for clean Markdown."
        : `The review is not finished: ${pending.length} statement(s) still pending. Ask the person to finish, or act only on the decided ones.`) + pivot;
  return { file: path, ledger: ledgerPath, status: l.status, outcome, exitCode: exitCodeOf(outcome), summary: l.summary, comment: l.comment, changes, notes, pending, next };
}

/** Read the result of a past review from its ledger, without opening a session. */
export function readResult(file: string): AgentResult {
  const path = resolve(file);
  const lp = ledgerPathFor(path);
  const l = readLedger(lp);
  if (!l) throw new Error(`No review ledger found at ${lp}`);
  return resultFromLedger(l, path, lp);
}

/** Accept every mark in the file and write the clean result. */
export function finalizeFile(file: string, out?: string): string {
  const path = resolve(file);
  const target = resolve(out ?? file);
  atomicWrite(target, acceptAll(readFileSync(path, "utf8")));
  return target;
}
