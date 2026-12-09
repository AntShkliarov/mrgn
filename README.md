<p align="center">
  <picture>
    <source media="(prefers-color-scheme: dark)" srcset="docs/media/logo-dark.png">
    <img src="docs/media/logo-light.png" alt="mrgn" width="560">
  </picture>
</p>

<p align="center">
  <a href="LICENSE"><img alt="License: MIT" src="https://img.shields.io/badge/license-MIT-1f8ec9"></a>
  <img alt="Node 20+" src="https://img.shields.io/badge/node-%E2%89%A520-1d1d1b">
  <img alt="MCP server" src="https://img.shields.io/badge/MCP-server-1d1d1b">
  <img alt="MCP Apps UI" src="https://img.shields.io/badge/MCP%20Apps-inline%20UI-1f8ec9">
  <img alt="CriticMarkup" src="https://img.shields.io/badge/output-CriticMarkup-6f6f6a">
</p>

<p align="center"><b>Review long Markdown one statement at a time.</b><br>
Approve, decline or amend every sentence an AI wrote, in a quiet, keyboard-only stream.<br>
Any agent can hand you a document and get your verdicts back as data.</p>

<p align="center">
  <img src="docs/media/demo.gif" alt="Reviewing a launch plan in mrgn: approving, amending and declining statements with the keyboard" width="880">
</p>

## Why

Agents now write the plans, specs and memos, and you have to stand behind every line. Comment tools make you select text and type feedback. Diff tools assume someone already proposed a change. mrgn does something simpler: it splits the document into statements and asks you about each one.

