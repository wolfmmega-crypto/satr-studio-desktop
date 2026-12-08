/**
 * Packs the installable extension (only the files Chrome needs) into
 *   satr-chrome-extension/dist/satr-chrome-extension-v<version>.zip
 * and copies it to site/downloads/ so the web app can link to it.
 * Plain Node (zlib deflate + crc32), no dependencies.
 */
import { copyFileSync, mkdirSync, readFileSync, readdirSync, statSync, writeFileSync } from "node:fs";
import { dirname, join, relative } from "node:path";
import { fileURLToPath } from "node:url";
import { crc32, deflateRawSync } from "node:zlib";

const root = join(dirname(fileURLToPath(import.meta.url)), "..");
const manifest = JSON.parse(readFileSync(join(root, "manifest.json"), "utf8"));
const SHIP = ["manifest.json", "background.js", "inject.js", "radar.js", "content.js", "content.css", "popup.html", "popup.css", "popup.js", "logo.svg", "icons", "fonts", "_locales"];

function walk(p) {
  const full = join(root, p);
  if (statSync(full).isDirectory()) return readdirSync(full).sort().flatMap((n) => walk(join(p, n)));
  return [p];
}

const files = SHIP.flatMap(walk).map((p) => p.split("\\").join("/"));
const local = [];
const central = [];
let offset = 0;
const DOS_TIME = 0;
const DOS_DATE = (2026 - 1980) << 9 | (1 << 5) | 1;

for (const name of files) {
  const data = readFileSync(join(root, name));
  const deflated = deflateRawSync(data, { level: 9 });
  const useDeflate = deflated.length < data.length;
  const body = useDeflate ? deflated : data;
  const crc = crc32(data) >>> 0;
  const nameBuf = Buffer.from(name, "utf8");
  const h = Buffer.alloc(30);
  h.writeUInt32LE(0x04034b50, 0);
  h.writeUInt16LE(20, 4);
  h.writeUInt16LE(0x0800, 6);
  h.writeUInt16LE(useDeflate ? 8 : 0, 8);
  h.writeUInt16LE(DOS_TIME, 10);
  h.writeUInt16LE(DOS_DATE, 12);
  h.writeUInt32LE(crc, 14);
  h.writeUInt32LE(body.length, 18);
  h.writeUInt32LE(data.length, 22);
  h.writeUInt16LE(nameBuf.length, 26);
  h.writeUInt16LE(0, 28);
  local.push(h, nameBuf, body);
  const c = Buffer.alloc(46);
  c.writeUInt32LE(0x02014b50, 0);
  c.writeUInt16LE(20, 4);
  c.writeUInt16LE(20, 6);
  c.writeUInt16LE(0x0800, 8);
  c.writeUInt16LE(useDeflate ? 8 : 0, 10);
  c.writeUInt16LE(DOS_TIME, 12);
  c.writeUInt16LE(DOS_DATE, 14);
  c.writeUInt32LE(crc, 16);
  c.writeUInt32LE(body.length, 20);
  c.writeUInt32LE(data.length, 24);
  c.writeUInt16LE(nameBuf.length, 28);
  c.writeUInt32LE(offset, 42);
  central.push(c, nameBuf);
  offset += h.length + nameBuf.length + body.length;
}

const cd = Buffer.concat(central);
const end = Buffer.alloc(22);
end.writeUInt32LE(0x06054b50, 0);
end.writeUInt16LE(files.length, 8);
end.writeUInt16LE(files.length, 10);
end.writeUInt32LE(cd.length, 12);
end.writeUInt32LE(offset, 16);

const dist = join(root, "dist");
mkdirSync(dist, { recursive: true });
const zipName = `satr-chrome-extension-v${manifest.version}.zip`;
const zipPath = join(dist, zipName);
writeFileSync(zipPath, Buffer.concat([...local, cd, end]));

const site = join(root, "..", "site", "downloads");
mkdirSync(site, { recursive: true });
copyFileSync(zipPath, join(site, "satr-chrome-extension.zip"));
console.log(`${relative(process.cwd(), zipPath)} (${files.length} files)`);
