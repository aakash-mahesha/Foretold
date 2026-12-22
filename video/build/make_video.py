#!/usr/bin/env python3
"""
Build the Foretold demo video from video/SCRIPT.md.

    python3 video/build/make_video.py            # rough cut: slates for live shots + guide voice + captions
    python3 video/build/make_video.py --silent   # same, without the guide voice (for recording your voice over it)
    python3 video/build/make_video.py --final    # the upload: fails if any slate or guide voice is left, or if it runs 4:55 or more

Drop-in files (optional, picked up automatically, any of .mov .mp4 .m4v for video, .m4a .wav .mp3 .aiff for voice):
    video/build/takes/sNN.mov    your screen recording (or face-cam take) for scene NN, replaces the slate. A face-cam
                                 take keeps its own sound and length; a longer screen take makes the scene longer.
                                 Scene 14 is half picture, half take: s14.mov holds the Insights page, then the four glimpses.
    video/build/voice/sNN.m4a    your voice for scene NN, replaces the guide voice (or the face-cam's own sound).
                                 Silence before and after is fine: captions follow where the speech starts and ends.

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
FINAL = '--final' in sys.argv  # refuse to finish while a slate or the guide voice is left
W, H, FPS = 1920, 1080, 30
TTS_VOICE, TTS_RATE = 'Samantha', '178'
LEAD, TAIL, GAP = 0.6, 0.7, 0.35  # seconds of air before the first line, after the last, between lines
NO_FADE_AFTER = {3, 4, 5}  # no fade between scene n and n+1: scenes 3 to 6 are one continuous take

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


def has_audio(path):
    return bool(run(['ffprobe', '-v', 'error', '-select_streams', 'a', '-show_entries', 'stream=index', '-of', 'csv=p=0', path]).strip())


def speech_bounds(path):
    """Where the talking starts and ends in a recording (skips the silence before and after a take)."""
    d = duration(path)
    r = subprocess.run(['ffmpeg', '-hide_banner', '-i', path, '-af', 'silencedetect=noise=-35dB:d=0.4', '-f', 'null', '-'],
                       capture_output=True, text=True)
    starts = [float(x) for x in re.findall(r'silence_start: ([\d.]+)', r.stderr)]
    ends = [float(x) for x in re.findall(r'silence_end: ([\d.]+)', r.stderr)]
    begin = ends[0] if starts and starts[0] < 0.05 and ends else 0.0
    # ffmpeg also reports a silence_end at the end of the file, so trailing silence shows as an end at (about) d.
    finish = starts[-1] if starts and (len(ends) < len(starts) or ends[-1] >= d - 0.15) else d
    if finish - begin < 0.5:
        begin, finish = 0.0, d
    return begin, finish, d


def timed_captions(sentences, begin, finish):
    """Spread the lines over the speech, by their share of characters."""
    total = sum(len(x) for x in sentences) or 1
    caps, t = [], begin
    for x in sentences:
        dd = (finish - begin) * len(x) / total
        caps.append((t, t + dd, x))
        t += dd
    return caps


def scene_audio(s, tmp, face_take):
    """
    The scene's sound and its captions. In order of preference: your voice file (voice/sNN), the face-cam take's own
    sound, then the guide voice. Returns (captions, [(start, file)], length, source).
    """
    own = find(VOICE, f"s{s['n']:02d}", ['.m4a', '.wav', '.mp3', '.aiff'])
    if not own and face_take and has_audio(face_take):
        own = face_take
    if own:
        begin, finish, d = speech_bounds(own)
        return timed_captions(s['sentences'], begin, finish), [(0.0, own)], d, ('take' if own == face_take else 'own')
    parts, caps, t = [], [], LEAD
    for i, x in enumerate(s['sentences']):
        p = os.path.join(tmp, f'line{i}.aiff')
        d = tts(x, p)
        parts.append((t, p))
        caps.append((t, t + d, x))
        t += d + GAP
    speech = (t - GAP + TAIL) if parts else 0
    return caps, ([] if SILENT else parts), speech, 'tts'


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
    segs = plan_segments(s)
    take = find(TAKES, f"s{s['n']:02d}", ['.mov', '.mp4', '.m4v'])
    has_face = any(k == 'face' for k, _, _ in segs)
    caps, audio, speech, src = scene_audio(s, tmp, take if has_face else None)
    dur = max(float(s['planned']), speech + (0.3 if src != 'tts' else 0))
    # Segment lengths: planned shares of the scene; a take keeps its own length (face-cam always, screen takes when
    # longer than planned, with a warning), and the scene grows to fit it.
    lens = [dur * share for (_, _, share) in segs]
    take_len = duration(take) if take else 0.0
    for i, (kind, _, _) in enumerate(segs):
        if take and kind == 'face':
            lens[i] = max(take_len, lens[i] if src == 'tts' else 0, speech if len(segs) == 1 else 0)
        elif take and kind == 'live' and take_len > lens[i] + 0.5:
            print(f"  note: scene {s['n']} take is {take_len:.1f}s, planned {lens[i]:.1f}s: the scene is longer than in SCRIPT.md", flush=True)
            lens[i] = take_len
    dur = max(sum(lens), speech)
    lens[-1] += dur - sum(lens)
    s['duration'] = dur
    s['placeholders'] = []
    seg_files = []
    for i, (kind, pic, share) in enumerate(segs):
        d, f = lens[i], os.path.join(tmp, f'seg{i}.mp4')
        if take and kind in ('face', 'live'):
            take_clip(take, d, f)
        elif kind == 'pic':
            picture_clip(os.path.join(PICS, pic), d, f)
        else:
            png = os.path.join(tmp, f'slate{i}.png')
            slate(s, kind, png)
            still_clip(png, d, f)
            s['placeholders'].append(f"slate ({kind})")
        seg_files.append(f)
    if src == 'tts':
        s['placeholders'].append('guide voice')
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
    # Fade each scene in and out, except across a continuous take (scenes 3 to 6 are one take, no dip to black).
    fades = ([] if s['n'] - 1 in NO_FADE_AFTER else ['fade=t=in:st=0:d=0.25']) \
        + ([] if s['n'] in NO_FADE_AFTER else [f'fade=t=out:st={max(0, dur - 0.25):.3f}:d=0.25'])
    filt.append(f"{last}{','.join(fades) or 'null'}[vout]")
    n_img = len(chunks) + 1
    inputs += ['-f', 'lavfi', '-t', f'{dur:.3f}', '-i', 'anullsrc=r=48000:cl=stereo']
    mix = [f'[{n_img}:a]']
    for j, (start, p) in enumerate(audio):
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
    if FINAL:
        missing = []
        for s in scenes:
            kinds = {k for k, _, _ in plan_segments(s)}
            stem = f"s{s['n']:02d}"
            take = find(TAKES, stem, ['.mov', '.mp4', '.m4v'])
            if kinds & {'face', 'live'} and not take:
                missing.append(f'takes/{stem}.mov')
            if not find(VOICE, stem, ['.m4a', '.wav', '.mp3', '.aiff']) and not ('face' in kinds and take and has_audio(take)):
                missing.append(f'voice/{stem}.m4a')
        if missing:
            sys.exit('--final: still missing (the cut would contain slates or the guide voice):\n  ' + '\n  '.join(missing))
    clips = []
    for s in scenes:
        tmp = os.path.join(WORK, f"s{s['n']:02d}")
        shutil.rmtree(tmp, ignore_errors=True)
        os.makedirs(tmp)
        clips.append(build_scene(s, tmp))
        left = f"  placeholders: {', '.join(s['placeholders'])}" if s['placeholders'] else ''
        print(f"scene {s['n']:2d} {s['title'][:40]:40s} {s['duration']:6.2f}s  sound={s['source']}{left}", flush=True)
    total = sum(s['duration'] for s in scenes)
    if FINAL and total >= 295:
        over = [f"scene {s['n']} {s['duration']:.1f}s (planned {s['planned']}s)" for s in scenes if s['duration'] > s['planned'] + 0.5]
        sys.exit(f"--final: the video is {int(total // 60)}:{int(total % 60):02d}; it must stay under 4:55 (the limit is 5:00).\n"
                 + ('Scenes longer than planned:\n  ' + '\n  '.join(over) if over else 'No scene ran over its plan: shorten the script.'))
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
