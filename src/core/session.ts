import { existsSync, readFileSync, writeFileSync, renameSync, readdirSync } from "node:fs";
import { basename, resolve } from "node:path";
import { randomBytes, createHash } from "node:crypto";
import { mkdirSync } from "node:fs";
import { join } from "node:path";
import { homeDir } from "./queue.js";
import { APP_VERSION } from "../name.js";
import type { PlanRound } from "./plan.js";
import { segment, type Segmented, type Statement, type Piece } from "./segment.js";
import { renderCritic, rejectAll, hasCriticMarkup, acceptAll } from "./critic.js";
import {
  type Decision,
  type Ledger,
  type LedgerEntry,
  type Verdict,
  type Summary,
  type Outcome,
  type Findings,
  summarize,
  outcomeOf,
  exitCodeOf,
  newLedgerHeader,
  ledgerPathFor,
} from "./ledger.js";

export type Narratives = Record<string, string>;

/** What a page believed a statement held before its change; a mismatch means another tab or window changed it first. */
export interface Expected {
  verdict: Verdict;
  amendment?: string;
  reason?: string;
}

/** Thrown when a change was made against an older version of a statement. The message starts with CONFLICT. */
export const CONFLICT = "Changed in another tab or window";
export class ConflictError extends Error {
  constructor(n: number) {
    super(`${CONFLICT}: ${n} statement${n === 1 ? "" : "s"} no longer match what this page showed`);
  }
}

const norm = (t?: string) => t?.trim() || "";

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
  findings?: Findings;
}

export interface UiState {
  /** The mrgn version serving this review; the page checks it against its own. */
  version: string;
  sessionId: string;
  file: string;
  path: string;
  /** The ledger beside the file: where every verdict, reason and note is written. */
  ledgerPath: string;
  finished: boolean;
  cursor?: string;
  comment?: string;
  spikes: (Spike & { brief: string })[];
  /** Spikes in other documents on this machine, per file. */
  elsewhere: { file: string; total: number; answered: number }[];
  pieces: Piece[];
  statements: UiStatement[];
  summary: Summary;
  /** A plan under review in rounds: what changed since the last round and what became of its feedback. */
  round?: PlanRound;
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
  /** Open spikes: reason is what to find out, findings what has been found so far. */
  spikes: Spike[];
  next: string;
}

function atomicWrite(path: string, data: string): void {
  const tmp = `${path}.tmp-${process.pid}`;
  writeFileSync(tmp, data);
  renameSync(tmp, path);
}

/** ~/.mrgn/spikes.json: every open spike on this machine, readable without mrgn. */
export function spikeStorePath(): string {
  return join(homeDir(), "spikes.json");
}

