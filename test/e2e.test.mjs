import { test } from "node:test";
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { mkdtempSync, writeFileSync, readFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StdioClientTransport } from "@modelcontextprotocol/sdk/client/stdio.js";

const cli = new URL("../dist/cli.js", import.meta.url).pathname;
const tmp = () => mkdtempSync(join(tmpdir(), "mrgn-"));

function run(args, env = {}) {
  const p = spawn(process.execPath, [cli, ...args], { env: { ...process.env, ...env } });
  let out = "";
  let err = "";
  p.stdout.on("data", (d) => (out += d));
  const url = new Promise((res) => p.stderr.on("data", (d) => {
    err += d;
    const m = /(http:\/\/127\.0\.0\.1:\d+\/\S+)/.exec(err);
    if (m) res(m[1]);
  }));
  const done = new Promise((res) => p.on("exit", (code) => res({ code, out, err })));
  return { url, done };
}

async function api(base, path, body) {
  const r = await fetch(base + path, body ? { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify(body) } : undefined);
  return r.json();
}

test("CLI review: decisions over HTTP, CriticMarkup written, exit code 1", async () => {
  const dir = tmp();
  const f = join(dir, "doc.md");
  writeFileSync(f, "# T\n\nAlpha is true. Beta is false. Gamma is vague.\n");
  const { url, done } = run([f, "--no-open"]);
  const page = await url;
  const html = await (await fetch(page)).text();
  assert.match(html, /__MRGN_BOOT__/);
  // The page carries the server's own version (from package.json), never a build-time stamp.
  const { version } = JSON.parse(readFileSync(new URL("../package.json", import.meta.url), "utf8"));
  assert.ok(html.includes(JSON.stringify(version)));
  assert.doesNotMatch(html, /%%MRGN_VERSION%%/);
  const base = page.replace("/s/", "/api/s/");
  const st = await api(base, "/state");
  assert.equal(st.version, version);
  const [a, b, c] = st.statements.map((s) => s.id);
  await api(base, "/decide", { ids: [a], verdict: "approved" });
  await api(base, "/decide", { ids: [b], verdict: "declined", reason: "wrong" });
  await api(base, "/decide", { ids: [c], verdict: "amended", amendment: "Gamma is 3." });
  await api(base, "/finish", {});
  const r = await done;
  assert.equal(r.code, 1, r.err);
  const res = JSON.parse(r.out);
  assert.equal(res.outcome, "changes_requested");
  assert.equal(res.changes.length, 2);
  assert.equal(readFileSync(f, "utf8"), "# T\n\nAlpha is true. {--Beta is false.--}{>>wrong<<} {~~Gamma is vague.~>Gamma is 3.~~}\n");
});

test("CLI review: all approved exits 0; status reads the ledger", async () => {
  const dir = tmp();
  const f = join(dir, "doc.md");
  writeFileSync(f, "Only one claim here.\n");
  const { url, done } = run(["review", f, "--no-open"]);
  const base = (await url).replace("/s/", "/api/s/");
  const st = await api(base, "/state");
  await api(base, "/decide", { ids: st.statements.map((s) => s.id), verdict: "approved" });
  await api(base, "/finish", {});
  assert.equal((await done).code, 0);
  const s = run(["status", f]);
  assert.equal((await s.done).code, 0);
});

