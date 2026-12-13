<p align="center">
  <picture>
    <source media="(prefers-color-scheme: dark)" srcset="docs/media/logo-dark.png">
    <img src="docs/media/logo-light.png" alt="margin (mrgn)" width="560">
  </picture>
</p>

<p align="center">
  <a href="LICENSE"><img alt="License: MIT" src="https://img.shields.io/badge/license-MIT-1f8ec9"></a>
  <img alt="Node 20+" src="https://img.shields.io/badge/node-%E2%89%A520-1d1d1b">
  <img alt="MCP server" src="https://img.shields.io/badge/MCP-server-1d1d1b">
  <img alt="MCP Apps UI" src="https://img.shields.io/badge/MCP%20Apps-inline%20UI-1f8ec9">
  <img alt="CriticMarkup" src="https://img.shields.io/badge/output-CriticMarkup-6f6f6a">
</p>

<p align="center"><b>Review with focus.</b></p>

<p align="center">
  <img src="docs/media/demo.gif" alt="Reviewing a launch plan in mrgn: approving, amending and declining statements with the keyboard" width="880">
</p>

## Why

Agents write plans, specs and memos now, and you still have to stand behind every line. When the document runs to forty pages, the usual review is to skim it, nod and ship. Comment tools make you select text and type feedback. Diff tools assume someone already proposed a change. mrgn splits the document into statements and asks you about each one.

Focus is the whole design. The current sentence is sharp and the rest of the page fades back, like focus mode in iA Writer, so your attention stays on one claim until you have decided. You answer with a key: <kbd>A</kbd> approve, <kbd>D</kbd> decline, <kbd>E</kbd> amend. When you can't decide without more information, <kbd>S</kbd> marks a spike, a question an agent can research while you keep reading.