function writeSpikeStore(file: string, spikes: Spike[]): void {
  const path = spikeStorePath();
  let all: Spike[] = [];
  try {
    all = JSON.parse(readFileSync(path, "utf8")).spikes ?? [];
  } catch {
    /* first write */
  }
  if (!spikes.length && !all.some((x) => x.file === file)) return;
  all = all.filter((x) => x.file !== file).concat(spikes);
  atomicWrite(path, JSON.stringify({ updatedAt: new Date().toISOString(), spikes: all }, null, 2) + "\n");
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
  private findings: Record<string, Findings> = {};
  private claims: Record<string, { by: string; at: string }> = {};
  /** Spikes on statements that changed in a later revision of the document. */
  private earlier: LedgerEntry[] = [];
  docComment?: string;
  private narratives: Narratives = {};
  private createdAt?: string;
  finished = false;
  cursor?: string;
  /** Set for a plan reviewed in rounds (see plan.ts). */
  round?: PlanRound;
  private waiters: (() => void)[] = [];
  private listeners: ((s: ReviewSession) => void)[] = [];
  private finishListeners: ((s: ReviewSession) => void)[] = [];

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
        if (e.findings) s.findings[e.id] = e.findings;
        if (e.claim) s.claims[e.id] = e.claim;
      }
      // A spike whose statement was rewritten would otherwise vanish with its question and findings.
      const seen = new Set<string>();
      for (const e of [...(prior.earlier ?? []), ...(prior.statements ?? [])]) {
        if (e.verdict !== "spike" || ids.has(e.id) || seen.has(e.id)) continue;
        seen.add(e.id);
        s.earlier.push(e);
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

  onFinish(fn: (s: ReviewSession) => void): void {
    this.finishListeners.push(fn);
  }

  /** Record a verdict for one or more statements. Pending clears a verdict (undo). */
  decide(ids: string[], verdict: Verdict, amendment?: string, reason?: string, expect?: (Expected | null | undefined)[]): void {
    const known = new Set(this.seg.statements.map((s) => s.id));
    if (expect) {
      // Refuse the whole change if another tab or window changed any of these statements first.
      // A statement that already holds the new value passes: a retried save whose answer got lost.
      const target: Expected = { verdict, amendment: verdict === "amended" ? amendment : undefined, reason: verdict === "pending" ? undefined : reason };
      const stale = ids.filter((id, i) => known.has(id) && expect[i] && !this.holds(id, expect[i]!) && !this.holds(id, target));
      if (stale.length) throw new ConflictError(stale.length);
    }
    // An earlier-revision spike can only be dropped: its statement is no longer in the document.
    const old = ids.filter((id) => !known.has(id) && this.earlier.some((e) => e.id === id));
    if (old.length) {
      if (verdict !== "pending") throw new Error("That spike is from an earlier revision; its statement has changed. Drop it, or mark the new statement.");
      this.earlier = this.earlier.filter((e) => !old.includes(e.id));
      ids = ids.filter((id) => !old.includes(id));
      if (!ids.length) {
        this.saveLedger();
        this.listeners.forEach((f) => f(this));
        return;
      }
    }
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

  private holds(id: string, e: Expected): boolean {
    const d = this.decisions[id];
    const v = d?.verdict ?? "pending";
    return v === e.verdict && (v !== "amended" || norm(d?.amendment) === norm(e.amendment)) && norm(d?.reason) === norm(e.reason);
  }

  /** Research for a spike, from an agent or a person. The spike stays open until the person decides. */
  addFindings(id: string, text: string, by = "agent"): void {
    if (!text.trim()) throw new Error("Findings need some text.");
    const old = this.earlier.find((e) => e.id === id);
    if (old) {
      old.findings = { text: text.trim(), by, at: new Date().toISOString() };
      old.claim = undefined;
      this.saveLedger();
      this.listeners.forEach((f) => f(this));
      return;
    }
    if (!this.seg.statements.some((s) => s.id === id)) throw new Error(`Unknown statement id: ${id}`);
    if (this.verdictOf(id) !== "spike") throw new Error(`Statement ${id} is not a spike`);
    this.findings[id] = { text: text.trim(), by, at: new Date().toISOString() };
    delete this.claims[id];
    this.saveLedger();
    this.listeners.forEach((f) => f(this));
  }

  /** Mark a spike as being researched, so parallel agents do not duplicate work. */
  claim(id: string, by: string, force = false): void {
    const old = this.earlier.find((e) => e.id === id);
    if (old) {
      if (old.claim && old.claim.by !== by && !force) throw new Error(`Spike already claimed by ${old.claim.by} at ${old.claim.at}. Pass force to take it over.`);
      old.claim = { by, at: new Date().toISOString() };
      return this.saveLedger();
    }
    if (this.verdictOf(id) !== "spike") throw new Error(`Statement ${id} is not a spike`);
    const c = this.claims[id];
    if (c && c.by !== by && !force) throw new Error(`Spike already claimed by ${c.by} at ${c.at}. Pass force to take it over.`);
    this.claims[id] = { by, at: new Date().toISOString() };
    this.saveLedger();
  }

  /** A note on a statement; empty text removes it. */
  comment(id: string, text: string, expect?: string): void {
    if (!this.seg.statements.some((s) => s.id === id)) throw new Error(`Unknown statement id: ${id}`);
    const now = this.comments[id] ?? "";
    if (expect !== undefined && now !== norm(expect) && now !== norm(text)) throw new ConflictError(1);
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
        findings: this.findings[s.id],
        claim: this.verdictOf(s.id) === "spike" ? this.claims[s.id] : undefined,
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
      earlier: this.earlier.length ? this.earlier : undefined,
    };
  }

  /**
   * Agents attach findings and claims from other processes (a sub-agent running the CLI while
   * the person has the review open). Pick those up from the sidecar so they show in the UI and
   * the next save does not overwrite them.
   */
  private syncExternal(): void {
    const disk = readLedger(this.ledgerPath);
    for (const e of disk?.statements ?? []) {
      if (this.verdictOf(e.id) !== "spike") continue;
      const f = this.findings[e.id];
      if (e.findings && (!f || e.findings.at > f.at)) this.findings[e.id] = e.findings;
      const c = this.claims[e.id];
      const answered = this.findings[e.id]?.at;
      if (e.claim && (!c || e.claim.at > c.at) && !(answered && answered >= e.claim.at)) this.claims[e.id] = e.claim;
    }
    for (const e of disk?.earlier ?? []) {
      const mine = this.earlier.find((x) => x.id === e.id);
      if (!mine) continue;
      if (e.findings && (!mine.findings || e.findings.at > mine.findings.at)) mine.findings = e.findings;
      if (e.claim && (!mine.claim || e.claim.at > mine.claim.at) && !(mine.findings && mine.findings.at >= e.claim.at)) mine.claim = e.claim;
    }
  }

  saveLedger(): void {
    this.syncExternal();
    const l = this.ledger();
    this.createdAt = l.createdAt;
    const json = JSON.stringify(l, null, 2) + "\n";
    atomicWrite(this.ledgerPath, json);
    try {
      atomicWrite(cachePathFor(this.path), json);
      writeSpikeStore(this.path, spikesOf(l, this.path));
    } catch {
      /* the sidecar is the source of truth; the cache and spike store are copies */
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
    this.finishListeners.forEach((f) => f(this));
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
    this.syncExternal();
    return {
      version: APP_VERSION,
      sessionId: this.id,
      file: basename(this.path),
      path: this.path,
      ledgerPath: this.ledgerPath,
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
          findings: this.findings[s.id],
        };
      }),
      summary: this.summary(),
      spikes: spikesOf(this.ledger(), this.path).map((sp) => ({ ...sp, brief: brief(sp) })),
      elsewhere: spikesElsewhere(this.path),
      ...(this.round ? { round: this.round } : {}),
    };
  }

  result(): AgentResult {
    return resultFromLedger(this.ledger(), this.path, this.ledgerPath);
  }
}

