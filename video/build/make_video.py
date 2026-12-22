#!/usr/bin/env python3
"""
Build the Foretold demo video from video/SCRIPT.md.

    python3 video/build/make_video.py            # rough cut: slates for live shots + guide voice + captions
    python3 video/build/make_video.py --silent   # same, without the guide voice (for recording your voice over it)

Drop-in files (optional, picked up automatically, any of .mov .mp4 .m4v for video, .m4a .wav .mp3 .aiff for voice):
    video/build/takes/sNN.mov    your screen recording (or face-cam take) for scene NN, replaces the slate
    video/build/voice/sNN.m4a    your voice for scene NN, replaces the guide voice; captions are re-timed to it

Outputs in video/build/out/:
    foretold-video.mp4     the cut (1920x1080, 30 fps, captions burned in)
    captions.srt           the same captions as a file (upload to YouTube)
    dialogue.md            every line with its scene and time, for recording the voice-over
    guide-voice.m4a        the guide voice alone

Needs: ffmpeg/ffprobe, rsvg-convert, macOS `say`. Pictures come from docs/devpost/video-16x9/.
"""
import json, math, os, re, shutil, subprocess, sys, html

HERE = os.path.dirname(os.path.abspath(__file__))
ROOT = os.path.abspath(os.path.join(HERE, '..', '..'))
SCRIPT = os.path.join(ROOT, 'video', 'SCRIPT.md')
PICS = os.path.join(ROOT, 'docs', 'devpost', 'video-16x9')
WORK = os.path.join(HERE, 'work')
OUT = os.path.join(HERE, 'out')
TAKES = os.path.join(HERE, 'takes')
VOICE = os.path.join(HERE, 'voice')
SILENT = '--silent' in sys.argv
W, H, FPS = 1920, 1080, 30
TTS_VOICE, TTS_RATE = 'Samantha', '178'
LEAD, TAIL, GAP = 0.6, 0.7, 0.35  # seconds of air before the first line, after the last, between lines

# Constellation palette
NIGHT, LIME, SAGE, MIST = '#0D2119', '#D6FF3D', '#7FA58C', '#E8EFE5'
FONT = "Avenir Next, Helvetica Neue, Helvetica, sans-serif"


def run(cmd, **kw):
    r = subprocess.run(cmd, capture_output=True, text=True, **kw)
    if r.returncode:
        sys.exit(f"command failed: {' '.join(cmd[:6])} ...\n{r.stderr[-2000:]}")
    return r.stdout


def duration(path):
    return float(run(['ffprobe', '-v', 'error', '-show_entries', 'format=duration', '-of', 'csv=p=0', path]).strip())


def find(folder, stem, exts):
    for e in exts:
        p = os.path.join(folder, stem + e)
        if os.path.exists(p):
            return p
    return None


# ---------- read the script ----------

def parse_script():
    text = open(SCRIPT, encoding='utf-8').read()
    body = text.split('\n## ', 1)[0] if text.startswith('## ') else text
    # scenes live under "## Scenes" until the next "## " heading
    m = re.search(r'^## Scenes\s*$(.*?)(?=^## )', text, flags=re.M | re.S)
    body = m.group(1) if m else text
    scenes = []
    for block in re.split(r'^### ', body, flags=re.M)[1:]:
        head, _, rest = block.partition('\n')
        hm = re.match(r'(\d+)\.\s*(.*?)\s*\((\d+):(\d\d) to (\d+):(\d\d)\)', head)
        if not hm:
            continue
        n, title = int(hm.group(1)), hm.group(2)
        start = int(hm.group(3)) * 60 + int(hm.group(4))
        end = int(hm.group(5)) * 60 + int(hm.group(6))
        om = re.search(r'\*\*On screen:\*\*\s*(.*)', rest)
        onscreen = om.group(1).strip() if om else ''
        lines = [re.sub(r'^>\s?', '', l).strip() for l in rest.splitlines() if l.startswith('>')]
        lines = [l for l in lines if l]
        sentences = []
        for l in lines:
            sentences += [s.strip() for s in re.split(r'(?<=[.!?])\s+(?=[A-Z“"])', l) if s.strip()]
        scenes.append({'n': n, 'title': title, 'planned': end - start, 'onscreen': onscreen, 'sentences': sentences})
    return scenes


