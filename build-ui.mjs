import { build } from "esbuild";
import { readFileSync, writeFileSync, mkdirSync } from "node:fs";

const { version } = JSON.parse(readFileSync("package.json", "utf8"));

const out = await build({
  entryPoints: ["src/ui/app.ts"],
  bundle: true,
  format: "iife",
  target: "es2022",
  minify: true,
  write: false,
  legalComments: "none",
  define: { __MRGN_VERSION__: JSON.stringify(version) },
});
const js = out.outputFiles[0].text.replace(/<\/script/gi, "<\\/script");
const html = readFileSync("src/ui/template.html", "utf8").replace("<script>/*APP*/</script>", () => `<script>${js}</script>`);
mkdirSync("dist", { recursive: true });
writeFileSync("dist/ui.html", html);
console.log(`dist/ui.html ${(html.length / 1024).toFixed(0)} KB`);
