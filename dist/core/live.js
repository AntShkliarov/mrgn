import { createHash } from "node:crypto";
import { existsSync, mkdirSync, readdirSync, readFileSync, renameSync, unlinkSync, writeFileSync } from "node:fs";
import { join, resolve } from "node:path";
import { homeDir } from "./queue.js";
import { APP_NAME, APP_VERSION } from "../name.js";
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
    const rec = { ...entry, path: resolve(entry.path), version: APP_VERSION, pid: process.pid, startedAt: new Date().toISOString() };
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
/**
 * A warning when the process serving this review runs a different mrgn than this one: it keeps
 * the code it started with, so fixes from an upgrade do not reach that review until it restarts.
 */
export function versionWarning(rec) {
    if (rec.version === APP_VERSION)
        return undefined;
    return `The review is served by process ${rec.pid}, which runs ${APP_NAME} ${rec.version ?? "older than 0.3.6"}; this is ${APP_NAME} ${APP_VERSION}. Until that process stops, the review runs its older code and its page warns about it. Stop it with \`${APP_NAME} live stop ${rec.pid}\` (your verdicts are kept), then open the file again. If it is an agent's MCP server, restart that agent afterwards.`;
}
/** Compare two versions like 0.6.2: negative when a is older than b. A missing version is the oldest. */
export function compareVersions(a, b) {
    const n = (v) => (v ?? "0").split(/[.-]/).slice(0, 3).map((x) => parseInt(x, 10) || 0);
    const [x, y] = [n(a), n(b)];
    for (let i = 0; i < 3; i++)
        if (x[i] !== y[i])
            return x[i] - y[i];
    return 0;
}
/** Is this review served by older mrgn code than this process runs? */
export function servedByOlder(rec) {
    return compareVersions(rec.version, APP_VERSION) < 0;
}
/**
 * Ask the process serving this review to hand it over (mrgn 0.6.2 and later can). It stops serving
 * it; the verdicts are in the ledger, so this process opens the same review with its own code.
 */
export async function releaseLive(rec) {
    try {
        const r = await fetch(`${rec.api}/release`, { method: "POST", signal: AbortSignal.timeout(3000) });
        return r.ok;
    }
    catch {
        return false;
    }
}
/** Tell the process that handed a review over where it lives now, so its open tabs follow. */
export async function announceMove(rec, url) {
    try {
        await fetch(`${rec.api}/moved`, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ url }), signal: AbortSignal.timeout(3000) });
    }
    catch {
        /* the old tab says it lost the server instead */
    }
}
/** Every review open right now, with the process and version serving it. */
export function listLive() {
    const dir = join(homeDir(), "live");
    if (!existsSync(dir))
        return [];
    const out = [];
    for (const f of readdirSync(dir)) {
        if (!f.endsWith(".json"))
            continue;
        try {
            const rec = JSON.parse(readFileSync(join(dir, f), "utf8"));
            if (alive(rec.pid))
                out.push(rec);
            else
                unlinkSync(join(dir, f));
        }
        catch {
            /* half-written or gone */
        }
    }
    return out;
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
