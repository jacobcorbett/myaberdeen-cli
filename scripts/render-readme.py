"""Render the fictional terminal walkthrough from readme-fixture.mjs output."""
from functools import cache
import json
import os
from pathlib import Path
import re
import subprocess

from PIL import Image, ImageDraw, ImageFont

MEDIA = Path(__file__).resolve().parents[1] / 'docs/media'
DATA = json.loads((MEDIA / 'demo.json').read_text(encoding='utf-8'))
W, H = 1280, 560
NAVY, INK, RULE = '#0a1930', '#061225', '#24435a'
WHITE, MINT, SOFT = '#f2f8ff', '#7af5cc', '#afc7de'
FPS, SECONDS = 10, 5


@cache
def font(size, mono):
    windows = Path(os.environ.get('WINDIR', 'C:/Windows')) / 'Fonts'
    linux = Path('/usr/share/fonts/truetype/dejavu')
    key = 'MYAB_MEDIA_MONO' if mono else 'MYAB_MEDIA_FONT'
    choices = ([windows / 'consola.ttf', '/System/Library/Fonts/Menlo.ttc', linux / 'DejaVuSansMono.ttf']
               if mono else [windows / 'segoeuib.ttf', '/System/Library/Fonts/Supplemental/Arial Bold.ttf',
                             linux / 'DejaVuSans-Bold.ttf'])
    for name in [os.environ.get(key), *choices]:
        if name and Path(name).is_file():
            return ImageFont.truetype(str(name), size)
    raise RuntimeError(f'Set {key} to a local font file.')


def text(draw, x, y, value, size=38, colour=WHITE, mono=True, limit=W-44, highlight=False):
    """Use common baselines. Refuse to clip when fonts or real CLI output change."""
    while draw.textlength(value, font=font(size, mono)) > limit - x:
        size -= 1
        if size < 24:
            raise ValueError(f'Text does not fit: {value}')
    face = font(size, mono)
    if highlight:
        start = value.index('byte')
        left = x + draw.textlength(value[:start], font=face)
        right = x + draw.textlength(value[:start+4], font=face)
        draw.rounded_rectangle((left-3, y-size+4, right+3, y+9), 6, fill=MINT)
        draw.text((x, y), value[:start], font=face, anchor='ls', fill=colour)
        draw.text((left, y), 'byte', font=face, anchor='ls', fill=INK)
        draw.text((right, y), value[start+4:], font=face, anchor='ls', fill=colour)
    else:
        draw.text((x, y), value, font=face, anchor='ls', fill=colour)


def frame(index, title, note):
    image = Image.new('RGB', (W, H), NAVY)
    draw = ImageDraw.Draw(image)
    text(draw, 46, 59, f'0{index+1}', 31, MINT)
    for i in range(3):
        x = 104 + i*52
        draw.rounded_rectangle((x, 45, x+40, 51), 3, fill=MINT if i <= index else RULE)
    text(draw, 283, 58, DATA['course'], 28, SOFT, False)
    text(draw, 46, 132, title, 58, WHITE, False)
    label = f'Fictional course  /  {note}'
    x = W - 46 - draw.textlength(label, font=font(26, False))
    text(draw, x, 58, label, 26, SOFT, False)
    draw.rounded_rectangle((32, 166, W-32, H-30), 22, fill=INK, outline=RULE, width=2)
    return image, draw


def waveform(draw, tick):
    bars = [5, 8, 17, 9, 22, 31, 13, 7, 15, 8, 4, 11, 23, 32, 47, 23, 36, 16, 9,
            4, 8, 14, 26, 14, 8, 18, 30, 24, 13, 6, 10, 5, 3]
    cursor = min(tick*2, 14)
    for i, radius in enumerate(bars):
        x = 878 + i*10
        colour = MINT if i <= cursor else '#39637d'
        draw.rounded_rectangle((x, 247-radius, x+5, 247+radius), 3, fill=colour)


def search(tick):
    image, draw = frame(0, 'Find “byte” in a lecture', 'CLI excerpt')
    command, options = DATA['search']['command'].split(' --search ')
    text(draw, 74, 234, '$ ' + command, 39, MINT, limit=855)
    text(draw, 74, 285, '  --search ' + options, 39, MINT)
    waveform(draw, tick)
    draw.line((74, 320, 1206, 320), fill=RULE, width=2)
    lines = DATA['search']['output'].splitlines()
    title = next(line for line in lines if line.startswith('CS1000_27'))
    stamp, caption = next(line.strip() for line in lines if '[' in line).split('  ', 1)
    text(draw, 74, 379, title, 38, WHITE, limit=1206)
    text(draw, 74, 435, stamp, 36, MINT)
    text(draw, 74, 492, caption, 38, WHITE, limit=1206, highlight=True)
    return image