def plan_segments(s):
    """What the scene shows: face-cam / picture / live recording, in order, as shares of the scene."""
    on = s['onscreen']
    face = 'face-cam' in on.lower()
    pics = []
    for sentence in re.split(r'(?<=\.)\s+', on):
        if re.search(r'fallback|if mcp|if .* not working', sentence, re.I):
            continue
        pics += re.findall(r'video-16x9/([\w-]+\.png)', sentence)
    pics = [p for p in dict.fromkeys(pics) if os.path.exists(os.path.join(PICS, p))]
    stripped = re.sub(r'`?video-16x9/[\w-]+\.png`?', '', on)
    live = bool(re.search(r'Jira|Confluence|panel|Click|click|Rovo|IDE|Insights|ticket|Change request|FERN-|OPS-', stripped))
    if face:
        segs = [('face', None, 1.0)]
        if pics:
            segs = [('face', None, 0.7), ('pic', pics[-1], 0.3)]
        return segs
    if pics and live:
        return [('pic', pics[0], 0.45), ('live', None, 0.55)]
    if pics:
        share = 1.0 / len(pics)
        return [('pic', p, share) for p in pics]
    return [('live', None, 1.0)]


# ---------- pictures: slates and captions ----------

def wrap(text, width_px, size):
    per_line = max(8, int(width_px / (size * 0.53)))
    words, lines, cur = text.split(), [], ''
    for w in words:
        if len(cur) + len(w) + 1 > per_line and cur:
            lines.append(cur)
            cur = w
        else:
            cur = f'{cur} {w}'.strip()
    if cur:
        lines.append(cur)
    return lines


def svg_to_png(svg, path):
    sp = path[:-4] + '.svg'
    open(sp, 'w', encoding='utf-8').write(svg)
    run(['rsvg-convert', '-w', str(W), '-h', str(H), sp, '-o', path])


def clean(md):
    return re.sub(r'\*\*|`', '', md)


def slate(s, kind, path):
    label = 'FACE-CAM' if kind == 'face' else 'LIVE RECORDING'
    instr = re.sub(r'\s*video-16x9/[\w-]+\.png,?\s*(then\s+)?', ' ', clean(s['onscreen'])).strip()
    instr = instr[:1].upper() + instr[1:]
    if kind == 'face':
        instr = 'Look at the lens. Eye level, 1080p landscape, facing a window, plain background. Two seconds of silence before and after.'
    lines = wrap(instr, 1500, 38)[:7]
    tspans = ''.join(f'<tspan x="210" dy="{0 if i == 0 else 56}">{html.escape(l)}</tspan>' for i, l in enumerate(lines))
    take = f"video/build/takes/s{s['n']:02d}.mov"
    svg = f'''<svg xmlns="http://www.w3.org/2000/svg" width="{W}" height="{H}" viewBox="0 0 {W} {H}">
  <rect width="{W}" height="{H}" fill="{NIGHT}"/>
  <circle cx="160" cy="166" r="16" fill="{LIME}"/>
  <text x="210" y="180" font-family="{FONT}" font-weight="600" font-size="34" letter-spacing="4" fill="{LIME}">SCENE {s['n']:02d} · {label}</text>
  <text x="210" y="300" font-family="{FONT}" font-weight="700" font-size="88" fill="#FFFFFF">{html.escape(s['title'])}</text>
  <rect x="190" y="360" width="1540" height="{60 + 56 * len(lines) + 40}" rx="28" fill="#16342A"/>
  <text x="210" y="420" font-family="{FONT}" font-weight="600" font-size="30" fill="{SAGE}">RECORD THIS</text>
  <text x="210" y="480" font-family="{FONT}" font-size="38" fill="{MIST}">{tspans}</text>
  <text x="210" y="{360 + 60 + 56 * len(lines) + 40 + 70}" font-family="{FONT}" font-size="28" fill="{SAGE}">Placeholder. Save your take as {html.escape(take)} and run make_video.py again.</text>
</svg>'''
    svg_to_png(svg, path)


def caption_png(text, path):
    lines = wrap(text, 1500, 46)[:3]
    h = 34 + 58 * len(lines) + 20
    y0 = H - 70 - h
    tspans = ''.join(f'<tspan x="{W // 2}" dy="{0 if i == 0 else 58}">{html.escape(l)}</tspan>' for i, l in enumerate(lines))
    svg = f'''<svg xmlns="http://www.w3.org/2000/svg" width="{W}" height="{H}" viewBox="0 0 {W} {H}">
  <rect x="{(W - 1640) // 2}" y="{y0}" width="1640" height="{h}" rx="22" fill="#0D2119" fill-opacity="0.82"/>
  <text x="{W // 2}" y="{y0 + 64}" text-anchor="middle" font-family="{FONT}" font-weight="500" font-size="46" fill="#FFFFFF">{tspans}</text>
</svg>'''
    svg_to_png(svg, path)


