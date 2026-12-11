#!/usr/bin/env node
import { readFileSync, writeFileSync } from "node:fs";
import { basename, resolve } from "node:path";
import { APP_NAME, APP_VERSION } from "./name.js";
import { ReviewSession, readResult, finalizeFile } from "./core/session.js";
import { segment } from "./core/segment.js";
import { ReviewHttp, openBrowser } from "./http.js";
import { enqueue, dequeue, clearQueue, readQueue, setItem, nextQueued, pendingCount, queueFile } from "./core/queue.js";
import { findLive, reachable, waitForResult, versionWarning, servedByOlder, releaseLive, announceMove, listLive } from "./core/live.js";
import { listSpikes, attachFindings, claimSpike, findSpike, brief } from "./core/spikes.js";
const HELP = `${APP_NAME} ${APP_VERSION}: review a Markdown document statement by statement.

Usage
  ${APP_NAME} <file.md> [options]        Open the review stream and wait until it is finished
                                       (joins the review if one is already open for this file)
  ${APP_NAME} review <file.md> [options] Same as above
  ${APP_NAME} segment <file.md>          Print the statements as JSON (id, line, headingPath, text)
  ${APP_NAME} status <file.md> [--wait [seconds]]
                                       Print the last result from <file>.mrgn.json; --wait blocks
                                       until the review finishes, wherever it was opened
  ${APP_NAME} finalize <file.md> [--out clean.md]
                                       Accept all marks and write clean Markdown
  ${APP_NAME} mcp                        Run the MCP server on stdio

Set up your agents
  ${APP_NAME} install [harness...] [--project [dir]] [--no-mcp] [--no-skill] [--no-hook] [--dry-run]
                                       Add the MCP server, the skill and plan review to each
                                       harness: claude, cursor, codex, copilot, vscode, agents.
                                       No names: every harness found on this machine.
                                       --project writes the project's files instead of yours
  ${APP_NAME} uninstall [harness...] [--project [dir]]
  ${APP_NAME} live [--json]               Reviews open right now, with the process and version serving them
  ${APP_NAME} live stop <pid|file.md|--old>
                                       Stop the process serving a review (--old: every one that runs
                                       a different version). Verdicts are kept

Plan review hooks (Claude Code, Cursor, Codex, Copilot CLI)
  ${APP_NAME} hook install <claude|cursor|codex|copilot> [--project <dir>] [--then <mode>]
                                       Only the plan hook; ${APP_NAME} install adds it too
  ${APP_NAME} hook uninstall <claude|cursor|codex|copilot> [--project <dir>]
  ${APP_NAME} hook <claude|cursor|codex|copilot> [--then <mode>]
                                       The hook itself: reads the agent's JSON on stdin. Approve
                                       and the agent goes ahead; anything else goes back to it as
                                       instructions, and the revised plan opens as the next round.
                                       Claude Code only: --then acceptEdits sets the mode after approval

Queue (shared by you and your agents, stored in ~/.mrgn/queue.json)
  ${APP_NAME} queue add <file.md>... [--note "why"] [--by name]
  ${APP_NAME} queue list [--json]
  ${APP_NAME} queue remove <file.md|id>...
  ${APP_NAME} queue clear [--done]       Clear everything, or only finished items
  ${APP_NAME} queue [--watch]            Review every queued document in turn;
                                       --watch keeps waiting for new ones

Spikes (statements that need research before a verdict)
  ${APP_NAME} spikes [file.md] [--status open|claimed|answered] [--json]
                                       Open spikes in one file or in every reviewed document;
                                       also kept in ~/.mrgn/spikes.json
  ${APP_NAME} spike brief <key>          A self-contained research brief for a sub-agent
  ${APP_NAME} spike claim <key> --by <name>
  ${APP_NAME} spike findings <key> --by <name> --text "what you found"   (--text - reads stdin)
                                       The document goes back into the review queue

Review options
  --narratives <file.json>   Statement id -> narrative tag ({"s1abc": "market is saturated"})
  --no-open                  Do not open a browser; print the URL only
  --port <n>                 Port for the local review page (default: random)
  --fresh                    Ignore any earlier review of this file
  --timeout <seconds>        Stop waiting after this long (verdicts so far are kept)
  --mark-on-exit             Also write CriticMarkup into the file if you quit early

Output
  The result JSON goes to stdout; messages go to stderr. A queue run prints an array.
  The file gets CriticMarkup in place ({--declined--}, {~~old~>new~~}, {>>reason<<}),
  and <file>.mrgn.json holds the verdict ledger.

Exit codes
  0  every statement approved
  1  at least one statement declined or amended
  2  review not finished (statements still pending)
  3  error
  4  open spikes: research needed before the remaining verdicts`;