Your verdicts go into the Markdown as [CriticMarkup](https://criticmarkup.com), and a JSON ledger beside it tells an agent what to change. Agents reach mrgn through an MCP server (with an inline UI in Claude, ChatGPT, VS Code and Goose), a command line that reports the outcome in its exit code, or a skill.

## Quick start

You need [Node.js 20](https://nodejs.org) or newer.

**1. Install mrgn**

```sh
npm i -g @mrgn/cli
```

**2. Connect your agents**

```sh
mrgn install
```

This finds the agents on your machine and gives each one the MCP server, the skill and plan review. Name them to pick: `mrgn install cursor codex`. Restart the agents afterwards.

| Harness | `mrgn install …` | MCP server | Skill | Plan review |
|---|---|---|---|---|
| Claude Code | `claude` | `~/.claude.json` | `~/.claude/skills/` | `ExitPlanMode` |
| Cursor | `cursor` | `~/.cursor/mcp.json` | `~/.agents/skills/` | the plan tool |
| Codex | `codex` | `~/.codex/config.toml` | `~/.agents/skills/` | plan mode's `<proposed_plan>` |
| Copilot CLI | `copilot` | `~/.copilot/mcp-config.json` | `~/.agents/skills/` | `exit_plan_mode` |
| Copilot in VS Code | `vscode` | your profile's `mcp.json` | `~/.agents/skills/` | |
| Any other agent that reads `.agents/skills` | `agents` | | `~/.agents/skills/` | |

`--project` writes the project's own files instead (`.mcp.json`, `.cursor/`, `.codex/`, `.github/`, `.vscode/`, `.agents/skills/`), so everyone who clones the repository gets mrgn. `--no-hook`, `--no-mcp` and `--no-skill` leave a part out, `--dry-run` shows what would change, and `mrgn uninstall` takes it all out again. Every file keeps what was already in it, and running the command twice changes nothing.

**3. Review**

```sh
mrgn your-document.md
```

A browser tab opens. Press <kbd>A</kbd>, <kbd>D</kbd> or <kbd>E</kbd> on each highlighted statement, then <kbd>Shift</kbd>+<kbd>Enter</kbd> to finish. Or ask your agent: *"Write the launch plan, then send it to mrgn for my review."* To update later: `npm i -g @mrgn/cli@latest`, then `mrgn install` again for the latest skill and settings, and restart your agents so their MCP servers run the new version. A review still served by an older mrgn is taken over by the new one when you open the file again, with your verdicts kept; `mrgn live` lists open reviews and the version serving each, and `mrgn live stop --old` stops any process still on older code.

## Reviewing

<p align="center"><img src="docs/media/review-light.png" alt="The review stream: the current statement in focus, an amended sentence in blue, a declined one struck through" width="880"></p>

| Key | Does |
|---|---|
| **Move and select** | |
| <kbd>J</kbd> <kbd>K</kbd> or arrows | Next, previous |
| <kbd>N</kbd> | Next pending statement |
| <kbd>Shift</kbd>+<kbd>↑</kbd> <kbd>↓</kbd> (or <kbd>Shift</kbd>+<kbd>J</kbd> <kbd>K</kbd>, <kbd>Shift</kbd>+click) | Select several statements. <kbd>A</kbd>, <kbd>D</kbd>, <kbd>S</kbd> and <kbd>X</kbd> then act on all of them, and <kbd>E</kbd> rewrites them as one passage. <kbd>Esc</kbd> clears the selection |
| **Verdicts** | |
| <kbd>A</kbd> | Approve and move to the next statement |
| <kbd>D</kbd> | Decline. Type a reason if you like and press Enter; <kbd>Esc</kbd> cancels |
| <kbd>E</kbd> | Amend: rewrite the statement in place (keys under [Editing](#editing)) |
| <kbd>X</kbd> | Back to pending |
| <kbd>U</kbd> | Undo |
| **Reasons and comments** | |
| <kbd>R</kbd> | Add or change the reason |
| <kbd>C</kbd> | Comment on the statement: a note to pivot on after the review, whatever the verdict |
| <kbd>Shift</kbd>+<kbd>C</kbd> | Overall comment on the document |
| **Spikes** | |
| <kbd>S</kbd> | Spike: you can't decide without research. Type what needs finding out |
| <kbd>Shift</kbd>+<kbd>S</kbd> | Spikes view: hand research briefs to agents, read findings, decide |
| **Narratives** | |
| <kbd>Shift</kbd>+<kbd>A</kbd> / <kbd>Shift</kbd>+<kbd>D</kbd> | Approve or decline a whole narrative (see [Narratives](#narratives)). Its statements are highlighted first; Enter acts on all of them, <kbd>Esc</kbd> changes nothing |
| <kbd>G</kbd> | Narratives overview |
| **Headings** | |
| <kbd>O</kbd> | Outline: every heading with the verdicts of its statements. Enter goes to the section's first pending statement, <kbd>Esc</kbd> closes |
| <kbd>[</kbd> <kbd>]</kbd> | Previous, next section |
| **View and finish** | |
| <kbd>F</kbd> | Focus dimming on or off |
| <kbd>Shift</kbd>+<kbd>Enter</kbd> | Finish: shows the tally and every change, then <kbd>⌘</kbd>/<kbd>Ctrl</kbd>+<kbd>Enter</kbd> finishes |
| <kbd>?</kbd> | All keys |

You can also click any statement to jump to it. <kbd>Esc</kbd> always cancels and never commits anything.

The left margin marks every decided statement: `=` approved, `-` declined, `~` amended, `?` spike, `✎` a comment. The bar at the bottom shows where you are, how far you are, and the one thing that matters now, such as changes waiting for a server that stopped answering. On a phone or tablet, a thumb bar at the bottom carries Approve, Decline, Amend, Undo, Note, Spike and Finish. Tap the heading in the bar to open the outline.

### Editing

<kbd>E</kbd> turns the statement into a text box, and a line under it shows which keys save.

| Editing | Save | New line | Cancel |
|---|---|---|---|
| A sentence, or several selected statements as one passage | <kbd>Enter</kbd> | <kbd>Shift</kbd>+<kbd>Enter</kbd> | <kbd>Esc</kbd> |
| A code block | <kbd>⌘</kbd>/<kbd>Ctrl</kbd>+<kbd>Enter</kbd> | <kbd>Enter</kbd> | <kbd>Esc</kbd> |

<kbd>⌘</kbd>/<kbd>Ctrl</kbd>+<kbd>Enter</kbd> saves in every editor. After saving, mrgn asks for an optional reason. <kbd>Enter</kbd> keeps it and <kbd>Esc</kbd> skips it.

### Several statements at once

Hold <kbd>Shift</kbd> and move to select a run of statements. One key then approves, declines or spikes all of them, with one reason or question. <kbd>E</kbd> opens the selection as one passage: the first statement takes the new text and the others are declined with the reason "merged into the amended passage", so accepting the marks gives exactly the passage you wrote. <kbd>U</kbd> undoes the whole step.

<p align="center"><img src="docs/media/multi-select.gif" alt="Selecting three statements with Shift+Down and approving them, rewriting three sentences as one passage, and marking three list items as spikes" width="880"></p>

### What counts as a statement

Every sentence of prose is a statement, whether it sits in a paragraph, a list, a quote or between XML-style tags like `<goal>` in a prompt file. So is each table row (shown as a real table) and each code block. A Mermaid block is drawn as a diagram in the browser review: <kbd>V</kbd> shows its source, and <kbd>E</kbd> amends the source with a live preview. Headings, tags and front matter stay on the page as context, the tags small and faint.

<p align="center"><img src="docs/media/table.png" alt="A table row amended from Feb 17 to Feb 24 with a reason, and a declined code block" width="880"></p>

### Comments

A verdict says what to keep. A comment says where to take the document next. Press <kbd>C</kbd> on any statement to leave a note (shown as ✎), approved or not: "check this date with legal", "this is the strongest point, lead with it". When you finish, mrgn asks for an overall comment on the document. The agent reads the overall comment and the notes before anything else.

<p align="center"><img src="docs/media/overall.png" alt="The overall comment prompt shown when finishing a review" width="720"></p>

### Spikes

Some statements you can neither approve nor decline: "is 40% real?", "did legal sign off on this?". Press <kbd>S</kbd> and type the question. The statement stays open, marked `?`, and the review ends with exit code `4` so no agent mistakes it for approved.

<p align="center"><img src="docs/media/spikes.gif" alt="Marking two spikes with S, opening the spikes view with Shift+S, sending one to an agent, findings arriving, and amending the statement with them" width="880"></p>

<kbd>Shift</kbd>+<kbd>S</kbd> opens every spike in the document as a list:

| Key | Does |
|---|---|
| <kbd>↑</kbd> <kbd>↓</kbd> | Choose a spike |
| <kbd>Enter</kbd> | Go to the statement |
| <kbd>P</kbd> | In a browser tab: copy the research brief, ready to paste into Claude Code, Cursor or any agent. Inside an MCP Apps host: send the brief to the agent in that chat |
| <kbd>A</kbd> <kbd>D</kbd> <kbd>E</kbd> | Decide now, with the findings in front of you |
| <kbd>X</kbd> | Drop the spike (back to pending) |

Each spike is self-contained: the sentence, the ones around it, the section, your question, and a short key such as `k735ef63`. An agent claims it, researches, and attaches findings. The findings appear in the open review within seconds (and the document goes back into your [queue](#the-review-queue)), so you can decide with the evidence next to the sentence.

<p align="center"><img src="docs/media/spikes.png" alt="The spikes view: one spike with findings from researcher-1, one being researched by researcher-2, one open" width="720"></p>

```sh
mrgn spikes                         # every open spike on this machine
mrgn spikes plan.md --status open --json
mrgn spike brief k735ef63           # a ready-to-send research task
mrgn spike claim k735ef63 --by researcher-1
mrgn spike findings k735ef63 --by researcher-1 --text "214 of 610 requests (35%) ..."
```

All open spikes are also kept in `~/.mrgn/spikes.json`, readable without mrgn. Spikes have no priorities, owners or due dates. Each one holds a question and, later, an answer; planning the work stays in your task tracker.

### Light and dark

mrgn follows your system theme.

<p align="center"><img src="docs/media/review-dark.png" alt="The review stream in dark mode" width="880"></p>

## What you get

When you finish, mrgn writes two things next to your document.

### The document, with your verdicts marked in place

````markdown
Atlas 2.0 ships on March 3. The release focuses on offline sync, which customers have requested more than any other feature. {~~Every paying team gets the update automatically.~>Every paying team can opt in from the admin console.~~}{>>Auto-update is not decided yet<<}

Competitors have not shipped offline support yet. Our churn interviews point to sync failures as the main reason teams leave. {--Fixing sync will cut churn in half within one quarter.--}{>>We have no data for this<<}

| Early access | Teams on annual plans | {~~Feb 17~>Feb 24~~}{>>Beta needs three weeks<<} |

{--
```sh
atlas deploy --channel beta --percent 5
```
--}{>>Start at 1%, not 5%<<}
````

Approved and pending statements are left as they are. A comment on a sentence highlights it, `{==sentence==}{>>your note<<}`, and the overall comment goes at the top of the file as `{>>mrgn review: ...<<}`. Editors with CriticMarkup support (MultiMarkdown, Marked, Obsidian plugins such as Commentator) show these marks; everywhere else they read as plain text. When you are done:

```sh
mrgn finalize launch-plan.md          # apply every mark, write clean Markdown
mrgn finalize launch-plan.md --out launch-plan.clean.md
```

### A ledger beside it

`launch-plan.mrgn.json` holds every statement's id, line, heading path, text, verdict, amendment, reason, comment and time, plus your overall comment. Agents read this file.

### Stopping and resuming

Each verdict is saved the moment you make it (to the ledger and to a backup in `~/.mrgn/cache/`). Close the tab or stop mrgn halfway, run it again, and you are back on the same statement with your verdicts in place. The document itself only changes when you finish. Edit the document and review again: unchanged sentences keep their verdicts, new ones come up as pending. `--fresh` starts over.

## Plan review in your coding agent

Your coding agent writes a plan before it touches the code. The hook opens that plan in mrgn, and the agent waits for your verdicts. `mrgn install` adds it; to add only the hook:

```sh
mrgn hook install claude     # Claude Code: ~/.claude/settings.json
mrgn hook install cursor     # Cursor: ~/.cursor/hooks.json
mrgn hook install codex      # Codex: ~/.codex/hooks.json
mrgn hook install copilot    # Copilot CLI: ~/.copilot/hooks/mrgn.json
```

Add `--project` to write the project's own settings instead (`.claude/settings.json`, `.cursor/hooks.json`, `.codex/hooks.json`, `.github/hooks/mrgn.json`), and restart the agent. `mrgn hook uninstall <agent>` takes the hook out again.

- **Approve every statement** and the agent goes ahead with the plan.
- **Decline, amend or spike anything** and the plan goes back to the agent with your verdicts: what to remove, the text to use instead, the questions to answer, and your overall comment first.
- **Leave the review unfinished** and the agent asks you the usual way once the hook's one-day limit runs out. If the same plan comes back, you pick up where you left off.

When the agent sends the revised plan, it opens as round 2. Statements it kept word for word stay approved and fade back. New and rewritten ones carry a `+` in the margin. The review opens on what became of your last feedback: done, still in the plan, or rewritten some other way. A decline the agent ignored is marked `!` and waits for your verdict again, and if you decline it twice, the agent hears that it was asked before. <kbd>W</kbd> brings the list back.

<p align="center">
  <img src="docs/media/plan-round2.gif" alt="Round 2 of a plan review: the list of last round's feedback, then a decline the agent ignored, declined again" width="880">
</p>

Where the hook sits in each agent:

- **Claude Code** answers the `ExitPlanMode` permission request. `mrgn hook install claude --then acceptEdits` also switches to accept-edits mode after you approve.
- **Cursor** answers the `preToolUse` call for the plan tool.
- **Codex** has no plan tool: plan mode ends its turn with the plan in a `<proposed_plan>` block. The `Stop` hook reviews that block. Approve and the turn ends as usual; anything else continues the turn with your verdicts as the next prompt. Codex asks you to trust a new hook once, with `/hooks`.
- **Copilot CLI** answers the `preToolUse` call for `exit_plan_mode` and reviews the `plan.md` that Copilot wrote for the session.

Each agent session keeps its plan in `~/.mrgn/plans/`, with the ledger beside it. If a hook seems to do nothing, `~/.mrgn/plans/last-<agent>-hook.json` holds the last call the agent sent.

## The review queue

Collect documents now, review them later in one sitting. You and your agents share the same queue.

```sh
mrgn queue add spec.md plan.md --note "before Friday"
mrgn queue list
mrgn queue              # review everything queued, one document after another
mrgn queue --watch      # ...and keep waiting for new ones
mrgn queue remove plan.md
mrgn queue clear --done
```

Agents add with `mrgn queue add <file> --by <agent-name>` or the `mrgn_queue_add` tool, so you can see who asked for each review.

## For agents

Agents can use mrgn through the MCP server, the command line or the skill. All three return the same result.

### MCP server

`mrgn install` adds it to every agent it finds (see [Quick start](#quick-start)). By hand, for Claude Code:

```sh
claude mcp add mrgn -- npx -y @mrgn/cli@latest mcp
```

Claude Desktop, Cursor and most other MCP hosts:

```json
{
  "mcpServers": {
    "mrgn": { "command": "npx", "args": ["-y", "@mrgn/cli@latest", "mcp"] }
  }
}
```

Codex (`~/.codex/config.toml`):

```toml
[mcp_servers.mrgn]
command = "npx"
args = ["-y", "@mrgn/cli@latest", "mcp"]
```

VS Code uses `"servers"` instead of `"mcpServers"`, with `"type": "stdio"`.

| Tool | What it does |
|---|---|
| `mrgn_open` | Open a review of a file. Hosts with [MCP Apps](https://blog.modelcontextprotocol.io/posts/2026-01-26-mcp-apps/) show it right in the chat; others get a browser tab. Returns the URL either way |
| `mrgn_result` | The outcome, the counts, every declined or amended statement with its reason, your overall comment and notes. `wait_seconds` blocks until you finish, even for a review opened elsewhere |
| `mrgn_segment` | The list of statements with ids, so an agent can tag narratives first |
| `mrgn_finalize` | Apply all marks and write clean Markdown |
| `mrgn_queue_add` / `mrgn_queue_list` | Queue documents for later, check their status |
| `mrgn_spikes` | Spikes to research, across one file or all of them; `brief: true` adds a research task per spike for a sub-agent |
| `mrgn_spike_claim` / `mrgn_spike_findings` | Claim a spike so parallel agents don't duplicate it; attach what you found |

When you finish a review inside the chat, mrgn posts a message to the conversation so the agent picks up your verdicts.

### Command line

`mrgn <file>` waits until you finish, prints the result as JSON on stdout, and exits with a code an agent or a CI job can check:

| Exit code | Meaning |
|---|---|
| `0` | Every statement approved (there may still be comments to act on) |
| `1` | At least one declined or amended |
| `2` | Not finished: statements still pending |
| `3` | Error |
| `4` | Spikes open: research needed before the person can decide |

`mrgn status <file>` prints the last result with the same codes; add `--wait [seconds]` to block until the review finishes. `mrgn segment <file>` prints the statements. `mrgn spikes` and `mrgn spike` work with spikes (see [Spikes](#spikes)).

### Join a review in progress

Started a review from the terminal and want your Claude Code or Cursor session to pick up the verdicts? Ask it to wait for your review of that file. A file only ever has one open review, and every agent and terminal joins it:

- `mrgn_open` on a file that is already open returns the same review and URL. In hosts with MCP Apps the inline view drives that same review.
- `mrgn_result {path, wait_seconds}` and `mrgn status <file> --wait` wait until you finish, wherever the review was opened.
- A second `mrgn <file>` joins too, and exits with the same result.

Open reviews are recorded in `~/.mrgn/live/` with their URL and process. A record whose process has gone is ignored. `--fresh` refuses to start over while the review is still open.

### Skill

[`skill/mrgn/SKILL.md`](skill/mrgn/SKILL.md) teaches an agent when to ask for a review, how to tag narratives, and how to apply your verdicts. `mrgn install` copies it to `~/.claude/skills/mrgn` for Claude Code and to `~/.agents/skills/mrgn`, the shared [Agent Skills](https://agentskills.io) folder that Cursor, Codex, Copilot and other agents read. `mrgn install agents` writes only the shared copy.

Then ask: *"Write the launch plan, then send it to mrgn for my review."*

### Narratives

Long documents argue a few things over and over. An agent can tag each statement with the line of argument it serves (from `mrgn segment`, pass `{"<id>": "market is saturated"}` as `--narratives file.json` or the `narratives` argument). Related statements light up together, <kbd>G</kbd> lists them, and <kbd>Shift</kbd>+<kbd>D</kbd> declines a whole narrative at once.

### Result format

```json
{
  "file": "/Users/you/plans/launch-plan.md",
  "ledger": "/Users/you/plans/launch-plan.mrgn.json",
  "status": "finished",
  "outcome": "changes_requested",
  "exitCode": 1,
  "summary": { "total": 16, "approved": 12, "declined": 2, "amended": 2, "spike": 0, "pending": 0 },
  "comment": "Solid plan. Add a rollback section and move GA by a week if beta slips.",
  "changes": [
    {
      "id": "s0yq8nx4",
      "line": 7,
      "headingPath": ["Launch plan: Atlas 2.0", "Why now"],
      "text": "Fixing sync will cut churn in half within one quarter.",
      "verdict": "declined",
      "reason": "We have no data for this"
    }
  ],
  "notes": [
    { "id": "s1c0f9ab", "line": 3, "text": "Atlas 2.0 ships on March 3.", "verdict": "approved",
      "comment": "Confirm the date with the release team" }
  ],
  "spikes": [],
  "pending": [],
  "next": "Apply the changes: ... Read the overall comment and the notes first: they say where to take the document next."
}
```

## Develop

```sh
git clone https://github.com/AntShkliarov/mrgn.git && cd mrgn
npm install
npm run build   # TypeScript to dist/, review UI bundled into dist/ui.html
npm test
```

`dist/` is committed so a plain clone runs without a build step; `npm link` puts your working copy on the PATH as `mrgn`.

## Roadmap

- An optional pass that splits compound sentences into single claims.

## License

[MIT](LICENSE). Third-party licenses: [THIRD_PARTY_NOTICES.md](THIRD_PARTY_NOTICES.md).
