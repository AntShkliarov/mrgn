import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, writeFileSync, readFileSync, existsSync, copyFileSync, unlinkSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { segment } from "../dist/core/segment.js";
import { renderCritic, rejectAll, acceptAll } from "../dist/core/critic.js";
import { ReviewSession, readResult, finalizeFile, ConflictError } from "../dist/core/session.js";

const example = new URL("../examples/strategy.md", import.meta.url).pathname;
process.env.MRGN_HOME = mkdtempSync(join(tmpdir(), "mrgn-home-"));
const tmp = () => mkdtempSync(join(tmpdir(), "mrgn-"));

test("segments prose and skips code, tables and front matter", () => {
  const seg = segment(readFileSync(example, "utf8"));
  const texts = seg.statements.map((s) => s.text);
  assert.ok(texts.includes("The European market for review tooling is saturated."));
  assert.ok(seg.statements.some((s) => s.block === "code" && s.text.includes("console.log")), "code block is one item");
  assert.ok(!texts.some((t) => t.includes("Claim | Share") || t.includes("title:")), "header and front matter are not items");
  assert.ok(texts.includes("Acme leads the market | 60% | Gartner 2021"), "table rows are items");
  assert.ok(texts.some((t) => t.startsWith("Segmentation may split") && t.endsWith("U.S. policy.")), "abbreviations stay in one sentence");
  assert.ok(texts.includes("See [the spec](https://example.com/spec. v2) for details."), "never splits inside a link");
  const ids = new Set(seg.statements.map((s) => s.id));
  assert.equal(ids.size, seg.statements.length, "ids are unique");
  assert.deepEqual(segment(readFileSync(example, "utf8")).statements.map((s) => s.id), [...ids], "ids are deterministic");
});

test("pieces rebuild the source exactly", () => {
  const src = readFileSync(example, "utf8");
  const seg = segment(src);
  assert.equal(renderCritic(seg, {}), src);
});

test("CriticMarkup round-trips: reject restores the original, accept applies verdicts", () => {
  const src = readFileSync(example, "utf8");
  const seg = segment(src);
  const [a, b, c] = seg.statements;
  const marked = renderCritic(seg, {
    [a.id]: { verdict: "declined", reason: "Not proven" },
    [b.id]: { verdict: "amended", amendment: "Incumbents hold most seats." },
    [c.id]: { verdict: "approved" },
  });
  assert.match(marked, /\{--The European market for review tooling is saturated\.--\}\{>>Not proven<<\}/);
  assert.match(marked, /\{~~Incumbents such as Acme hold 60% of seats, e\.g\. in legal and finance\.~>Incumbents hold most seats\.~~\}/);
  assert.equal(rejectAll(marked), src);
  const clean = acceptAll(marked);
  assert.match(clean, /\nIncumbents hold most seats\. We believe a calm/);
  assert.ok(!clean.includes("{"), "no marks left");
});

test("session: decide, finish, ledger, reopen and re-anchor", () => {
  const dir = tmp();
  const f = join(dir, "doc.md");
  copyFileSync(example, f);
  const s = ReviewSession.open(f, { narratives: {} });
  const ids = s.statements.map((x) => x.id);
  const sat = s.statements.filter((x) => x.text.includes("saturated")).map((x) => x.id);
  s.setNarratives(Object.fromEntries(sat.map((i) => [i, "market is saturated"])));
  s.decide(ids, "approved");
  s.decide(sat, "declined", undefined, "No data");
  const r = s.finish();
  assert.equal(r.outcome, "changes_requested");
  assert.equal(r.exitCode, 1);
  assert.equal(r.changes.length, 2);
  assert.ok(r.changes.every((c) => c.narrative === "market is saturated" && c.reason === "No data"));
  const ledger = JSON.parse(readFileSync(join(dir, "doc.mrgn.json"), "utf8"));
  assert.equal(ledger.status, "finished");
  assert.equal(ledger.summary.declined, 2);
  assert.match(readFileSync(f, "utf8"), /\{--The market is saturated, so growth will be slow\.--\}/);

  // Reopen the marked file: same statements, verdicts restored from the ledger.
  const again = ReviewSession.open(f);
  assert.deepEqual(again.statements.map((x) => x.id), ids);
  assert.equal(again.summary().declined, 2);
  assert.equal(again.summary().pending, 0);
  assert.equal(readResult(f).outcome, "changes_requested");

  // Edit the source: unchanged sentences keep their verdicts, new ones are pending.
  const edited = rejectAll(readFileSync(f, "utf8")).replace("Then iterate.", "Then iterate weekly.");
  writeFileSync(f, edited);
  const third = ReviewSession.open(f);
  assert.equal(third.summary().pending, 1);

  finalizeFile(f, join(dir, "clean.md"));
  assert.ok(existsSync(join(dir, "clean.md")));
});

