import { existsSync, mkdirSync, readFileSync, writeFileSync, renameSync } from "node:fs";
import { basename, join } from "node:path";
import { createHash } from "node:crypto";
import { homeDir } from "./queue.js";
import { ledgerPathFor } from "./ledger.js";
import { ReviewSession } from "./session.js";
import { segment } from "./segment.js";
function atomicWrite(path, data) {
    const tmp = `${path}.tmp-${process.pid}`;
    writeFileSync(tmp, data);
    renameSync(tmp, path);
}
export function plansDir() {
    const dir = join(homeDir(), "plans");
    mkdirSync(dir, { recursive: true });
    return dir;
}
/** A readable, stable file name for one agent session's plan: <project>-<agent>-<session>.md. */
export function planFileFor(agent, sessionKey, cwd) {
    const project = (cwd ? basename(cwd) : "plan").replace(/[^A-Za-z0-9._-]+/g, "-").replace(/^-+|-+$/g, "").slice(0, 40) || "plan";
    const key = createHash("sha256").update(`${agent}:${sessionKey}`).digest("hex").slice(0, 8);
    return join(plansDir(), `${project}-${agent}-${key}.md`);
}
const roundsPath = (file) => file.replace(/\.md$/, "") + ".rounds.json";
function readJson(path) {
    try {
        return JSON.parse(readFileSync(path, "utf8"));
    }
    catch {
        return undefined;
    }
}
const words = (t) => new Set(t.toLowerCase().match(/[\p{L}\p{N}]+/gu) ?? []);
/** Word overlap between two statements, 0 to 1. */
export function similarity(a, b) {
    const x = words(a);
    const y = words(b);
    if (!x.size || !y.size)
        return 0;
    let both = 0;
    for (const w of x)
        if (y.has(w))
            both++;
    return both / (x.size + y.size - both);
}
const squash = (t) => t.toLowerCase().replace(/\s+/g, " ").trim();
/** Compare last round's ledger with this round's statements. */
export function compareRounds(prior, now, n, lastComment) {
    const priorIds = new Set(prior.map((e) => e.id));
    const nowIds = new Set(now.map((s) => s.id));
    const changed = now.filter((s) => !priorIds.has(s.id)).map((s) => s.id);
    const fresh = now.filter((s) => !priorIds.has(s.id));
    const best = (text, pool) => {
        let top;
        for (const s of pool) {
            const score = squash(s.text).includes(squash(text)) ? 1 : similarity(text, s.text);
            if (!top || score > top.score)
                top = { id: s.id, score };
        }
        return top;
    };
    // An amendment the agent used word for word is the person's own text: it arrives approved, like a
    // kept statement, and is not counted as new. It may span several statements of the new plan.
    const verbatim = (amendment) => {
        const want = squash(amendment);
        for (let i = 0; i < fresh.length; i++) {
            const run = [];
            let text = "";
            for (let j = i; j < fresh.length && text.length < want.length; j++) {
                text = text ? `${text} ${squash(fresh[j].text)}` : squash(fresh[j].text);
                run.push(fresh[j].id);
                if (text === want)
                    return run;
            }
        }
        return undefined;
    };
    const accepted = [];
    const feedback = [];
    for (const e of prior) {
        if (e.verdict !== "declined" && e.verdict !== "amended" && e.verdict !== "spike")
            continue;
        const item = { verdict: e.verdict, text: e.text, amendment: e.amendment, reason: e.reason, status: "honoured" };
        if (nowIds.has(e.id)) {
            item.status = "ignored";
            item.now = e.id;
        }
        else if (e.verdict === "amended" && verbatim(e.amendment ?? "")) {
            const run = verbatim(e.amendment ?? "");
            accepted.push(...run);
            item.now = run[0];
        }
        else if (e.verdict === "amended") {
            const hit = best(e.amendment ?? "", fresh);
            const near = best(e.text, fresh);
            if (hit && hit.score >= 0.6)
                item.now = hit.id;
            else {
                item.status = "changed";
                if (near && near.score >= 0.3)
                    item.now = near.id;
            }
        }
        else if (e.verdict === "spike") {
            // The question was asked about a statement that has since changed: the person reads the new text.
            const near = best(e.text, fresh);
            item.status = "changed";
            if (near && near.score >= 0.3)
                item.now = near.id;
        }
        else {
            // A declined statement that came back reworded is worth a look; one that is gone is done.
            const near = best(e.text, fresh);
            if (near && near.score >= 0.6) {
                item.status = "changed";
                item.now = near.id;
            }
            else if (near && near.score >= 0.3)
                item.now = near.id; // likely what replaced it: one Enter away
        }
        feedback.push(item);
    }
    const kept = now.filter((s) => prior.some((e) => e.id === s.id && e.verdict === "approved")).map((s) => s.id).concat(accepted);
    return { n, changed: changed.filter((id) => !accepted.includes(id)), kept, feedback, lastComment };
}
/**
 * Write this round's plan into its review file and open the review. A finished last round starts a
 * new round: kept statements stay approved, and everything else, including feedback the agent did
 * not act on, waits for a verdict. An unfinished one (the hook was stopped) resumes where it was.
 */
