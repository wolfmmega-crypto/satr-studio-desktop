import json, shutil, subprocess, sys, hashlib
from pathlib import Path
sys.path.insert(0, "/home/user/satr-studio-desktop")
from app.ffmpeg_utils import toolchain; toolchain.detect()
from app.mp4_enhance import patch_mp4_for_tiktok, enhance_mp4_container
from app.fps_engine.timing import analyze_timing
from app.fps_engine.lab import simulate
from app.fps_engine.metrics import compare
W = Path("work"); base = W / "crf18.mp4"; out = {}
def frames_md5(p):
    r = subprocess.run(["ffmpeg","-v","error","-i",str(p),"-map","0:v","-f","framemd5","-"],capture_output=True,text=True)
    return hashlib.md5("\n".join(l.split(",")[-1] for l in r.stdout.splitlines() if not l.startswith("#")).encode()).hexdigest()
def probe(p):
    r = subprocess.run(["ffprobe","-v","error","-select_streams","v:0","-show_entries","stream=r_frame_rate,avg_frame_rate,bit_rate,nb_frames,duration:format=duration","-of","json",str(p)],capture_output=True,text=True)
    return json.loads(r.stdout)
for name, fn in [("btrt_patch", lambda p: patch_mp4_for_tiktok(p)), ("container_max", lambda p: enhance_mp4_container(p, 60, "max")), ("container_safe", lambda p: enhance_mp4_container(p, 60, "safe"))]:
    p = W / f"meta_{name}.mp4"; shutil.copy(base, p)
    res = fn(p)
    t = analyze_timing(p)
    sim = W / f"meta_{name}.sim60.mp4"; simulate(p, sim, "sim60")
    sc = compare(sim, W / "ref.mkv", 60, 1080, 1920, vmaf=False)
    out[name] = {"ok": res.get("ok"), "notes": res.get("notes", [])[:4], "same_pixels": frames_md5(p) == frames_md5(base),
                 "probe": probe(p), "timing": {k: t.get(k) for k in ("kind", "nominal_fps", "duration", "frame_count")}, "sim60": sc}
t = analyze_timing(base); simb = W / "meta_base.sim60.mp4"; simulate(base, simb, "sim60")
out["unpatched"] = {"probe": probe(base), "timing": {k: t.get(k) for k in ("kind", "nominal_fps", "duration", "frame_count")}, "sim60": compare(simb, W / "ref.mkv", 60, 1080, 1920, vmaf=False)}
Path("meta.json").write_text(json.dumps(out, indent=1, default=str)); print(json.dumps(out, indent=1, default=str))
