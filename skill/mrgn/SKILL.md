---
name: mrgn
description: Hand a long Markdown document to the person for statement-by-statement review (approve, decline, amend, comment) with mrgn, then apply their verdicts. Use after writing or editing a plan, spec, memo, report or any long Markdown the person must stand behind, or when they ask to review, vet, sign off or queue a document.
---

# mrgn: statement-level review of Markdown

mrgn splits a Markdown file into statements (one per sentence of prose; code, tables and front matter are skipped) and shows the person a calm, keyboard-only stream: **A** approve, **D** decline, **E** amend. Verdicts come back as:

- the same `.md` file with CriticMarkup in place: `{--declined--}{>>reason<<}`, `{~~old~>new~~}{>>reason<<}`, `{==sentence==}{>>note<<}`, and the overall comment at the top as `{>>mrgn review: ...<<}`
- a ledger beside it, `<name>.mrgn.json`, with every statement's id, line, heading path, verdict, amendment, reason and narrative

Never approve, decline or amend on the person's behalf. Your job is to open the review, wait, and apply what they decided.

## Pick the door

1. **MCP tools available** (`mrgn_open`, `mrgn_result`, ...): use them. Inline UI appears in hosts that support MCP Apps; otherwise a browser tab opens on the person's machine and the tool returns its URL.
2. **Shell available**: run the `mrgn` CLI. If it is not installed, use `npx -y @mrgn/cli <command>` (same commands), or ask the person to run `npm i -g @mrgn/cli`.
3. **Not urgent, or the person is away**: put it in the queue (`mrgn queue add` or `mrgn_queue_add`) and say so. They work through the queue later with `mrgn queue`.

## Steps

1. Finish writing the document and save it.
2. Optional, recommended for documents with several lines of argument: tag narratives.
   - `mrgn segment doc.md` (or `mrgn_segment`) lists `{id, line, headingPath, text}`.
   - Group statements by the claim or storyline they serve, in a few words each ("market is saturated", "team can ship in Q1"). Write `{"<id>": "<narrative>"}` to a JSON file, or pass it as `narratives` to `mrgn_open`. The person can then decline a whole narrative with Shift+D.
3. Open the review and wait:
   - CLI: `mrgn doc.md [--narratives n.json]`. It blocks until the person finishes, prints the result JSON on stdout and exits **0** (all approved), **1** (declined or amended), **2** (unfinished), **3** (error). Run it with a long timeout or in the background; tell the person the URL it prints on stderr if no browser opens.
   - MCP: `mrgn_open {path}` then `mrgn_result {path, wait_seconds: 300}`; repeat `mrgn_result` while `status` is `in_review`.
4. Apply the result. Start with `comment` (the person's overall comment) and `notes` (comments on single statements, on any verdict): they say where to take the document next, and they outrank your own plans for it. Then `changes` lists every declined or amended statement:
   - declined: remove the statement; if a reason is given, make sure the rest of the document no longer relies on it.
   - amended: use `amendment` as the new wording.
   - reasons are instructions for any regeneration.
   - `mrgn finalize doc.md` (or `mrgn_finalize`) applies all marks and writes clean Markdown. Run it only once you have read the changes.
5. If you rewrote substantial parts, offer another review round; unchanged sentences keep their verdicts.

## Queue

- `mrgn queue add a.md b.md --by <your-agent-name> --note "why"` or `mrgn_queue_add {paths, by, note}`
- `mrgn queue list --json` or `mrgn_queue_list` shows status and outcome per document.
- After the person's `mrgn queue` run, read each result with `mrgn status <file>` or `mrgn_result {path}`.