export function openPlanRound(file, plan) {
    const ledger = readJson(ledgerPathFor(file));
    const rounds = readJson(roundsPath(file)) ?? { rounds: 0 };
    const text = plan.endsWith("\n") ? plan : plan + "\n";
    const same = existsSync(file) && ledger && segment(text).sourceHash === ledger.sourceHash;
    if (ledger && ledger.status !== "finished" && same && rounds.current) {
        // The same proposal again before the person finished: carry on with it.
        const session = ReviewSession.open(file);
        session.round = rounds.current;
        return { session, round: rounds.current };
    }
    atomicWrite(file, text);
    const session = ReviewSession.open(file, { fresh: true });
    const n = rounds.rounds + 1;
    const round = ledger?.status === "finished" ? compareRounds(ledger.statements, session.statements, n, ledger.comment) : { n, changed: [], kept: [], feedback: [] };
    if (round.kept.length)
        session.decide(round.kept, "approved", undefined, undefined);
    session.round = round;
    session.saveLedger();
    atomicWrite(roundsPath(file), JSON.stringify({ rounds: n, current: round }, null, 2) + "\n");
    return { session, round };
}
const quote = (t) => `"${t.replace(/\s+/g, " ").trim()}"`;
/** The person's verdicts as instructions for the agent that wrote the plan. */
export function planFeedback(r, round, toolName) {
    const s = r.summary;
    const tally = [`${s.approved} approved`, s.declined && `${s.declined} declined`, s.amended && `${s.amended} amended`, s.spike && `${s.spike} need research`].filter(Boolean).join(", ");
    const again = new Set(round.feedback.filter((f) => f.status === "ignored" && f.now).map((f) => f.now));
    const where = (e) => (e.headingPath.length ? ` (${e.headingPath.slice(1).join(" > ") || e.headingPath[0]})` : "");
    const tag = (e) => (again.has(e.id) ? " [asked in the last round too]" : "");
    const out = [
        `The person reviewed this plan in mrgn (round ${round.n}): ${tally}. The plan is not approved yet.`,
        `Revise the plan and call ${toolName} again. Keep every approved statement word for word, so the next round shows the person only what changed.`,
    ];
    if (r.comment)
        out.push("", `Overall comment, read this first: ${r.comment}`);
    const declined = r.changes.filter((e) => e.verdict === "declined");
    const amended = r.changes.filter((e) => e.verdict === "amended");
    if (declined.length) {
        out.push("", "Declined: remove these, or replace them in the way the reason asks.");
        for (const e of declined)
            out.push(`- ${quote(e.text)}${where(e)}${tag(e)}`, ...(e.reason ? [`  Reason: ${e.reason}`] : []));
    }
    if (amended.length) {
        out.push("", "Amended: use the person's text instead.");
        for (const e of amended)
            out.push(`- ${quote(e.text)}${where(e)}${tag(e)}`, `  Becomes: ${quote(e.amendment ?? "")}`, ...(e.reason ? [`  Reason: ${e.reason}`] : []));
    }
    if (r.spikes.length) {
        out.push("", "Needs research: find out, then put the answer into the plan or drop the statement.");
        for (const sp of r.spikes.filter((x) => !x.earlier))
            out.push(`- ${quote(sp.text)}${tag({ id: sp.id })}`, `  Question: ${sp.question || "Is this right?"}`);
    }
    const notes = r.notes.filter((e) => e.comment);
    if (notes.length) {
        out.push("", "Notes on statements:");
        for (const e of notes)
            out.push(`- ${quote(e.text)}: ${e.comment}`);
    }
    return out.join("\n");
}
