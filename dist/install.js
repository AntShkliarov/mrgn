import { copyFileSync, existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { isEmptyConfig, codexHome, copilotHome, hookCommand, hookSettingsPath, installHook, uninstallHook } from "./hooks.js";
export const HARNESSES = ["claude", "cursor", "codex", "copilot", "vscode", "agents"];
export const HARNESS_NAMES = {
    claude: "Claude Code",
    cursor: "Cursor",
    codex: "Codex",
    copilot: "Copilot CLI",
    vscode: "Copilot in VS Code",
    agents: "Other agents (.agents/skills)",
};
/**
 * The MCP server, the same everywhere. @latest makes npx check for a new release each time the
 * agent starts it; a bare @mrgn/cli would keep running whatever version npx cached first.
 */
const MCP = { command: "npx", args: ["-y", "@mrgn/cli@latest", "mcp"] };
/** VS Code's user profile folder, where its user-level mcp.json lives. */
export function vscodeUserDir() {
    if (process.platform === "darwin")
        return join(homedir(), "Library", "Application Support", "Code", "User");
    if (process.platform === "win32")
        return join(process.env.APPDATA || join(homedir(), "AppData", "Roaming"), "Code", "User");
    return join(process.env.XDG_CONFIG_HOME || join(homedir(), ".config"), "Code", "User");
}
/** Harnesses that look installed for this user: their settings folder exists. */
export function detectHarnesses() {
    const found = [];
    if (existsSync(join(homedir(), ".claude")) || existsSync(join(homedir(), ".claude.json")))
        found.push("claude");
    if (existsSync(join(homedir(), ".cursor")))
        found.push("cursor");
    if (existsSync(codexHome()))
        found.push("codex");
    if (existsSync(copilotHome()))
        found.push("copilot");
    if (existsSync(vscodeUserDir()))
        found.push("vscode");
    found.push("agents");
    return found;
}
/** Which parts each harness takes. VS Code and the generic .agents target have no plan hook. */
export function partsFor(h) {
    if (h === "agents")
        return ["skill"];
    if (h === "vscode")
        return ["mcp", "skill"];
    return ["mcp", "skill", "hook"];
}
export function mcpTarget(h, project) {
    const root = project ? resolve(project) : homedir();
    switch (h) {
        case "claude":
            return { path: project ? join(root, ".mcp.json") : join(homedir(), ".claude.json"), format: "json", key: "mcpServers", value: { type: "stdio", ...MCP } };
        case "cursor":
            return { path: join(root, ".cursor", "mcp.json"), format: "json", key: "mcpServers", value: { ...MCP } };
        case "codex":
            return { path: project ? join(root, ".codex", "config.toml") : join(codexHome(), "config.toml"), format: "toml" };
        case "copilot":
            return { path: project ? join(root, ".github", "mcp.json") : join(copilotHome(), "mcp-config.json"), format: "json", key: "mcpServers", value: { type: "local", ...MCP, tools: ["*"] } };
        case "vscode":
            return { path: project ? join(root, ".vscode", "mcp.json") : join(vscodeUserDir(), "mcp.json"), format: "json", key: "servers", value: { type: "stdio", ...MCP } };
        default:
            return undefined;
    }
}
function readJson(path) {
    if (!existsSync(path))
        return {};
    const raw = readFileSync(path, "utf8");
    try {
        return raw.trim() ? JSON.parse(raw) : {};
    }
    catch {
        throw new Error(`${path} is not plain JSON (comments or a typo?); add mrgn by hand: ${JSON.stringify(MCP)}`);
    }
}
const TOML_HEADER = /^\s*\[\s*mcp_servers\s*\.\s*"?mrgn"?\s*\]\s*$/m;
const TOML_BLOCK = `[mcp_servers.mrgn]\ncommand = "npx"\nargs = ["-y", "@mrgn/cli@latest", "mcp"]\n`;
/** The text of the [mcp_servers.mrgn] table and its sub-tables. */
function tomlBlock(text) {
    const rest = tomlWithout(text).split("\n");
    return text.split("\n").filter((l) => !rest.includes(l)).join("\n");
}
/** Remove the [mcp_servers.mrgn] table (and any of its sub-tables) from a config.toml. */
export function tomlWithout(text) {
    const lines = text.split("\n");
    const out = [];
    let skipping = false;
    for (const line of lines) {
        const header = /^\s*\[\[?\s*([^\]]+?)\s*\]\]?\s*(#.*)?$/.exec(line);
        if (header)
            skipping = /^mcp_servers\s*\.\s*"?mrgn"?(\s*\.|$)/.test(header[1]);
        if (!skipping)
            out.push(line);
    }
    return out.join("\n").replace(/\n{3,}/g, "\n\n");
}
function installMcp(h, o) {
    const t = mcpTarget(h, o.project);
    if (!t)
        return undefined;
    if (t.format === "toml") {
        let text = existsSync(t.path) ? readFileSync(t.path, "utf8") : "";
        const had = TOML_HEADER.test(text);
        if (had && text.includes(TOML_BLOCK))
            return { harness: h, part: "mcp", path: t.path, changed: false };
        // An older mrgn entry (for example one without @latest) is replaced; one pointing elsewhere is left alone.
        if (had && !/@mrgn\/cli/.test(tomlBlock(text)))
            return { harness: h, part: "mcp", path: t.path, changed: false, note: "custom" };
        if (had)
            text = tomlWithout(text);
        if (!o.dryRun) {
            mkdirSync(dirname(t.path), { recursive: true });
            writeFileSync(t.path, (text.trim() ? text.replace(/\s*$/, "\n\n") : "") + TOML_BLOCK);
        }
        return { harness: h, part: "mcp", path: t.path, changed: true, note: had ? "updated" : undefined };
    }
    const cfg = readJson(t.path);
    const cur = cfg[t.key]?.mrgn;
    if (cur && JSON.stringify(cur) === JSON.stringify(t.value))
        return { harness: h, part: "mcp", path: t.path, changed: false };
    // An older mrgn entry (for example one without @latest) is replaced; one pointing elsewhere is left alone.
    if (cur && !JSON.stringify(cur).includes("@mrgn/cli"))
        return { harness: h, part: "mcp", path: t.path, changed: false, note: "custom" };
    cfg[t.key] = { ...(cfg[t.key] ?? {}), mrgn: t.value };
    if (!o.dryRun) {
        mkdirSync(dirname(t.path), { recursive: true });
        writeFileSync(t.path, JSON.stringify(cfg, null, 2) + "\n");
    }
    return { harness: h, part: "mcp", path: t.path, changed: true, note: cur ? "updated" : undefined };
}
function uninstallMcp(h, o) {
    const t = mcpTarget(h, o.project);
    if (!t)
        return undefined;
    if (!existsSync(t.path))
        return { harness: h, part: "mcp", path: t.path, changed: false };
    if (t.format === "toml") {
        const text = readFileSync(t.path, "utf8");
        if (!TOML_HEADER.test(text))
            return { harness: h, part: "mcp", path: t.path, changed: false };
        const rest = tomlWithout(text);
        if (!o.dryRun)
            rest.trim() ? writeFileSync(t.path, rest) : rmSync(t.path);
        return { harness: h, part: "mcp", path: t.path, changed: true };
    }
    const cfg = readJson(t.path);
    if (!cfg[t.key]?.mrgn)
        return { harness: h, part: "mcp", path: t.path, changed: false };
    delete cfg[t.key].mrgn;
    if (!o.dryRun)
        isEmptyConfig(cfg) ? rmSync(t.path) : writeFileSync(t.path, JSON.stringify(cfg, null, 2) + "\n");
    return { harness: h, part: "mcp", path: t.path, changed: true };
}
// ---- Skill -----------------------------------------------------------------------------------
/** The skill shipped in the package: skill/mrgn/SKILL.md beside dist/. */
export function bundledSkill() {
    return join(dirname(fileURLToPath(import.meta.url)), "..", "skill", "mrgn", "SKILL.md");
}
/**
 * Where the skill goes. Claude Code reads .claude/skills; Cursor, Codex, Copilot (CLI and VS Code)
 * and other harnesses of the Agent Skills standard all read .agents/skills, so they share one copy.
 */
export function skillDir(h, project) {
    const root = project ? resolve(project) : homedir();
    return h === "claude" ? join(root, ".claude", "skills", "mrgn") : join(root, ".agents", "skills", "mrgn");
}
const isOurSkill = (file) => existsSync(file) && /^name:\s*mrgn\s*$/m.test(readFileSync(file, "utf8"));
function installSkill(h, o) {
    const dir = skillDir(h, o.project);
    const file = join(dir, "SKILL.md");
    const src = readFileSync(bundledSkill(), "utf8");
    if (existsSync(file) && readFileSync(file, "utf8") === src)
        return { harness: h, part: "skill", path: file, changed: false };
    const existed = existsSync(file);
    if (existed && !isOurSkill(file))
        throw new Error(`${file} exists and is not mrgn's skill; move it, then run this again`);
    if (!o.dryRun) {
        mkdirSync(dir, { recursive: true });
        copyFileSync(bundledSkill(), file);
    }
    return { harness: h, part: "skill", path: file, changed: true, note: existed ? "updated" : undefined };
}
function uninstallSkill(h, o) {
    const dir = skillDir(h, o.project);
    const file = join(dir, "SKILL.md");
    if (!isOurSkill(file))
        return { harness: h, part: "skill", path: file, changed: false };
    if (!o.dryRun)
        rmSync(dir, { recursive: true, force: true });
    return { harness: h, part: "skill", path: file, changed: true };
}
// ---- Plan hook -------------------------------------------------------------------------------
function hookStep(h, o, remove) {
    if (!partsFor(h).includes("hook"))
        return undefined;
    const agent = h;
    if (o.dryRun)
        return { harness: h, part: "hook", path: hookSettingsPath(agent, o.project), changed: true };
    const r = remove ? uninstallHook(agent, { project: o.project }) : installHook(agent, { project: o.project, command: hookCommand(agent) });
    return { harness: h, part: "hook", ...r };
}
// ---- Together --------------------------------------------------------------------------------
/** Set mrgn up (or take it out) for each harness. Errors on one file are reported and the rest go on. */
export function install(harnesses, o = {}) {
    const steps = [];
    const errors = [];
    const done = new Set();
    for (const h of harnesses) {
        for (const part of partsFor(h)) {
            if (o.parts && !o.parts.includes(part))
                continue;
            // The shared .agents/skills copy is written once, however many harnesses read it.
            const key = part === "skill" ? skillDir(h, o.project) : `${h}:${part}`;
            if (done.has(key))
                continue;
            done.add(key);
            try {
                const s = part === "mcp" ? (o.remove ? uninstallMcp(h, o) : installMcp(h, o)) : part === "skill" ? (o.remove ? uninstallSkill(h, o) : installSkill(h, o)) : hookStep(h, o, !!o.remove);
                if (s)
                    steps.push(s);
            }
            catch (e) {
                errors.push(`${HARNESS_NAMES[h]} ${part}: ${e?.message ?? e}`);
            }
        }
    }
    return { steps, errors };
}
