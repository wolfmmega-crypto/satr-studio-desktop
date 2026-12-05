"""Builds the before/after images in static/showcase/.

  1. Render three scenes in Chromium (city at night, a text-heavy poster, a colourful landscape, an original racing-game frame).
  2. "Before": the clip exported the usual careless way, then re-encoded like TikTok does.
  3. "After": the clip run through the app's own filter graph (app.builder.build_filter, the same
     code the exporter uses), exported at high quality, then the same TikTok-style re-encode.
     Nothing is painted by hand.

Run from the project root:  python tools/make_showcase.py [card ...]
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

GAME = """
<canvas id=c width=1080 height=1350></canvas>
<div class=hud>
 <div class=tl><b>LAP 2/3</b><span>01:42.37</span></div>
 <div class=tr><b>1<sup>ST</sup></b><span>/ 12</span></div>
 <div class=map><svg viewBox="0 0 100 100"><path d="M20 80 C5 50 20 15 50 18 S95 35 80 60 S45 70 40 88 Z" fill=none stroke="#7ff3ff" stroke-width=4 opacity=.8 /><circle cx=74 cy=64 r=5 fill="#ff4fd8"/><circle cx=52 cy=19 r=4 fill="#ffd23f"/></svg></div>
 <div class=spd><b>486</b><span>KM/H</span><i><em></em></i><small>BOOST</small></div>
 <div class=cross></div>
