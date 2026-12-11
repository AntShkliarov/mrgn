---
name: mrgn
description: Hand a long Markdown document to the person for statement-by-statement review (approve, decline, amend, comment, spike) with mrgn, then apply their verdicts and research their spikes. Use after writing or editing a plan, spec, memo, report or any long Markdown the person must stand behind, or when they ask to review, vet, sign off, queue a document or research its spikes.
---

# mrgn: statement-level review of Markdown

mrgn splits a Markdown file into statements (one per sentence of prose; code, tables and front matter are skipped) and shows the person a calm, keyboard-only stream: **A** approve, **D** decline, **E** amend, **S** spike (a question to research before they can decide). Verdicts come back as:

- the same `.md` file with CriticMarkup in place: `{--declined--}{>>reason<<}`, `{~~old~>new~~}{>>reason<<}`, `{==sentence==}{>>note<<}`, a spike as `{==sentence==}{>>spike: question<<}`, and the overall comment at the top as `{>>mrgn review: ...<<}`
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
   - CLI: `mrgn doc.md [--narratives n.json]`. It blocks until the person finishes, prints the result JSON on stdout and exits **0** (all approved), **1** (declined or amended), **2** (unfinished), **3** (error), **4** (spikes open: research needed). Run it with a long timeout or in the background; tell the person the URL it prints on stderr if no browser opens.
   - MCP: `mrgn_open {path}` then `mrgn_result {path, wait_seconds: 300}`; repeat `mrgn_result` while `status` is `in_review`.
4. Apply the result. Start with `comment` (the person's overall comment) and `notes` (comments on single statements, on any verdict): they say where to take the document next, and they outrank your own plans for it. Then `changes` lists every declined or amended statement:
   - declined: remove the statement; if a reason is given, make sure the rest of the document no longer relies on it.
   - amended: use `amendment` as the new wording.
   - reasons are instructions for any regeneration.
   - `mrgn finalize doc.md` (or `mrgn_finalize`) applies all marks and writes clean Markdown. Run it only once you have read the changes.
5. If `outcome` is `research_needed` (exit 4), the person marked spikes: research them (next section). A spike is never an approval; leave those statements as they are until the person decides.
6. If you rewrote substantial parts, offer another review round; unchanged sentences keep their verdicts.

## Set mrgn up in the person's agents

When the person asks to use mrgn in another agent, or the MCP tools are missing where they expect them, run `mrgn install` (or `npx -y @mrgn/cli install`). It adds the MCP server, this skill and plan review to every agent it finds, keeps everything else in their settings, and changes nothing the second time.

- Name the agents to pick: `mrgn install claude cursor codex copilot vscode agents`. `agents` writes only the skill to `~/.agents/skills/mrgn`, for any other agent that reads that folder.
- `--project` writes the repository's files instead (`.mcp.json`, `.cursor/`, `.codex/`, `.github/`, `.vscode/`, `.agents/skills/`), so everyone who clones it gets mrgn.
- `--dry-run` shows what would change; `--no-hook`, `--no-mcp`, `--no-skill` leave a part out. `mrgn uninstall` takes it all out.
- Plan review makes the person review every plan in mrgn before the agent builds it. Ask before installing it if they only asked for the MCP server or the skill, and use `--no-hook` if they don't want it.

Tell the person to restart the agents afterwards. In Codex they also trust the new hook once with `/hooks`. Never edit those settings files by hand when `mrgn install` can do it.

## A review already in progress

If the person says they have a review open (started from their terminal, the queue or another agent), do not start another. `mrgn_open {path}` joins it and returns the same URL. Otherwise wait with `mrgn_result {path, wait_seconds: 300}` or `mrgn status <file> --wait 300`, then apply the result as above. Never pass `fresh` to get around an open review.

## Queue

- `mrgn queue add a.md b.md --by <your-agent-name> --note "why"` or `mrgn_queue_add {paths, by, note}`
- `mrgn queue list --json` or `mrgn_queue_list` shows status and outcome per document.
- After the person's `mrgn queue` run, read each result with `mrgn status <file>` or `mrgn_result {path}`.

## Spikes: research and report back

A spike is a statement the person could not decide on without more information, with their question. Each one is self-contained and has a key.

1. List them: `mrgn spikes --status open --json` or `mrgn_spikes {status: "open", brief: true}` (omit the path for every document on this machine).
2. Dispatch one sub-agent per spike, in parallel when you can. Give it the spike's `brief` (`mrgn spike brief <key>` prints it): the statement, its context, the question, and how to report. One spike per sub-agent keeps the research focused.
3. The sub-agent first claims the spike: `mrgn spike claim <key> --by <name>` or `mrgn_spike_claim {key, by}`. If someone else holds it, pick another.
4. It researches the question and reports: `mrgn spike findings <key> --by <name> --text "..."` (or `--text -` to read stdin) or `mrgn_spike_findings {key, findings, by}`. Findings: a direct answer first, then the evidence with sources, then confidence (high, medium, low). Under 200 words.
5. Do not edit the document or decide for the person. Findings show up next to the statement in the open review, and the document goes back into the person's queue. Tell the person which spikes have findings.