test("queue: add from CLI, work through two documents, exit code reflects worst outcome", async () => {
  const home = tmp();
  const env = { MRGN_HOME: home };
  const f1 = join(home, "one.md");
  const f2 = join(home, "two.md");
  writeFileSync(f1, "First doc claim.\n");
  writeFileSync(f2, "Second doc claim. Another one.\n");
  assert.equal((await run(["queue", "add", f1, "--note", "check tone"], env).done).code, 0);
  assert.equal((await run(["queue", "add", f2, "--by", "planner-agent"], env).done).code, 0);
  const list = JSON.parse((await run(["queue", "list", "--json"], env).done).out);
  assert.equal(list.length, 2);
  assert.equal(list[1].by, "planner-agent");

  const { url, done } = run(["queue", "--no-open"], env);
  const qurl = await url;
  const origin = new URL(qurl).origin;
  for (const verdict of ["approved", "declined"]) {
    const r = await fetch(qurl, { redirect: "manual" });
    assert.equal(r.status, 302);
    const loc = r.headers.get("location");
    const html = await (await fetch(origin + loc)).text();
    assert.match(html, /"queue":\{"position":\d,"total":2\}/);
    const base = origin + loc.replace("/s/", "/api/s/");
    const st = await api(base, "/state");
    await api(base, "/decide", { ids: st.statements.map((s) => s.id), verdict, reason: verdict === "declined" ? "no" : undefined });
    await api(base, "/finish", {});
    await new Promise((r) => setTimeout(r, 50));
  }
  const r = await done;
  assert.equal(r.code, 1, r.err);
  const results = JSON.parse(r.out);
  assert.deepEqual(results.map((x) => x.outcome), ["approved", "changes_requested"]);
  const after = JSON.parse((await run(["queue", "list", "--json"], env).done).out);
  assert.deepEqual(after.map((x) => x.status), ["done", "done"]);
});