</div>
<style>
canvas{position:absolute;inset:0}
.hud{position:absolute;inset:0;color:#fff;direction:ltr;font-weight:600}
.tl{position:absolute;top:56px;left:56px;font-size:46px;line-height:1.1;text-shadow:0 0 14px #3ee8ff}.tl span{display:block;font-size:26px;color:#b9f6ff;letter-spacing:3px}
.tr{position:absolute;top:50px;right:60px;font-size:96px;line-height:1;text-shadow:0 0 18px #ff4fd8}.tr sup{font-size:38px}.tr span{font-size:30px;color:#ffd1f3}
.map{position:absolute;top:200px;right:60px;width:170px;height:170px;border-radius:50%;background:rgba(10,14,40,.55);border:3px solid rgba(127,243,255,.5);padding:22px}
.spd{position:absolute;bottom:70px;right:60px;text-align:right}.spd b{font-size:120px;line-height:1;text-shadow:0 0 20px #3ee8ff}.spd span{font-size:30px;margin-left:10px;color:#b9f6ff;letter-spacing:4px}
.spd i{display:block;width:330px;height:16px;border-radius:9px;background:rgba(255,255,255,.15);margin:14px 0 6px auto;overflow:hidden}.spd em{display:block;height:100%;width:72%;background:linear-gradient(90deg,#ffd23f,#ff4fd8)}
.spd small{font-size:20px;letter-spacing:6px;color:#ffd1f3}
.cross{position:absolute;left:526px;top:610px;width:28px;height:28px;border:3px solid rgba(255,255,255,.7);border-radius:50%}
</style>
<script>
const g=c.getContext('2d');let s=23;const r=()=>((s=(s*16807)%2147483647)/2147483647);
let sky=g.createLinearGradient(0,0,0,620);sky.addColorStop(0,'#0b1240');sky.addColorStop(.55,'#3a1a6e');sky.addColorStop(1,'#ff6a3d');
g.fillStyle=sky;g.fillRect(0,0,1080,640);
for(let i=0;i<300;i++){g.fillStyle=`rgba(255,255,255,${r()*.9})`;g.fillRect(r()*1080,r()*420,1.6,1.6)}
g.fillStyle='rgba(255,210,120,.9)';g.beginPath();g.arc(760,170,70,0,7);g.fill();
g.strokeStyle='rgba(255,210,120,.5)';g.lineWidth=6;g.beginPath();g.ellipse(760,170,140,26,-.25,0,7);g.stroke();
const ridge=(base,amp,col,seed)=>{g.fillStyle=col;g.beginPath();g.moveTo(0,640);for(let x=0;x<=1080;x+=6){g.lineTo(x,base-Math.abs(Math.sin(x/70+seed))*amp-Math.abs(Math.sin(x/23+seed*3))*amp*.3)}g.lineTo(1080,640);g.fill()};
ridge(600,150,'#2a1450',1);ridge(625,90,'#170b33',4);
// ground + track in perspective
let gr=g.createLinearGradient(0,620,0,1350);gr.addColorStop(0,'#120a2a');gr.addColorStop(1,'#05030c');g.fillStyle=gr;g.fillRect(0,620,1080,730);
for(let i=0;i<26;i++){const y=630+Math.pow(i/25,2)*720;g.strokeStyle=`rgba(255,79,216,${.12+i*.01})`;g.lineWidth=1+i*.12;g.beginPath();g.moveTo(0,y);g.lineTo(1080,y);g.stroke()}
for(let i=-14;i<=14;i++){g.strokeStyle='rgba(255,79,216,.18)';g.lineWidth=1.5;g.beginPath();g.moveTo(540+i*8,630);g.lineTo(540+i*150,1350);g.stroke()}
g.fillStyle='#1c1638';g.beginPath();g.moveTo(500,630);g.lineTo(580,630);g.lineTo(1000,1350);g.lineTo(80,1350);g.fill();
g.lineWidth=10;g.strokeStyle='#3ee8ff';g.shadowColor='#3ee8ff';g.shadowBlur=24;
g.beginPath();g.moveTo(500,630);g.lineTo(80,1350);g.stroke();g.beginPath();g.moveTo(580,630);g.lineTo(1000,1350);g.stroke();
g.shadowBlur=0;g.fillStyle='#ffd23f';
for(let i=0;i<9;i++){const t=i/9,t2=t+.04,y1=630+t*t*720,y2=630+t2*t2*720,w1=2+t*10,w2=2+t2*10;g.beginPath();g.moveTo(540-w1,y1);g.lineTo(540+w1,y1);g.lineTo(540+w2,y2);g.lineTo(540-w2,y2);g.fill()}
// rival craft far ahead
g.fillStyle='#ff4fd8';g.shadowColor='#ff4fd8';g.shadowBlur=18;g.beginPath();g.moveTo(600,700);g.lineTo(640,712);g.lineTo(600,720);g.lineTo(560,712);g.fill();g.shadowBlur=0;
// player hover-craft
g.save();g.translate(540,1080);
g.fillStyle='rgba(62,232,255,.35)';g.beginPath();g.ellipse(0,130,260,34,0,0,7);g.fill();
let b=g.createLinearGradient(0,-90,0,110);b.addColorStop(0,'#e9f2ff');b.addColorStop(.5,'#7f8bb5');b.addColorStop(1,'#2a2f52');g.fillStyle=b;
g.beginPath();g.moveTo(0,-110);g.lineTo(120,40);g.lineTo(250,70);g.lineTo(230,110);g.lineTo(-230,110);g.lineTo(-250,70);g.lineTo(-120,40);g.closePath();g.fill();
g.fillStyle='#0d1030';g.beginPath();g.moveTo(0,-80);g.lineTo(60,20);g.lineTo(-60,20);g.fill();
g.fillStyle='#ff4fd8';g.fillRect(-210,80,90,14);g.fillRect(120,80,90,14);
for(const x of [-150,150]){let f=g.createRadialGradient(x,112,4,x,112,80);f.addColorStop(0,'#ffffff');f.addColorStop(.3,'#7ff3ff');f.addColorStop(1,'rgba(62,232,255,0)');g.fillStyle=f;g.beginPath();g.arc(x,112,80,0,7);g.fill()}
g.restore();
// speed streaks
for(let i=0;i<60;i++){const a=r()*Math.PI*2,d=300+r()*500,x=540+Math.cos(a)*d,y=660+Math.sin(a)*d*.8;g.strokeStyle=`rgba(200,240,255,${r()*.35})`;g.lineWidth=2;g.beginPath();g.moveTo(x,y);g.lineTo(540+Math.cos(a)*(d+90),660+Math.sin(a)*(d+90)*.8);g.stroke()}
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
    # a game capture: low-res, soft, washed out by the capture card; gaming look + sharpen restore it
    "game": (GAME, "eq=saturation=0.75:contrast=0.92:gamma=1.06", 0.45,
             dict(denoise="light", color_preset="gaming", sharpen=0.9, contrast=1.05)),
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
    only = set(sys.argv[1:])
    for name, (html, clip_vf, export_scale, look) in CARDS.items():
        if only and name not in only:
            continue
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
