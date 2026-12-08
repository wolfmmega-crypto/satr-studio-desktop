// Emits .d.ts with tsc and adds .d.cts twins so the "require" export condition has its own types.
import { execFileSync } from "node:child_process";
import { readdirSync, readFileSync, writeFileSync, statSync } from "node:fs";
import { join } from "node:path";

execFileSync("npx", ["tsc", "-p", "tsconfig.build.json"], { stdio: "inherit" });
const walk = (d) => readdirSync(d).flatMap((f) => (statSync(join(d, f)).isDirectory() ? walk(join(d, f)) : [join(d, f)]));
for (const f of walk("dist/types").filter((f) => f.endsWith(".d.ts"))) {
  writeFileSync(f.replace(/\.d\.ts$/, ".d.cts"), readFileSync(f, "utf8").replace(/from "(\.[^"]+)\.js"/g, 'from "$1.cjs"'));
}