test("MCP: tools, UI resource, open, inline decisions, result, queue", async () => {
  const home = tmp();
  const f = join(home, "doc.md");
  writeFileSync(f, "## Plan\n\nWe ship Monday. Nobody will object.\n");
  const transport = new StdioClientTransport({ command: process.execPath, args: [cli, "mcp"], env: { ...process.env, MRGN_HOME: home } });
  const client = new Client({ name: "test", version: "0" }, { capabilities: { extensions: { "io.modelcontextprotocol/ui": { mimeTypes: ["text/html;profile=mcp-app"] } } } });
  await client.connect(transport);
  try {
    const { tools } = await client.listTools();
    const names = tools.map((t) => t.name);
    for (const n of ["mrgn_segment", "mrgn_open", "mrgn_result", "mrgn_finalize", "mrgn_queue_add", "mrgn_queue_list"]) assert.ok(names.includes(n), n);
    const open = tools.find((t) => t.name === "mrgn_open");
    assert.equal(open._meta.ui.resourceUri, "ui://mrgn/review.html");
    assert.deepEqual(tools.find((t) => t.name === "mrgn_ui_decide")._meta.ui.visibility, ["app"]);

    const ui = await client.readResource({ uri: "ui://mrgn/review.html" });
    assert.equal(ui.contents[0].mimeType, "text/html;profile=mcp-app");
    assert.ok(ui.contents[0].text.length > 1000);

    const seg = await client.callTool({ name: "mrgn_segment", arguments: { path: f } });
    const ids = seg.structuredContent.statements.map((s) => s.id);
    assert.equal(ids.length, 2);

    const opened = await client.callTool({ name: "mrgn_open", arguments: { path: f, narratives: { [ids[1]]: "overconfidence" }, open_browser: false } });
    const sid = opened.structuredContent.sessionId;
    assert.match(opened.structuredContent.url, /^http:\/\/127\.0\.0\.1:\d+\/s\//);

    const pending = await client.callTool({ name: "mrgn_result", arguments: { path: f } });
    assert.equal(pending.structuredContent.outcome, "incomplete");

    const state = await client.callTool({ name: "mrgn_ui_state", arguments: { session_id: sid } });
    assert.equal(state.structuredContent.statements[1].narrative, "overconfidence");
    await client.callTool({ name: "mrgn_ui_decide", arguments: { session_id: sid, ids: [ids[0]], verdict: "approved" } });
    await client.callTool({ name: "mrgn_ui_decide", arguments: { session_id: sid, ids: [ids[1]], verdict: "declined", reason: "Speculative" } });
    const waiting = client.callTool({ name: "mrgn_result", arguments: { path: f, wait_seconds: 10 } });
    setTimeout(() => client.callTool({ name: "mrgn_ui_finish", arguments: { session_id: sid } }), 100);
    const result = (await waiting).structuredContent;
    assert.equal(result.status, "finished");
    assert.equal(result.outcome, "changes_requested");
    assert.equal(result.changes[0].reason, "Speculative");

    await client.callTool({ name: "mrgn_finalize", arguments: { path: f, out: join(home, "clean.md") } });
    assert.equal(readFileSync(join(home, "clean.md"), "utf8"), "## Plan\n\nWe ship Monday.\n");

    const q = await client.callTool({ name: "mrgn_queue_add", arguments: { paths: [f], by: "test-agent", note: "second pass" } });
    assert.equal(q.structuredContent.items[0].by, "test-agent");
    const ql = await client.callTool({ name: "mrgn_queue_list", arguments: {} });
    assert.equal(ql.structuredContent.items.length, 1);

    // Spikes: mark one inline, list it with a brief, claim it and answer it.
    writeFileSync(f, "## Plan\n\nWe ship Monday. Nobody will object.\n");
    const o2 = await client.callTool({ name: "mrgn_open", arguments: { path: f, open_browser: false, fresh: true } });
    const sid2 = o2.structuredContent.sessionId;
    await client.callTool({ name: "mrgn_ui_decide", arguments: { session_id: sid2, ids: [ids[1]], verdict: "spike", reason: "Who might object?" } });
    const sl = await client.callTool({ name: "mrgn_spikes", arguments: { path: f, brief: true } });
    const sp = sl.structuredContent.spikes[0];
    assert.equal(sp.question, "Who might object?");
    assert.match(sp.brief, /mrgn_spike_findings/);
    const cl = await client.callTool({ name: "mrgn_spike_claim", arguments: { key: sp.key, by: "sub-2" } });
    assert.equal(cl.structuredContent.status, "claimed");
    await client.callTool({ name: "mrgn_spike_findings", arguments: { key: sp.key, findings: "Legal may object.", by: "sub-2" } });
    const st2 = await client.callTool({ name: "mrgn_ui_state", arguments: { session_id: sid2 } });
    assert.equal(st2.structuredContent.spikes[0].findings.text, "Legal may object.", "the open session shows the findings");
  } finally {
    await client.close();
  }
});

test("spikes over the CLI: S in review exits 4; a sub-agent claims and answers from another process; the open review sees it", async () => {
  const home = tmp();
  const env = { MRGN_HOME: home };
  const f = join(home, "doc.md");
  writeFileSync(f, "# T\n\nAlpha is true. Beta grew 40%. Gamma is vague.\n");
  const { url, done } = run([f, "--no-open"], env);
  const base = (await url).replace("/s/", "/api/s/");
  const st = await api(base, "/state");
  const [a, b, c] = st.statements.map((s) => s.id);
  await api(base, "/decide", { ids: [a, c], verdict: "approved" });
  await api(base, "/decide", { ids: [b], verdict: "spike", reason: "Source?" });

  const list = run(["spikes", "--status", "open", "--json"], env);
  const spikes = JSON.parse((await list.done).out);
  assert.equal(spikes.length, 1);
  const key = spikes[0].key;
  assert.match((await run(["spike", "brief", key], env).done).out, /What to find out: Source\?/);
  assert.equal((await run(["spike", "claim", key, "--by", "sub-1"], env).done).code, 0);
  const fin = await run(["spike", "findings", key, "--by", "sub-1", "--text", "Annual report: 38%."], env).done;
  assert.equal(fin.code, 0, fin.err);

  const live = await api(base, "/state");
  assert.equal(live.spikes[0].status, "answered", "the open review picks up findings from another process");
  assert.equal(live.spikes[0].findings.text, "Annual report: 38%.");
  await api(base, "/comment", { id: a, text: "fine" });
  assert.match(readFileSync(join(home, "doc.mrgn.json"), "utf8"), /Annual report/, "a later save keeps the findings");

  await api(base, "/finish", {});
  const r = await done;
  assert.equal(r.code, 4, r.err);
  assert.equal(JSON.parse(r.out).outcome, "research_needed");
});

test("attach: a second CLI and status --wait join a review already open, and wait for it", async () => {
  const home = tmp();
  const env = { MRGN_HOME: home };
  const f = join(home, "doc.md");
  writeFileSync(f, "# T\n\nAlpha is true. Beta is false.\n");
  const first = run([f, "--no-open"], env);
  const page = await first.url;
  const second = run([f, "--no-open"], env);
  assert.equal(await second.url, page, "the second CLI joins the same review instead of starting another");
  const waiter = run(["status", f, "--wait", "20"], env);
  const base = page.replace("/s/", "/api/s/");
  const [a, b] = (await api(base, "/state")).statements.map((s) => s.id);
  await api(base, "/decide", { ids: [a], verdict: "approved" });
  await api(base, "/decide", { ids: [b], verdict: "declined" });
  await new Promise((r) => setTimeout(r, 300));
  await api(base, "/finish", {});
  for (const p of [first, second, waiter]) {
    const r = await p.done;
    assert.equal(r.code, 1, r.err);
    assert.equal(JSON.parse(r.out).outcome, "changes_requested");
  }
  assert.match((await second.done).err, /already open for review/);
  const { readdirSync } = await import("node:fs");
  assert.deepEqual(readdirSync(join(home, "live")), [], "the live record is gone once the review ends");
});

test("attach over MCP: mrgn_open joins a CLI review; inline decisions and the result go through it", async () => {
  const home = tmp();
  const f = join(home, "doc.md");
  writeFileSync(f, "# T\n\nAlpha is true. Beta is false.\n");
  const cliRun = run([f, "--no-open"], { MRGN_HOME: home });
  const page = await cliRun.url;
  const transport = new StdioClientTransport({ command: process.execPath, args: [cli, "mcp"], env: { ...process.env, MRGN_HOME: home } });
  const client = new Client({ name: "test", version: "0" }, { capabilities: {} });
  await client.connect(transport);
  try {
    const o = await client.callTool({ name: "mrgn_open", arguments: { path: f, open_browser: false } });
    assert.equal(o.structuredContent.joined, true);
    assert.equal(o.structuredContent.url, page);
    const sid = o.structuredContent.sessionId;
    const fresh = await client.callTool({ name: "mrgn_open", arguments: { path: f, fresh: true, open_browser: false } });
    assert.ok(fresh.isError, "fresh refuses to open a second review over a live one");
    const st = await client.callTool({ name: "mrgn_ui_state", arguments: { session_id: sid } });
    const [a, b] = st.structuredContent.statements.map((s) => s.id);
    await client.callTool({ name: "mrgn_ui_decide", arguments: { session_id: sid, ids: [a, b], verdict: "approved" } });
    const waiting = client.callTool({ name: "mrgn_result", arguments: { path: f, wait_seconds: 20 } });
    setTimeout(() => client.callTool({ name: "mrgn_ui_finish", arguments: { session_id: sid, comment: "Good" } }), 300);
    const r = (await waiting).structuredContent;
    assert.equal(r.status, "finished");
    assert.equal(r.outcome, "approved");
    assert.equal(r.comment, "Good");
    const c = await cliRun.done;
    assert.equal(c.code, 0, c.err);
  } finally {
    await client.close();
  }
});

test("MCP: opening a file fresh stops serving its old review, so the old tab cannot keep saving", async () => {
  const home = tmp();
  const f = join(home, "doc.md");
  writeFileSync(f, "One claim. Two claims.\n");
  const transport = new StdioClientTransport({ command: process.execPath, args: [cli, "mcp"], env: { ...process.env, MRGN_HOME: home } });
  const client = new Client({ name: "test", version: "0" }, { capabilities: {} });
  await client.connect(transport);
  try {
    const first = await client.callTool({ name: "mrgn_open", arguments: { path: f, open_browser: false } });
    const oldApi = first.structuredContent.url.replace("/s/", "/api/s/");
    assert.equal((await fetch(oldApi + "/state")).status, 200);
    const again = await client.callTool({ name: "mrgn_open", arguments: { path: f, fresh: true, open_browser: false } });
    assert.notEqual(again.structuredContent.sessionId, first.structuredContent.sessionId);
    assert.equal((await fetch(oldApi + "/state")).status, 404);
    const st = await (await fetch(again.structuredContent.url.replace("/s/", "/api/s/") + "/state")).json();
    assert.equal(st.version, JSON.parse(readFileSync(new URL("../package.json", import.meta.url), "utf8")).version);
  } finally {
    await client.close();
  }
});

test("joining a review served by an older mrgn warns that it runs older code", async () => {
  const home = tmp();
  const f = join(home, "doc.md");
  writeFileSync(f, "One claim.\n");
  const first = run([f, "--no-open"], { MRGN_HOME: home });
  await first.url;
  // Make the live record look like one written by an older server.
  const { readdirSync } = await import("node:fs");
  const dir = join(home, "live");
  const rec = join(dir, readdirSync(dir)[0]);
  const j = JSON.parse(readFileSync(rec, "utf8"));
  delete j.version;
  writeFileSync(rec, JSON.stringify(j));
  const second = run([f, "--no-open", "--timeout", "1"], { MRGN_HOME: home });
  const r = await second.done;
  assert.match(r.err, /warning: The review is served by process \d+, which runs mrgn older than 0\.3\.6/);
  await fetch((await first.url).replace("/s/", "/api/s/") + "/finish", { method: "POST", body: "{}" });
  await first.done;
});

test("a newer mrgn takes over a review served by older code: verdicts kept, old tab follows, old CLI gets the result", async () => {
  const dir = tmp();
  const f = join(dir, "doc.md");
  writeFileSync(f, "# T\n\nAlpha is true. Beta is false.\n");
  const env = { ...process.env, MRGN_HOME: join(dir, "home") };
  const start = () => {
    const p = spawn(process.execPath, [cli, f, "--no-open"], { env });
    let out = "";
    let err = "";
    p.stdout.on("data", (d) => (out += d));
    const url = new Promise((res) =>
      p.stderr.on("data", (d) => {
        err += d;
        const m = /(http:\/\/127\.0\.0\.1:\d+\/s\/\S+)/.exec(err);
        if (m) res(m[1]);
      }),
    );
    const done = new Promise((res) => p.on("exit", (code) => res({ code, out, err })));
    return { url, done, err: () => err };
  };
  const a = start();
  const oldPage = await a.url;
  const oldApi = oldPage.replace("/s/", "/api/s/");
  let st = await api(oldApi, "/state");
  await api(oldApi, "/decide", { ids: [st.statements[0].id], verdict: "approved" });
  // Pretend the first process runs an older mrgn.
  const { readdirSync } = await import("node:fs");
  const liveDir = join(dir, "home", "live");
  const rec = join(liveDir, readdirSync(liveDir).find((x) => x.endsWith(".json")));
  writeFileSync(rec, JSON.stringify({ ...JSON.parse(readFileSync(rec, "utf8")), version: "0.5.1" }));

  const b = start();
  const newPage = await b.url;
  assert.notEqual(newPage, oldPage);
  assert.match(b.err(), /took over the review from process/);
  const newApi = newPage.replace("/s/", "/api/s/");
  st = await api(newApi, "/state");
  assert.equal(st.statements[0].verdict, "approved");
  // The old tab is sent to the new address.
  const moved = await fetch(oldApi + "/state");
  assert.equal(moved.status, 410);
  assert.equal((await moved.json()).movedTo, newPage);
  await api(newApi, "/decide", { ids: [st.statements[1].id], verdict: "declined", reason: "no" });
  await api(newApi, "/finish", {});
  const [ra, rb] = await Promise.all([a.done, b.done]);
  assert.equal(rb.code, 1);
  assert.equal(ra.code, 1, ra.err);
  assert.match(ra.err, /took this review over/);
  assert.equal(JSON.parse(ra.out).outcome, "changes_requested");
});