/** A spike is self-contained: a fresh agent can research it without reading the document. */
export interface Spike {
  /** Short key that names the spike on its own: use it with claim and findings. */
  key: string;
  status: "open" | "claimed" | "answered";
  file: string;
  id: string;
  line: number;
  headingPath: string[];
  text: string;
  question: string;
  /** The statements just before and after, for context. */
  context: { before?: string; after?: string };
  /** From an earlier revision: the statement has since changed, so it can only be dropped. */
  earlier?: boolean;
  claim?: { by: string; at: string };
  findings?: Findings;
}

export function spikeKey(file: string, id: string): string {
  return "k" + createHash("sha256").update(`${file}#${id}`).digest("hex").slice(0, 7);
}

export function spikesOf(l: Ledger, file = l.path ?? l.file): Spike[] {
  const one = (s: LedgerEntry, i: number, list: LedgerEntry[], earlier: boolean): Spike => ({
    key: spikeKey(file, s.id),
    status: s.findings && (!s.claim || s.findings.at >= s.claim.at) ? "answered" : s.claim ? "claimed" : "open",
    file,
    id: s.id,
    line: s.line,
    headingPath: s.headingPath,
    text: s.text,
    question: s.reason ?? "",
    context: earlier ? {} : { before: list[i - 1]?.text, after: list[i + 1]?.text },
    claim: s.claim,
    findings: s.findings,
    ...(earlier ? { earlier: true } : {}),
  });
  return [
    ...l.statements.flatMap((s, i, list) => (s.verdict === "spike" ? [one(s, i, list, false)] : [])),
    ...(l.earlier ?? []).map((s, i, list) => one(s, i, list, true)),
  ];
}

