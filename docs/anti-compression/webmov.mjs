import fs from "node:fs";
import { remuxMp4, inspectMp4 } from "/home/user/satr-studio/vendor/satr-mp4-remux/0.2.0/index.js";
const src = new Uint8Array(fs.readFileSync("/home/user/satr-studio/tests/fixtures/iphone_hlg.mov"));
const info = inspectMp4(src);
console.log("moovBeforeMdat", info.moovBeforeMdat, "brands", JSON.stringify(info.brands));
fs.writeFileSync("work/web_iphone.mp4", Buffer.from(remuxMp4(src).toUint8Array()));