test("outcomes and exit codes", () => {
  const dir = tmp();
  const f = join(dir, "a.md");
  writeFileSync(f, "One claim. Two claims.\n");
  const s = ReviewSession.open(f);
  assert.equal(s.result().exitCode, 2);
  s.decide(s.statements.map((x) => x.id), "approved");
  assert.equal(s.result().exitCode, 0);
  s.decide([s.statements[1].id], "amended", "Three claims.");
  assert.equal(s.result().exitCode, 1);
  assert.throws(() => s.decide([s.statements[0].id], "amended", ""), /amendment/);
});

test("text inside XML-style tags is reviewable; the tags stay as they are", () => {
  const src =
    "Intro.\n\n<examples>\n<yes>\n<goal>Testing for four apps</goal>\n<answer>Too large: split it. List the guides.</answer>\n</yes>\n</examples>\n\n" +
    "<rules>\nBe <b>brief</b>, always.\n- Use plain words\n<!-- a note to self -->\n<script>run()</script>\n</rules>\n\n<p align=\"center\"><img src=\"x.png\" alt=\"Logo\"></p>\n";
  const seg = segment(src);
  assert.deepEqual(
    seg.statements.map((s) => s.raw),
    ["Intro.", "Testing for four apps", "Too large: split it.", "List the guides.", "Be <b>brief</b>, always.", "Use plain words"],
  );
  const join = (ps) => ps.map((p) => (p.kind === "text" ? p.text : p.parts ? join(p.parts) : seg.statements.find((s) => s.id === p.id).raw)).join("");
  assert.equal(join(seg.pieces), src, "pieces rebuild the source exactly");
  // Each HTML block is one piece that holds its tags and the statements between them.
  const html = seg.pieces.filter((p) => p.kind === "html");
  assert.equal(html.length, 3);
  assert.ok(html[0].parts[0].text.startsWith("<examples>\n<yes>\n<goal>"));
  assert.equal(html[0].parts.filter((p) => p.kind === "stmt").length, 3);
  const [, goal, , list] = seg.statements;
  const marked = renderCritic(seg, { [goal.id]: { verdict: "amended", amendment: "Testing for one app" }, [list.id]: { verdict: "declined" } });
  assert.ok(marked.includes("<goal>{~~Testing for four apps~>Testing for one app~~}</goal>"));
  assert.ok(marked.includes("</answer>") && marked.includes("<answer>Too large: split it. {--List the guides.--}</answer>"));
  assert.equal(rejectAll(marked), src);
  assert.ok(acceptAll(marked).includes("<goal>Testing for one app</goal>\n<answer>Too large: split it. </answer>"));
});

test("code blocks are one reviewable item; marks keep fences on their own lines", () => {
  const src = "Intro line.\n\n```sh\nrm -rf build\nnpm run build\n```\n\nOutro line.\n";
  const seg = segment(src);
  const code = seg.statements.find((s) => s.block === "code");
  assert.ok(code, "code block is a statement");
  assert.equal(code.raw, "```sh\nrm -rf build\nnpm run build\n```");
  const declined = renderCritic(seg, { [code.id]: { verdict: "declined", reason: "dangerous" } });
  assert.equal(declined, "Intro line.\n\n{--\n```sh\nrm -rf build\nnpm run build\n```\n--}{>>dangerous<<}\n\nOutro line.\n");
  assert.equal(rejectAll(declined), src);
  assert.equal(acceptAll(declined), "Intro line.\n\nOutro line.\n");
  const amended = renderCritic(seg, { [code.id]: { verdict: "amended", amendment: "```sh\nnpm run build\n```" } });
  assert.equal(rejectAll(amended), src);
  assert.equal(acceptAll(amended), "Intro line.\n\n```sh\nnpm run build\n```\n\nOutro line.\n");
});

