import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { APP_NAME } from "./name.js";
import { ReviewHttp, openBrowser } from "./http.js";
import { openPlanRound, planFileFor, planFeedback, plansDir } from "./core/plan.js";

/**
 * Plan review hooks. When a coding agent finishes a plan, the hook opens it in mrgn and blocks
 * until the person finishes the review. Approved: the agent goes ahead. Anything else: the agent
 * gets the verdicts back as instructions and revises the plan, and the next proposal opens as a
 * second round that shows what changed.
 *
 * Claude Code: a PermissionRequest hook on ExitPlanMode (allow with updatedInput, or deny with a message).
 * Cursor: a preToolUse hook on the plan tool (permission allow, or deny with agent_message).
 */
export type Agent = "claude" | "cursor";
export const AGENTS: Agent[] = ["claude", "cursor"];

/** How long the agent waits for the review before giving up on the hook: one day. */
const HOOK_TIMEOUT = 86400;

function arg(args: string[], name: string): string | undefined {
  const i = args.indexOf(name);
  return i >= 0 ? args[i + 1] : undefined;
}

function str(v: unknown): string | undefined {
  return typeof v === "string" && v.trim() ? v : undefined;
}

/** The plan's Markdown from the hook's input, wherever the agent put it. */
export function planFrom(agent: Agent, input: any): string | undefined {
  const ti = input?.tool_input ?? {};
  if (agent === "claude") {
    const plan = str(ti.plan);
    if (plan) return plan;
    const p = str(ti.planFilePath);
    return p && existsSync(p) ? readFileSync(p, "utf8") : undefined;
  }
  // Cursor's plan tool: the plan body, with its name and overview when they are separate fields.
  const body = str(ti.plan) ?? str(ti.content) ?? str(ti.markdown) ?? str(ti.text);
  if (!body) return undefined;
  const name = str(ti.name) ?? str(ti.title);
  const overview = str(ti.overview);
  const head = [name && !/^\s*#/.test(body) ? `# ${name.trim()}` : "", overview && !body.includes(overview.trim()) ? overview.trim() : ""].filter(Boolean);
  return head.length ? `${head.join("\n\n")}\n\n${body}` : body;
}

/** Is this hook call about a plan at all? Anything else passes through untouched. */
export function isPlanCall(agent: Agent, input: any): boolean {
  const tool = String(input?.tool_name ?? "");
  return agent === "claude" ? tool === "ExitPlanMode" : CURSOR_PLAN_TOOL.test(tool);
}

/** Cursor's plan tool. Exact names only: an MCP tool with "plan" in its name is not a plan to review. */
const CURSOR_PLAN_TOOL = /^(CreatePlan|create_plan)$/;

function sessionKey(agent: Agent, input: any): string {
  return String((agent === "claude" ? input?.session_id : input?.conversation_id) ?? input?.session_id ?? input?.transcript_path ?? "default");
}

function cwdOf(input: any): string | undefined {
  return str(input?.cwd) ?? (Array.isArray(input?.workspace_roots) ? str(input.workspace_roots[0]) : undefined);
}

/** No decision: the agent asks the person the usual way. */
function passThrough(agent: Agent): string {
  return agent === "claude" ? "" : JSON.stringify({ permission: "allow" });
}

/**
 * Run one hook call: read the agent's JSON on stdin, review the plan, print the decision.
 * Returns what to print on stdout.
 */
export async function runHook(agent: Agent, input: any, args: string[] = []): Promise<string> {
  // The last call is kept, so a hook that does nothing can be checked against what the agent sent.
  try {
    writeFileSync(join(plansDir(), `last-${agent}-hook.json`), JSON.stringify(input, null, 2) + "\n");
  } catch {
    /* only a debugging aid */
  }
  if (!isPlanCall(agent, input)) return passThrough(agent);
  const plan = planFrom(agent, input);
  if (!plan) {
    process.stderr.write(`${APP_NAME}: no plan text in the ${input?.tool_name} call; leaving it to the agent\n`);
    return passThrough(agent);
  }
  const file = planFileFor(agent, sessionKey(agent, input), cwdOf(input));
  const { session, round } = openPlanRound(file, plan);
  if (session.statements.length === 0) return passThrough(agent);

  const http = new ReviewHttp("127.0.0.1", Number(arg(args, "--port") ?? 0));
  await http.start();
  http.add(session);
  const url = http.url(session);
  process.stderr.write(`${APP_NAME}: plan review, round ${round.n}: ${session.statements.length} statements\n${APP_NAME}: ${url}\n`);
  if (!args.includes("--no-open") && !process.env.MRGN_NO_OPEN) openBrowser(url);
  const timeout = Number(arg(args, "--timeout") ?? 0);
  const quit = new Promise<void>((res) => {
    process.once("SIGINT", res);
    process.once("SIGTERM", res);
  });
  await Promise.race([session.waitFinished(timeout > 0 ? timeout * 1000 : 2 ** 31 - 1), quit]);
  // Let the page show the receipt before the server goes away.
  if (session.finished) await new Promise((res) => setTimeout(res, 800));
  http.close();
  const r = session.result();
  process.stderr.write(`${APP_NAME}: plan ${r.outcome}\n`);
  if (!session.finished || r.outcome === "incomplete") return passThrough(agent);

  const tool = agent === "claude" ? "ExitPlanMode" : String(input?.tool_name ?? "the plan tool");
  if (r.outcome === "approved") {
    if (agent === "cursor") return JSON.stringify({ permission: "allow" });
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
  const message = planFeedback(r, round, tool);
  if (agent === "cursor")
    return JSON.stringify({ permission: "deny", user_message: `${APP_NAME}: plan sent back with your verdicts (round ${round.n})`, agent_message: message });
  return JSON.stringify({ hookSpecificOutput: { hookEventName: "PermissionRequest", decision: { behavior: "deny", message } } });
}

/** Where the hook goes: the agent's settings for this user, or for one project. */
export function hookSettingsPath(agent: Agent, project?: string): string {
  const root = project ? resolve(project) : homedir();
  return agent === "claude" ? join(root, ".claude", "settings.json") : join(root, ".cursor", "hooks.json");
}

const isOurs = (h: any) => typeof h?.command === "string" && /\bmrgn\b.*\bhook\b/.test(h.command);

/** Add the hook to the agent's settings, keeping everything else. Running it twice changes nothing. */
export function installHook(agent: Agent, opts: { project?: string; command?: string } = {}): { path: string; changed: boolean } {
  const path = hookSettingsPath(agent, opts.project);
  let cfg: any = {};
  if (existsSync(path)) {
    const raw = readFileSync(path, "utf8");
    try {
      cfg = raw.trim() ? JSON.parse(raw) : {};
    } catch {
      throw new Error(`${path} is not valid JSON; fix it, then run this again`);
    }
  }
  const command = opts.command ?? `mrgn hook ${agent}`;
  cfg.hooks ??= {};
  if (agent === "claude") {
    const list: any[] = (cfg.hooks.PermissionRequest ??= []);
    if (list.some((g) => (g.hooks ?? []).some(isOurs))) return { path, changed: false };
    list.push({ matcher: "ExitPlanMode", hooks: [{ type: "command", command, timeout: HOOK_TIMEOUT }] });
  } else {
    cfg.version ??= 1;
    const list: any[] = (cfg.hooks.preToolUse ??= []);
    if (list.some(isOurs)) return { path, changed: false };
    list.push({ command, matcher: "^(CreatePlan|create_plan)$", timeout: HOOK_TIMEOUT });
  }
  mkdirSync(dirname(path), { recursive: true });
  writeFileSync(path, JSON.stringify(cfg, null, 2) + "\n");
  return { path, changed: true };
}

/** Take the hook out of the agent's settings again. */
export function uninstallHook(agent: Agent, opts: { project?: string } = {}): { path: string; changed: boolean } {
  const path = hookSettingsPath(agent, opts.project);
  if (!existsSync(path)) return { path, changed: false };
  const cfg = JSON.parse(readFileSync(path, "utf8") || "{}");
  let changed = false;
  if (agent === "claude") {
    const list: any[] = cfg.hooks?.PermissionRequest ?? [];
    const kept = list.map((g) => ({ ...g, hooks: (g.hooks ?? []).filter((h: any) => !isOurs(h)) })).filter((g) => g.hooks.length);
    changed = JSON.stringify(kept) !== JSON.stringify(list);
    if (kept.length) cfg.hooks.PermissionRequest = kept;
    else if (cfg.hooks) delete cfg.hooks.PermissionRequest;
  } else {
    const list: any[] = cfg.hooks?.preToolUse ?? [];
    const kept = list.filter((h) => !isOurs(h));
    changed = kept.length !== list.length;
    if (kept.length) cfg.hooks.preToolUse = kept;
    else if (cfg.hooks) delete cfg.hooks.preToolUse;
  }
  if (changed) writeFileSync(path, JSON.stringify(cfg, null, 2) + "\n");
  return { path, changed };
}
