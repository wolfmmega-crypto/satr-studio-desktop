import fs from "node:fs";
import { remuxMp4 } from "/home/user/satr-studio/vendor/satr-mp4-remux/0.2.0/remux.js";
const src = new Uint8Array(fs.readFileSync("work/av.mp4"));
for (const [name, opt] of [["web_default", {}], ["web_noobx", { obx: false }]]) {
  const r = remuxMp4(src, opt);
  fs.writeFileSync(`work/${name}.mp4`, Buffer.from(r.toUint8Array()));
  console.log(name, JSON.stringify(r.stats).slice(0, 300));
}
