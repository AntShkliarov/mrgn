import { existsSync, readdirSync, readFileSync } from "node:fs";
import { join, resolve } from "node:path";
import { homeDir, enqueue, type QueueItem } from "./queue.js";
import { ReviewSession, spikesOf, type Spike } from "./session.js";
import { ledgerPathFor, type Ledger } from "./ledger.js";

function read(path: string): Ledger | undefined {
  try {
    return JSON.parse(readFileSync(path, "utf8")) as Ledger;
  } catch {
    return undefined;
  }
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
      const p = read(join(dir, f))?.path;
      if (p && !files.includes(p) && existsSync(p)) files.push(p);
    }
  }
  const out: Spike[] = [];
  for (const f of files) {
    const l = read(ledgerPathFor(f)) ?? undefined;
    if (l) out.push(...spikesOf(l, f));
  }
  return status ? out.filter((s) => s.status === status) : out;
}

export function findSpike(key: string): Spike {
  const s = listSpikes().find((x) => x.key === key);
  if (!s) throw new Error(`No open spike with key ${key}. Run "mrgn spikes" to list them.`);
  return s;
}

/** Claim a spike so parallel agents do not research the same question. */
export function claimSpike(key: string, by: string, force = false, session?: ReviewSession): Spike {
  const sp = findSpike(key);
  const s = session ?? ReviewSession.open(sp.file);
  s.claim(sp.id, by, force);
  return spikesOf(s.ledger(), s.path).find((x) => x.id === sp.id)!;
}

/**
 * Attach research to a spike and put the document back in the person's review queue,
 * so they can decide with the evidence next to the statement.
 */
export function attachFindings(
  target: { key: string } | { file: string; id: string },
  text: string,
  by = "agent",
  session?: ReviewSession,
): { spike: Spike; queued: QueueItem } {
  const { file, id } = "key" in target ? findSpike(target.key) : { file: resolve(target.file), id: target.id };
  const s = session ?? ReviewSession.open(file);
  s.addFindings(id, text, by);
  const open = spikesOf(s.ledger(), s.path);
  const spike = open.find((x) => x.id === id)!;
  const ready = open.filter((x) => x.status === "answered").length;
  const [queued] = enqueue([s.path], by, `Findings ready for ${ready} of ${open.length} spike(s)`);
  return { spike, queued };
}

export { brief } from "./session.js";
