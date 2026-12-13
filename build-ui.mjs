import { build } from "esbuild";
import { readFileSync, writeFileSync, mkdirSync, copyFileSync } from "node:fs";

// The page's version is filled in by the server when it reads the page (src/http.ts), from
// package.json, so a version bump without a rebuild can never make the page disagree with it.
const VERSION_TOKEN = "%%MRGN_VERSION%%";

// Two pages from one source: ui.html for MCP Apps hosts carries the SDK; ui-web.html, served to
// browser tabs by the review server, leaves it out (the page only loads it in an MCP host).
const noSdk = {
  name: "no-mcp-sdk",
  setup(b) {
    b.onResolve({ filter: /^@modelcontextprotocol\/ext-apps/ }, (a) => ({ path: a.path, namespace: "no-sdk" }));
    b.onLoad({ filter: /.*/, namespace: "no-sdk" }, () => ({ contents: "export class App { constructor() { throw new Error('MCP SDK not in the web build'); } }", loader: "js" }));
  },
};
const template = readFileSync("src/ui/template.html", "utf8");
mkdirSync("dist", { recursive: true });
for (const [file, plugins] of [["dist/ui.html", []], ["dist/ui-web.html", [noSdk]]]) {
  const out = await build({
    entryPoints: ["src/ui/app.ts"],
    bundle: true,
    format: "iife",
    target: "es2022",
    minify: true,
    write: false,
    legalComments: "none",
    define: { __MRGN_VERSION__: JSON.stringify(VERSION_TOKEN) },
    plugins,
  });
  const js = out.outputFiles[0].text.replace(/<\/script/gi, "<\\/script");
  const html = template.replace("<script>/*APP*/</script>", () => `<script>${js}</script>`);
  writeFileSync(file, html);
  console.log(`${file} ${(html.length / 1024).toFixed(0)} KB`);
}

// Mermaid draws diagrams in the browser review; the server hands it out from dist/vendor.
mkdirSync("dist/vendor", { recursive: true });
copyFileSync("node_modules/mermaid/dist/mermaid.min.js", "dist/vendor/mermaid.min.js");
copyFileSync("node_modules/mermaid/LICENSE", "dist/vendor/mermaid.LICENSE");
copyFileSync("node_modules/mermaid/THIRD_PARTY_NOTICES", "dist/vendor/mermaid.THIRD_PARTY_NOTICES");