function arg(args, name) {
    const i = args.indexOf(name);
    return i >= 0 ? args[i + 1] : undefined;
}
function print(obj) {
    process.stdout.write(JSON.stringify(obj, null, 2) + "\n");
}
function summaryLine(r) {
    return `${APP_NAME}: ${r.outcome} (${r.summary.approved} approved, ${r.summary.declined} declined, ${r.summary.amended} amended, ${r.summary.spike} spikes, ${r.summary.pending} pending)\n`;
}
/** Wait on a review that another process has open, instead of starting a second one. */
async function joinLive(rec, args) {
    process.stderr.write(`${APP_NAME}: ${rec.path} is already open for review (process ${rec.pid}); joining it\n${APP_NAME}: ${rec.url}\n`);
    const warn = versionWarning(rec);
    if (warn)
        process.stderr.write(`${APP_NAME}: warning: ${warn}\n`);
    if (!args.includes("--no-open"))
        openBrowser(rec.url);
    const timeout = Number(arg(args, "--timeout") ?? 0);
    const r = await Promise.race([waitForResult(rec.path, timeout > 0 ? timeout * 1000 : 2 ** 31 - 1), quitSignal().then(() => readResult(rec.path))]);
    process.stderr.write(summaryLine(r));
    print(r);
    return r.exitCode;
}
async function review(file, args) {
    const rec = findLive(resolve(file));
    let takenFrom;
    if (rec && (await reachable(rec))) {
        // Served by older mrgn code: take the review over, so it runs this version. Verdicts are in the ledger.
        if (servedByOlder(rec) && (await releaseLive(rec))) {
            takenFrom = rec;
            process.stderr.write(`${APP_NAME}: took over the review from process ${rec.pid} (${APP_NAME} ${rec.version}); your verdicts are kept\n`);
        }
        else {
            if (args.includes("--fresh"))
                throw new Error(`${rec.path} is open for review at ${rec.url}. Finish or stop that review before starting over with --fresh.`);
            return joinLive(rec, args);
        }
    }
    const nf = arg(args, "--narratives");
    const narratives = nf ? JSON.parse(readFileSync(nf, "utf8")) : undefined;
    const s = ReviewSession.open(file, { narratives, fresh: args.includes("--fresh") });
    s.saveLedger();
    if (s.statements.length === 0) {
        process.stderr.write("No reviewable statements found.\n");
        print(s.result());
        return 0;
    }
    const http = new ReviewHttp("127.0.0.1", Number(arg(args, "--port") ?? 0));
    await http.start();
    http.add(s);
    const url = http.url(s);
    if (takenFrom)
        await announceMove(takenFrom, url);
    process.stderr.write(`${APP_NAME}: reviewing ${s.statements.length} statements in ${s.path}\n${APP_NAME}: ${url}\n`);
    if (!args.includes("--no-open"))
        openBrowser(url);
    const timeout = Number(arg(args, "--timeout") ?? 0);
    const quit = quitSignal();
    let released = false;
    const handedOver = new Promise((res) => (http.onRelease = () => ((released = true), res())));
    await Promise.race([s.waitFinished(timeout > 0 ? timeout * 1000 : 2 ** 31 - 1), quit, handedOver]);
    if (released) {
        // A newer mrgn took the review over. Keep this server up so open tabs follow it there, and
        // wait for the result the same way as a joined review.
        process.stderr.write(`${APP_NAME}: a newer ${APP_NAME} took this review over; waiting for it to finish there\n`);
        const r = await Promise.race([waitForResult(s.path, timeout > 0 ? timeout * 1000 : 2 ** 31 - 1), quit.then(() => readResult(s.path))]);
        http.close();
        process.stderr.write(summaryLine(r));
        print(r);
        return r.exitCode;
    }
    if (!s.finished && args.includes("--mark-on-exit"))
        writeFileSync(s.path, s.markedDocument());
    http.close();
    const r = s.result();
    process.stderr.write(summaryLine(r));
    print(r);
    return r.exitCode;
}
function quitSignal() {
    return new Promise((res) => {
        process.once("SIGINT", res);
        process.once("SIGTERM", res);
    });
}
async function queueCmd(args) {
    const [sub, ...rest] = args;
    const files = (xs) => {
        const out = [];
        for (let i = 0; i < xs.length; i++) {
            if (xs[i].startsWith("--"))
                i++;
            else
                out.push(xs[i]);
        }
        return out;
    };
    switch (sub) {
        case "add": {
            const f = files(rest);
            if (!f.length)
                throw new Error("Nothing to add. Usage: mrgn queue add <file.md>...");
            const items = enqueue(f, arg(rest, "--by") ?? "cli", arg(rest, "--note"));
            process.stderr.write(`${APP_NAME}: queued ${items.length}; ${pendingCount()} waiting in total\n`);
            return 0;
        }
        case "list":
        case "ls": {
            const items = readQueue();
            if (rest.includes("--json"))
                print(items);
            else if (!items.length)
                process.stdout.write("The queue is empty.\n");
            else
                for (const i of items)
                    process.stdout.write(`${i.id}  ${i.status.padEnd(9)} ${(i.outcome ?? "").padEnd(17)} ${i.path}  (by ${i.by}${i.note ? `: ${i.note}` : ""})\n`);
            return 0;
        }
        case "remove":
        case "rm": {
            const n = dequeue(files(rest));
            process.stderr.write(`${APP_NAME}: removed ${n}\n`);
            return 0;
        }
        case "clear": {
            const n = clearQueue(rest.includes("--done"));
            process.stderr.write(`${APP_NAME}: cleared ${n}\n`);
            return 0;
        }
        case "path":
            process.stdout.write(queueFile() + "\n");
            return 0;
        case undefined:
        case "run":
        case "review":
            return runQueue(sub ? rest : args);
        default:
            if (sub.startsWith("--"))
                return runQueue(args);
            throw new Error(`Unknown queue command: ${sub}`);
    }
}
async function runQueue(args) {
    const watch = args.includes("--watch");
    const http = new ReviewHttp("127.0.0.1", Number(arg(args, "--port") ?? 0));
    const results = [];
    let current;
    const provider = () => {
        if (current && !current.s.finished)
            return current.s;
        if (current) {
            const r = current.s.result();
            setItem(current.id, { status: "done", outcome: r.outcome, doneAt: new Date().toISOString() });
            results.push({ queueId: current.id, by: current.by, note: current.note, ...r });
            process.stderr.write(`${APP_NAME}: ${r.outcome}: ${r.file}\n`);
            current = undefined;
        }
        for (;;) {
            const it = nextQueued();
            if (!it)
                return undefined;
            try {
                const s = ReviewSession.open(it.path);
                s.saveLedger();
                setItem(it.id, { status: "in_review" });
                http.add(s, true);
                current = { s, id: it.id, by: it.by, note: it.note };
                return s;
            }
            catch {
                setItem(it.id, { status: "missing" });
            }
        }
    };
    http.queueProvider = provider;
    http.queueInfo = () => ({ position: results.length + 1, total: results.length + pendingCount() });
    // The loop opens the next document as soon as one finishes, so "waiting" includes the one in review.
    http.queuePeek = (done) => {
        const waiting = readQueue().filter((i) => (i.status === "queued" || i.status === "in_review") && resolve(i.path) !== done);
        return waiting[0] ? { file: basename(waiting[0].path), waiting: waiting.length } : undefined;
    };
    http.watch = watch;
    await http.start();
    if (!provider() && !watch) {
        process.stderr.write(`${APP_NAME}: the queue is empty\n`);
        http.close();
        print([]);
        return 0;
    }
    process.stderr.write(`${APP_NAME}: working through the queue (${pendingCount()} waiting)\n${APP_NAME}: ${http.queueUrl()}\n`);
    if (!args.includes("--no-open"))
        openBrowser(http.queueUrl());
    const quit = quitSignal().then(() => "quit");
    for (;;) {
        const s = provider();
        if (!s) {
            if (!watch)
                break;
            const r = await Promise.race([new Promise((res) => setTimeout(res, 2000)), quit]);
            if (r === "quit")
                break;
            continue;
        }
        const r = await Promise.race([s.waitFinished(2 ** 31 - 1), quit]);
        if (r === "quit")
            break;
    }
    // Let the open page load the "queue empty" screen before the server goes away.
    await new Promise((res) => setTimeout(res, 1500));
    http.close();
    print(results);
    const codes = results.map((r) => r.exitCode);
    return current && !current.s.finished ? 2 : codes.includes(2) ? 2 : codes.includes(1) ? 1 : 0;
}
function findingsText(args) {
    const t = arg(args, "--text");
    if (t === undefined)
        throw new Error('Missing --text. Use --text "..." or --text - to read stdin.');
    return t === "-" ? readFileSync(0, "utf8") : t;
}
const STATUSES = ["open", "claimed", "answered"];
function spikesCmd(args) {
    const file = args[0] && !args[0].startsWith("--") ? args[0] : undefined;
    const st = arg(args, "--status");
    if (st && !STATUSES.includes(st))
        throw new Error(`--status must be one of ${STATUSES.join(", ")}`);
    const spikes = listSpikes(file, st);
    if (args.includes("--json"))
        return print(spikes), 0;
    if (!spikes.length)
        return process.stdout.write("No open spikes.\n"), 0;
    let last = "";
    for (const sp of spikes) {
        if (sp.file !== last)
            process.stdout.write(`${(last = sp.file)}\n`);
        const who = sp.status === "claimed" ? ` by ${sp.claim?.by}` : sp.status === "answered" ? ` by ${sp.findings?.by}` : "";
        process.stdout.write(`  ${sp.key}  ${(sp.status + who).padEnd(22)} line ${sp.line}: ${sp.text}\n  ${" ".repeat(sp.key.length)}  ? ${sp.question || "(no question)"}\n`);
    }
    return 0;
}
function spikeCmd(args) {
    const [sub, key] = args;
    const usage = 'Usage: mrgn spike <show|claim|findings> <key> [--by name] [--text "..."]';
    if (!sub || !key)
        throw new Error(usage);
    const by = arg(args, "--by") ?? "cli";
    switch (sub) {
        case "show":
        case "brief":
            if (args.includes("--json"))
                print(findSpike(key));
            else
                process.stdout.write(brief(findSpike(key)) + "\n");
            return 0;
        case "claim":
            print(claimSpike(key, by, args.includes("--force")));
            return 0;
        case "findings": {
            const r = attachFindings({ key }, findingsText(args), by);
            process.stderr.write(`${APP_NAME}: findings attached to ${key}; ${r.queued.path} is back in the review queue\n`);
            print(r);
            return 0;
        }
        default:
            throw new Error(usage);
    }
}
async function installCmd(args, remove) {
    const m = await import("./install.js");
    const names = [];
    for (let i = 0; i < args.length; i++) {
        if (args[i] === "--project") {
            if (args[i + 1] && !args[i + 1].startsWith("--"))
                i++;
            continue;
        }
        if (!args[i].startsWith("--"))
            names.push(args[i]);
    }
    const unknown = names.filter((n) => !m.HARNESSES.includes(n));
    if (unknown.length)
        throw new Error(`Unknown harness ${unknown.join(", ")}. Pick from: ${m.HARNESSES.join(", ")}`);
    const harnesses = (names.length ? names : m.detectHarnesses());
    const project = args.includes("--project") ? (arg(args, "--project") && !arg(args, "--project").startsWith("--") ? arg(args, "--project") : process.cwd()) : undefined;
    const parts = ["mcp", "skill", "hook"].filter((p) => !args.includes(`--no-${p}`));
    const dryRun = args.includes("--dry-run");
    const { steps, errors } = m.install(harnesses, { project, parts: [...parts], dryRun, remove });
    const what = { mcp: "MCP server", skill: "skill", hook: "plan review hook" };
    const out = [];
    for (const h of harnesses) {
        const mine = steps.filter((s) => s.harness === h);
        const shared = h !== "claude" && parts.includes("skill") && !mine.some((s) => s.part === "skill") && m.partsFor(h).includes("skill");
        if (!mine.length && !shared)
            continue;
        out.push(m.HARNESS_NAMES[h]);
        for (const s of mine) {
            const verb = remove ? (s.changed ? "removed from" : "not in") : s.changed ? (dryRun ? "would be added to" : s.note === "updated" ? "updated in" : "added to") : s.note === "custom" ? "kept your own entry in" : "already in";
            out.push(`  ${what[s.part].padEnd(17)} ${verb} ${s.path}`);
        }
        if (shared)
            out.push(`  ${"skill".padEnd(17)} shared with the harnesses above (${m.skillDir(h, project)})`);
    }
    for (const e of errors)
        out.push(`! ${e}`);
    if (!remove && !dryRun && steps.some((s) => s.changed)) {
        out.push("", "Restart the agents to pick it up.");
        if (steps.some((s) => s.harness === "codex" && s.part === "hook" && s.changed))
            out.push("Codex asks you to trust a new hook once: run /hooks in Codex.");
        if (steps.some((s) => s.part === "hook" && s.changed))
            out.push("Plan review opens the next time an agent proposes a plan.");
    }
    process.stderr.write(out.join("\n") + "\n");
    return errors.length ? 3 : 0;
}
/** Reviews open right now, and a way to stop the process behind one (for example one running old code). */
async function liveCmd(args) {
    const [sub, target] = args;
    const recs = listLive();
    if (sub === "stop") {
        if (!target)
            throw new Error(`Usage: ${APP_NAME} live stop <pid|file.md|--old>`);
        const old = target === "--old";
        const hits = recs.filter((r) => (old ? r.version !== APP_VERSION : String(r.pid) === target || r.path === resolve(target)));
        const pids = [...new Set(hits.map((r) => r.pid))];
        if (!pids.length) {
            process.stderr.write(`${APP_NAME}: no open review matches ${target}\n`);
            return old ? 0 : 3;
        }
        for (const pid of pids) {
            try {
                process.kill(pid, "SIGTERM");
                const files = hits.filter((r) => r.pid === pid).map((r) => r.path);
                process.stderr.write(`${APP_NAME}: stopped process ${pid} (${APP_NAME} ${hits.find((r) => r.pid === pid)?.version ?? "older than 0.3.6"}), which served ${files.join(", ")}\n`);
            }
            catch (e) {
                process.stderr.write(`${APP_NAME}: could not stop process ${pid}: ${e?.message ?? e}\n`);
            }
        }
        process.stderr.write(`${APP_NAME}: verdicts are kept; open the file again to continue. If an agent's MCP server was stopped, restart that agent.\n`);
        return 0;
    }
    if (args.includes("--json")) {
        print(recs);
        return 0;
    }
    if (!recs.length) {
        process.stderr.write(`${APP_NAME}: no reviews open\n`);
        return 0;
    }
    for (const r of recs) {
        const stale = r.version !== APP_VERSION ? `  <- ${APP_NAME} ${r.version ?? "older than 0.3.6"}, this is ${APP_VERSION}` : "";
        process.stdout.write(`${r.path}\n  process ${r.pid}  ${r.url}${stale}\n`);
    }
    if (recs.some((r) => r.version !== APP_VERSION))
        process.stdout.write(`\nStop the ones on older code: ${APP_NAME} live stop --old\n`);
    return 0;
}
async function hookCmd(args) {
    const { AGENTS, AGENT_NAMES, runHook, installHook, uninstallHook, hookCommand } = await import("./hooks.js");
    const [sub, maybe] = args;
    const agentOf = (a) => {
        if (!a || !AGENTS.includes(a))
            throw new Error(`Name the agent: ${APP_NAME} hook ${sub ?? "install"} <${AGENTS.join("|")}>`);
        return a;
    };
    if (sub === "install" || sub === "uninstall") {
        const agent = agentOf(maybe);
        const project = args.includes("--project") ? (arg(args, "--project") && !arg(args, "--project").startsWith("--") ? arg(args, "--project") : process.cwd()) : undefined;
        const then = arg(args, "--then");
        if (then && agent !== "claude")
            throw new Error("--then is for Claude Code only");
        const r = sub === "install" ? installHook(agent, { project, command: hookCommand(agent, then ? `--then ${then}` : "") }) : uninstallHook(agent, { project });
        const who = AGENT_NAMES[agent];
        process.stderr.write(sub === "install"
            ? r.changed
                ? `${APP_NAME}: plan review hook added to ${r.path}\n${APP_NAME}: ${who} now opens every plan in mrgn before it builds. Restart ${who} to pick it up.\n`
                : `${APP_NAME}: the hook is already in ${r.path}\n`
            : r.changed
                ? `${APP_NAME}: plan review hook removed from ${r.path}\n`
                : `${APP_NAME}: no mrgn hook in ${r.path}\n`);
        return 0;
    }
    const agent = agentOf(sub);
    const raw = readFileSync(0, "utf8");
    let input = {};
    try {
        input = raw.trim() ? JSON.parse(raw) : {};
    }
    catch {
        throw new Error("The hook expects the agent's JSON on stdin");
    }
    const out = await runHook(agent, input, args.slice(1));
    if (out)
        process.stdout.write(out + "\n");
    return 0;
}
async function main(argv) {
    const [cmd, ...rest] = argv;
    if (!cmd || cmd === "-h" || cmd === "--help" || cmd === "help") {
        process.stdout.write(HELP + "\n");
        return cmd ? 0 : 3;
    }
    if (cmd === "-v" || cmd === "--version") {
        process.stdout.write(APP_VERSION + "\n");
        return 0;
    }
    if (cmd === "mcp") {
        const { runMcp } = await import("./mcp.js");
        await runMcp();
        return -1; // keep running
    }
    const needFile = (f) => {
        if (!f || f.startsWith("--"))
            throw new Error(`Missing file. Run ${APP_NAME} --help.`);
        return f;
    };
    switch (cmd) {
        case "queue":
        case "q":
            return queueCmd(rest);
        case "review":
            return review(needFile(rest[0]), rest.slice(1));
        case "segment": {
            const seg = segment(readFileSync(resolve(needFile(rest[0])), "utf8"));
            print(seg.statements.map((s) => ({ id: s.id, line: s.line, headingPath: s.headingPath, text: s.text })));
            return 0;
        }
        case "hook":
            return hookCmd(rest);
        case "live":
            return liveCmd(rest);
        case "install":
        case "setup":
            return installCmd(rest, false);
        case "uninstall":
            return installCmd(rest, true);
        case "spikes":
            return spikesCmd(rest);
        case "spike":
            return spikeCmd(rest);
        case "findings": {
            // Older form: mrgn findings <file.md> <id> --text "..."
            const file = needFile(rest[0]);
            const id = rest[1];
            if (!id || id.startsWith("--"))
                throw new Error('Usage: mrgn spike findings <key> --text "..."');
            const r = attachFindings({ file, id }, findingsText(rest), arg(rest, "--by") ?? "cli");
            process.stderr.write(`${APP_NAME}: findings attached; ${r.queued.path} is back in the review queue\n`);
            print(r);
            return 0;
        }
        case "status": {
            const file = needFile(rest[0]);
            const w = rest.indexOf("--wait");
            const secs = w >= 0 ? Number(/^\d+$/.test(rest[w + 1] ?? "") ? rest[w + 1] : 0) : -1;
            const r = secs < 0 ? readResult(file) : await waitForResult(resolve(file), secs > 0 ? secs * 1000 : 2 ** 31 - 1);
            print(r);
            return r.exitCode;
        }
        case "finalize": {
            const out = finalizeFile(needFile(rest[0]), arg(rest, "--out"));
            process.stderr.write(`${APP_NAME}: clean Markdown written to ${out}\n`);
            return 0;
        }
        default:
            return review(cmd, rest);
    }
}
main(process.argv.slice(2)).then((code) => {
    if (code >= 0)
        process.exit(code);
}, (e) => {
    process.stderr.write(`${APP_NAME}: ${e?.message ?? e}\n`);
    process.exit(3);
});