test("table rows: marks go inside cells, the table stays valid, accept drops declined rows", () => {
  const src = "Intro.\n\n| Claim | Share |\n|---|---:|\n| Acme leads | 60% |\n| Beta follows | 25% |\n\nEnd.\n";
  const seg = segment(src);
  const rows = seg.statements.filter((s) => s.block === "row");
  assert.equal(rows.length, 2);
  assert.equal(rows[0].text, "Acme leads | 60%");
  assert.equal(renderCritic(seg, {}), src);
  const marked = renderCritic(seg, {
    [rows[0].id]: { verdict: "amended", amendment: "| Acme leads | 55% |", reason: "2024 data" },
    [rows[1].id]: { verdict: "declined", reason: "unsourced" },
  });
  assert.equal(marked, "Intro.\n\n| Claim | Share |\n|---|---:|\n| Acme leads | {~~60%~>55%~~}{>>2024 data<<} |\n| {--Beta follows--} | {--25%--}{>>unsourced<<} |\n\nEnd.\n");
  assert.equal(rejectAll(marked), src);
  assert.equal(acceptAll(marked), "Intro.\n\n| Claim | Share |\n|---|---:|\n| Acme leads | 55% |\n\nEnd.\n");
});

test("an interrupted review resumes: verdicts and position come back, from the cache if the sidecar is gone", () => {
  const dir = tmp();
  const f = join(dir, "doc.md");
  copyFileSync(example, f);
  const s = ReviewSession.open(f);
  const [a, b, c] = s.statements.map((x) => x.id);
  s.decide([a], "approved");
  s.decide([b], "declined", undefined, "weak");
  s.setCursor(c);
  // No finish(): the process dies here.
  const again = ReviewSession.open(f);
  assert.equal(again.verdictOf(a), "approved");
  assert.equal(again.verdictOf(b), "declined");
  assert.equal(again.uiState().cursor, c);
  assert.equal(readFileSync(f, "utf8"), readFileSync(example, "utf8"), "the document is untouched until finish");

  unlinkSync(join(dir, "doc.mrgn.json"));
  const fromCache = ReviewSession.open(f);
  assert.equal(fromCache.verdictOf(b), "declined");
  assert.equal(fromCache.uiState().cursor, c);
  assert.equal(ReviewSession.open(f, { fresh: true }).summary().pending, fromCache.statements.length);
});

test("comments: statement notes and an overall comment reach the file, the ledger and the result", () => {
  const dir = tmp();
  const f = join(dir, "doc.md");
  const src = "# Plan\n\nWe launch in March. Sales will double.\n\n| A | B |\n|---|---|\n| x | y |\n";
  writeFileSync(f, src);
  const s = ReviewSession.open(f);
  const [launch, sales, row] = s.statements.map((x) => x.id);
  s.decide([launch, row], "approved");
  s.decide([sales], "declined", undefined, "No basis");
  s.comment(launch, "Check the date with legal");
  s.comment(sales, "Maybe reframe as a goal");
  s.comment(row, "Add a source column");
  s.setDocComment("Too optimistic overall. Rewrite the sales section around risks.");
  const r = s.finish();
  assert.equal(r.comment, "Too optimistic overall. Rewrite the sales section around risks.");
  assert.deepEqual(r.notes.map((n) => n.comment), ["Check the date with legal", "Maybe reframe as a goal", "Add a source column"]);
  assert.match(r.next, /overall comment/);
  const marked = readFileSync(f, "utf8");
  assert.equal(
    marked,
    "{>>mrgn review: Too optimistic overall. Rewrite the sales section around risks.<<}\n\n# Plan\n\n{==We launch in March.==}{>>Check the date with legal<<} {--Sales will double.--}{>>No basis<<}{>>Maybe reframe as a goal<<}\n\n| A | B |\n|---|---|\n| x | y |\n",
  );
  assert.equal(rejectAll(marked), src);
  assert.equal(acceptAll(marked), "# Plan\n\nWe launch in March.\n\n| A | B |\n|---|---|\n| x | y |\n");
  const again = ReviewSession.open(f);
  assert.equal(again.docComment, r.comment);
  assert.equal(again.uiState().statements[0].comment, "Check the date with legal");
  s.comment(launch, "");
  assert.equal(s.result().notes.length, 2);
});