- **One statement at a time.** The current sentence is sharp; the rest of the page fades back, like iA Writer's focus mode.
- **Three keys.** <kbd>A</kbd> approve, <kbd>D</kbd> decline, <kbd>E</kbd> amend. No mouse, no sidebars.
- **Plain files out.** Your verdicts go into the Markdown as [CriticMarkup](https://criticmarkup.com), plus a JSON ledger an agent can act on.
- **Any agent can call it.** MCP server (with an inline UI in Claude, ChatGPT, VS Code and Goose), a CLI with exit codes, and a ready-made skill.

## Quick start

You need [Node.js 20](https://nodejs.org) or newer.

```sh
git clone https://github.com/AntShkliarov/mrgn.git ~/dev/mrgn
cd ~/dev/mrgn && npm install --omit=dev && npm link

mrgn examples/launch-plan.md
```

A browser tab opens. Press <kbd>A</kbd>, <kbd>D</kbd> or <kbd>E</kbd> on each highlighted statement, then <kbd>Shift</kbd>+<kbd>Enter</kbd> to finish. To update later: `git pull` in the same folder.

## Reviewing

<p align="center"><img src="docs/media/review-light.png" alt="The review stream: the current statement in focus, an amended sentence in blue, a declined one struck through" width="880"></p>

| Key | Does |
|---|---|
| <kbd>A</kbd> | Approve and move to the next statement |
| <kbd>D</kbd> | Decline. Type a reason and press Enter, or Esc to skip the reason |
| <kbd>E</kbd> | Amend: rewrite the statement in place. Enter saves; in a code block, <kbd>⌘</kbd>/<kbd>Ctrl</kbd>+<kbd>Enter</kbd> |
| <kbd>R</kbd> | Add or change the reason |
| <kbd>X</kbd> | Back to pending |
| <kbd>U</kbd> | Undo |
| <kbd>J</kbd> <kbd>K</kbd> or arrows | Next, previous |
| <kbd>N</kbd> | Next pending statement |
| <kbd>Shift</kbd>+<kbd>A</kbd> / <kbd>Shift</kbd>+<kbd>D</kbd> | Approve or decline a whole narrative (see below) |
| <kbd>G</kbd> | Narratives overview |
| <kbd>F</kbd> | Focus dimming on or off |
| <kbd>Shift</kbd>+<kbd>Enter</kbd> | Finish the review |
| <kbd>?</kbd> | All keys |

You can also click any statement to jump to it.

**What counts as a statement.** Each sentence of prose, in paragraphs, lists and quotes. Each row of a table, shown as a real table. Each code block, as one item. Headings, HTML and front matter stay on the page as context.

<p align="center"><img src="docs/media/table.png" alt="A table row amended from Feb 17 to Feb 24 with a reason, and a declined code block" width="880"></p>

**Light and dark.** mrgn follows your system theme.

<p align="center"><img src="docs/media/review-dark.png" alt="The review stream in dark mode" width="880"></p>

## What you get

When you finish, mrgn writes two things next to your document.

**1. The document, with your verdicts marked in place**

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

Approved and pending statements are left as they are. Editors with CriticMarkup support (MultiMarkdown, Marked, Obsidian plugins such as Commentator) show these marks; everywhere else they read as plain text. When you are done:

```sh
mrgn finalize launch-plan.md          # apply every mark, write clean Markdown
mrgn finalize launch-plan.md --out launch-plan.clean.md
```

**2. A ledger, `launch-plan.mrgn.json`**, with every statement's id, line, heading path, text, verdict, amendment, reason and time. This is what agents read.

**Nothing is lost.** Each verdict is saved the moment you make it (to the ledger and to a backup in `~/.mrgn/cache/`). Close the tab or stop mrgn halfway, run it again, and you are back on the same statement with your verdicts in place. The document itself only changes when you finish. Edit the document and review again: unchanged sentences keep their verdicts, new ones come up as pending. `--fresh` starts over.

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

Three ways in, one result format out.

### MCP server

Claude Code:

```sh
claude mcp add mrgn -- mrgn mcp
```

Claude Desktop, Cursor, VS Code and other MCP hosts:

```json
{
  "mcpServers": {
    "mrgn": { "command": "node", "args": ["/Users/you/dev/mrgn/dist/cli.js", "mcp"] }
  }
}
```

Use the full `node .../dist/cli.js` path in desktop apps, which often do not see your shell's PATH.

| Tool | What it does |
|---|---|
| `mrgn_open` | Open a review of a file. Hosts with [MCP Apps](https://blog.modelcontextprotocol.io/posts/2026-01-26-mcp-apps/) show it right in the chat; others get a browser tab. Returns the URL either way |
| `mrgn_result` | The outcome, the counts, and every declined or amended statement with its reason. `wait_seconds` blocks until you finish |
| `mrgn_segment` | The list of statements with ids, so an agent can tag narratives first |
| `mrgn_finalize` | Apply all marks and write clean Markdown |
| `mrgn_queue_add` / `mrgn_queue_list` | Queue documents for later, check their status |

When you finish a review inside the chat, mrgn posts a message to the conversation so the agent picks up your verdicts.

### Command line

`mrgn <file>` waits until you finish, prints the result as JSON on stdout, and exits with a code an agent or a CI job can check:

| Exit code | Meaning |
|---|---|
| `0` | Every statement approved |
| `1` | At least one declined or amended |
| `2` | Not finished: statements still pending |
| `3` | Error |

`mrgn status <file>` prints the last result with the same codes. `mrgn segment <file>` prints the statements.

### Skill

[`skill/mrgn/SKILL.md`](skill/mrgn/SKILL.md) teaches an agent when to ask for a review, how to tag narratives, and how to apply your verdicts. For Claude Code:

```sh
mkdir -p ~/.claude/skills && cp -r ~/dev/mrgn/skill/mrgn ~/.claude/skills/
```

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
  "summary": { "total": 16, "approved": 12, "declined": 2, "amended": 2, "pending": 0 },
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
  "pending": [],
  "next": "Apply the changes: drop declined statements, use the amendment text for amended ones..."
}
```

## Develop

```sh
npm install
npm run build   # TypeScript to dist/, review UI bundled into dist/ui.html
npm test
```

`dist/` is committed so a plain clone runs without a build step.

## Roadmap

- An optional pass that splits compound sentences into single claims.
- A Claude Code hook that opens mrgn automatically when a plan is written.
- Publishing to npm.

## License

[MIT](LICENSE)