# ---------- sound ----------

def tts(text, path):
    run(['say', '-v', TTS_VOICE, '-r', TTS_RATE, '-o', path, text])
    return duration(path)


def scene_audio(s, tmp):
    """Returns (list of (start, end, text) captions, audio file or None, speech length)."""
    own = find(VOICE, f"s{s['n']:02d}", ['.m4a', '.wav', '.mp3', '.aiff'])
    if own:
        d = duration(own)
        total = sum(len(x) for x in s['sentences']) or 1
        caps, t = [], LEAD
        span = max(0.5, d - LEAD - 0.3)
        for x in s['sentences']:
            dd = span * len(x) / total
            caps.append((t, t + dd, x))
            t += dd
        return caps, own, d, 'own'
    parts, caps, t = [], [], LEAD
    for i, x in enumerate(s['sentences']):
        p = os.path.join(tmp, f'line{i}.aiff')
        d = tts(x, p)
        parts.append((t, p))
        caps.append((t, t + d, x))
        t += d + GAP
    speech = (t - GAP + TAIL) if parts else 0
    return caps, parts, speech, 'tts'


def split_caption(start, end, text):
    """Long sentences become two captions, timed by their share of characters."""
    if len(text) <= 95:
        return [(start, end, text)]
    words = text.split()
    half, acc, cut = len(text) / 2, 0, len(words) // 2
    for i, w in enumerate(words):
        acc += len(w) + 1
        if acc >= half:
            cut = i + 1
            break
    a, b = ' '.join(words[:cut]), ' '.join(words[cut:])
    mid = start + (end - start) * len(a) / len(text)
    return [(start, mid, a), (mid, end, b)]


# ---------- video ----------

ENC = ['-c:v', 'libx264', '-preset', 'medium', '-crf', '20', '-pix_fmt', 'yuv420p', '-r', str(FPS)]


def picture_clip(png, dur, out):
    frames = max(1, int(round(dur * FPS)))
    vf = (f"scale=3840:2160:force_original_aspect_ratio=decrease,pad=3840:2160:(ow-iw)/2:(oh-ih)/2:color={NIGHT},"
          f"zoompan=z='1+0.07*on/{frames}':x='iw/2-(iw/zoom/2)':y='ih/2-(ih/zoom/2)':d={frames}:s={W}x{H}:fps={FPS}")
    run(['ffmpeg', '-y', '-loop', '1', '-i', png, '-vf', vf, '-frames:v', str(frames), *ENC, '-an', out])


def still_clip(png, dur, out):
    run(['ffmpeg', '-y', '-loop', '1', '-i', png, '-t', f'{dur:.3f}', '-vf', f'scale={W}:{H}', *ENC, '-an', out])


def take_clip(src, dur, out):
    vf = (f"scale={W}:{H}:force_original_aspect_ratio=decrease,pad={W}:{H}:(ow-iw)/2:(oh-ih)/2:color={NIGHT},fps={FPS},"
          f"tpad=stop_mode=clone:stop_duration={dur:.3f}")
    run(['ffmpeg', '-y', '-i', src, '-vf', vf, '-t', f'{dur:.3f}', *ENC, '-an', out])


