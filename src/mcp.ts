import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { StdioServerTransport } from "@modelcontextprotocol/sdk/server/stdio.js";
import { z } from "zod";
import { resolve } from "node:path";
import { APP_NAME, APP_VERSION } from "./name.js";
import { ReviewSession, readResult, finalizeFile } from "./core/session.js";
import { segment } from "./core/segment.js";
import { readFileSync } from "node:fs";
import { ReviewHttp, openBrowser, uiHtml } from "./http.js";
import { enqueue, readQueue, pendingCount } from "./core/queue.js";
import { findLive, reachable, waitForResult, versionWarning, servedByOlder, releaseLive, announceMove, type LiveReview } from "./core/live.js";
import { listSpikes, attachFindings, claimSpike, findSpike, brief } from "./core/spikes.js";

const UI_URI = `ui://${APP_NAME}/review.html`;
const UI_MIME = "text/html;profile=mcp-app";
const UI_EXTENSION = "io.modelcontextprotocol/ui";

const INSTRUCTIONS = `${APP_NAME} lets a person review a long Markdown document statement by statement: approve, decline or amend each sentence.
Workflow:
1. Optional: call ${APP_NAME}_segment to list statements, then tag them with narratives (the line of argument each one serves) and pass them to ${APP_NAME}_open.
2. Call ${APP_NAME}_open with the file path. In hosts with MCP Apps the review appears inline; otherwise give the person the returned URL (a browser tab is opened on this machine).
3. Call ${APP_NAME}_result with wait_seconds to block until the person finishes (repeat while outcome is "incomplete" and status is "in_review").
Spikes: the person can mark a statement as a spike (needs research). The result's "spikes" list holds the questions; ${APP_NAME}_spikes lists them (self-contained, with keys and optional briefs) so you can dispatch one sub-agent per spike; each claims it with ${APP_NAME}_spike_claim and reports with ${APP_NAME}_spike_findings, which re-queues the document for the person.
Not urgent? ${APP_NAME}_queue_add puts files in the person's review queue instead; check back with ${APP_NAME}_queue_list or ${APP_NAME}_result.
4. Act on the result: read the overall comment and the notes first (they say where to take the document next), then drop declined statements, use amendment text for amended ones, treat reasons as instructions. The file already holds CriticMarkup; ${APP_NAME}_finalize writes clean Markdown.
Never decide verdicts on the person's behalf.`;

function text(t: string, structured?: Record<string, unknown>) {
  return { content: [{ type: "text" as const, text: t }], ...(structured ? { structuredContent: structured } : {}) };
}

