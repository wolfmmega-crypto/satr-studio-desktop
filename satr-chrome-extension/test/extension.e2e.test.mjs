/**
 * Loads the unpacked extension in Chromium and drives it on a mocked TikTok Studio upload page:
 * radar on file pick, Upload HD, preview filter blocking, post-upload CDN size check, popup and license.
 * tiktok.com, the CDN and the license server are all answered by Playwright routes (no real network).
 */
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { execFileSync } from "node:child_process";
import { mkdirSync, mkdtempSync, statSync } from "node:fs";
import { createRequire } from "node:module";
import { tmpdir } from "node:os";
import { join } from "node:path";

process.env.PW_EXPERIMENTAL_SERVICE_WORKER_NETWORK_EVENTS = "1";
const require = createRequire(import.meta.url);
const EXT = join(import.meta.dirname, "..");
const work = join(tmpdir(), "satr-ext-e2e");
mkdirSync(work, { recursive: true });

function loadPlaywright() {
  try {
    return require("playwright");
  } catch {
    return require(join(execFileSync("npm", ["root", "-g"], { encoding: "utf8" }).trim(), "playwright"));
  }
}

let ok = true;
try {
  execFileSync("ffmpeg", ["-version"], { stdio: "ignore" });
  loadPlaywright();
} catch {
  ok = false;
}

const UPLOAD_PAGE = `<!DOCTYPE html><html><head><title>TikTok Studio</title></head><body>
<h1>Upload</h1>
<input type="file" id="pick" accept="video/*">
<label class="upload-hd-switch"><input type="checkbox" id="hd"> Upload HD</label>
<div class="preview"><video id="pv" style="filter: brightness(1.4) saturate(1.3); width: 200px; height: 100px"></video></div>
<button data-e2e="post_video_button" id="post">Post</button>
<script>
document.getElementById("post").addEventListener("click", async () => {
  const r = await fetch("/tiktokstudio/api/web/project/post/", { method: "POST" });
  await r.json();
});
</script></body></html>`;

(ok ? describe : describe.skip)("extension end to end", () => {
  let ctx, extId, sample, cdnBytes;

  beforeAll(async () => {
    sample = join(work, "sample.mp4");
    execFileSync("ffmpeg", ["-v", "error", "-y", "-f", "lavfi", "-i", "testsrc2=size=1080x1920:rate=60:duration=2,noise=alls=30:allf=t", "-c:v", "libx264", "-profile:v", "high", "-b:v", "9M", "-maxrate", "10M", "-bufsize", "20M", "-pix_fmt", "yuv420p", "-color_primaries", "bt709", "-color_trc", "bt709", "-colorspace", "bt709", "-movflags", "+faststart", sample]);
    cdnBytes = Math.round(statSync(sample).size * 0.62);

    const { chromium } = loadPlaywright();
    ctx = await chromium.launchPersistentContext(mkdtempSync(join(tmpdir(), "satr-ext-profile-")), {
      channel: "chromium",
      headless: true,
      args: [`--disable-extensions-except=${EXT}`, `--load-extension=${EXT}`],
    });
    await ctx.route("https://www.tiktok.com/**", async (route) => {
      const url = route.request().url();
      if (url.includes("/api/web/project/post")) {
        return route.fulfill({ contentType: "application/json", body: JSON.stringify({ status_code: 0, data: { item: { aweme_id: "7300000000000000000", video: { play_addr: { url_list: ["https://v16-webapp.tiktokcdn.com/satr-e2e/video.mp4?a=1"] }, cover: { url_list: ["https://p16.tiktokcdn.com/c.jpeg"] } } } } }) });
      }
      return route.fulfill({ contentType: "text/html", body: UPLOAD_PAGE });
    });
    await ctx.route("https://v16-webapp.tiktokcdn.com/**", (route) =>
      route.fulfill({ status: 200, headers: { "content-type": "video/mp4", "content-length": String(cdnBytes) }, body: route.request().method() === "HEAD" ? "" : "x" }),
    );
    await ctx.route("https://satr-admin-teal.vercel.app/**", (route) => {
      const body = JSON.parse(route.request().postData() || "{}");
      if (body.key === "SATR-AAAA-BBBB-CCCC") return route.fulfill({ contentType: "application/json", body: JSON.stringify({ customer: "Abu Fahad", plan: "pro", expires_at: null }) });
      return route.fulfill({ status: 404, contentType: "application/json", body: JSON.stringify({ detail: "invalid_key" }) });
    });
    let [sw] = ctx.serviceWorkers();
    if (!sw) sw = await ctx.waitForEvent("serviceworker");
    extId = new URL(sw.url()).host;
  });

  afterAll(async () => {
    await ctx?.close();
  });

  it("popup: engine status, settings and license activation in the Satr identity", async () => {
    const page = await ctx.newPage();
    await page.goto(`chrome-extension://${extId}/popup.html`);
    await page.waitForSelector("#engineTitle:not(:empty)");
    expect(await page.textContent("#engineTitle")).toContain("المحرك");
    expect(await page.getAttribute("[data-setting='hd']", "aria-checked")).toBe("true");
    expect(await page.getAttribute("[data-setting='noFilters']", "aria-checked")).toBe("true");
    expect(await page.evaluate(() => getComputedStyle(document.body).backgroundColor)).toBe("rgb(10, 10, 10)");

    await page.fill("#licenseKey", "SATR-ZZZZ-ZZZZ-ZZZZ");
    await page.click("#btnActivate");
    await page.waitForSelector("#licenseError:not(:empty)");
    expect(await page.textContent("#licenseError")).toContain("الكود غير موجود");

    await page.fill("#licenseKey", "satr-aaaa-bbbb-cccc");
    await page.click("#btnActivate");
    await page.waitForSelector("#licenseActive:not([hidden])");
    expect(await page.textContent("#licenseText")).toContain("Abu Fahad");
    await page.screenshot({ path: join(work, "popup.png") });

    await page.click("[data-setting='noFilters']");
    expect(await page.getAttribute("[data-setting='noFilters']", "aria-checked")).toBe("false");
    await page.click("[data-setting='noFilters']");
    await page.close();
  });

  it("upload page: radar score, Upload HD, filter block and post-upload CDN check", async () => {
    const page = await ctx.newPage();
    await page.goto("https://www.tiktok.com/tiktokstudio/upload?lang=en");
    const card = page.locator("satr-card");
    await card.locator(".card").waitFor();
    await expect.poll(() => page.isChecked("#hd")).toBe(true);
    expect(await page.evaluate(() => getComputedStyle(document.getElementById("pv")).filter)).toBe("none");

    await page.setInputFiles("#pick", sample);
    await card.locator(".ring span").waitFor();
    const score = Number(await card.locator(".ring span").textContent());
    expect(score).toBeGreaterThanOrEqual(85);
    expect(await card.locator(".verdict").textContent()).toContain("مرتفع");
    expect(await card.locator(".item").count()).toBe(8);

    await page.click("#post");
    await card.locator(".bar div").waitFor({ timeout: 20_000 });
    const text = await card.locator(".body").textContent();
    expect(text).toContain("62%");
    expect(text).toContain("على سيرفر تيك توك");
    await page.screenshot({ path: join(work, "upload-card.png") });
    await page.close();
  });
});