test("spikes: an unresolved verdict with a question, exit code 4, listed, claimed, answered and re-queued", async () => {
  const { listSpikes, claimSpike, attachFindings, findSpike } = await import("../dist/core/spikes.js");
  const { readQueue } = await import("../dist/core/queue.js");
  const { spikeStorePath } = await import("../dist/core/session.js");
  const dir = tmp();
  const f = join(dir, "doc.md");
  const src = "# Market\n\nWe launch in March. The market grows 40% a year. Churn is low.\n";
  writeFileSync(f, src);
  const s = ReviewSession.open(f);
  const [launch, growth, churn] = s.statements.map((x) => x.id);
  s.decide([launch, churn], "approved");
  s.decide([growth], "spike", undefined, "Source for 40%?");
  const r = s.finish();
  assert.equal(r.outcome, "research_needed");
  assert.equal(r.exitCode, 4);
  assert.equal(r.summary.spike, 1);
  assert.equal(r.spikes.length, 1);
  const marked = readFileSync(f, "utf8");
  assert.equal(marked, "# Market\n\nWe launch in March. {==The market grows 40% a year.==}{>>spike: Source for 40%?<<} Churn is low.\n");
  assert.equal(rejectAll(marked), src);

  const [sp] = listSpikes(f);
  assert.equal(sp.status, "open");
  assert.equal(sp.question, "Source for 40%?");
  assert.equal(sp.context.before, "We launch in March.");
  assert.ok(listSpikes(undefined, "open").some((x) => x.key === sp.key), "found machine-wide through the cache");
  assert.ok(JSON.parse(readFileSync(spikeStorePath(), "utf8")).spikes.some((x) => x.key === sp.key), "spikes.json lists it");

  assert.equal(claimSpike(sp.key, "agent-a").status, "claimed");
  assert.throws(() => claimSpike(sp.key, "agent-b"), /already claimed/);
  assert.equal(claimSpike(sp.key, "agent-b", true).claim.by, "agent-b");

  const { spike, queued } = attachFindings({ key: sp.key }, "Gartner 2025 says 38%. Medium confidence.", "agent-b");
  assert.equal(spike.status, "answered");
  assert.equal(spike.findings.text, "Gartner 2025 says 38%. Medium confidence.");
  assert.equal(queued.path, f);
  assert.ok(readQueue().some((i) => i.path === f && i.status === "queued"), "document is back in the queue");
  assert.equal(findSpike(sp.key).status, "answered");

  const again = ReviewSession.open(f);
  assert.equal(again.uiState().spikes[0].findings.by, "agent-b");
  assert.throws(() => again.addFindings(launch, "x"), /not a spike/);
  again.decide([growth], "amended", "The market grows about 38% a year.");
  assert.equal(again.finish().outcome, "changes_requested");
  assert.equal(listSpikes(f).length, 0, "a decided spike leaves the list");
});

