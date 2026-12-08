import { describe, expect, it } from "vitest";
import { spawnSync } from "node:child_process";
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { require } from "./helpers.mjs";

process.env.SATR_DATA_DIR = mkdtempSync(join(tmpdir(), "satr-lic-"));
process.env.SATR_FAKE_HWID = "pc_test0000000000000000000000000000000000";
const { LicenseManager, fernetEncrypt, fernetDecrypt } = require("../src/main/license.js");

const PY = process.env.SATR_TEST_PYTHON;

function fakeFetch(status, body) {
  const calls = [];
  const fn = async (url, init) => {
    calls.push({ url, body: JSON.parse(init.body) });
    return { ok: status < 400, status, json: async () => body };
  };
  fn.calls = calls;
  return fn;
}

describe("license", () => {
  it("round-trips Fernet tokens", () => {
    expect(fernetDecrypt(fernetEncrypt('{"a":1}'))).toBe('{"a":1}');
    const t = fernetEncrypt("x");
    const bad = t.slice(0, -4) + (t.endsWith("AAAA") ? "BBBB" : "AAAA");
    expect(() => fernetDecrypt(bad)).toThrow();
  });

  (PY ? it : it.skip)("is readable by the Python app's Fernet (same key derivation)", () => {
    const token = fernetEncrypt('{"key":"SATR-AAAA-BBBB-CCCC"}');
    const code = [
      "import base64,hashlib,sys",
      "from cryptography.fernet import Fernet",
      "k=base64.urlsafe_b64encode(hashlib.sha256(b'satr-studio-desktop/v2'+sys.argv[1].encode()).digest())",
      "print(Fernet(k).decrypt(sys.argv[2].encode()).decode())",
    ].join("\n");
    const r = spawnSync(PY, ["-c", code, process.env.SATR_FAKE_HWID, token], { encoding: "utf8" });
    expect(r.stderr).toBe("");
    expect(r.stdout.trim()).toBe('{"key":"SATR-AAAA-BBBB-CCCC"}');
  });

  it("activates against the admin API and persists the state", async () => {
    const fetch = fakeFetch(200, { customer: "Abu Fahad", plan: "pc", expires_at: "2099-01-01T00:00:00Z" });
    const lm = new LicenseManager({ fetchImpl: fetch });
    const s = await lm.activate(" satr-abcd-efgh-1234 ");
    expect(fetch.calls[0].url).toMatch(/\/api\/activate$/);
    expect(fetch.calls[0].body).toMatchObject({ key: "SATR-ABCD-EFGH-1234", device_id: process.env.SATR_FAKE_HWID });
    expect(s).toMatchObject({ active: true, customer: "Abu Fahad" });
    expect(new LicenseManager({ fetchImpl: fetch }).status().active).toBe(true);
  });

  it("rejects malformed keys locally and drops suspended licenses on revalidate", async () => {
    const lm = new LicenseManager({ fetchImpl: fakeFetch(200, {}) });
    await expect(lm.activate("hello")).rejects.toMatchObject({ messageAr: expect.stringContaining("SATR-XXXX") });
    const locked = new LicenseManager({ fetchImpl: fakeFetch(403, { detail: "suspended" }) });
    const s = await locked.revalidate();
    expect(s.active).toBe(false);
    expect(s.reason).toBe("suspended");
  });
});
