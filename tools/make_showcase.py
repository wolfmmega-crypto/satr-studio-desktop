"""Builds the before/after images in static/showcase/.

  1. Render three scenes in Chromium (city at night, a text-heavy poster, a colourful landscape).
  2. "Before": the clip exported the usual careless way, then re-encoded like TikTok does.
  3. "After": the clip run through the app's own filter graph (app.builder.build_filter, the same
     code the exporter uses), exported at high quality, then the same TikTok-style re-encode.
     Nothing is painted by hand.

Run from the project root:  python tools/make_showcase.py
Needs: playwright (python), ffmpeg. Set CHROMIUM_PATH if Playwright's bundled browser is not installed.
"""
from __future__ import annotations

import os
import subprocess
import sys
import tempfile
from pathlib import Path

ROOT = Path(__file__).resolve().parent.parent
sys.path.insert(0, str(ROOT))

from app.builder import build_filter  # noqa: E402
from app.ffmpeg_utils import toolchain  # noqa: E402
from app.models import Settings  # noqa: E402

OUT = ROOT / "static" / "showcase"
W, H = 1080, 1350
FONT = (ROOT / "static" / "fonts" / "readex-pro-arabic-wght-normal.woff2").as_uri()
FONT_L = (ROOT / "static" / "fonts" / "readex-pro-latin-wght-normal.woff2").as_uri()

BASE_CSS = f"""
@font-face {{ font-family: R; src: url({FONT}) format('woff2'); font-weight: 200 800; unicode-range: U+0600-06FF, U+0750-077F, U+FB50-FDFF, U+FE70-FEFF; }}
@font-face {{ font-family: R; src: url({FONT_L}) format('woff2'); font-weight: 200 800; }}
* {{ margin: 0; box-sizing: border-box; }}
body {{ width: {W}px; height: {H}px; overflow: hidden; font-family: R, sans-serif; }}
"""

CITY = """
<div id=sky></div><canvas id=c width=1080 height=1350></canvas>
<div class=sign>SATR<small>NIGHT DRIVE</small></div>
<style>
#sky{position:absolute;inset:0;background:linear-gradient(180deg,#050816 0%,#1b1446 38%,#6b2a6b 58%,#f0803c 72%,#1a0f22 73%,#07060c 100%)}
canvas{position:absolute;inset:0}
.sign{position:absolute;top:210px;right:90px;color:#fff;font-weight:700;font-size:120px;letter-spacing:6px;
 text-shadow:0 0 18px #3ee8ff,0 0 48px #3ee8ff;line-height:1}
.sign small{display:block;font-size:30px;letter-spacing:14px;color:#ffd1f3;text-shadow:0 0 14px #ff4fd8;margin-top:10px}
</style>
<script>
let s=7;const r=()=>((s=(s*16807)%2147483647)/2147483647);
const g=c.getContext('2d');
for(let i=0;i<240;i++){g.fillStyle=`rgba(255,255,255,${r()*.8})`;g.fillRect(r()*1080,r()*600,1.5,1.5)}
let x=0;while(x<1080){const w=50+r()*110,h=220+r()*520,y=985-h;
 g.fillStyle=`hsl(${230+r()*30},30%,${6+r()*6}%)`;g.fillRect(x,y,w,h);
 for(let wy=y+12;wy<980;wy+=16)for(let wx=x+8;wx<x+w-8;wx+=12)if(r()>.45){
  g.fillStyle=r()>.85?'#7ff3ff':`hsl(${35+r()*20},100%,${60+r()*25}%)`;g.fillRect(wx,wy,6,8)}
 x+=w+4}
g.fillStyle='#0a0710';g.fillRect(0,985,1080,365);
for(let i=0;i<40;i++){const yy=1000+i*9;g.fillStyle=`rgba(255,${120+i*2},60,${.35-i*.008})`;g.fillRect(0,yy,1080,2)}
for(let i=0;i<12;i++){g.fillStyle='#ffd36b';g.fillRect(60+i*90,1180,46,6)}
</script>"""

