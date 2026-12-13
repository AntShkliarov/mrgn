import { createServer } from "node:http";
import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { dirname, join } from "node:path";
import { spawn } from "node:child_process";
import { ConflictError } from "./core/session.js";
import { VERDICTS } from "./core/ledger.js";
import { registerLive, unregisterLive } from "./core/live.js";
import { APP_VERSION } from "./name.js";
const here = dirname(fileURLToPath(import.meta.url));
/**
 * The single-file review UI, built by `npm run build:ui`. Read when the process starts, so a
 * long-running server keeps serving the page that matches its own code even after an upgrade
 * replaces the files on disk.
 */
const page = (file) => readFileSync(join(here, file), "utf8").replaceAll("%%MRGN_VERSION%%", APP_VERSION);
const uiPage = page("ui.html");
/** The page for MCP Apps hosts, with the MCP Apps SDK. */
export function uiHtml() {
    return uiPage;
}
/** The page for browser tabs: the same app without the SDK, which only an MCP host uses. */
const webPage = page("ui-web.html");
let mermaidJs;
export function uiWebHtml() {
    return webPage;
}
function body(req) {
    return new Promise((res, rej) => {
        let data = "";
        req.on("data", (c) => {
            data += c;
            if (data.length > 5_000_000)
                rej(new Error("Body too large"));
        });
        req.on("end", () => {
            try {
                res(data ? JSON.parse(data) : {});
            }
            catch (e) {
                rej(e);
            }
        });
    });
}
function send(res, code, payload, type = "application/json") {
    res.writeHead(code, { "content-type": type, "cache-control": "no-store" });
    res.end(typeof payload === "string" ? payload : JSON.stringify(payload));
}
/** A local web server that serves review sessions at /s/<id>. One per process. */
export class ReviewHttp {
    host;
    wantedPort;
    server;
    sessions = new Map();
    port = 0;
    /** Set when working through the queue: returns the session to show now, or nothing when the queue is empty. */
    queueProvider;
    queueInfo;
    /** The next document waiting after the one in review, for the page that just finished one. */
    queuePeek;
    /** Queue page keeps polling for new documents instead of saying it is done. */
    watch = false;
    queueIds = new Set();
    /** Sessions handed over to another process, with the address their page moved to. */
    moved = new Map();
    released = new Set();
    /** Called when another (newer) mrgn takes a session over; the owner stops waiting on it. */
    onRelease;
    constructor(host = "127.0.0.1", wantedPort = 0) {
        this.host = host;
        this.wantedPort = wantedPort;
    }
    /** Stop serving a session, for example one replaced by a fresh review of the same file. Its tab then says it lost the server. */
    remove(s) {
        if (!this.sessions.delete(s.id))
            return;
        this.queueIds.delete(s.id);
        unregisterLive(s.path, s.id);
    }
    /** Serve a session. Call after start(): the review is recorded as live so other agents can join it. */
    add(s, fromQueue = false) {
        const first = !this.sessions.has(s.id);
        this.sessions.set(s.id, s);
        if (fromQueue)
            this.queueIds.add(s.id);
        if (!this.port || s.finished)
            return;
        try {
            registerLive({ path: s.path, url: this.url(s), api: `http://${this.host}:${this.port}/api/s/${s.id}`, sessionId: s.id });
        }
        catch {
            /* joining is a convenience; the review works without it */
        }
        if (first)
            s.onFinish(() => unregisterLive(s.path, s.id));
    }
    queueUrl() {
        return `http://${this.host}:${this.port}/queue`;
    }
    async start() {
        if (this.server)
            return;
        this.server = createServer((req, res) => {
            this.handle(req, res).catch((e) => send(res, e instanceof ConflictError ? 409 : 400, { error: String(e?.message ?? e), conflict: e instanceof ConflictError || undefined }));
        });
        await new Promise((res, rej) => {
            this.server.once("error", rej);
            this.server.listen(this.wantedPort, this.host, () => res());
        });
        this.port = this.server.address().port;
    }
    url(s) {
        return `http://${this.host}:${this.port}/s/${s.id}`;
    }
    close() {
        for (const s of this.sessions.values())
            unregisterLive(s.path, s.id);
        this.server?.close();
        this.server = undefined;
    }
    async handle(req, res) {
        const u = new URL(req.url ?? "/", "http://x");
        if (u.pathname === "/favicon.ico")
            return void res.writeHead(204).end();
        // Mermaid, for drawing diagrams; the page loads it only when a document has one.
        if (u.pathname === "/vendor/mermaid.min.js" && req.method === "GET") {
            try {
                mermaidJs ??= readFileSync(join(here, "vendor/mermaid.min.js"));
            }
            catch {
                return void res.writeHead(404).end();
            }
            return void res.writeHead(200, { "content-type": "text/javascript; charset=utf-8", "cache-control": "max-age=86400" }).end(mermaidJs);
        }
        if (u.pathname === "/queue/next" && req.method === "GET")
            return send(res, 200, this.queuePeek?.(u.searchParams.get("done") ?? "") ?? {});
        if (u.pathname === "/queue" && req.method === "GET") {
            const next = this.queueProvider?.();
            if (next) {
                res.writeHead(302, { location: `/s/${next.id}`, "cache-control": "no-store" });
                return void res.end();
            }
            return send(res, 200, uiWebHtml().replace("<!--BOOT-->", `<script>window.__MRGN_BOOT__=${JSON.stringify({ empty: true, watch: this.watch })}</script>`), "text/html; charset=utf-8");
        }
        const page = /^\/s\/([a-f0-9]+)\/?$/.exec(u.pathname);
        if (page && req.method === "GET") {
            const s = this.sessions.get(page[1]);
            const to = this.moved.get(page[1]);
            if (!s && to) {
                res.writeHead(302, { location: to, "cache-control": "no-store" });
                return void res.end();
            }
            if (!s)
                return send(res, 404, "Review session not found. It may have ended.", "text/plain");
            const boot = `<script>window.__MRGN_BOOT__=${JSON.stringify({ api: `/api/s/${s.id}`, queue: this.queueIds.has(s.id) ? this.queueInfo?.() ?? true : undefined })}</script>`;
            return send(res, 200, uiWebHtml().replace("<!--BOOT-->", boot), "text/html; charset=utf-8");
        }
        const api = /^\/api\/s\/([a-f0-9]+)\/(state|decide|finish|cursor|comment|release|moved)$/.exec(u.pathname);
        if (!api)
            return send(res, 404, { error: "Not found" });
        if (api[2] === "moved" && req.method === "POST") {
            // The process that took this review over says where it lives now, so open tabs can follow it.
            if (!this.released.has(api[1]))
                return send(res, 404, { error: "Session not found" });
            const b = await body(req);
            if (typeof b.url === "string" && /^http:\/\/127\.0\.0\.1:\d+\/s\/[a-f0-9]+$/.test(b.url))
                this.moved.set(api[1], b.url);
            return send(res, 200, { ok: true });
        }
        const movedTo = this.moved.get(api[1]);
        if (movedTo)
            return send(res, 410, { error: "This review moved to a newer mrgn", movedTo });
        const s = this.sessions.get(api[1]);
        if (!s)
            return send(res, 404, { error: "Session not found" });
        if (api[2] === "release" && req.method === "POST") {
            // Another mrgn takes this review over (it runs newer code). Stop serving it here; verdicts are
            // all in the ledger, so the new process picks up where this one left off.
            this.remove(s);
            this.released.add(s.id);
            send(res, 200, { ok: true, released: true });
            this.onRelease?.(s);
            return;
        }
        if (api[2] === "state")
            return send(res, 200, s.uiState());
        if (req.method !== "POST")
            return send(res, 405, { error: "POST only" });
        const b = await body(req);
        if (api[2] === "comment") {
            if (b.id)
                s.comment(String(b.id), String(b.text ?? ""), typeof b.expect === "string" ? b.expect : undefined);
            else
                s.setDocComment(String(b.text ?? ""));
            return send(res, 200, { ok: true });
        }
        if (api[2] === "cursor") {
            s.setCursor(String(b.id));
            return send(res, 200, { ok: true });
        }
        if (api[2] === "decide") {
            if (!VERDICTS.includes(b.verdict))
                throw new Error("verdict must be one of " + VERDICTS.join(", "));
            s.decide(Array.isArray(b.ids) ? b.ids : [b.id], b.verdict, b.amendment, b.reason, Array.isArray(b.expect) ? b.expect : undefined);
            return send(res, 200, s.uiState());
        }
        if (typeof b.comment === "string")
            s.setDocComment(b.comment);
        s.finish();
        return send(res, 200, s.uiState());
    }
}
/** Open a URL in the default browser. Best effort; the URL is printed too. */
export function openBrowser(url) {
    const cmd = process.platform === "darwin" ? "open" : process.platform === "win32" ? "cmd" : "xdg-open";
    const args = process.platform === "win32" ? ["/c", "start", "", url] : [url];
    try {
        const p = spawn(cmd, args, { stdio: "ignore", detached: true });
        p.on("error", () => { });
        p.unref();
    }
    catch {
        /* no browser available: the caller prints the URL */
    }
}
