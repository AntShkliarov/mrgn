# mrgn

Review a long Markdown document one statement at a time. mrgn splits the prose into sentences and walks you through them in a quiet, iA Writer-style stream: the current statement is sharp, everything else is dimmed, and three keys decide: **A** approve, **D** decline, **E** amend.

It is built for documents written by AI agents. Any agent can hand you a document through an MCP tool, the CLI or a skill, wait for your verdicts, and get them back as structured data.

## Install

The repo is private, so install from a clone (Node 20+). `dist/` is committed; no build step.

```sh
git clone git@github.com:AntShkliarov/mrgn.git ~/tools/mrgn
cd ~/tools/mrgn && npm install --omit=dev && npm link
mrgn --help
```

Update with `git pull` in that folder.

## Review a document

```sh
mrgn notes.md
```

A browser tab opens with the review stream. When you finish (Shift+Enter), mrgn writes:

- `notes.md` with your verdicts as [CriticMarkup](https://criticmarkup.com): `{--declined text--}{>>reason<<}`, `{~~old~>new~~}{>>reason<<}`. Approved and pending statements are untouched.
- `notes.mrgn.json`, the ledger: per statement its id, line, heading path, text, narrative, verdict, amendment, reason and time.

Every verdict is saved the moment you make it, to `notes.mrgn.json` and to a backup in `~/.mrgn/cache/`. If you close the tab or stop mrgn halfway, open the same file again and you are back where you left off: same verdicts, same statement selected. The `.md` file itself is only changed when you finish. Open it again after finishing and mrgn restores your verdicts too. `--fresh` starts over. Sentences you have since edited come back as pending; unchanged ones keep their verdict.

`mrgn finalize notes.md` accepts every mark and leaves clean Markdown (`--out clean.md` to keep the marked copy).

### Keys

| Key | Action |
|---|---|
| A | approve |
| D | decline, then type an optional reason (Enter) or skip it (Esc) |
| E | amend: rewrite in place, Enter saves, Shift+Enter for a new line (in a code block: Enter is a new line, Cmd/Ctrl+Enter saves) |
| R | add or edit the reason |
| X | back to pending |
| U | undo |
| J / K, arrows | next / previous |
| N | next pending |
| Shift+A, Shift+D | approve or decline every pending statement in the same narrative |
| G | narratives overview |
| F | focus dimming on or off |
| Shift+Enter | finish |
| ? | help |

## Queue

You and your agents share one queue (`~/.mrgn/queue.json`, or `$MRGN_HOME`).

```sh
mrgn queue add spec.md plan.md --note "before Friday"     # agents: --by <name>
mrgn queue list
mrgn queue            # review everything queued, one document after another
mrgn queue --watch    # ...and keep waiting for new documents
mrgn queue remove plan.md
mrgn queue clear --done
```

## For agents

### MCP server

```json
{
  "mcpServers": {
    "mrgn": { "command": "node", "args": ["/Users/you/tools/mrgn/dist/cli.js", "mcp"] }
  }
}
```

Claude Code: `claude mcp add mrgn -- mrgn mcp`. Use the absolute `node .../dist/cli.js` form in apps that do not see your shell PATH (Claude Desktop often does not).

| Tool | What it does |
|---|---|
| `mrgn_segment {path}` | List statements: id, line, heading path, text |
| `mrgn_open {path, narratives?, fresh?, open_browser?}` | Open the review. Hosts with MCP Apps (Claude, ChatGPT, VS Code, Goose) show it inline; elsewhere a browser tab opens. Returns the URL either way |
| `mrgn_result {path, wait_seconds?}` | Outcome, counts, every declined or amended statement, pending ids. Blocks up to `wait_seconds` for the person to finish |
| `mrgn_finalize {path, out?}` | Accept all marks, write clean Markdown |
| `mrgn_queue_add {paths, note?, by?}` | Put documents in the person's queue |
| `mrgn_queue_list {}` | Queue with status and outcome |

The inline UI also uses three app-only tools (`mrgn_ui_state`, `mrgn_ui_decide`, `mrgn_ui_finish`), hidden from the model in hosts that honour MCP Apps visibility. When the person finishes inline, the UI posts a message to the conversation so the agent picks up the result.

### CLI

`mrgn <file>` blocks until the review is finished and prints the result JSON on stdout (messages go to stderr):

| Exit | Meaning |
|---|---|
| 0 | every statement approved |
| 1 | at least one declined or amended |
| 2 | not finished: statements still pending |
| 3 | error |

`mrgn status <file>` prints the last result from the ledger with the same exit codes, so a CI step can gate on review.

### Skill

[`skill/mrgn/SKILL.md`](skill/mrgn/SKILL.md) tells any agent when to call mrgn, how to tag narratives, and how to apply the verdicts. Copy the folder into your agent's skills directory (for Claude Code: `~/.claude/skills/mrgn/`).

### Narratives

An agent can group statements by the line of argument they serve. `mrgn segment` gives the ids; pass `{"<id>": "market is saturated", ...}` as `narratives` (MCP) or `--narratives file.json` (CLI). Related statements light up together, and Shift+D declines the whole narrative at once.

### Result shape

```json
{
  "file": "/abs/notes.md",
  "ledger": "/abs/notes.mrgn.json",
  "status": "finished",
  "outcome": "changes_requested",
  "exitCode": 1,
  "summary": { "total": 42, "approved": 38, "declined": 3, "amended": 1, "pending": 0 },
  "changes": [
    { "id": "s1flu69p", "line": 7, "headingPath": ["Memo"], "text": "The market is saturated.",
      "narrative": "market is saturated", "verdict": "declined", "reason": "No data" }
  ],
  "pending": [],
  "next": "Apply the changes: ..."
}
```

## What is a statement

One sentence of prose in a paragraph, list item or blockquote, or one whole code block. Sentences are split with the Unicode sentence rules, never inside inline code or links, and common abbreviations (Dr., e.g., U.S.) do not end a sentence. A code block is one item: approve, decline or amend it as a whole; its marks sit on their own lines around the fences. Each table body row is one item; the table is shown as a table, and marks go inside the cells so it stays valid Markdown. Headings, HTML and front matter are shown dimmed and are not reviewed. Statement ids are hashes of the sentence text, so they survive edits elsewhere in the file.

## Develop

```sh
npm install
npm run build    # TypeScript to dist/, UI bundled into dist/ui.html
npm test
```

## Not yet

- An LLM pass that rewrites compound sentences into atomic claims (agents can do this today by tagging narratives).
- A Claude Code hook that opens mrgn automatically when a plan is written.
