import { test } from "node:test";
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { createRequire } from "node:module";
import { mkdtempSync, writeFileSync, readFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

// Browser tests run where Playwright is installed; elsewhere they are skipped.
let chromium;
try {
  ({ chromium } = createRequire(import.meta.url)("playwright"));
} catch {
  /* no browser here */
}

const cli = new URL("../dist/cli.js", import.meta.url).pathname;

function start(file, home) {
  const p = spawn(process.execPath, [cli, file, "--no-open"], { env: { ...process.env, MRGN_HOME: home } });
  let err = "";
  const url = new Promise((res) =>
    p.stderr.on("data", (d) => {
      err += d;
      const m = /(http:\/\/127\.0\.0\.1:\d+\/\S+)/.exec(err);
      if (m) res(m[1]);
    }),
  );
  return { p, url };
}

const text = async (pg, sel) => (await pg.textContent(sel)).replace(/\s+/g, " ");

async function spike(pg, why) {
  await pg.keyboard.press("s");
  await pg.waitForSelector("textarea, input", { state: "visible" }).catch(() => {});
  await pg.keyboard.type(why);
  await pg.keyboard.press("Enter");
  await pg.waitForTimeout(300);
}

test("Shift+S lists every spike the counter counts, on a new document and after the server stops", { skip: !chromium && "Playwright not installed" }, async () => {
  const dir = mkdtempSync(join(tmpdir(), "mrgn-"));
  const f = join(dir, "doc.md");
  writeFileSync(f, "# Plan\n\n- First claim.\n- Second claim.\n- Third claim.\n- Fourth claim.\n- Fifth claim.\n");
  const { p, url } = start(f, join(dir, "home"));
  const b = await chromium.launch();
  try {
    const pg = await b.newPage();
    await pg.goto(await url);
    await pg.waitForSelector(".st");
    await spike(pg, "why one");
    await spike(pg, "why two");
    await spike(pg, "why three");
    assert.match(await text(pg, "#bar"), /3 spikes/);

    // Straight after marking, before any poll: the view matches the counter.
    await pg.keyboard.press("Shift+S");
    await pg.waitForSelector("#spikes.on");
    assert.equal(await pg.locator("#spikeList .spike").count(), 3);
    assert.match(await text(pg, "#spikeList"), /why one.*why two.*why three/);
    await pg.keyboard.press("Escape");

    // The review server goes away (an agent's command timed out, the terminal closed).
    p.kill();
    await new Promise((r) => p.on("exit", r));
    await spike(pg, "why four");
    await pg.waitForTimeout(300);
    assert.match(await text(pg, "#bar"), /Not connected · 1 change waiting to save/);
    assert.match(await text(pg, "#bar"), /4 spikes/);
    await pg.keyboard.press("Shift+S");
    await pg.waitForSelector("#spikes.on");
    assert.equal(await pg.locator("#spikeList .spike").count(), 4);
    assert.match(await text(pg, "#spikeList"), /why four .*not saved yet/);
  } finally {
    await b.close();
    p.kill();
  }
});

test("a server that refuses spikes (an older mrgn) shows why in the bar, and Shift+S still lists the spike", { skip: !chromium && "Playwright not installed" }, async () => {
  const dir = mkdtempSync(join(tmpdir(), "mrgn-"));
  const f = join(dir, "doc.md");
  writeFileSync(f, "# Plan\n\n- First claim.\n- Second claim.\n");
  const { p, url } = start(f, join(dir, "home"));
  const b = await chromium.launch();
  try {
    const pg = await b.newPage();
    // Answer like mrgn 0.2.1, which knew no spikes and sent no version.
    await pg.route("**/decide", (r) => r.fulfill({ status: 400, contentType: "application/json", body: JSON.stringify({ error: "verdict must be one of pending, approved, declined, amended" }) }));
    await pg.route("**/state", async (r) => {
      const res = await r.fetch();
      const j = await res.json();
      delete j.version;
      delete j.spikes;
      await r.fulfill({ response: res, json: j });
    });
    await pg.goto(await url);
    await pg.waitForSelector(".st");
    assert.match(await text(pg, "#bar"), /Server runs mrgn older than 0\.3\.6/);
    await spike(pg, "why one");
    await pg.waitForTimeout(300);
    assert.match(await text(pg, "#bar"), /Not saved: verdict must be one of pending, approved, declined, amended/);
    await pg.keyboard.press("Shift+S");
    await pg.waitForSelector("#spikes.on");
    assert.match(await text(pg, "#spikeList"), /why one .*not saved yet/);
  } finally {
    await b.close();
    p.kill();
  }
});

test("verdicts made while the server does not answer wait, block finishing, and save when it answers", { skip: !chromium && "Playwright not installed" }, async () => {
  const dir = mkdtempSync(join(tmpdir(), "mrgn-"));
  const f = join(dir, "doc.md");
  writeFileSync(f, "# Plan\n\n- First claim.\n- Second claim.\n- Third claim.\n");
  const { p, url } = start(f, join(dir, "home"));
  const b = await chromium.launch();
  try {
    const pg = await b.newPage();
    await pg.goto(await url);
    await pg.waitForSelector(".st");
    // Nothing answers: as if the machine slept or the connection dropped.
    await pg.route("**/api/**", (r) => r.abort("connectionrefused"));
    await pg.keyboard.press("a");
    await pg.keyboard.press("a");
    await pg.waitForTimeout(300);
    assert.match(await text(pg, "#bar"), /Not connected · 2 changes waiting to save/);
    assert.doesNotMatch(await text(pg, "#bar"), /Failed to fetch/);
    await pg.keyboard.press("Shift+Enter");
    assert.match(await text(pg, "#toast"), /Can't finish yet: 2 changes waiting for the review server/);
    assert.equal(await pg.locator("#overall.on").count(), 0, "no finish while changes wait");

    await pg.unroute("**/api/**");
    await pg.waitForFunction(() => !document.getElementById("bar").textContent.includes("Not connected"), null, { timeout: 8000 });
    const st = await (await fetch(new URL("state", (await url).replace("/s/", "/api/s/") + "/"))).json();
    assert.equal(st.statements.filter((x) => x.verdict === "approved").length, 2, "both waited and were saved");
  } finally {
    await b.close();
    p.kill();
  }
});

test("two tabs on one review show each other's verdicts and cannot overwrite them", { skip: !chromium && "Playwright not installed" }, async () => {
  const dir = mkdtempSync(join(tmpdir(), "mrgn-"));
  const f = join(dir, "doc.md");
  writeFileSync(f, "# Plan\n\n- First claim.\n- Second claim.\n");
  const { p, url } = start(f, join(dir, "home"));
  const b = await chromium.launch();
  try {
    const ctx = await b.newContext();
    const one = await ctx.newPage();
    const two = await ctx.newPage();
    await one.goto(await url);
    await two.goto(await url);
    await one.waitForSelector(".st");
    await two.waitForSelector(".st");
    // Tab two misses the news (as a tab in another browser would) and acts on what it showed.
    await two.route("**/state", (r) => r.abort());
    await one.keyboard.press("a");
    await one.waitForTimeout(300);
    await two.keyboard.press("d");
    await two.keyboard.press("Enter");
    await two.waitForTimeout(400);
    assert.match(await text(two, "#toast"), /Another tab changed this statement first/);
    await two.unroute("**/state");
    // With news flowing again, tab two shows tab one's verdict.
    await one.keyboard.press("d");
    await one.keyboard.press("Enter");
    await two.waitForFunction(() => document.querySelectorAll(".st.declined").length === 1 && document.querySelectorAll(".st.approved").length === 1, null, { timeout: 6000 });
  } finally {
    await b.close();
    p.kill();
  }
});

test("⇧Enter opens a finish screen with the tally and every change; Enter is a new line, ⌘/Ctrl+Enter finishes", { skip: !chromium && "Playwright not installed" }, async () => {
  const dir = mkdtempSync(join(tmpdir(), "mrgn-"));
  const f = join(dir, "doc.md");
  writeFileSync(f, "# Plan\n\n- First claim.\n- Second claim.\n- Third claim.\n");
  const { p, url } = start(f, join(dir, "home"));
  const b = await chromium.launch();
  try {
    const pg = await b.newPage();
    await pg.goto(await url);
    await pg.waitForSelector(".st");
    await pg.keyboard.press("a");
    await pg.keyboard.press("d");
    await pg.keyboard.type("No data");
    await pg.keyboard.press("Enter");
    await pg.waitForTimeout(200);
    await pg.keyboard.press("Shift+Enter");
    await pg.waitForSelector("#overall.on");
    const fin = await text(pg, "#overall");
    assert.match(fin, /Finish the review/);
    assert.match(fin, /3 statements · 1 approved · 1 declined · 1 still pending/);
    assert.match(fin, /declined\s*Second claim\. · No data/);
    await pg.keyboard.type("Rework the second claim.");
    await pg.keyboard.press("Enter");
    await pg.keyboard.type("Then send it back.");
    assert.equal(await pg.locator("#overall.on").count(), 1, "Enter is a new line, not finish");
    // Esc goes back to the review without finishing.
    await pg.keyboard.press("Escape");
    assert.equal(await pg.locator("#overall.on").count(), 0);
    await pg.keyboard.press("Shift+Enter");
    await pg.waitForSelector("#overall.on");
    await pg.keyboard.type("Rework the second claim.");
    await pg.keyboard.press("ControlOrMeta+Enter");
    // The document gives way to a receipt: the tally, where it was written, what comes next.
    await pg.waitForSelector("#done.on");
    const done = await text(pg, "#done");
    assert.match(done, /doc\.md is reviewed/);
    assert.match(done, /3 statements · 1 approved · 1 declined · 1 still pending/);
    assert.match(done, /doc\.mrgn\.json\s*the ledger/);
    assert.match(done, /Your note to the agent: “Rework the second claim\.”/);
    assert.match(done, /You can close this tab/);
    assert.equal(await text(pg, "#doneStrip"), "=-.");
  } finally {
    await b.close();
    p.kill();
  }
});

test("⇧D shows the whole narrative before declining it; Esc changes nothing; no narrative says so", { skip: !chromium && "Playwright not installed" }, async () => {
  const dir = mkdtempSync(join(tmpdir(), "mrgn-"));
  const f = join(dir, "doc.md");
  writeFileSync(f, "# Plan\n\n- First claim.\n- Second claim.\n- Third claim.\n- Fourth claim.\n");
  const seg = spawn(process.execPath, [cli, "segment", f]);
  let out = "";
  seg.stdout.on("data", (d) => (out += d));
  await new Promise((r) => seg.on("exit", r));
  const ids = JSON.parse(out).map((x) => x.id);
  const nf = join(dir, "n.json");
  writeFileSync(nf, JSON.stringify({ [ids[0]]: "growth story", [ids[2]]: "growth story", [ids[3]]: "growth story" }));
  const p = spawn(process.execPath, [cli, f, "--no-open", "--narratives", nf], { env: { ...process.env, MRGN_HOME: join(dir, "home") } });
  let err = "";
  const url = await new Promise((res) => p.stderr.on("data", (d) => { err += d; const m = /(http:\/\/127\.0\.0\.1:\d+\/\S+)/.exec(err); if (m) res(m[1]); }));
  const b = await chromium.launch();
  try {
    const pg = await b.newPage();
    await pg.goto(url);
    await pg.waitForSelector(".st");
    await pg.keyboard.press("Shift+D");
    await pg.waitForSelector(".edithint");
    assert.equal(await pg.locator(".st.scope").count(), 3, "the three statements of the narrative are marked");
    assert.match(await text(pg, ".edithint"), /Decline 3 statements in “growth story” · Enter declines all · Esc cancels/);
    await pg.keyboard.press("Escape");
    assert.equal(await pg.locator(".st.declined").count(), 0, "Esc declines nothing");
    assert.equal(await pg.locator(".st.scope").count(), 0);
    await pg.keyboard.press("Shift+D");
    await pg.keyboard.press("Enter");
    await pg.waitForTimeout(200);
    assert.equal(await pg.locator(".st.declined").count(), 3);
    assert.match(await text(pg, "#toast"), /Declined 3 in “growth story” · U undoes/);
    // The one statement outside the narrative.
    await pg.keyboard.press("Shift+D");
    assert.match(await text(pg, "#toast"), /This statement is in no narrative\. D declines just this one/);
    assert.equal(await pg.locator(".st.declined").count(), 3);
  } finally {
    await b.close();
    p.kill();
  }
});

test("in a queue, the end page names the next document and Enter opens it", { skip: !chromium && "Playwright not installed" }, async () => {
  const dir = mkdtempSync(join(tmpdir(), "mrgn-"));
  const home = join(dir, "home");
  for (const n of ["first", "second", "third"]) writeFileSync(join(dir, n + ".md"), `# ${n}\n\n- One claim.\n`);
  const env = { ...process.env, MRGN_HOME: home };
  await new Promise((r) => spawn(process.execPath, [cli, "queue", "add", ...["first", "second", "third"].map((n) => join(dir, n + ".md"))], { env }).on("exit", r));
  const p = spawn(process.execPath, [cli, "queue", "--no-open"], { env });
  let err = "";
  const url = await new Promise((res) => p.stderr.on("data", (d) => { err += d; const m = /(http:\/\/127\.0\.0\.1:\d+\/queue)/.exec(err); if (m) res(m[1]); }));
  const b = await chromium.launch();
  try {
    const pg = await b.newPage();
    await pg.goto(url);
    await pg.waitForSelector(".st");
    await pg.keyboard.press("a");
    await pg.keyboard.press("Shift+Enter");
    await pg.waitForSelector("#overall.on");
    await pg.keyboard.press("ControlOrMeta+Enter");
    await pg.waitForSelector("#done.on");
    assert.match(await text(pg, "#doneNext"), /Next in the queue: second\.md and 1 more\s*Enter opens it/);
    await pg.keyboard.press("Enter");
    await pg.waitForFunction(() => document.title.startsWith("second.md"));
  } finally {
    await b.close();
    p.kill();
  }
});

test("the margin marks decided statements, the bar says where you are, and a reopened review says where you left off", { skip: !chromium && "Playwright not installed" }, async () => {
  const dir = mkdtempSync(join(tmpdir(), "mrgn-"));
  const f = join(dir, "doc.md");
  writeFileSync(f, "# Plan\n\n## Market\n\n- First claim.\n- Second claim.\n\n## Team\n\n- Third claim.\n");
  const { p, url } = start(f, join(dir, "home"));
  const b = await chromium.launch();
  try {
    const pg = await b.newPage();
    await pg.goto(await url);
    await pg.waitForSelector(".st");
    await pg.keyboard.press("a");
    await pg.keyboard.press("d");
    await pg.keyboard.press("Enter");
    await pg.waitForTimeout(200);
    assert.equal(await pg.evaluate(() => [...document.querySelectorAll("#gutter span:not(.caret)")].map((x) => x.textContent).join("")), "=-");
    assert.match(await text(pg, "#bar .l"), /doc\.md›?\s*Team/);
    await pg.waitForTimeout(1200); // the position is saved about once a second
    const again = await b.newPage();
    await again.goto(await url);
    await again.waitForSelector(".st");
    assert.match(await text(again, "#toast"), /Back at 3 of 3 · Team · 1 declined · 1 pending/);
  } finally {
    await b.close();
    p.kill();
  }
});

test("on a touch screen the thumb bar reviews without a keyboard, and editors and the finish screen have buttons", { skip: !chromium && "Playwright not installed" }, async () => {
  const dir = mkdtempSync(join(tmpdir(), "mrgn-"));
  const f = join(dir, "doc.md");
  writeFileSync(f, "# Plan\n\n- First claim.\n- Second claim.\n- Third claim.\n");
  const { p, url } = start(f, join(dir, "home"));
  const b = await chromium.launch();
  try {
    const ctx = await b.newContext({ viewport: { width: 390, height: 844 }, hasTouch: true, isMobile: true });
    const pg = await ctx.newPage();
    await pg.goto(await url);
    await pg.waitForSelector("#touch button.primary", { state: "visible" });
    await pg.tap("#touch button.primary"); // Approve
    await pg.tap("#touch button:text('Decline')");
    await pg.tap(".edithint .acts .cancel"); // no Esc on a phone: Cancel changes nothing
    assert.equal(await pg.locator(".st.declined").count(), 0);
    await pg.tap("#touch button:text('Decline')");
    await pg.fill("input.reason", "No data");
    await pg.tap(".edithint .acts .ok");
    await pg.waitForTimeout(200);
    assert.equal(await pg.locator(".st.declined").count(), 1);
    await pg.tap("#touch button:text('Undo')");
    await pg.waitForTimeout(100);
    assert.equal(await pg.locator(".st.declined").count(), 0);
    await pg.tap("#touch button:text('Finish')");
    await pg.waitForSelector("#overall.on");
    assert.equal(await pg.locator("#touch").isVisible(), false, "the thumb bar steps aside for the finish screen");
    await pg.tap("#overallOk");
    await pg.waitForSelector("#done.on");
  } finally {
    await b.close();
    p.kill();
  }
});

test("assistive tech: the current statement is marked and focused, verdicts are announced, overlays are modal dialogs", { skip: !chromium && "Playwright not installed" }, async () => {
  const dir = mkdtempSync(join(tmpdir(), "mrgn-"));
  const f = join(dir, "doc.md");
  writeFileSync(f, "# Plan\n\n- First claim.\n- Second claim.\n");
  const { p, url } = start(f, join(dir, "home"));
  const b = await chromium.launch();
  try {
    const pg = await b.newPage();
    await pg.goto(await url);
    await pg.waitForSelector(".st[aria-current]");
    assert.equal(await pg.evaluate(() => document.activeElement === document.querySelector(".st[aria-current]")), true);
    await pg.keyboard.press("a");
    await pg.waitForFunction(() => document.getElementById("sr").textContent === "approved");
    assert.equal(await pg.getAttribute(".st.approved", "aria-description"), "approved");
    // Help is a modal dialog: focus goes in, Tab stays in, Esc closes and focus comes back.
    await pg.keyboard.press("?");
    await pg.keyboard.press("Tab");
    assert.equal(await pg.evaluate(() => document.getElementById("help").contains(document.activeElement)), true);
    await pg.keyboard.press("Escape");
    assert.equal(await pg.evaluate(() => document.activeElement?.classList.contains("st")), true);
    // Closing help with another key still does that key's job.
    await pg.keyboard.press("?");
    await pg.keyboard.press("d");
    assert.equal(await pg.getAttribute("input.reason", "aria-label"), "reason, optional");
    assert.match(await pg.evaluate(() => document.getElementById(document.querySelector("input.reason").getAttribute("aria-describedby")).textContent), /Enter declines/);
  } finally {
    await b.close();
    p.kill();
  }
});

test("browser tabs get the page without the MCP Apps SDK", async () => {
  const web = readFileSync(new URL("../dist/ui-web.html", import.meta.url), "utf8");
  const mcp = readFileSync(new URL("../dist/ui.html", import.meta.url), "utf8");
  assert.ok(web.length < mcp.length / 4, `web ${web.length} vs mcp ${mcp.length}`);
  assert.ok(!web.includes("ui/initialize") && mcp.includes("ui/initialize"));
});

test("on touch, the spike count opens the spikes list, and its buttons decide without a keyboard", { skip: !chromium && "Playwright not installed" }, async () => {
  const dir = mkdtempSync(join(tmpdir(), "mrgn-"));
  const f = join(dir, "doc.md");
  writeFileSync(f, "# Plan\n\n- First claim.\n- Second claim.\n");
  const { p, url } = start(f, join(dir, "home"));
  const b = await chromium.launch();
  try {
    const ctx = await b.newContext({ viewport: { width: 390, height: 844 }, hasTouch: true, isMobile: true });
    const pg = await ctx.newPage();
    await pg.goto(await url);
    await pg.waitForSelector("#touch button.primary", { state: "visible" });
    await pg.tap("#touch button:text('Spike')");
    await pg.fill("input.reason", "Check the source");
    await pg.tap(".edithint .acts .ok");
    await pg.waitForSelector("#bar .spkc");
    await pg.tap("#bar .spkc");
    await pg.waitForSelector("#spikes.on");
    await pg.tap("#spikes .acts button:text('Approve')");
    await pg.waitForTimeout(200);
    assert.equal(await pg.locator(".st.approved").count(), 1);
    assert.equal(await pg.locator("#spikes.on").count(), 0, "the list closes when its last spike is decided");
  } finally {
    await b.close();
    p.kill();
  }
});

test("keyboard focus shows as a caret in the margin beside the current statement", { skip: !chromium && "Playwright not installed" }, async () => {
  const dir = mkdtempSync(join(tmpdir(), "mrgn-"));
  const f = join(dir, "doc.md");
  writeFileSync(f, "# Plan\n\n- First claim.\n- Second claim.\n");
  const { p, url } = start(f, join(dir, "home"));
  const b = await chromium.launch();
  try {
    const pg = await b.newPage();
    await pg.goto(await url);
    await pg.waitForSelector(".st");
    await pg.keyboard.press("j");
    await pg.keyboard.press("k");
    await pg.waitForTimeout(100);
    const caret = pg.locator("#gutter .caret");
    assert.equal(await caret.isVisible(), true);
    const [c, s] = await Promise.all([caret.boundingBox(), pg.locator(".st.cur").boundingBox()]);
    assert.ok(Math.abs(c.y + c.height / 2 - (s.y + s.height / 2)) < 12, "on the current statement's line");
    assert.ok(c.x < s.x, "in the margin, left of the text");
  } finally {
    await b.close();
    p.kill();
  }
});

test("O lists the headings with their verdicts; Enter and [ ] move by section", { skip: !chromium && "Playwright not installed" }, async () => {
  const dir = mkdtempSync(join(tmpdir(), "mrgn-"));
  const f = join(dir, "doc.md");
  writeFileSync(f, "# Plan\n\nIntro claim.\n\n## Goals\n\nGoal one. Goal two.\n\n### Non-goals\n\nNo rewrite.\n\n## Risks\n\nRisk one.\n");
  const { p, url } = start(f, join(dir, "home"));
  const b = await chromium.launch();
  try {
    const pg = await b.newPage();
    await pg.goto(await url);
    await pg.waitForSelector(".st");
    const cur = () => pg.textContent(".st.cur");
    await pg.keyboard.press("j");
    await pg.keyboard.press("a"); // Goal one approved; the cursor moves to Goal two
    await pg.keyboard.press("o");
    await pg.waitForSelector("#outline.on");
    const rows = await pg.locator("#outlineList .row .t").allTextContents();
    assert.deepEqual(rows.map((r) => r.replace("you are here", "")), ["Plan", "Goals", "Non-goals", "Risks"]);
    assert.match(await text(pg, "#outlineList .row.here"), /Goals/);
    assert.equal(await text(pg, "#outlineList .row.here .s"), "=.");
    await pg.keyboard.press("j");
    await pg.keyboard.press("j");
    await pg.keyboard.press("Enter");
    assert.equal(await pg.locator("#outline.on").count(), 0);
    assert.equal(await cur(), "Risk one.");
    await pg.keyboard.press("[");
    assert.equal(await cur(), "No rewrite.");
    await pg.keyboard.press("[");
    assert.equal(await cur(), "Goal one.");
    await pg.keyboard.press("]");
    await pg.keyboard.press("]");
    assert.equal(await cur(), "Risk one.");
    await pg.keyboard.press("o");
    await pg.keyboard.press("Escape");
    assert.equal(await pg.locator("#outline.on").count(), 0);
    assert.equal(await cur(), "Risk one.", "Esc changes nothing");
  } finally {
    await b.close();
    p.kill();
  }
});

test("a diagram in a code block keeps its columns: strict monospace, no wrapping, edited as shown", { skip: !chromium && "Playwright not installed" }, async () => {
  const home = mkdtempSync(join(tmpdir(), "mrgn-ui-"));
  const file = join(home, "diagram.md");
  const wide = "+----------+     +------------+     +-----------+     +-----------+     +-----------+";
  writeFileSync(file, `# Flow\n\nThe client calls the gateway.\n\n\`\`\`\n${wide}\n| Web mmmm |  -> | Gateway ww | ->  | Warehouse |\n${wide}\n\`\`\`\n`);
  const { p, url } = start(file, home);
  const browser = await chromium.launch();
  try {
    const pg = await browser.newPage({ viewport: { width: 420, height: 800 } });
    await pg.goto(await url);
    await pg.waitForSelector(".st.code");
    const box = await pg.$eval(".st.code", (e) => {
      const cs = getComputedStyle(e);
      return { ws: cs.whiteSpace, font: cs.fontFamily, lig: cs.fontVariantLigatures, lh: parseFloat(cs.lineHeight), fs: parseFloat(cs.fontSize), h: e.clientHeight, sw: e.scrollWidth, cw: e.clientWidth };
    });
    assert.equal(box.ws, "pre", "lines never wrap");
    assert.doesNotMatch(box.font.split(",")[0], /Duo/, "no duospace font in code");
    assert.equal(box.lig, "none");
    assert.ok(box.sw > box.cw, "a line wider than the page scrolls sideways instead of wrapping");
    // Every glyph of a line takes the same width: m and w as wide as a space.
    const widths = await pg.$eval(".st.code", (e) => {
      const c = document.createElement("canvas").getContext("2d");
      c.font = `${getComputedStyle(e).fontSize} ${getComputedStyle(e).fontFamily}`;
      return ["m", "w", " ", "-", "|"].map((ch) => c.measureText(ch).width);
    });
    assert.ok(widths.every((w) => Math.abs(w - widths[0]) < 0.01), `same width for every character: ${widths}`);
    await pg.keyboard.press("j");
    await pg.keyboard.press("e");
    const ta = await pg.waitForSelector("textarea.edit.code");
    const tcs = await ta.evaluate((e) => ({ wrap: e.wrap, font: getComputedStyle(e).fontFamily, fs: parseFloat(getComputedStyle(e).fontSize) }));
    assert.equal(tcs.wrap, "off");
    assert.equal(tcs.font, box.font, "the editor uses the same font as the block");
    assert.equal(tcs.fs, box.fs, "and the same size");
  } finally {
    await browser.close();
    p.kill();
  }
});

test("XML-style tags: one line per source line, nested lines indented, tags small and faint", { skip: !chromium && "Playwright not installed" }, async () => {
  const home = mkdtempSync(join(tmpdir(), "mrgn-ui-"));
  const file = join(home, "prompt.md");
  writeFileSync(file, "# Guide\n\nIntro.\n\n<examples>\n<yes>\n<goal>Test four apps</goal>\n<why>Several activities. Four systems.</why>\n</yes>\n</examples>\n\nOutro.\n");
  const { p, url } = start(file, home);
  const browser = await chromium.launch();
  try {
    const pg = await browser.newPage({ viewport: { width: 1000, height: 800 } });
    await pg.goto(await url);
    await pg.waitForSelector(".xml");
    const lines = await pg.$$eval(".xml .xl", (ls) => ls.map((l) => ({ t: l.textContent, pad: l.style.paddingLeft })));
    assert.deepEqual(lines, [
      { t: "<examples>", pad: "" },
      { t: "<yes>", pad: "2ch" },
      { t: "<goal>Test four apps</goal>", pad: "4ch" },
      { t: "<why>Several activities. Four systems.</why>", pad: "4ch" },
      { t: "</yes>", pad: "2ch" },
      { t: "</examples>", pad: "" },
    ]);
    const tag = await pg.$eval(".xml .tg", (e) => ({ font: getComputedStyle(e).fontFamily, size: parseFloat(getComputedStyle(e).fontSize) }));
    const body = await pg.$eval(".xml .st", (e) => parseFloat(getComputedStyle(e).fontSize));
    assert.ok(tag.size < body, "tags are smaller than the text");
    assert.equal(await pg.$$eval(".xml .st", (e) => e.length), 3, "the text between the tags is reviewed sentence by sentence");
  } finally {
    await browser.close();
    p.kill();
  }
});

test("a Mermaid block is drawn in place; V shows its source; E amends the source with a live preview", { skip: !chromium && "Playwright not installed" }, async () => {
  const home = mkdtempSync(join(tmpdir(), "mrgn-ui-"));
  const file = join(home, "flow.md");
  writeFileSync(file, "# Flow\n\nThe router picks a guide.\n\n```mermaid\nflowchart LR\n  A[Goal] --> B[Guide]\n```\n\nThen it stops.\n");
  const { p, url } = start(file, home);
  const browser = await chromium.launch();
  try {
    const pg = await browser.newPage({ viewport: { width: 1000, height: 800 } });
    await pg.goto(await url);
    await pg.waitForSelector(".st.mmd .dia svg", { timeout: 15000 });
    assert.match(await pg.textContent(".st.mmd .dia svg"), /Goal[\s\S]*Guide/);
    await pg.keyboard.press("j");
    await pg.keyboard.press("v");
    await pg.waitForSelector(".st.code:not(.mmd)");
    assert.match(await pg.textContent(".st.code"), /^```mermaid\nflowchart LR/);
    await pg.keyboard.press("v");
    await pg.waitForSelector(".st.mmd .dia svg");
    await pg.keyboard.press("e");
    const ta = await pg.waitForSelector("textarea.edit.code");
    assert.ok(await ta.evaluate((e) => e.value.slice(e.selectionStart) === "\n```"), "the caret starts before the closing fence");
    await pg.keyboard.type("\n  B --> C[Done]");
    await pg.waitForFunction(() => /Done/.test(document.querySelector(".dpre .dia")?.textContent ?? ""), null, { timeout: 15000 });
    await pg.keyboard.press("Control+Enter");
    await pg.waitForFunction(() => /Done/.test(document.querySelector(".st.mmd.amended .dia")?.textContent ?? ""), null, { timeout: 15000 });
  } finally {
    await browser.close();
    p.kill();
  }
});
