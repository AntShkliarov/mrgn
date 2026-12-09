import { existsSync, mkdirSync, readFileSync, renameSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { join, resolve } from "node:path";
import { randomBytes } from "node:crypto";
/** mrgn's own folder: ~/.mrgn, or $MRGN_HOME. */
export function homeDir() {
    const dir = process.env.MRGN_HOME ?? join(homedir(), ".mrgn");
    mkdirSync(dir, { recursive: true });
    return dir;
}
/** The queue is one JSON file shared by every agent and terminal on this machine. */
export function queueFile() {
    return join(homeDir(), "queue.json");
}
export function readQueue() {
    const f = queueFile();
    if (!existsSync(f))
        return [];
    try {
        return JSON.parse(readFileSync(f, "utf8")).items ?? [];
    }
    catch {
        return [];
    }
}
function writeQueue(items) {
    const f = queueFile();
    const tmp = `${f}.tmp-${process.pid}`;
    writeFileSync(tmp, JSON.stringify({ items }, null, 2) + "\n");
    renameSync(tmp, f);
}
function update(fn) {
    const items = readQueue();
    fn(items);
    writeQueue(items);
    return items;
}
/** Add files to the queue. A file already waiting keeps its place; its note is updated. */
export function enqueue(paths, by = "cli", note) {
    const added = [];
    update((items) => {
        for (const p of paths) {
            const path = resolve(p);
            if (!existsSync(path))
                throw new Error(`File not found: ${path}`);
            const open = items.find((i) => i.path === path && (i.status === "queued" || i.status === "in_review"));
            if (open) {
                if (note)
                    open.note = note;
                added.push(open);
                continue;
            }
            const item = { id: randomBytes(3).toString("hex"), path, by, note, addedAt: new Date().toISOString(), status: "queued" };
            items.push(item);
            added.push(item);
        }
    });
    return added;
}
/** Remove by queue id or path. Returns how many were removed. */
export function dequeue(keys) {
    let n = 0;
    update((items) => {
        for (const k of keys) {
            const path = resolve(k);
            for (let i = items.length - 1; i >= 0; i--) {
                if (items[i].id === k || items[i].path === path) {
                    items.splice(i, 1);
                    n++;
                }
            }
        }
    });
    return n;
}
export function clearQueue(onlyDone) {
    let n = 0;
    update((items) => {
        const keep = items.filter((i) => onlyDone && (i.status === "queued" || i.status === "in_review"));
        n = items.length - keep.length;
        items.splice(0, items.length, ...keep);
    });
    return n;
}
export function setItem(id, patch) {
    update((items) => {
        const it = items.find((i) => i.id === id);
        if (it)
            Object.assign(it, patch);
    });
}
/** Next item to review. An item left "in_review" by a crashed run is picked up again first. */
export function nextQueued() {
    const items = readQueue();
    return items.find((i) => i.status === "in_review") ?? items.find((i) => i.status === "queued");
}
export function pendingCount() {
    return readQueue().filter((i) => i.status === "queued" || i.status === "in_review").length;
}
