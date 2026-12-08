/**
 * Builds the web / iOS PWA into ../site (served by Vercel):
 *   shared card UI from desktop/src/renderer + the WebCodecs engine bundle + PWA files.
 * Usage: npm run build   (run `npm run build` in packages/mp4-patcher first)
 */
import { build } from "esbuild";
import { cpSync, existsSync, mkdirSync, readFileSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

const here = dirname(fileURLToPath(import.meta.url));
const ui = join(here, "..", "desktop", "src", "renderer");
const out = join(here, "..", "site");
const stamp = Date.now().toString(36);

rmSync(out, { recursive: true, force: true });
mkdirSync(out, { recursive: true });

await build({
  entryPoints: [join(here, "src", "adapter.js")],
  bundle: true,
  format: "iife",
  platform: "browser",
  target: ["safari16.4", "chrome114"],
  minify: true,
  legalComments: "eof",
  sourcemap: false,
  outfile: join(out, "engine.js"),
  logLevel: "warning",
});

for (const f of ["styles.css", "renderer.js", "logo.svg"]) cpSync(join(ui, f), join(out, f));
cpSync(join(ui, "fonts"), join(out, "fonts"), { recursive: true });
cpSync(join(here, "public"), out, { recursive: true });

const extZip = join(here, "..", "satr-chrome-extension", "dist");
if (existsSync(extZip)) {
  const zips = readdirSync(extZip).filter((f) => f.endsWith(".zip")).sort();
  if (zips.length) {
    mkdirSync(join(out, "downloads"), { recursive: true });
    cpSync(join(extZip, zips[zips.length - 1]), join(out, "downloads", "satr-chrome-extension.zip"));
  }
}

const sw = readFileSync(join(out, "sw.js"), "utf8").replace("__BUILD__", stamp);
writeFileSync(join(out, "sw.js"), sw);

const CSP =
  "default-src 'self'; script-src 'self'; style-src 'self'; img-src 'self' data: blob:; media-src 'self' blob:; " +
  "font-src 'self'; connect-src 'self'; worker-src 'self' blob:; manifest-src 'self'";
let html = readFileSync(join(ui, "index.html"), "utf8");
html = html.replace(/<meta http-equiv="Content-Security-Policy" content="[^"]*" \/>/, `<meta http-equiv="Content-Security-Policy" content="${CSP}" />`);
html = html.replace(
  "<!--platform-head-->",
  [
    '<link rel="manifest" href="/manifest.json" />',
    '<link rel="icon" href="/logo.svg" type="image/svg+xml" />',
    '<link rel="apple-touch-icon" href="/icons/apple-touch-icon.png" />',
    '<meta name="apple-mobile-web-app-capable" content="yes" />',
    '<meta name="mobile-web-app-capable" content="yes" />',
    '<meta name="apple-mobile-web-app-status-bar-style" content="black-translucent" />',
    '<meta name="apple-mobile-web-app-title" content="سَطر" />',
    '<link rel="preload" href="/fonts/readex-pro-arabic-wght-normal.woff2" as="font" type="font/woff2" crossorigin />',
  ].join("\n  "),
);
html = html.replace("<!--platform-scripts-->", '<script src="engine.js"></script>');
writeFileSync(join(out, "index.html"), html);
console.log(`site built (${stamp})`);