/**
 * Open spikes, each self-contained, for one file or for every document reviewed on this
 * machine (found through the ledger cache). Filter by status to find work to dispatch.
 */
export function listSpikes(file?: string, status?: Spike["status"]): Spike[] {
  const files: string[] = [];
  if (file) files.push(resolve(file));
  else {
    const dir = join(homeDir(), "cache");
    for (const f of existsSync(dir) ? readdirSync(dir) : []) {
      const p = readLedger(join(dir, f))?.path;
      if (p && !files.includes(p) && existsSync(p)) files.push(p);
    }
  }
  const out: Spike[] = [];
  for (const f of files) {
    const l = readLedger(ledgerPathFor(f));
    if (l) out.push(...spikesOf(l, f));
  }
  return status ? out.filter((s) => s.status === status) : out;
}

/** Spikes in documents other than this one, counted per file, so the spikes view can point to them. */
export function spikesElsewhere(path: string): { file: string; total: number; answered: number }[] {
  const by = new Map<string, { file: string; total: number; answered: number }>();
  for (const sp of listSpikes()) {
    if (sp.file === path) continue;
    const e = by.get(sp.file) ?? { file: sp.file, total: 0, answered: 0 };
    e.total++;
    if (sp.status === "answered") e.answered++;
    by.set(sp.file, e);
  }
  return [...by.values()];
}

/** A self-contained task for a research sub-agent. */
export function brief(sp: Spike): string {
  return [
    `Research task (mrgn spike ${sp.key})`,
    ``,
    `A person reviewing ${sp.file} could not approve or decline this statement without more information.`,
    ``,
    `Section: ${sp.headingPath.join(" > ") || "(top of document)"}`,
    sp.context.before ? `Before: ${sp.context.before}` : "",
    `Statement: ${sp.text}`,
    sp.context.after ? `After: ${sp.context.after}` : "",
    ``,
    `What to find out: ${sp.question || "Is this statement true and well supported?"}`,
    ``,
    `Do not edit the document and do not decide for the person. Research the question, then report:`,
    `  mrgn spike claim ${sp.key} --by <your-name>          (first, so nobody duplicates the work)`,
    `  mrgn spike findings ${sp.key} --by <your-name> --text "<findings>"`,
    `or the MCP tools mrgn_spike_claim and mrgn_spike_findings with key "${sp.key}".`,
    `Findings: a direct answer first, then the evidence with sources (links, file paths, numbers), then confidence (high, medium, low). Under 200 words.`,
  ]
    .filter((l, i, a) => l !== "" || a[i - 1] !== "")
    .join("\n");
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
        : outcome === "research_needed"
          ? `${l.summary.spike} statement(s) need research before the person can decide (see spikes). Research each question and attach what you find with spike findings; the document then goes back into the person's review queue. Apply any declined or amended statements as usual.`
          : `The review is not finished: ${pending.length} statement(s) still pending. Ask the person to finish, or act only on the decided ones.`) + pivot;
  return { file: path, ledger: ledgerPath, status: l.status, outcome, exitCode: exitCodeOf(outcome), summary: l.summary, comment: l.comment, changes, notes, spikes: spikesOf(l), pending, next };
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
