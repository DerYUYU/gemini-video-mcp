"""Baut das Demo-GIF fuer gemini-video-mcp aus HTML-Zustaenden (Headless-Chrome-Screenshots + ffmpeg)."""
import base64, os, subprocess, sys, html

D = os.path.dirname(os.path.abspath(__file__))
CHROME = os.path.join(os.environ["LOCALAPPDATA"], "ms-playwright/chromium_headless_shell-1223/chrome-headless-shell-win64/chrome-headless-shell.exe")
W, H = 960, 600

def img(name):
    return "data:image/jpeg;base64," + base64.b64encode(open(os.path.join(D, name), "rb").read()).decode()

PROMPT = "Watch https://youtu.be/aqz-KE-bpKQ and give me the story plus 5 key moments with timestamps."
MOMENTS = [
    ("00:50", "Big Buck Bunny wakes up and leaves his burrow.", "f_0050.jpg"),
    ("03:20", "The bullies kill a butterfly. Bunny is furious.", "f_0320.jpg"),
    ("04:15", "Bunny starts building traps in the woods.", "f_0415.jpg"),
    ("05:58", "A log trap catches the first bully.", "f_0558.jpg"),
    ("08:08", "Bunny flies the flying squirrel like a kite.", "f_0808.jpg"),
]

CSS = """
*{box-sizing:border-box;margin:0;padding:0}
body{width:%dpx;height:%dpx;background:linear-gradient(135deg,#1e1b4b,#0f172a 60%%,#082f49);font-family:'Cascadia Code',Consolas,monospace;display:flex;align-items:center;justify-content:center}
.win{width:900px;height:550px;background:#0b0f19;border-radius:14px;box-shadow:0 30px 60px rgba(0,0,0,.55),0 0 0 1px rgba(255,255,255,.08);overflow:hidden;display:flex;flex-direction:column}
.bar{height:34px;background:#161b26;display:flex;align-items:center;padding:0 14px;gap:8px;color:#8b93a7;font-size:13px}
.dot{width:12px;height:12px;border-radius:50%%}
.body{flex:1;padding:18px 22px;color:#d6dae3;font-size:14.5px;line-height:1.5;overflow:hidden}
.user{color:#e8eaf0}.user b{color:#a78bfa}
.tool{margin-top:12px;color:#7dd3fc}.tool .g{color:#8b93a7}
.meta{margin:4px 0 0 18px;color:#8b93a7;font-size:13px}
.ans{margin-top:12px}
.ans h4{color:#f0abfc;font-size:14.5px;margin-top:6px}
.row{display:flex;align-items:center;gap:12px;margin-top:6px}
.row img{width:96px;height:54px;object-fit:cover;border-radius:5px;border:1px solid #2a3142}
.ts{color:#fbbf24;width:48px}
.cur{display:inline-block;width:8px;height:16px;background:#a78bfa;vertical-align:-3px}
.spin{color:#fbbf24}
""" % (W, H)

def page(prompt_chars, stage, n_moments=0, cursor=True):
    p = html.escape(PROMPT[:prompt_chars])
    out = ['<div class="user"><b>&gt;</b> ' + p + ('<span class="cur"></span>' if cursor and stage == 0 else "") + "</div>"]
    if stage >= 1:
        out.append('<div class="tool">&#9679; gemini-video &middot; analyze_video <span class="g">(url, prompt)</span></div>')
    if stage == 1:
        out.append('<div class="meta"><span class="spin">&#10033;</span> agentic mode: Gemini looks only at the passages it needs&hellip;</div>')
    if stage >= 2:
        out.append('<div class="meta">&#9492; Big Buck Bunny (10:34) &middot; agentic &middot; 37 s &middot; free Gemini API tier</div>')
    if stage >= 3:
        out.append('<div class="ans"><h4>Story</h4>A gentle giant rabbit enjoys a quiet day in the forest until three bullies torment the small animals. He builds elaborate traps and gets his revenge on all three.</div>')
    if stage >= 4:
        out.append('<div class="ans"><h4>Key moments</h4>')
        for ts, line, f in MOMENTS[:n_moments]:
            out.append(f'<div class="row"><img src="{img(f)}"><span class="ts">{ts}</span><span>{line}</span></div>')
        out.append("</div>")
    return f"""<!doctype html><html><head><meta charset="utf-8"><style>{CSS}</style></head><body><div class="win">
<div class="bar"><span class="dot" style="background:#ff5f57"></span><span class="dot" style="background:#febc2e"></span><span class="dot" style="background:#28c840"></span><span style="margin-left:10px">claude &mdash; gemini-video-mcp</span></div>
<div class="body">{''.join(out)}</div></div></body></html>"""

states = []  # (html, Sekunden)
states.append((page(0, 0), 0.8))
steps = 14
for i in range(1, steps + 1):
    states.append((page(round(len(PROMPT) * i / steps), 0), 0.09))
states.append((page(len(PROMPT), 0, cursor=False), 0.7))
states.append((page(len(PROMPT), 1), 1.6))
states.append((page(len(PROMPT), 2), 0.9))
states.append((page(len(PROMPT), 3), 1.8))
for n in range(1, 6):
    states.append((page(len(PROMPT), 4, n), 0.75))
states.append((page(len(PROMPT), 4, 5), 4.0))

fr = os.path.join(D, "frames"); os.makedirs(fr, exist_ok=True)
lst = []
for i, (h, dur) in enumerate(states):
    hp = os.path.join(fr, f"s{i:02d}.html"); pp = os.path.join(fr, f"s{i:02d}.png")
    open(hp, "w", encoding="utf-8").write(h)
    subprocess.run([CHROME, "--headless", "--disable-gpu", "--hide-scrollbars", f"--window-size={W},{H}", f"--screenshot={pp}", "file:///" + hp.replace("\\", "/")], check=True, capture_output=True)
    lst.append(f"file '{pp.replace(chr(92), '/')}'\nduration {dur}")
lst.append(f"file '{pp.replace(chr(92), '/')}'")
open(os.path.join(fr, "list.txt"), "w").write("\n".join(lst) + "\n")
out = sys.argv[1] if len(sys.argv) > 1 else os.path.join(D, "demo.gif")
pal = os.path.join(fr, "pal.png")
subprocess.run(["ffmpeg", "-loglevel", "error", "-y", "-f", "concat", "-safe", "0", "-i", os.path.join(fr, "list.txt"), "-vf", "fps=12,scale=800:-1:flags=lanczos,palettegen=stats_mode=diff", pal], check=True)
subprocess.run(["ffmpeg", "-loglevel", "error", "-y", "-f", "concat", "-safe", "0", "-i", os.path.join(fr, "list.txt"), "-i", pal, "-lavfi", "fps=12,scale=800:-1:flags=lanczos[x];[x][1:v]paletteuse=dither=bayer:bayer_scale=4", out], check=True)
print(out, os.path.getsize(out) // 1024, "KB")