def refresh(tick):
    image, draw = frame(1, 'Get new course files', 'Simulated refresh')
    command = '$ ' + DATA['refresh']['command']
    chars = 7 + tick*5
    text(draw, 74, 245, command[:chars] + ('_' if chars < len(command) else ''), 42, MINT)
    draw.line((74, 282, 1206, 282), fill=RULE, width=2)
    draw.line((641, 315, 641, 492), fill=RULE, width=2)
    text(draw, 74, 348, 'CLI excerpt', 28, SOFT, False)
    text(draw, 694, 348, 'New files on disk', 28, SOFT, False)
    output = DATA['refresh']['output'].splitlines()
    fields = [line.strip() for line in output if line.strip().startswith(('"downloaded"', '"status"'))]
    for i, line in enumerate(fields):
        if tick >= 7 + i*2:
            text(draw, 74, 411 + i*62, line, 40, limit=614)
    for i, name in enumerate(course_files()):
        if tick >= 9 + i*2:
            y = 411 + i*62
            draw.line([(697, y-15), (708, y-4), (732, y-31)], fill=MINT, width=5)
            text(draw, 756, y, name, 40, limit=1206)
    return image


def course_files():
    return [p for p in DATA['archive']['paths'] if '/' not in p and '.' in p]


def archive(tick):
    image, draw = frame(2, 'Read your archive offline', 'Selected files')
    archive = DATA['archive']
    text(draw, 74, 241, archive['directory'], 44, MINT)
    draw.line((74, 275, 1206, 275), fill=RULE, width=2)
    paths = archive['paths']
    note = next(p for p in paths if p.endswith('/README.md'))
    rows = [*course_files(), next(p for p in paths if p.endswith('/course.json')),
            re.sub(r'/[0-9a-f-]{36}/', '/…/', note)]
    for i, name in enumerate(rows):
        if tick >= i*2:
            y = 330 + i*54
            draw.line([(89, y-66 if i else y-31), (89, y-12), (116, y-12)], fill=RULE, width=3)
            text(draw, 136, y, name, 36, MINT if i == 3 else WHITE, limit=632)
    draw.line((650, 306, 650, 493), fill=RULE, width=2)
    if tick >= 8:
        stamp, caption = archive['caption'].split('](', 1)
        caption = caption.split(') ', 1)[1]
        text(draw, 697, 329, 'Transcript in README.md', 28, SOFT, False)
        text(draw, 697, 382, stamp[1:], 36, MINT)
        for i, part in enumerate(caption.split(', ')):
            text(draw, 697, 435+i*48, part + (',' if not i else ''), 37, WHITE, False,
                 limit=1206, highlight=i == 0)
    return image


def animation():
    frames, durations = [], []
    command = [os.environ.get('MYAB_FFMPEG', 'ffmpeg'), '-y', '-loglevel', 'error',
               '-f', 'rawvideo', '-pix_fmt', 'rgb24', '-s', f'{W}x{H}', '-r', str(FPS), '-i', '-',
               '-c:v', 'libx264', '-crf', '16', '-pix_fmt', 'yuv420p', '-movflags', '+faststart',
               str(MEDIA / 'terminal-demo.mp4')]
    with subprocess.Popen(command, stdin=subprocess.PIPE) as ffmpeg:
        for scene, last in [(search, 7), (refresh, 11), (archive, 8)]:
            for tick in range(last+1):
                image = scene(tick)
                repeat = FPS * SECONDS - last if tick == last else 1
                frames.append(image.quantize(palette=frames[0], dither=Image.Dither.NONE)
                              if frames else image.quantize(colors=128))
                durations.append(repeat * 1000 // FPS)
                pixels = image.tobytes()
                for _ in range(repeat):
                    ffmpeg.stdin.write(pixels)
    if ffmpeg.returncode:
        raise subprocess.CalledProcessError(ffmpeg.returncode, command)
    frames[0].save(MEDIA / 'terminal-demo.gif', save_all=True, append_images=frames[1:],
                   duration=durations, loop=0, optimize=True)
    search(7).save(MEDIA / 'terminal-demo.png', optimize=True)


if __name__ == '__main__':
    animation()
    print('Rendered the terminal poster, 15-second GIF and MP4.')
