import { existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { APP_NAME } from "./name.js";
import { ReviewHttp, openBrowser } from "./http.js";
import { openPlanRound, planFileFor, planFeedback, plansDir } from "./core/plan.js";
export const AGENTS = ["claude", "cursor", "codex", "copilot"];
export const AGENT_NAMES = { claude: "Claude Code", cursor: "Cursor", codex: "Codex", copilot: "Copilot CLI" };
/** Codex keeps its settings in $CODEX_HOME, ~/.codex by default. */
export const codexHome = () => process.env.CODEX_HOME || join(homedir(), ".codex");
/** Copilot CLI keeps its settings in $COPILOT_HOME, ~/.copilot by default. */
export const copilotHome = () => process.env.COPILOT_HOME || join(homedir(), ".copilot");
/** How long the agent waits for the review before giving up on the hook: one day. */
const HOOK_TIMEOUT = 86400;
function arg(args, name) {
    const i = args.indexOf(name);
    return i >= 0 ? args[i + 1] : undefined;
}
function str(v) {
    return typeof v === "string" && v.trim() ? v : undefined;
}
/** The plan's Markdown from the hook's input, wherever the agent put it. */
export function planFrom(agent, input) {
    const ti = input?.tool_input ?? {};
    if (agent === "claude") {
        const plan = str(ti.plan);
        if (plan)
            return plan;
        const p = str(ti.planFilePath);
        return p && existsSync(p) ? readFileSync(p, "utf8") : undefined;
    }
    if (agent === "codex")
        return codexPlan(input);
    if (agent === "copilot")
        return copilotPlan(input);
    // Cursor's plan tool: the plan body, with its name and overview when they are separate fields.
    const body = str(ti.plan) ?? str(ti.content) ?? str(ti.markdown) ?? str(ti.text);
    if (!body)
        return undefined;
    const name = str(ti.name) ?? str(ti.title);
    const overview = str(ti.overview);
    const head = [name && !/^\s*#/.test(body) ? `# ${name.trim()}` : "", overview && !body.includes(overview.trim()) ? overview.trim() : ""].filter(Boolean);
    return head.length ? `${head.join("\n\n")}\n\n${body}` : body;
}
/**
 * Codex: the plan is the <proposed_plan> block of the message that ended the turn. In plan mode a
 * message without the block still counts when it is laid out like a plan (it has a heading).
 */
export function codexPlan(input) {
    const msg = str(input?.last_assistant_message);
    if (!msg)
        return undefined;
    const m = /<proposed_plan>([\s\S]*?)(?:<\/proposed_plan>|$)/.exec(msg);
    if (m)
        return str(m[1].trim());
    return input?.permission_mode === "plan" && /^#{1,3}\s+\S/m.test(msg) ? msg : undefined;
}
/** Copilot CLI: the arguments of exit_plan_mode, which may arrive as a JSON string. */
function copilotArgs(input) {
    const a = input?.toolArgs ?? input?.tool_input ?? {};
    if (typeof a !== "string")
        return a;
    try {
        return JSON.parse(a);
    }
    catch {
        return { summary: a };
    }
}
/** Copilot CLI writes the plan to plan.md in the session's state folder before it calls exit_plan_mode. */
export function copilotPlan(input) {
    const id = str(input?.sessionId) ?? str(input?.session_id);
    if (id && !/[\\/]|\.\./.test(id)) {
        const p = join(copilotHome(), "session-state", id, "plan.md");
        if (existsSync(p)) {
            const plan = str(readFileSync(p, "utf8"));
            if (plan)
                return plan;
        }
    }
    const a = copilotArgs(input);
    const p = str(a.planFilePath) ?? str(a.plan_path);
    if (p && existsSync(p))
        return str(readFileSync(p, "utf8"));
    return str(a.plan) ?? str(a.content) ?? str(a.summary);
}
/** Is this hook call about a plan at all? Anything else passes through untouched. */
export function isPlanCall(agent, input) {
    const tool = String(input?.tool_name ?? input?.toolName ?? "");
    if (agent === "claude")
        return tool === "ExitPlanMode";
    if (agent === "codex")
        return (input?.hook_event_name ?? "Stop") === "Stop" && codexPlan(input) !== undefined;
    if (agent === "copilot")
        return COPILOT_PLAN_TOOL.test(tool);
    return CURSOR_PLAN_TOOL.test(tool);
}
/** Copilot CLI's tool for leaving plan mode. */
const COPILOT_PLAN_TOOL = /^(exit_plan_mode|ExitPlanMode)$/;
/** Cursor's plan tool. Exact names only: an MCP tool with "plan" in its name is not a plan to review. */
const CURSOR_PLAN_TOOL = /^(CreatePlan|create_plan)$/;
function sessionKey(agent, input) {
    return String((agent === "cursor" ? input?.conversation_id : undefined) ?? input?.session_id ?? input?.sessionId ?? input?.transcript_path ?? "default");
}
function cwdOf(input) {
    return str(input?.cwd) ?? (Array.isArray(input?.workspace_roots) ? str(input.workspace_roots[0]) : undefined);
}
/** No decision: the agent asks the person the usual way. */
function passThrough(agent) {
    return agent === "cursor" ? JSON.stringify({ permission: "allow" }) : "";
}
/** What the agent has to do to put the revised plan in front of the person again. */
function resubmit(agent, input) {
    if (agent === "claude")
        return "call ExitPlanMode again";
    if (agent === "codex")
        return "end your turn with the revised plan in a <proposed_plan> block again";
    if (agent === "copilot")
        return "update plan.md and call exit_plan_mode again";
    return `call ${String(input?.tool_name ?? "the plan tool")} again`;
}
/**
 * Run one hook call: read the agent's JSON on stdin, review the plan, print the decision.
 * Returns what to print on stdout.
 */
export async function runHook(agent, input, args = []) {
    // The last call is kept, so a hook that does nothing can be checked against what the agent sent.
    try {
        writeFileSync(join(plansDir(), `last-${agent}-hook.json`), JSON.stringify(input, null, 2) + "\n");
    }
    catch {
        /* only a debugging aid */
    }
    if (!isPlanCall(agent, input))
        return passThrough(agent);
    const plan = planFrom(agent, input);
    if (!plan) {
        process.stderr.write(`${APP_NAME}: no plan text in the ${input?.tool_name ?? input?.toolName} call; leaving it to the agent\n`);
        return passThrough(agent);
    }
    const file = planFileFor(agent, sessionKey(agent, input), cwdOf(input));
    const { session, round } = openPlanRound(file, plan);
    if (session.statements.length === 0)
        return passThrough(agent);
    const http = new ReviewHttp("127.0.0.1", Number(arg(args, "--port") ?? 0));
    await http.start();
    http.add(session);
    const url = http.url(session);
    process.stderr.write(`${APP_NAME}: plan review, round ${round.n}: ${session.statements.length} statements\n${APP_NAME}: ${url}\n`);
    if (!args.includes("--no-open") && !process.env.MRGN_NO_OPEN)
        openBrowser(url);
    const timeout = Number(arg(args, "--timeout") ?? 0);
    const quit = new Promise((res) => {
        process.once("SIGINT", res);
        process.once("SIGTERM", res);
    });
    await Promise.race([session.waitFinished(timeout > 0 ? timeout * 1000 : 2 ** 31 - 1), quit]);
    // Let the page show the receipt before the server goes away.
    if (session.finished)
        await new Promise((res) => setTimeout(res, 800));
    http.close();
    const r = session.result();
    process.stderr.write(`${APP_NAME}: plan ${r.outcome}\n`);
    if (!session.finished || r.outcome === "incomplete")
        return passThrough(agent);
    if (r.outcome === "approved") {
        if (agent === "cursor")
            return JSON.stringify({ permission: "allow" });
        if (agent === "copilot")
            return JSON.stringify({ permissionDecision: "allow" });
        if (agent === "codex")
            return "";
        const mode = arg(args, "--then");
        return JSON.stringify({
            hookSpecificOutput: {
                hookEventName: "PermissionRequest",
                decision: {
                    behavior: "allow",
                    updatedInput: input?.tool_input ?? {},
                    ...(mode ? { updatedPermissions: [{ type: "setMode", mode, destination: "session" }] } : {}),
                },
            },
        });
    }
    const message = planFeedback(r, round, resubmit(agent, input));
    if (agent === "codex")
        return JSON.stringify({ decision: "block", reason: message });
    if (agent === "copilot")
        return JSON.stringify({ permissionDecision: "deny", permissionDecisionReason: message });
    if (agent === "cursor")
        return JSON.stringify({ permission: "deny", user_message: `${APP_NAME}: plan sent back with your verdicts (round ${round.n})`, agent_message: message });
    return JSON.stringify({ hookSpecificOutput: { hookEventName: "PermissionRequest", decision: { behavior: "deny", message } } });
}
/** Where the hook goes: the agent's settings for this user, or for one project. */
export function hookSettingsPath(agent, project) {
    const root = project ? resolve(project) : homedir();
    if (agent === "claude")
        return join(root, ".claude", "settings.json");
    if (agent === "cursor")
        return join(root, ".cursor", "hooks.json");
    // Codex and Copilot CLI read a hooks file of mrgn's own beside any others.
    if (agent === "codex")
        return project ? join(root, ".codex", "hooks.json") : join(codexHome(), "hooks.json");
    return project ? join(root, ".github", "hooks", "mrgn.json") : join(copilotHome(), "hooks", "mrgn.json");
}
const isOurs = (h) => {
    const c = h?.command ?? h?.bash;
    return typeof c === "string" && /\bmrgn\b.*\bhook\b/.test(c);
};
/** The event the hook listens on, in the agent's own spelling, and whether entries nest hooks in groups. */
const SHAPE = {
    claude: { event: "PermissionRequest", grouped: true },
    codex: { event: "Stop", grouped: true },
    cursor: { event: "preToolUse", grouped: false },
    copilot: { event: "preToolUse", grouped: false },
};
function entry(agent, command) {
    if (agent === "claude")
        return { matcher: "ExitPlanMode", hooks: [{ type: "command", command, timeout: HOOK_TIMEOUT }] };
    if (agent === "codex")
        return { hooks: [{ type: "command", command, timeout: HOOK_TIMEOUT, statusMessage: "Waiting for your review in mrgn" }] };
    if (agent === "cursor")
        return { command, matcher: "^(CreatePlan|create_plan)$", timeout: HOOK_TIMEOUT };
    return { type: "command", bash: command, powershell: command, matcher: "exit_plan_mode", timeoutSec: HOOK_TIMEOUT, comment: "mrgn: review the plan before Copilot builds it" };
}
function readJson(path) {
    if (!existsSync(path))
        return {};
    const raw = readFileSync(path, "utf8");
    try {
        return raw.trim() ? JSON.parse(raw) : {};
    }
    catch {
        throw new Error(`${path} is not valid JSON; fix it, then run this again`);
    }
}
/** The command an agent runs for the hook: mrgn when it is installed, npx when this run came through npx. */
export function hookCommand(agent, extra = "") {
    const viaNpx = /[\\/]_npx[\\/]/.test(process.argv[1] ?? "");
    return `${viaNpx ? "npx -y @mrgn/cli" : "mrgn"} hook ${agent}${extra ? ` ${extra}` : ""}`;
}
/** Nothing but a version number and empty lists or tables: the file holds no settings any more. */
export function isEmptyConfig(cfg) {
    return Object.entries(cfg ?? {}).every(([k, v]) => k === "version" || (v !== null && typeof v === "object" && Object.keys(v).length === 0));
}
/** Add the hook to the agent's settings, keeping everything else. Running it twice changes nothing. */
export function installHook(agent, opts = {}) {
    const path = hookSettingsPath(agent, opts.project);
    const cfg = readJson(path);
    const command = opts.command ?? `mrgn hook ${agent}`;
    const { event, grouped } = SHAPE[agent];
    if (agent === "cursor" || agent === "copilot")
        cfg.version ??= 1;
    cfg.hooks ??= {};
    const list = (cfg.hooks[event] ??= []);
    if (list.some((g) => (grouped ? (g.hooks ?? []).some(isOurs) : isOurs(g))))
        return { path, changed: false };
    list.push(entry(agent, command));
    mkdirSync(dirname(path), { recursive: true });
    writeFileSync(path, JSON.stringify(cfg, null, 2) + "\n");
    return { path, changed: true };
}
/** Take the hook out of the agent's settings again. */
export function uninstallHook(agent, opts = {}) {
    const path = hookSettingsPath(agent, opts.project);
    if (!existsSync(path))
        return { path, changed: false };
    const cfg = readJson(path);
    const { event, grouped } = SHAPE[agent];
    const list = cfg.hooks?.[event] ?? [];
    const kept = grouped
        ? list.map((g) => ({ ...g, hooks: (g.hooks ?? []).filter((h) => !isOurs(h)) })).filter((g) => g.hooks.length)
        : list.filter((h) => !isOurs(h));
    const changed = JSON.stringify(kept) !== JSON.stringify(list);
    if (!changed)
        return { path, changed };
    if (kept.length)
        cfg.hooks[event] = kept;
    else
        delete cfg.hooks[event];
    if (!Object.keys(cfg.hooks).length)
        delete cfg.hooks;
    // A file left with nothing in it (mrgn's own, or one it created) goes.
    if (isEmptyConfig(cfg))
        rmSync(path);
    else
        writeFileSync(path, JSON.stringify(cfg, null, 2) + "\n");
    return { path, changed };
}
