const fs = require("fs"), vm = require("vm");
const ctx = {}; vm.createContext(ctx);
vm.runInContext(fs.readFileSync("/home/user/satr-studio-desktop/static/mp4enhance.js", "utf8") + "\nthis.E = enhanceMp4Container;", ctx);
const src = new Uint8Array(fs.readFileSync("work/av.mp4"));
for (const mode of ["auto", "obx", "max", "safe"]) {
  const r = ctx.E(src.slice(), 60, mode);
  if (r.ok) fs.writeFileSync(`work/js_${mode}.mp4`, Buffer.from(r.data));
  console.log(mode, r.ok, (r.notes || []).slice(0, 4).join(" | "), r.error || "");
}