test("a passage amended from several statements: the first carries it, the rest fold in", () => {
  const dir = tmp();
  const f = join(dir, "doc.md");
  const src = "# T\n\nAlpha is true. Beta is false. Gamma is vague. Delta stays.\n";
  writeFileSync(f, src);
  const s = ReviewSession.open(f);
  const [a, b, c, d] = s.statements.map((x) => x.id);
  s.decide([a], "amended", "Alpha and beta are both partly true.");
  s.decide([b, c], "declined", undefined, "merged into the amended passage");
  s.decide([d], "approved");
  s.finish();
  const marked = readFileSync(f, "utf8");
  assert.equal(rejectAll(marked), src);
  assert.equal(acceptAll(marked), "# T\n\nAlpha and beta are both partly true. Delta stays.\n");
});

test("the spikes view knows about spikes in other documents", async () => {
  const { spikesElsewhere } = await import("../dist/core/session.js");
  const dir = tmp();
  const a = join(dir, "a.md");
  const b = join(dir, "b.md");
  writeFileSync(a, "# A\n\nAlpha is true. Beta is unclear.\n");
  writeFileSync(b, "# B\n\nGamma holds.\n");
  const sa = ReviewSession.open(a);
  sa.decide(sa.statements.map((x) => x.id), "spike", undefined, "Source?");
  const sb = ReviewSession.open(b);
  const st = sb.uiState();
  assert.equal(st.spikes.length, 0);
  const other = st.elsewhere.find((x) => x.file === a);
  assert.deepEqual(other, { file: a, total: 2, answered: 0 });
  assert.ok(!spikesElsewhere(a).some((x) => x.file === a), "a document does not list itself");
});

test("a spike whose statement changed stays as an earlier-revision spike", () => {
  const dir = tmp();
  const f = join(dir, "r.md");
  writeFileSync(f, "# R\n\nAlpha is true. Beta is unclear.\n");
  const s1 = ReviewSession.open(f);
  const beta = s1.statements.find((x) => x.text.startsWith("Beta")).id;
  const alpha = s1.statements.find((x) => x.text.startsWith("Alpha")).id;
  s1.decide([beta], "spike", undefined, "Source?");
  s1.decide([alpha], "approve");
  s1.addFindings(beta, "Beta is clear per the 2025 report.");
  s1.finish();
  writeFileSync(f, "# R\n\nAlpha is true. Beta is clear per the 2025 report.\n");
  const s2 = ReviewSession.open(f);
  const sp = s2.uiState().spikes;
  assert.equal(sp.length, 1);
  assert.equal(sp[0].earlier, true);
  assert.equal(sp[0].id, beta);
  assert.match(sp[0].findings.text, /2025 report/);
  assert.notEqual(s2.result().outcome, "research_needed", "earlier spikes don't hold up the outcome");
  assert.throws(() => s2.decide([beta], "approve"), /earlier revision/);
  s2.decide([beta], "pending");
  assert.equal(s2.uiState().spikes.length, 0, "X drops it");
  s2.saveLedger();
  assert.equal(ReviewSession.open(f).uiState().spikes.length, 0, "a dropped spike stays dropped");
});

test("session: a change based on an older version of a statement is refused; a retried save passes", () => {
  const dir = tmp();
  const f = join(dir, "doc.md");
  writeFileSync(f, "# Plan\n\n- First claim.\n- Second claim.\n");
  const s = ReviewSession.open(f, { narratives: {} });
  const [a, b] = s.statements.map((x) => x.id);
  // Tab one approves; tab two, still showing it pending, declines it.
  s.decide([a], "approved", undefined, undefined, [{ verdict: "pending" }]);
  assert.throws(() => s.decide([a], "declined", undefined, "no", [{ verdict: "pending" }]), ConflictError);
  assert.equal(s.verdictOf(a), "approved", "the earlier change stands");
  // The same save sent twice (its first answer got lost) is not a conflict.
  s.decide([b], "amended", "Second claim, reworded.", " why ", [{ verdict: "pending" }]);
  s.decide([b], "amended", "Second claim, reworded.", "why", [{ verdict: "pending" }]);
  // Without an expectation (older pages, agents) the change goes through as before.
  s.decide([a], "declined");
  assert.equal(s.verdictOf(a), "declined");
  s.comment(a, "note one", "");
  assert.throws(() => s.comment(a, "note two", ""), ConflictError);
  s.comment(a, "note two", "note one");
});
