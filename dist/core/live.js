import { createHash } from "node:crypto";
import { existsSync, mkdirSync, readFileSync, renameSync, unlinkSync, writeFileSync } from "node:fs";
import { join, resolve } from "node:path";
import { homeDir } from "./queue.js";
import { readResult } from "./session.js";
function liveFile(path) {
    const dir = join(homeDir(), "live");
    mkdirSync(dir, { recursive: true });
    return join(dir, createHash("sha256").update(resolve(path)).digest("hex").slice(0, 24) + ".json");
}
const mine = new Set();
let exitHook = false;
export function registerLive(entry) {
    const f = liveFile(entry.path);
    const rec = { ...entry, path: resolve(entry.path), pid: process.pid, startedAt: new Date().toISOString() };
    const tmp = `${f}.${process.pid}.tmp`;
    writeFileSync(tmp, JSON.stringify(rec, null, 2) + "\n");
    renameSync(tmp, f);
    mine.add(f);
    if (!exitHook) {
        exitHook = true;
        process.once("exit", () => {
            for (const x of mine)
                dropIfOurs(x);
        });
    }
}
function dropIfOurs(f) {
    try {
        const rec = JSON.parse(readFileSync(f, "utf8"));
        if (rec.pid === process.pid)
            unlinkSync(f);
    }
    catch {
        /* already gone */
    }
    mine.delete(f);
}
export function unregisterLive(path, sessionId) {
    const f = liveFile(path);
    try {
        const rec = JSON.parse(readFileSync(f, "utf8"));
        if (rec.pid === process.pid && (!sessionId || rec.sessionId === sessionId))
            unlinkSync(f);
    }
    catch {
        /* nothing recorded */
    }
    mine.delete(f);
}
function alive(pid) {
    try {
        process.kill(pid, 0);
        return true;
    }
    catch (e) {
        return e.code === "EPERM";
    }
}
/** The review of this file open in another process, if there is one that is still running. */
export function findLive(path) {
    const f = liveFile(path);
    if (!existsSync(f))
        return undefined;
    let rec;
    try {
        rec = JSON.parse(readFileSync(f, "utf8"));
    }
    catch {
        return undefined;
    }
    if (rec.pid === process.pid)
        return undefined;
    if (!alive(rec.pid)) {
        try {
            unlinkSync(f);
        }
        catch {
            /* raced with another cleaner */
        }
        return undefined;
    }
    return rec;
}
/** Is the review behind this record still being served? Clears the record if not. */
export async function reachable(rec) {
    try {
        const r = await fetch(`${rec.api}/state`, { signal: AbortSignal.timeout(1500) });
        if (r.ok)
            return true;
    }
    catch {
        /* not answering */
    }
    return false;
}
/**
 * Wait for a review of this file to finish, wherever it is open, by watching its ledger.
 * Returns the result as it stands when the review finishes or the time runs out.
 */
export async function waitForResult(path, timeoutMs, intervalMs = 500) {
    const end = Date.now() + timeoutMs;
    for (;;) {
        let r;
        try {
            r = readResult(path);
        }
        catch {
            /* no ledger yet: the review may not have started */
        }
        if (r && r.status === "finished")
            return r;
        if (Date.now() >= end) {
            if (r)
                return r;
            return readResult(path);
        }
        await new Promise((res) => setTimeout(res, Math.min(intervalMs, Math.max(0, end - Date.now()))));
    }
}