export async function runMcp(): Promise<void> {
  const http = new ReviewHttp();
  // A newer mrgn took one of these reviews over: forget it here, so the next call joins it there.
  http.onRelease = (s) => {
    if (byPath.get(s.path) === s) byPath.delete(s.path);
    byId.delete(s.id);
  };
  const byPath = new Map<string, ReviewSession>();
  const byId = new Map<string, ReviewSession>();
  const server = new McpServer({ name: APP_NAME, version: APP_VERSION }, { instructions: INSTRUCTIONS });

  const clientHasUi = (): boolean => {
    const caps = server.server.getClientCapabilities() as any;
    return Boolean(caps?.extensions?.[UI_EXTENSION]);
  };

  const session = (id: string): ReviewSession => {
    const s = byId.get(id);
    if (!s) throw new Error(`No live review session ${id}. Call ${APP_NAME}_open again.`);
    return s;
  };

  // Reviews this server joined rather than opened: session id -> API base in the other process.
  const remote = new Map<string, string>();
  const call = async (id: string, route: string, body?: unknown): Promise<any> => {
    const r = await fetch(`${remote.get(id)}/${route}`, body === undefined ? undefined : { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify(body) });
    const j = await r.json();
    if (!r.ok) throw new Error(j?.error ?? `The review in the other process answered ${r.status}`);
    return j;
  };
  const sumOf = (st: { summary: { total: number; pending: number } }) => `${st.summary.total - st.summary.pending} of ${st.summary.total} reviewed`;

  server.registerResource(
    "review-ui",
    UI_URI,
    { title: `${APP_NAME} review stream`, mimeType: UI_MIME, _meta: { ui: { prefersBorder: false } } },
    async () => ({ contents: [{ uri: UI_URI, mimeType: UI_MIME, text: uiHtml() }] }),
  );

  server.registerTool(
    `${APP_NAME}_segment`,
    {
      title: "List statements",
      description: "Split a Markdown file into reviewable statements (sentences of prose). Returns id, line, heading path and text for each. Use the ids to tag narratives before opening a review.",
      inputSchema: { path: z.string().describe("Path to the Markdown file") },
    },
    async ({ path }) => {
      const seg = segment(readFileSync(resolve(path), "utf8"));
      const statements = seg.statements.map((s) => ({ id: s.id, line: s.line, headingPath: s.headingPath, text: s.text }));
      return text(JSON.stringify({ file: resolve(path), count: statements.length, statements }, null, 1), { statements });
    },
  );

  server.registerTool(
    `${APP_NAME}_open`,
    {
      title: "Open a review",
      description:
        "Open a statement-by-statement review of a Markdown file for the person. Shows the review inline where the host supports MCP Apps, and always returns a local URL. Verdicts are saved to <file>.mrgn.json as they are made. Follow with " +
        `${APP_NAME}_result.`,
      inputSchema: {
        path: z.string().describe("Path to the Markdown file"),
        narratives: z.record(z.string(), z.string()).optional().describe("Statement id -> narrative tag, from " + `${APP_NAME}_segment`),
        fresh: z.boolean().optional().describe("Ignore any earlier review of this file and start over"),
        open_browser: z.boolean().optional().describe("Open a browser tab on this machine. Default: only when the host cannot show the inline UI"),
      },
      _meta: { ui: { resourceUri: UI_URI }, "ui/resourceUri": UI_URI },
    },
    async ({ path, narratives, fresh, open_browser }) => {
      const abs = resolve(path);
      let s = byPath.get(abs);
      let takenFrom: LiveReview | undefined;
      if (!s || s.finished) {
        // Already open elsewhere (the CLI, the queue, another agent's server)? Join that review,
        // or take it over when that process runs older mrgn code.
        const rec = findLive(abs);
        if (rec && (await reachable(rec)) && servedByOlder(rec) && (await releaseLive(rec))) takenFrom = rec;
        else if (rec && (await reachable(rec))) {
          if (fresh) throw new Error(`${abs} is open for review at ${rec.url}. Ask the person to finish or close it before starting over.`);
          remote.set(rec.sessionId, rec.api);
          const st = await call(rec.sessionId, "state");
          if (open_browser) openBrowser(rec.url);
          const warn = versionWarning(rec);
          return text(
            `Joined the review of ${abs} already open in another process: ${st.summary.total} statements, ${st.summary.pending} pending.\n` +
              (warn ? `Warning, tell the person: ${warn}\n` : "") +
              `Browser URL: ${rec.url}\n` +
              (narratives ? "Narratives were not applied: the review was opened without them. " : "") +
              `Next: call ${APP_NAME}_result with wait_seconds to collect the verdicts.`,
            { sessionId: rec.sessionId, url: rec.url, file: abs, summary: st.summary, joined: true },
          );
        }
      }
      if (!s || s.finished || fresh) {
        // A fresh start replaces this file's review: stop serving the old one, so its tab cannot
        // keep saving to the same ledger. Its page then says it lost the server.
        if (s) {
          http.remove(s);
          byId.delete(s.id);
        }
        s = ReviewSession.open(abs, { narratives, fresh });
        byPath.set(abs, s);
        byId.set(s.id, s);
        s.saveLedger();
      } else if (narratives) s.setNarratives(narratives);
      await http.start();
      http.add(s);
      const url = http.url(s);
      if (takenFrom) await announceMove(takenFrom, url);
      const inline = clientHasUi();
      if (open_browser ?? !inline) openBrowser(url);
      const sum = s.summary();
      return text(
        `Review open for ${abs}: ${sum.total} statements, ${sum.pending} pending.\n` +
          (inline ? "The review is shown inline. " : "") +
          `Browser URL: ${url}\nNext: call ${APP_NAME}_result with wait_seconds to collect the verdicts.`,
        { sessionId: s.id, url, file: abs, summary: sum },
      );
    },
  );

  server.registerTool(
    `${APP_NAME}_result`,
    {
      title: "Get review result",
      description:
        "Get the verdicts for a file: outcome (approved, changes_requested, incomplete), counts, every declined or amended statement with its amendment and reason, the person's overall comment and per-statement notes (what to pivot on next), and pending ids. With wait_seconds, blocks until the person finishes or the time runs out.",
      inputSchema: {
        path: z.string().describe("Path to the Markdown file"),
        wait_seconds: z.number().int().min(0).max(3600).optional().describe("Wait up to this long for the person to finish. Default 0"),
      },
    },
    async ({ path, wait_seconds }) => {
      const abs = resolve(path);
      const s = byPath.get(abs);
      if (s && wait_seconds) await s.waitFinished(wait_seconds * 1000);
      // Not ours: the review may be open in the CLI or another server. Its ledger tells us when it is done.
      const r = s ? s.result() : wait_seconds ? await waitForResult(abs, wait_seconds * 1000) : readResult(abs);
      return text(JSON.stringify(r, null, 1), r as unknown as Record<string, unknown>);
    },
  );

  server.registerTool(
    `${APP_NAME}_finalize`,
    {
      title: "Finalize document",
      description: "Accept every CriticMarkup mark in the file (remove declined text, apply amendments, drop comments) and write clean Markdown.",
      inputSchema: {
        path: z.string().describe("Path to the reviewed Markdown file"),
        out: z.string().optional().describe("Write here instead of overwriting the file"),
      },
    },
    async ({ path, out }) => text(`Clean Markdown written to ${finalizeFile(path, out)}`),
  );

  server.registerTool(
    `${APP_NAME}_queue_add`,
    {
      title: "Queue documents for review",
      description:
        `Add Markdown files to the person's review queue instead of opening a review now. The person works through the queue later with \`${APP_NAME} queue\`. ` +
        `Collect verdicts afterwards with ${APP_NAME}_result or ${APP_NAME}_queue_list.`,
      inputSchema: {
        paths: z.array(z.string()).min(1).describe("Markdown files to queue"),
        note: z.string().optional().describe("Why these need review, shown to the person"),
        by: z.string().optional().describe("Your agent name, shown to the person. Default: agent"),
      },
    },
    async ({ paths, note, by }) => {
      const items = enqueue(paths, by ?? "agent", note);
      return text(`Queued ${items.length}. ${pendingCount()} document(s) waiting for review.`, { items });
    },
  );

  server.registerTool(
    `${APP_NAME}_queue_list`,
    {
      title: "List the review queue",
      description: "List the review queue: each document's status (queued, in_review, done, missing) and, once reviewed, its outcome.",
      inputSchema: {},
    },
    async () => {
      const items = readQueue();
      return text(JSON.stringify(items, null, 1), { items });
    },
  );

  server.registerTool(
    `${APP_NAME}_spikes`,
    {
      title: "List spikes",
      description:
        "List spikes: statements the person marked for research before deciding. Each spike is self-contained (statement, surrounding sentences, section, question, status, findings) and has a key, so you can hand one to a sub-agent. Without a path, lists spikes across every document reviewed on this machine. Set brief to get a ready-to-send research task per spike.",
      inputSchema: {
        path: z.string().optional().describe("One Markdown file; omit for all documents"),
        status: z.enum(["open", "claimed", "answered"]).optional().describe("Only spikes in this state; 'open' is work nobody has picked up"),
        brief: z.boolean().optional().describe("Include a self-contained research brief for each spike"),
      },
    },
    async ({ path, status, brief: withBrief }) => {
      const spikes = listSpikes(path, status).map((s) => (withBrief ? { ...s, brief: brief(s) } : s));
      return text(spikes.length ? JSON.stringify(spikes, null, 1) : "No open spikes.", { spikes });
    },
  );

  server.registerTool(
    `${APP_NAME}_spike_claim`,
    {
      title: "Claim a spike",
      description: "Mark a spike as being researched by you, so parallel agents do not duplicate it. Fails if someone else holds it unless force is set.",
      inputSchema: { key: z.string(), by: z.string().describe("Your agent name"), force: z.boolean().optional() },
    },
    async ({ key, by, force }) => {
      const sp = findSpike(key);
      const live = byPath.get(sp.file);
      const r = claimSpike(key, by, force, live && !live.finished ? live : undefined);
      return text(`Claimed ${key} for ${by}.`, r as unknown as Record<string, unknown>);
    },
  );

  server.registerTool(
    `${APP_NAME}_spike_findings`,
    {
      title: "Attach findings to a spike",
      description:
        "Attach what you found while researching a spike: a direct answer, the evidence with sources, and your confidence. The spike stays open for the person to decide; the document goes back into their review queue with your findings next to the statement.",
      inputSchema: {
        key: z.string().describe("Spike key from mrgn_spikes"),
        findings: z.string().describe("What you found, with sources"),
        by: z.string().optional().describe("Your agent name. Default: agent"),
      },
    },
    async ({ key, findings, by }) => {
      const sp = findSpike(key);
      const live = byPath.get(sp.file);
      const r = attachFindings({ key }, findings, by ?? "agent", live && !live.finished ? live : undefined);
      return text(`Findings attached to ${key}. ${sp.file} is back in the review queue.`, r as unknown as Record<string, unknown>);
    },
  );

  // Tools below are for the inline UI only; the model does not see them.
  const appOnly = { ui: { resourceUri: UI_URI, visibility: ["app"] } };

  server.registerTool(
    `${APP_NAME}_ui_state`,
    { description: "UI only: full state of a review session.", inputSchema: { session_id: z.string() }, _meta: appOnly },
    async ({ session_id }) => {
      const st = remote.has(session_id) ? await call(session_id, "state") : session(session_id).uiState();
      return text(sumOf(st), st as unknown as Record<string, unknown>);
    },
  );

  server.registerTool(
    `${APP_NAME}_ui_decide`,
    {
      description: "UI only: record the person's verdict on statements.",
      inputSchema: {
        session_id: z.string(),
        ids: z.array(z.string()),
        verdict: z.enum(["pending", "approved", "declined", "amended", "spike"]),
        amendment: z.string().optional(),
        reason: z.string().optional(),
        expect: z
          .array(z.object({ verdict: z.enum(["pending", "approved", "declined", "amended", "spike"]), amendment: z.string().optional(), reason: z.string().optional() }).nullable())
          .optional()
          .describe("What the page showed before this change, per id; refused if another tab changed it first."),
      },
      _meta: appOnly,
    },
    async ({ session_id, ids, verdict, amendment, reason, expect }) => {
      if (remote.has(session_id)) {
        const st = await call(session_id, "decide", { ids, verdict, amendment, reason, expect });
        return text(sumOf(st), { summary: st.summary });
      }
      const s = session(session_id);
      s.decide(ids, verdict, amendment, reason, expect);
      const sum = s.summary();
      return text(`${sum.total - sum.pending} of ${sum.total} reviewed`, { summary: sum });
    },
  );

  server.registerTool(
    `${APP_NAME}_ui_comment`,
    {
      description: "UI only: the person's note on a statement, or on the whole document when id is omitted.",
      inputSchema: { session_id: z.string(), id: z.string().optional(), text: z.string(), expect: z.string().optional() },
      _meta: appOnly,
    },
    async ({ session_id, id, text: t, expect }) => {
      if (remote.has(session_id)) return await call(session_id, "comment", { id, text: t, expect }), text("ok");
      const s = session(session_id);
      if (id) s.comment(id, t, expect);
      else s.setDocComment(t);
      return text("ok");
    },
  );

  server.registerTool(
    `${APP_NAME}_ui_cursor`,
    { description: "UI only: remember which statement the person is on.", inputSchema: { session_id: z.string(), id: z.string() }, _meta: appOnly },
    async ({ session_id, id }) => {
      if (remote.has(session_id)) return await call(session_id, "cursor", { id }), text("ok");
      session(session_id).setCursor(id);
      return text("ok");
    },
  );

  server.registerTool(
    `${APP_NAME}_ui_finish`,
    { description: "UI only: the person finished the review.", inputSchema: { session_id: z.string(), comment: z.string().optional() }, _meta: appOnly },
    async ({ session_id, comment }) => {
      if (remote.has(session_id)) {
        const st = await call(session_id, "finish", comment === undefined ? {} : { comment });
        const r = readResult(st.path);
        return text(JSON.stringify(r), r as unknown as Record<string, unknown>);
      }
      const s = session(session_id);
      if (comment !== undefined) s.setDocComment(comment);
      const r = s.finish();
      return text(JSON.stringify(r), r as unknown as Record<string, unknown>);
    },
  );

  await server.connect(new StdioServerTransport());
}