def build_scene(s, tmp):
    caps, audio, speech, src = scene_audio(s, tmp)
    dur = max(float(s['planned']), speech + (0.4 if src == 'own' else 0))
    s['duration'] = dur
    # base picture, segment by segment
    seg_files, t = [], 0.0
    segs = plan_segments(s)
    for i, (kind, pic, share) in enumerate(segs):
        d = dur * share if i < len(segs) - 1 else dur - t
        f = os.path.join(tmp, f'seg{i}.mp4')
        take = find(TAKES, f"s{s['n']:02d}", ['.mov', '.mp4', '.m4v']) if kind in ('face', 'live') else None
        if take:
            take_clip(take, d, f)
        elif kind == 'pic':
            picture_clip(os.path.join(PICS, pic), d, f)
        else:
            png = os.path.join(tmp, f'slate{i}.png')
            slate(s, kind, png)
            still_clip(png, d, f)
        seg_files.append(f)
        t += d
    lst = os.path.join(tmp, 'segs.txt')
    open(lst, 'w').write(''.join(f"file '{f}'\n" for f in seg_files))
    base = os.path.join(tmp, 'base.mp4')
    run(['ffmpeg', '-y', '-f', 'concat', '-safe', '0', '-i', lst, '-c', 'copy', base])

    # captions over the base, sound under it
    chunks = [c for (a, b, x) in caps for c in split_caption(a, b, x)]
    inputs, filt, last = ['-i', base], [], '[0:v]'
    for i, (a, b, x) in enumerate(chunks):
        png = os.path.join(tmp, f'cap{i}.png')
        caption_png(x, png)
        inputs += ['-i', png]
        nxt = f'[v{i}]'
        filt.append(f"{last}[{i + 1}:v]overlay=0:0:enable='between(t,{a:.3f},{b:.3f})'{nxt}")
        last = nxt
    filt.append(f"{last}fade=t=in:st=0:d=0.25,fade=t=out:st={max(0, dur - 0.25):.3f}:d=0.25[vout]")
    n_img = len(chunks) + 1
    audio_inputs = []
    if src == 'own':
        audio_inputs = [(LEAD * 0, audio)]
    elif not SILENT:
        audio_inputs = audio
    inputs += ['-f', 'lavfi', '-t', f'{dur:.3f}', '-i', 'anullsrc=r=48000:cl=stereo']
    mix = [f'[{n_img}:a]']
    for j, (start, p) in enumerate(audio_inputs):
        inputs += ['-i', p]
        k = n_img + 1 + j
        ms = int(start * 1000)
        filt.append(f'[{k}:a]aresample=48000,aformat=channel_layouts=stereo,adelay={ms}|{ms}[a{j}]')
        mix.append(f'[a{j}]')
    filt.append(f"{''.join(mix)}amix=inputs={len(mix)}:normalize=0:duration=first,atrim=0:{dur:.3f}[aout]")
    out = os.path.join(WORK, f"s{s['n']:02d}.mp4")
    run(['ffmpeg', '-y', *inputs, '-filter_complex', ';'.join(filt), '-map', '[vout]', '-map', '[aout]',
         *ENC, '-c:a', 'aac', '-b:a', '192k', '-t', f'{dur:.3f}', out])
    s['captions'] = chunks
    s['source'] = src
    return out


def srt_time(t):
    ms = int(round(t * 1000))
    return f'{ms // 3600000:02d}:{ms // 60000 % 60:02d}:{ms // 1000 % 60:02d},{ms % 1000:03d}'


def main():
    for d in (WORK, OUT, TAKES, VOICE):
        os.makedirs(d, exist_ok=True)
    scenes = parse_script()
    if not scenes:
        sys.exit('no scenes found in video/SCRIPT.md')
    clips = []
    for s in scenes:
        tmp = os.path.join(WORK, f"s{s['n']:02d}")
        shutil.rmtree(tmp, ignore_errors=True)
        os.makedirs(tmp)
        clips.append(build_scene(s, tmp))
        print(f"scene {s['n']:2d} {s['title'][:40]:40s} {s['duration']:6.2f}s  voice={s['source']}", flush=True)
    lst = os.path.join(WORK, 'scenes.txt')
    open(lst, 'w').write(''.join(f"file '{c}'\n" for c in clips))
    final = os.path.join(OUT, 'foretold-video.mp4')
    run(['ffmpeg', '-y', '-f', 'concat', '-safe', '0', '-i', lst, '-c', 'copy', '-movflags', '+faststart', final])
    run(['ffmpeg', '-y', '-i', final, '-vn', '-c:a', 'aac', '-b:a', '192k', os.path.join(OUT, 'guide-voice.m4a')])

    # captions file and dialogue sheet
    srt, sheet, t0, k = [], ['# Foretold video: dialogue and timing', '',
                              'Record each scene as one take into video/build/voice/sNN.m4a (two seconds of silence before and after is fine: the build re-times captions to your take).', ''], 0.0, 1
    for s in scenes:
        mm, ss = divmod(int(t0), 60)
        sheet += [f"## Scene {s['n']:02d}: {s['title']}  ({mm}:{ss:02d}, {s['duration']:.1f}s)", '',
                  f"*On screen:* {clean(s['onscreen'])}", '']
        sheet += [f'> {x}' for x in s['sentences']] + ['']
        for a, b, x in s['captions']:
            srt += [str(k), f'{srt_time(t0 + a)} --> {srt_time(t0 + b)}', x, '']
            k += 1
        t0 += s['duration']
    mm, ss = divmod(int(round(t0)), 60)
    sheet.insert(2, f'Total length: {mm}:{ss:02d}.')
    open(os.path.join(OUT, 'captions.srt'), 'w', encoding='utf-8').write('\n'.join(srt))
    open(os.path.join(OUT, 'dialogue.md'), 'w', encoding='utf-8').write('\n'.join(sheet) + '\n')
    print(f'done: {final}  ({mm}:{ss:02d})')


if __name__ == '__main__':
    main()
