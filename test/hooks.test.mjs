import { test } from "node:test";
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { mkdtempSync, writeFileSync, readFileSync, existsSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { compareRounds } from "../dist/core/plan.js";

const cli = new URL("../dist/cli.js", import.meta.url).pathname;
const tmp = () => mkdtempSync(join(tmpdir(), "mrgn-hook-"));

/** Run `mrgn hook <agent>` with the agent's JSON on stdin, the way Claude Code or Cursor would. */
function hook(agent, input, home, extra = []) {
  const p = spawn(process.execPath, [cli, "hook", agent, "--no-open", ...extra], { env: { ...process.env, MRGN_HOME: home } });
  let out = "";
  let err = "";
  p.stdout.on("data", (d) => (out += d));
  const url = new Promise((res) =>
    p.stderr.on("data", (d) => {
      err += d;
      const m = /(http:\/\/127\.0\.0\.1:\d+\/\S+)/.exec(err);
      if (m) res(m[1].replace("/s/", "/api/s/"));
    }),
  );
  const done = new Promise((res) => p.on("exit", (code) => res({ code, out: out.trim(), err })));
  p.stdin.end(JSON.stringify(input));
  return { url, done };
}

async function api(base, path, body) {
  const r = await fetch(base + path, body ? { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify(body) } : undefined);
  return r.json();
}

const find = (st, text) => st.statements.find((s) => s.raw.includes(text)).id;

const PLAN1 = `# Add rate limiting

## Steps

Add a token bucket in the API gateway. Store counters in Redis. Return 429 with a Retry-After header. Ship it to every customer on Friday.

## Tests

Load test with k6 at twice the peak.
`;

const PLAN2 = `# Add rate limiting

## Steps

Add a token bucket in the API gateway. Store counters in Redis. Return 429 with a Retry-After header. Roll out to 5% of customers first, then everyone a week later.

## Tests

Load test with k6 at twice the peak. Add a unit test for the bucket refill.
`;

const claude = (plan, cwd) => ({
  session_id: "sess-1",
  cwd,
  hook_event_name: "PermissionRequest",
  permission_mode: "plan",
  tool_name: "ExitPlanMode",
  tool_input: { plan, planFilePath: "/tmp/plans/rate-limit.md" },
});

test("Claude Code hook: declines go back as a deny message; the revised plan opens as round 2 and approval allows ExitPlanMode", async () => {
  const home = tmp();
  const cwd = join(tmp(), "gateway");

  // Round 1: approve most, amend the rollout, decline Redis, ask a question about k6.
  let h = hook("claude", claude(PLAN1, cwd), home);
  let base = await h.url;
  let st = await api(base, "/state");
  assert.equal(st.round.n, 1);
  assert.match(st.file, /^gateway-claude-[0-9a-f]{8}\.md$/);
  const ids = st.statements.map((s) => s.id);
  await api(base, "/decide", { ids, verdict: "approved" });
  await api(base, "/decide", { ids: [find(st, "Friday")], verdict: "amended", amendment: "Roll out to 5% of customers first, then everyone a week later.", reason: "too risky" });
  await api(base, "/decide", { ids: [find(st, "Redis")], verdict: "declined", reason: "use the existing Postgres" });
  await api(base, "/finish", { comment: "Close, but keep the blast radius small." });
  let r = await h.done;
  assert.equal(r.code, 0, r.err);
  let out = JSON.parse(r.out);
  assert.equal(out.hookSpecificOutput.hookEventName, "PermissionRequest");
  assert.equal(out.hookSpecificOutput.decision.behavior, "deny");
  const msg = out.hookSpecificOutput.decision.message;
  assert.match(msg, /round 1/);
  assert.match(msg, /call ExitPlanMode again/);
  assert.match(msg, /Overall comment, read this first: Close, but keep the blast radius small\./);
  assert.match(msg, /Declined[^]*"Store counters in Redis\."[^]*Reason: use the existing Postgres/);
  assert.match(msg, /Amended[^]*Ship it to every customer on Friday[^]*Becomes: "Roll out to 5% of customers first/);

  // Round 2: the amendment is in, Redis is still there, one statement is new.
  h = hook("claude", claude(PLAN2, cwd), home);
  base = await h.url;
  st = await api(base, "/state");
  assert.equal(st.round.n, 2);
  const by = (t) => st.round.feedback.find((f) => f.text.includes(t));
  assert.equal(by("Friday").status, "honoured");
  assert.equal(by("Friday").now, find(st, "5% of customers"));
  assert.equal(by("Redis").status, "ignored");
  // Kept statements stay approved, and so does the amendment used word for word (it is the
  // person's own text); the ignored decline and anything new wait for a verdict.
  const v = (t) => st.statements.find((s) => s.raw.includes(t)).verdict;
  assert.equal(v("token bucket"), "approved");
  assert.equal(v("Redis"), "pending");
  assert.equal(v("5% of customers"), "approved");
  assert.ok(st.round.kept.includes(find(st, "5% of customers")));
  assert.ok(!st.round.changed.includes(find(st, "5% of customers")));
  assert.equal(v("unit test"), "pending");
  assert.ok(st.round.changed.includes(find(st, "unit test")));
  assert.ok(!st.round.changed.includes(find(st, "Redis")));
  assert.equal(st.round.lastComment, "Close, but keep the blast radius small.");
  await api(base, "/decide", { ids: st.statements.filter((s) => s.verdict === "pending").map((s) => s.id), verdict: "approved" });
  await api(base, "/finish", {});
  r = await h.done;
  out = JSON.parse(r.out);
  assert.equal(out.hookSpecificOutput.decision.behavior, "allow");
  assert.deepEqual(out.hookSpecificOutput.decision.updatedInput, claude(PLAN2, cwd).tool_input);
  assert.equal(out.hookSpecificOutput.decision.updatedPermissions, undefined);
});

test("Claude Code hook: --then sets the mode after approval; a declined statement asked about again is tagged", async () => {
  const home = tmp();
  const cwd = join(tmp(), "svc");
  let h = hook("claude", claude(PLAN1, cwd), home);
  let base = await h.url;
  let st = await api(base, "/state");
  await api(base, "/decide", { ids: st.statements.map((s) => s.id), verdict: "approved" });
  await api(base, "/decide", { ids: [find(st, "Redis")], verdict: "declined" });
  await api(base, "/finish", {});
  await h.done;
  // The agent sends the same plan back unchanged: the decline is still open, and says so.
  h = hook("claude", claude(PLAN1, cwd), home);
  base = await h.url;
  st = await api(base, "/state");
  assert.equal(st.round.n, 2);
  assert.equal(st.round.changed.length, 0);
  await api(base, "/decide", { ids: [find(st, "Redis")], verdict: "declined" });
  await api(base, "/finish", {});
  let r = await h.done;
  assert.match(JSON.parse(r.out).hookSpecificOutput.decision.message, /"Store counters in Redis\." \(Steps\) \[asked in the last round too\]/);

  h = hook("claude", claude(PLAN2, cwd), home, ["--then", "acceptEdits"]);
  base = await h.url;
  st = await api(base, "/state");
  await api(base, "/decide", { ids: st.statements.filter((s) => s.verdict === "pending").map((s) => s.id), verdict: "approved" });
  await api(base, "/finish", {});
  r = await h.done;
  assert.deepEqual(JSON.parse(r.out).hookSpecificOutput.decision.updatedPermissions, [{ type: "setMode", mode: "acceptEdits", destination: "session" }]);
});

test("Claude Code hook: other tools and empty plans pass through with no decision", async () => {
  const home = tmp();
  let r = await hook("claude", { session_id: "s", tool_name: "Bash", tool_input: { command: "ls" } }, home).done;
  assert.equal(r.code, 0);
  assert.equal(r.out, "");
  r = await hook("claude", { session_id: "s", tool_name: "ExitPlanMode", tool_input: {} }, home).done;
  assert.equal(r.code, 0);
  assert.equal(r.out, "");
  // The last call is kept for debugging a hook that seems to do nothing.
  assert.ok(existsSync(join(home, "plans", "last-claude-hook.json")));
});

test("Cursor hook: CreatePlan is reviewed; changes go back as agent_message, approval allows", async () => {
  const home = tmp();
  const input = (plan) => ({
    conversation_id: "conv-9",
    hook_event_name: "preToolUse",
    workspace_roots: ["/work/shop"],
    tool_name: "CreatePlan",
    tool_input: { name: "Rate limiting", overview: "Protect the API from bursts.", plan },
  });
  const body = PLAN1.replace("# Add rate limiting\n\n", "");
  let h = hook("cursor", input(body), home);
  let base = await h.url;
  let st = await api(base, "/state");
  assert.match(st.file, /^shop-cursor-/);
  assert.match(st.statements[0].raw, /Protect the API from bursts\./);
  await api(base, "/decide", { ids: st.statements.map((s) => s.id), verdict: "approved" });
  await api(base, "/decide", { ids: [find(st, "Friday")], verdict: "declined", reason: "no Friday deploys" });
  await api(base, "/finish", {});
  let r = await h.done;
  let out = JSON.parse(r.out);
  assert.equal(out.permission, "deny");
  assert.match(out.agent_message, /call CreatePlan again/);
  assert.match(out.agent_message, /no Friday deploys/);
  assert.match(out.user_message, /round 1/);

  h = hook("cursor", input(body.replace(" Ship it to every customer on Friday.", "")), home);
  base = await h.url;
  st = await api(base, "/state");
  assert.equal(st.round.n, 2);
  assert.equal(st.round.feedback[0].status, "honoured");
  assert.equal(st.statements.filter((s) => s.verdict === "pending").length, 0);
  await api(base, "/finish", {});
  r = await h.done;
  assert.deepEqual(JSON.parse(r.out), { permission: "allow" });

  // Any other tool, even one with "plan" in its name, is not held up.
  r = await hook("cursor", { conversation_id: "c", tool_name: "MCP:catalog_custom_plan", tool_input: {} }, home).done;
  assert.deepEqual(JSON.parse(r.out), { permission: "allow" });
});

test("hook install adds the hook once, keeps other settings, and uninstall takes it out", async () => {
  const dir = tmp();
  const run = (args) =>
    new Promise((res) => {
      const p = spawn(process.execPath, [cli, "hook", ...args], { env: { ...process.env, MRGN_HOME: tmp() } });
      let err = "";
      p.stderr.on("data", (d) => (err += d));
      p.on("exit", (code) => res({ code, err }));
    });
  const claudePath = join(dir, ".claude", "settings.json");
  const { mkdirSync } = await import("node:fs");
  mkdirSync(join(dir, ".claude"));
  writeFileSync(claudePath, JSON.stringify({ model: "opus", hooks: { PreToolUse: [{ matcher: "Bash", hooks: [{ type: "command", command: "x" }] }] } }));
  let r = await run(["install", "claude", "--project", dir]);
  assert.equal(r.code, 0, r.err);
  assert.match(r.err, /hook added/);
  r = await run(["install", "claude", "--project", dir]);
  assert.match(r.err, /already/);
  let cfg = JSON.parse(readFileSync(claudePath, "utf8"));
  assert.equal(cfg.model, "opus");
  assert.equal(cfg.hooks.PreToolUse.length, 1);
  assert.deepEqual(cfg.hooks.PermissionRequest, [{ matcher: "ExitPlanMode", hooks: [{ type: "command", command: "mrgn hook claude", timeout: 86400 }] }]);
  await run(["uninstall", "claude", "--project", dir]);
  cfg = JSON.parse(readFileSync(claudePath, "utf8"));
  assert.equal(cfg.hooks.PermissionRequest, undefined);
  assert.equal(cfg.hooks.PreToolUse.length, 1);

  r = await run(["install", "cursor", "--project", dir]);
  assert.equal(r.code, 0, r.err);
  cfg = JSON.parse(readFileSync(join(dir, ".cursor", "hooks.json"), "utf8"));
  assert.equal(cfg.version, 1);
  assert.deepEqual(cfg.hooks.preToolUse, [{ command: "mrgn hook cursor", matcher: "^(CreatePlan|create_plan)$", timeout: 86400 }]);
  r = await run(["install", "nope"]);
  assert.equal(r.code, 3);
});

test("Codex hook: a <proposed_plan> at Stop is reviewed; changes continue the turn, approval lets it end", async () => {
  const home = tmp();
  const input = (plan, extra = {}) => ({
    session_id: "codex-1",
    cwd: "/work/api",
    hook_event_name: "Stop",
    permission_mode: "plan",
    stop_hook_active: false,
    last_assistant_message: `Here is the plan.\n\n<proposed_plan>\n${plan}\n</proposed_plan>`,
    ...extra,
  });
  let h = hook("codex", input(PLAN1), home);
  let base = await h.url;
  let st = await api(base, "/state");
  assert.match(st.file, /^api-codex-/);
  await api(base, "/decide", { ids: st.statements.map((s) => s.id), verdict: "approved" });
  await api(base, "/decide", { ids: [find(st, "Friday")], verdict: "declined", reason: "no Friday deploys" });
  await api(base, "/finish", {});
  let r = await h.done;
  const out = JSON.parse(r.out);
  assert.equal(out.decision, "block");
  assert.match(out.reason, /proposed_plan/);
  assert.match(out.reason, /no Friday deploys/);

  h = hook("codex", input(PLAN1.replace(" Ship it to every customer on Friday.", ""), { stop_hook_active: true }), home);
  base = await h.url;
  st = await api(base, "/state");
  assert.equal(st.round.n, 2);
  await api(base, "/finish", {});
  r = await h.done;
  assert.equal(r.out, "");

  // A turn that ends without a plan is left alone.
  r = await hook("codex", { session_id: "x", hook_event_name: "Stop", permission_mode: "default", last_assistant_message: "Done, tests pass." }, home).done;
  assert.equal(r.code, 0);
  assert.equal(r.out, "");
});

test("Copilot CLI hook: exit_plan_mode reviews the session's plan.md; deny carries the verdicts", async () => {
  const home = tmp();
  const copilotHome = tmp();
  const { mkdirSync } = await import("node:fs");
  mkdirSync(join(copilotHome, "session-state", "cp-7"), { recursive: true });
  writeFileSync(join(copilotHome, "session-state", "cp-7", "plan.md"), PLAN1);
  const run = (input) => {
    const p = spawn(process.execPath, [cli, "hook", "copilot", "--no-open"], { env: { ...process.env, MRGN_HOME: home, COPILOT_HOME: copilotHome } });
    let out = "";
    let err = "";
    p.stdout.on("data", (d) => (out += d));
    const url = new Promise((res) =>
      p.stderr.on("data", (d) => {
        err += d;
        const m = /(http:\/\/127\.0\.0\.1:\d+\/\S+)/.exec(err);
        if (m) res(m[1].replace("/s/", "/api/s/"));
      }),
    );
    const done = new Promise((res) => p.on("exit", (code) => res({ code, out: out.trim(), err })));
    p.stdin.end(JSON.stringify(input));
    return { url, done };
  };
  const h = run({ sessionId: "cp-7", cwd: "/work/web", toolName: "exit_plan_mode", toolArgs: JSON.stringify({ summary: "Rate limiting" }) });
  const base = await h.url;
  const st = await api(base, "/state");
  assert.match(st.file, /^web-copilot-/);
  assert.ok(st.statements.some((s) => s.raw.includes("Friday")));
  await api(base, "/decide", { ids: st.statements.map((s) => s.id), verdict: "approved" });
  await api(base, "/decide", { ids: [find(st, "Friday")], verdict: "amended", amendment: "Roll out to 5% first." });
  await api(base, "/finish", {});
  const out = JSON.parse((await h.done).out);
  assert.equal(out.permissionDecision, "deny");
  assert.match(out.permissionDecisionReason, /exit_plan_mode again/);
  assert.match(out.permissionDecisionReason, /Roll out to 5% first/);

  // Every other tool call passes with no output.
  const r = await run({ sessionId: "cp-7", toolName: "bash", toolArgs: { command: "ls" } }).done;
  assert.equal(r.out, "");
});

test("mrgn install: MCP server, skill and plan hook for each harness, once; uninstall takes them out", async () => {
  const home = tmp();
  const { mkdirSync } = await import("node:fs");
  for (const d of [".cursor", ".codex", ".copilot"]) mkdirSync(join(home, d));
  writeFileSync(join(home, ".codex", "config.toml"), 'model = "gpt-5"\n\n[mcp_servers.other]\ncommand = "x"\n');
  writeFileSync(join(home, ".cursor", "mcp.json"), JSON.stringify({ mcpServers: { other: { command: "y" } } }));
  const run = (args) =>
    new Promise((res) => {
      const env = { ...process.env, HOME: home, USERPROFILE: home, MRGN_HOME: tmp(), XDG_CONFIG_HOME: join(home, ".config") };
      delete env.CODEX_HOME;
      delete env.COPILOT_HOME;
      const p = spawn(process.execPath, [cli, ...args], { env });
      let err = "";
      p.stderr.on("data", (d) => (err += d));
      p.on("exit", (code) => res({ code, err }));
    });
  let r = await run(["install"]);
  assert.equal(r.code, 0, r.err);
  assert.doesNotMatch(r.err, /Claude Code|VS Code/); // not on this machine
  const json = (...p) => JSON.parse(readFileSync(join(home, ...p), "utf8"));
  assert.deepEqual(Object.keys(json(".cursor", "mcp.json").mcpServers), ["other", "mrgn"]);
  assert.equal(json(".copilot", "mcp-config.json").mcpServers.mrgn.type, "local");
  const toml = readFileSync(join(home, ".codex", "config.toml"), "utf8");
  assert.match(toml, /\[mcp_servers\.other\][\s\S]*\[mcp_servers\.mrgn\]\ncommand = "npx"\nargs = \["-y", "@mrgn\/cli@latest", "mcp"\]/);
  assert.equal(json(".codex", "hooks.json").hooks.Stop[0].hooks[0].command, "mrgn hook codex");
  assert.equal(json(".copilot", "hooks", "mrgn.json").hooks.preToolUse[0].bash, "mrgn hook copilot");
  assert.equal(json(".cursor", "hooks.json").hooks.preToolUse[0].command, "mrgn hook cursor");
  assert.match(readFileSync(join(home, ".agents", "skills", "mrgn", "SKILL.md"), "utf8"), /^name: mrgn$/m);

  r = await run(["install", "codex"]);
  assert.match(r.err, /already in/);

  // An entry from an older mrgn (bare @mrgn/cli, which npx keeps cached) is brought up to date.
  const cm = json(".cursor", "mcp.json");
  cm.mcpServers.mrgn.args = ["-y", "@mrgn/cli", "mcp"];
  writeFileSync(join(home, ".cursor", "mcp.json"), JSON.stringify(cm));
  r = await run(["install", "cursor", "--no-hook", "--no-skill"]);
  assert.match(r.err, /MCP server\s+updated in/);
  assert.deepEqual(json(".cursor", "mcp.json").mcpServers.mrgn.args, ["-y", "@mrgn/cli@latest", "mcp"]);
  assert.equal(readFileSync(join(home, ".codex", "config.toml"), "utf8"), toml);

  // A project: Claude Code and VS Code by name, without the hook.
  const proj = tmp();
  r = await run(["install", "claude", "vscode", "--project", proj, "--no-hook"]);
  assert.equal(r.code, 0, r.err);
  assert.equal(JSON.parse(readFileSync(join(proj, ".mcp.json"), "utf8")).mcpServers.mrgn.command, "npx");
  assert.equal(JSON.parse(readFileSync(join(proj, ".vscode", "mcp.json"), "utf8")).servers.mrgn.type, "stdio");
  assert.ok(existsSync(join(proj, ".claude", "skills", "mrgn", "SKILL.md")));
  assert.ok(existsSync(join(proj, ".agents", "skills", "mrgn", "SKILL.md")));
  assert.ok(!existsSync(join(proj, ".claude", "settings.json")));

  r = await run(["uninstall"]);
  assert.equal(r.code, 0, r.err);
  assert.deepEqual(Object.keys(json(".cursor", "mcp.json").mcpServers), ["other"]);
  assert.doesNotMatch(readFileSync(join(home, ".codex", "config.toml"), "utf8"), /mrgn/);
  assert.match(readFileSync(join(home, ".codex", "config.toml"), "utf8"), /\[mcp_servers\.other\]/);
  assert.ok(!existsSync(join(home, ".copilot", "hooks", "mrgn.json")));
  assert.ok(!existsSync(join(home, ".agents", "skills", "mrgn")));
  // Files mrgn created and left empty go; files with other settings stay.
  assert.ok(!existsSync(join(home, ".copilot", "mcp-config.json")));
  assert.ok(!existsSync(join(home, ".codex", "hooks.json")));
  assert.ok(!existsSync(join(home, ".cursor", "hooks.json")));

  r = await run(["install", "windsurf"]);
  assert.equal(r.code, 3);
  assert.match(r.err, /Unknown harness/);
});

test("compareRounds: honoured, ignored and rewritten feedback", () => {
  const prior = [
    { id: "a", text: "Keep the cache.", verdict: "approved" },
    { id: "b", text: "Drop the queue.", verdict: "declined" },
    { id: "c", text: "Deploy on Friday.", verdict: "amended", amendment: "Deploy on Tuesday morning." },
    { id: "d", text: "Use three replicas for the API.", verdict: "declined" },
    { id: "e", text: "Write docs later.", verdict: "amended", amendment: "Write docs with the code." },
  ];
  const now = [
    { id: "a", text: "Keep the cache." },
    { id: "b", text: "Drop the queue." },
    { id: "c2", text: "Deploy on Tuesday morning." },
    { id: "d2", text: "Use four replicas for the API." },
    { id: "f", text: "Something unrelated entirely." },
  ];
  const r = compareRounds(prior, now, 2);
  const s = Object.fromEntries(r.feedback.map((f) => [f.text, [f.status, f.now]]));
  assert.deepEqual(s["Drop the queue."], ["ignored", "b"]);
  assert.deepEqual(s["Deploy on Friday."], ["honoured", "c2"]);
  assert.deepEqual(s["Use three replicas for the API."], ["changed", "d2"]);
  assert.deepEqual(s["Write docs later."], ["changed", undefined]);
  // "Deploy on Tuesday morning." is the amendment word for word: it is kept, not new.
  assert.deepEqual(r.kept, ["a", "c2"]);
  assert.deepEqual(r.changed, ["d2", "f"]);
  // An amendment the agent reworded is not approved for the person.
  const loose = compareRounds([{ id: "c", text: "Deploy on Friday.", verdict: "amended", amendment: "Deploy on Tuesday morning." }], [{ id: "x", text: "Deploy on Tuesday, in the morning." }], 2);
  assert.deepEqual(loose.kept, []);
});

let chromium;
try {
  ({ chromium } = (await import("node:module")).createRequire(import.meta.url)("playwright"));
} catch {
  /* no browser here */
}

test("round 2 page: opens on what became of the feedback, Enter goes to it, kept statements recede, W reopens", { skip: !chromium && "Playwright not installed" }, async () => {
  const home = tmp();
  const cwd = join(tmp(), "gateway");
  let h = hook("claude", claude(PLAN1, cwd), home);
  let base = await h.url;
  let st = await api(base, "/state");
  await api(base, "/decide", { ids: st.statements.map((s) => s.id), verdict: "approved" });
  await api(base, "/decide", { ids: [find(st, "Friday")], verdict: "amended", amendment: "Roll out to 5% of customers first, then everyone a week later." });
  await api(base, "/decide", { ids: [find(st, "Redis")], verdict: "declined", reason: "use Postgres" });
  await api(base, "/finish", {});
  await h.done;

  h = hook("claude", claude(PLAN2, cwd), home);
  base = await h.url;
  const b = await chromium.launch();
  try {
    const pg = await b.newPage();
    await pg.goto(base.replace("/api/s/", "/s/"));
    await pg.waitForSelector("#round.on");
    const list = (await pg.innerText("#round")).replace(/\s+/g, " ");
    assert.match(list, /1 statement new or rewritten, 4 kept from round 1/);
    // What still needs you comes first, selected, with the same mark as the margin.
    assert.match(list, /! ?declined Store counters in Redis\. · use Postgres ?still in the plan.*✓ ?amended/);
    assert.equal(await pg.getAttribute("#roundList", "aria-activedescendant"), await pg.getAttribute("#roundList .row.sel", "id"));
    assert.match(list, /✓ ?amended Ship it to every customer on Friday\. → Roll out to 5%.* ?done/);
    assert.match(await pg.textContent("#bar"), /round 2 · 1 new or changed/);
    // Enter on the ignored decline goes to the statement, still waiting for a verdict.
    await pg.keyboard.press("Enter");
    await pg.waitForSelector("#round.on", { state: "detached" });
    assert.match(await pg.textContent(".st.cur"), /Store counters in Redis/);
    assert.equal(await pg.locator(".st.kept").count(), 4);
    assert.equal(await pg.locator(".st.fresh").count(), 1);
    assert.equal(await pg.locator("#gutter .fresh").count(), 1);
    assert.match(await pg.getAttribute(".st.again", "aria-description"), /asked again/);
    assert.equal(await pg.locator("#gutter .again").count(), 1);
    await pg.keyboard.press("w");
    await pg.waitForSelector("#round.on");
    await pg.keyboard.press("Escape");
    await pg.waitForSelector("#round.on", { state: "detached" });
    // The bar's round label reopens it too, with a mouse or a finger.
    await pg.click("#bar .rnd");
    await pg.waitForSelector("#round.on");
    await pg.keyboard.press("Escape");
    // The rest is the usual review.
    await pg.keyboard.press("a");
    await pg.keyboard.press("a");
    await pg.waitForTimeout(300);
    assert.match(await pg.textContent("#bar"), /All reviewed/);
    // Everything approved: the finish is an approval, and the end page says the agent goes ahead.
    await pg.keyboard.press("Shift+Enter");
    await pg.waitForSelector("#overall.on");
    assert.match(await pg.textContent("#overallTitle"), /Approve the plan/);
    await pg.keyboard.press("ControlOrMeta+Enter");
    await pg.waitForSelector("#done.on");
    const done = (await pg.innerText("#done")).replace(/\s+/g, " ");
    assert.match(done, /Plan, round 2: approved/);
    assert.match(done, /The agent goes ahead with the plan/);
  } finally {
    await b.close();
    await api(base, "/finish", {}).catch(() => {}); // already finished from the page
  }
  const r = await h.done;
  assert.equal(JSON.parse(r.out).hookSpecificOutput.decision.behavior, "allow");
});

test("plan finish says what happens: send it back with changes, not sent with statements pending", { skip: !chromium && "Playwright not installed" }, async () => {
  const home = tmp();
  const b = await chromium.launch();
  try {
    // Changes: the finish is "Send it back", and the end page names the next round.
    let h = hook("claude", claude(PLAN1, join(tmp(), "a")), home);
    let pg = await b.newPage();
    await pg.goto((await h.url).replace("/api/s/", "/s/"));
    await pg.waitForSelector(".st");
    await pg.keyboard.press("d");
    await pg.keyboard.press("Enter");
    await pg.waitForTimeout(100);
    const left = await pg.locator(".st.pending").count();
    for (let i = 0; i < left; i++) await pg.keyboard.press("a");
    await pg.keyboard.press("Shift+Enter");
    await pg.waitForSelector("#overall.on");
    assert.equal(await pg.textContent("#overallTitle"), "Send it back");
    await pg.keyboard.press("ControlOrMeta+Enter");
    await pg.waitForSelector("#done.on");
    let done = (await pg.innerText("#done")).replace(/\s+/g, " ");
    assert.match(done, /Plan, round 1: sent back/);
    assert.match(done, /opens here as round 2/);
    assert.equal(JSON.parse((await h.done).out).hookSpecificOutput.decision.behavior, "deny");

    // Pending left: nothing is sent, and the page says so instead of claiming it was.
    h = hook("claude", claude(PLAN1, join(tmp(), "b")), home);
    pg = await b.newPage();
    await pg.goto((await h.url).replace("/api/s/", "/s/"));
    await pg.waitForSelector(".st");
    await pg.keyboard.press("d");
    await pg.keyboard.press("Enter");
    await pg.keyboard.press("Shift+Enter");
    await pg.waitForSelector("#overall.on");
    assert.match(await pg.textContent("#overallLead"), /still pending: nothing goes to the agent/);
    await pg.keyboard.press("ControlOrMeta+Enter");
    await pg.waitForSelector("#done.on");
    done = (await pg.innerText("#done")).replace(/\s+/g, " ");
    assert.match(done, /Plan, round 1: not sent/);
    assert.match(done, /The agent asks you in the terminal; your verdicts are kept for the next round/);
    assert.equal((await h.done).out, "", "no decision: the agent asks in the terminal");
  } finally {
    await b.close();
  }
});