POSTER = """
<div class=wrap>
 <div class=top><span>LIVE</span><b>ROUND 3 · 12:48</b></div>
 <h1>نهائي البطولة</h1>
 <p class=sub>أقوى لحظات الليلة بدقة كاملة وبدون تشويش</p>
 <div class=grid>
  <div><em>K/D</em><strong>4.82</strong></div><div><em>ACC</em><strong>67.3%</strong></div>
  <div><em>DMG</em><strong>12,904</strong></div><div><em>MVP</em><strong>×3</strong></div>
 </div>
 <ul>
  <li><i></i>رصاصة واحدة، هدفين — الدقيقة 07:14</li>
  <li><i></i>Clutch 1v4 on B site, 2 HP left</li>
  <li><i></i>ترتيب الفريق: الأول في المجموعة A</li>
 </ul>
 <div class=fine>FRAME 18432 · 1080×1920 · H.264 HIGH · BT.709 · v1.1.0 · SEED 0xA3F9 · ٠١٢٣٤٥٦٧٨٩</div>
</div>
<style>
body{background:#0b0d12;color:#fff}
.wrap{position:absolute;inset:60px;border:2px solid #2a3140;border-radius:28px;padding:56px;
 background:repeating-linear-gradient(0deg,transparent 0 23px,#151a24 23px 24px),repeating-linear-gradient(90deg,transparent 0 23px,#151a24 23px 24px)}
.top{display:flex;justify-content:space-between;font-size:30px;letter-spacing:2px}
.top span{background:#ff3b5c;padding:4px 18px;border-radius:8px;font-weight:700}
.top b{color:#9fb3c8;font-weight:500}
h1{font-size:132px;font-weight:800;margin-top:70px;line-height:1.05;background:linear-gradient(90deg,#3ee8ff,#ffffff 60%);-webkit-background-clip:text;color:transparent}
.sub{font-size:36px;color:#c9d3df;margin-top:18px}
.grid{display:grid;grid-template-columns:1fr 1fr;gap:18px;margin-top:56px}
.grid div{border:2px solid #2a3140;border-radius:18px;padding:22px 26px;background:#10141c}
.grid em{display:block;font-style:normal;font-size:24px;color:#7d8da1;letter-spacing:3px}
.grid strong{font-size:64px;font-weight:700}
ul{list-style:none;margin-top:52px;padding:0;font-size:30px;color:#dfe6ee}
li{display:flex;align-items:center;gap:18px;padding:14px 0;border-bottom:1px solid #222a37}
li i{width:14px;height:14px;border-radius:50%;background:#3ee8ff;box-shadow:0 0 0 5px #3ee8ff33}
.fine{position:absolute;bottom:44px;left:56px;right:56px;font-size:17px;color:#6f7f93;letter-spacing:1.5px;direction:ltr}
</style>"""

NATURE = """
<canvas id=c width=1080 height=1350></canvas>
<script>
const g=c.getContext('2d');let s=11;const r=()=>((s=(s*16807)%2147483647)/2147483647);
let sky=g.createLinearGradient(0,0,0,760);sky.addColorStop(0,'#1d3b8f');sky.addColorStop(.45,'#c3418b');sky.addColorStop(.8,'#ff9a3d');sky.addColorStop(1,'#ffd36b');
g.fillStyle=sky;g.fillRect(0,0,1080,760);
let sun=g.createRadialGradient(540,640,10,540,640,240);sun.addColorStop(0,'#fff6d0');sun.addColorStop(.25,'#ffd36b');sun.addColorStop(1,'rgba(255,150,60,0)');
g.fillStyle=sun;g.fillRect(0,300,1080,500);
const hills=(base,amp,col)=>{g.fillStyle=col;g.beginPath();g.moveTo(0,1350);for(let x=0;x<=1080;x+=10)g.lineTo(x,base+Math.sin(x/90+amp)*amp*14+Math.sin(x/31)*amp*3);g.lineTo(1080,1350);g.fill()};
hills(700,3,'#5b2a6e');hills(740,4,'#3a1f57');
let sea=g.createLinearGradient(0,760,0,1000);sea.addColorStop(0,'#ff9a3d');sea.addColorStop(1,'#2a2d7a');g.fillStyle=sea;g.fillRect(0,760,1080,240);
for(let i=0;i<70;i++){g.fillStyle=`rgba(255,230,160,${.55-i*.007})`;g.fillRect(540-120+r()*240-i*1.5,770+i*3.3,60+r()*80,2)}
g.fillStyle='#173d2c';g.fillRect(0,1000,1080,350);
for(let i=0;i<2600;i++){const x=r()*1080,y=1000+r()*350,h=['#ff3b7f','#ffd23f','#3ee8ff','#9cff57','#ffffff','#ff7b2e'][Math.floor(r()*6)];
 g.fillStyle=`hsl(${130+r()*30},55%,${18+r()*22}%)`;g.fillRect(x,y-14,2,14);
 if(r()>.6){g.fillStyle=h;g.beginPath();g.arc(x,y-14,3+r()*4,0,7);g.fill()}}
</script>"""

