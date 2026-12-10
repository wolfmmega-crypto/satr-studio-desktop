import json, shutil, subprocess, sys, hashlib
from pathlib import Path
sys.path.insert(0, "/home/user/satr-studio-desktop")
from app.ffmpeg_utils import toolchain; toolchain.detect()
from app.mp4_enhance import enhance_mp4_container, patch_mp4_for_tiktok
W = Path("work"); base = W / "av.mp4"
def md5(p, sel):
    r = subprocess.run(["ffmpeg","-v","error","-i",str(p),"-map",f"0:{sel}","-f","framemd5","-"],capture_output=True,text=True)
    return hashlib.md5("\n".join(l.split(",")[-1] for l in r.stdout.splitlines() if not l.startswith("#")).encode()).hexdigest()
def dur(p):
    r = subprocess.run(["ffprobe","-v","error","-show_entries","stream=codec_type,duration,r_frame_rate,nb_frames","-of","json",str(p)],capture_output=True,text=True)
    return [(s["codec_type"], s.get("duration"), s.get("r_frame_rate"), s.get("nb_frames")) for s in json.loads(r.stdout)["streams"]]
print("base", dur(base))
for mode in ("obx", "safe", "max", "btrt"):
    p = W / f"av_{mode}.mp4"; shutil.copy(base, p)
    r = patch_mp4_for_tiktok(p) if mode == "btrt" else enhance_mp4_container(p, 60, mode)
    print(mode, r.get("ok"), dur(p), "video same", md5(p,"v")==md5(base,"v"), "audio same", md5(p,"a")==md5(base,"a"), (r.get("notes") or [])[:3])
