import { build } from "esbuild";
import { readFileSync, writeFileSync, mkdirSync } from "node:fs";

const out = await build({
  entryPoints: ["src/ui/app.ts"],
  bundle: true,
  format: "iife",
  target: "es2022",
  minify: true,
  write: false,
  legalComments: "none",
});
const js = out.outputFiles[0].text.replace(/<\/script/gi, "<\\/script");
const html = readFileSync("src/ui/template.html", "utf8").replace("<script>/*APP*/</script>", () => `<script>${js}</script>`);
mkdirSync("dist", { recursive: true });
writeFileSync("dist/ui.html", html);
console.log(`dist/ui.html ${(html.length / 1024).toFixed(0)} KB`);
