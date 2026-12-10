import { test } from "node:test";
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { createRequire } from "node:module";
import { mkdtempSync, writeFileSync } from "node:fs";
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
    assert.match(await text(pg, "#bar"), /Not connected: changes are not saved/);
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