# Both sides start from the same clip and both go through the same simulated TikTok re-encode.
#   before: the clip uploaded the usual careless way (phone/editor export at low resolution and bitrate)
#   after:  the clip run through the app's real filter graph and exported at high quality first
CARDS = {
    # name: (scene, how the user's own clip looks, careless export scale, app settings)
    "detail": (CITY, None, 0.5, dict(denoise="off", color_preset="crisp", sharpen=0.7, contrast=1.04)),
    "text": (POSTER, None, 0.5, dict(denoise="off", color_preset="crisp", sharpen=0.9)),
    # a noisy, dull low-light clip: here the difference comes from Denoise and the colour look
    "color": (NATURE, "noise=alls=30:allf=u,eq=saturation=0.62:contrast=0.9", 1.0,
              dict(denoise="strong", color_preset="gaming", sharpen=0.4)),
}
TIKTOK_SIM = ["-c:v", "libx264", "-preset", "medium", "-crf", "30", "-pix_fmt", "yuv420p"]  # stand-in for TikTok's re-encode


def ff(*args: str) -> None:
    subprocess.run([toolchain.ffmpeg, "-hide_banner", "-loglevel", "error", "-y", *args], check=True)


def render(html: str, out: Path) -> None:
    from playwright.sync_api import sync_playwright

    with sync_playwright() as pw:
        exe = os.environ.get("CHROMIUM_PATH")
        browser = pw.chromium.launch(executable_path=exe) if exe else pw.chromium.launch()
        page = browser.new_page(viewport={"width": W, "height": H}, device_scale_factor=1)
        page.set_content(f"<!doctype html><html dir=rtl><head><meta charset=utf-8><style>{BASE_CSS}</style></head><body>{html}</body></html>")
        page.evaluate("document.fonts.ready")
        page.wait_for_timeout(300)
        page.screenshot(path=str(out))
        browser.close()


def main() -> None:
    toolchain.detect()
    OUT.mkdir(parents=True, exist_ok=True)
    tmp = Path(tempfile.mkdtemp())
    for name, (html, clip_vf, export_scale, look) in CARDS.items():
        render(html, tmp / f"{name}_render.png")
        clip = tmp / f"{name}_clip.png"
        ff("-i", str(tmp / f"{name}_render.png"), "-vf", clip_vf or "null", str(clip))

        # BEFORE: careless export, then TikTok
        ew, eh = int(W * export_scale) // 2 * 2, int(H * export_scale) // 2 * 2
        ff("-i", str(clip), "-vf", f"scale={ew}:{eh}:flags=bilinear,format=yuv420p",
           "-c:v", "libx264", "-crf", "32", "-frames:v", "1", str(tmp / "b1.mp4"))
        ff("-i", str(tmp / "b1.mp4"), "-vf", f"scale={W}:{H}:flags=bicubic", *TIKTOK_SIM, "-frames:v", "1", str(tmp / "b2.mp4"))
        ff("-i", str(tmp / "b2.mp4"), "-frames:v", "1", "-q:v", "2", str(OUT / f"{name}_before.jpg"))

        # AFTER: the app's real filter graph and high-quality export, then the same TikTok step
        info = {"video": {"width": W, "height": H, "fps": 30.0, "fps_raw": "30/1", "hdr": False}}
        fc, _, _ = build_filter(info, Settings(width=W, height=H, fit_mode="crop", fps=0, **look), still=True)
        ff("-i", str(clip), "-filter_complex", fc, "-map", "[vout]", "-c:v", "libx264", "-crf", "14",
           "-frames:v", "1", str(tmp / "a1.mp4"))
        ff("-i", str(tmp / "a1.mp4"), *TIKTOK_SIM, "-frames:v", "1", str(tmp / "a2.mp4"))
        ff("-i", str(tmp / "a2.mp4"), "-frames:v", "1", "-q:v", "2", str(OUT / f"{name}_after.jpg"))
        print(f"{name}: export x{export_scale}  look={look}")


if __name__ == "__main__":
    main()
