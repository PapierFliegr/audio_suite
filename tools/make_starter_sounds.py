"""Generates the placeholder sounds in starter/. Needs numpy and ffmpeg.

Everything here is synthesised, so the files have no licence conditions.
"""
import json
import pathlib
import subprocess

import numpy as np

SR = 44100
OUT = pathlib.Path(__file__).resolve().parent.parent / "starter"
rng = np.random.default_rng(7)


def t(seconds):
    return np.arange(int(seconds * SR)) / SR


def band(x, low, high):
    """Band-pass with soft edges, done on the whole signal at once (so noise loops cleanly)."""
    spectrum = np.fft.rfft(x)
    f = np.fft.rfftfreq(len(x), 1 / SR)
    gain = 1 / (1 + (low / np.maximum(f, 1e-6)) ** 4) / (1 + (f / high) ** 4)
    return np.fft.irfft(spectrum * gain, len(x))


def noise(seconds, low, high):
    x = band(rng.standard_normal(int(seconds * SR)), low, high)
    return x / np.std(x)


def swell(seconds, cycles, low):
    """Slow random level changes between low and 1, periodic over the clip."""
    x = t(seconds) / seconds
    s = sum(np.sin(2 * np.pi * (c * x + rng.random())) / (i + 1) for i, c in enumerate(cycles))
    s = (s - s.min()) / (s.max() - s.min())
    return low + (1 - low) * s


def add(buffer, x, at, gain=1.0, pan=0.0):
    """Mix x into a stereo buffer. What runs past the end wraps round to the start."""
    index = (int(at * SR) + np.arange(len(x))) % len(buffer)
    left, right = np.cos((pan + 1) * np.pi / 4), np.sin((pan + 1) * np.pi / 4)
    np.add.at(buffer, index, np.stack([x * left, x * right], axis=1) * gain)


def pluck(freq, seconds=2.5, bright=0.5):
    """Plucked string: decaying harmonics, the higher ones dying first."""
    x = t(seconds)
    out = np.zeros_like(x)
    for n in range(1, 14):
        if freq * n > 9000:
            break
        level = np.sin(np.pi * n * 0.22) / n ** (1.6 - bright)
        out += level * np.exp(-x * (1.3 + 0.75 * n)) * np.sin(2 * np.pi * freq * n * (1 + 0.00012 * n * n) * x)
    out *= np.minimum(1, x / 0.003)
    return out * np.minimum(1, (seconds - x) / 0.1)


def pad(freq, seconds):
    x = t(seconds)
    out = sum(
        np.sin(2 * np.pi * freq * d * n * x + rng.random() * 6) / n**2
        for n in (1, 2, 3)
        for d in (0.997, 1.0, 1.003)
    )
    edge = np.minimum(1, np.minimum(x / 1.8, (seconds - x) / 1.8))
    return out * np.sin(edge * np.pi / 2) ** 2


def drum(freq=62, seconds=0.9, snap=0.25):
    x = t(seconds)
    phase = 2 * np.pi * (freq * x + freq * 0.9 * 0.045 * (1 - np.exp(-x / 0.045)))
    hit = noise(seconds, 200, 2500) * np.exp(-x * 45) * snap
    return (np.sin(phase) * np.exp(-x * 5.5) + hit) * np.minimum(1, x / 0.002)


def bell(freq, seconds, partials):
    x = t(seconds)
    out = sum(a * np.exp(-x * d) * np.sin(2 * np.pi * freq * r * x) for r, a, d in partials)
    return out * np.minimum(1, x / 0.002) * np.minimum(1, (seconds - x) / 0.3)


def midi(n):
    return 440 * 2 ** ((n - 69) / 12)


def stereo(seconds):
    return np.zeros((int(seconds * SR), 2))


def save(name, audio, peak, loop=False):
    if audio.ndim == 1:
        audio = np.stack([audio, audio], axis=1)
    audio = audio / np.max(np.abs(audio)) * peak
    if not loop:
        tail = int(0.02 * SR)
        audio[-tail:] *= np.linspace(1, 0, tail)[:, None]
    pcm = (audio * 32767).astype("<i2").tobytes()
    subprocess.run(
        ["ffmpeg", "-v", "error", "-y", "-f", "s16le", "-ar", str(SR), "-ac", "2", "-i", "-",
         "-map_metadata", "-1", "-b:a", "160k", str(OUT / f"{name}.mp3")],
        input=pcm, check=True)


# --- Ambience ---------------------------------------------------------------

def rain():
    n = 40
    sides = [noise(n, 900, 7000) * 0.6 + noise(n, 150, 900) * 0.35 for _ in range(2)]
    out = np.stack(sides, axis=1) * swell(n, (2, 5, 9), 0.75)[:, None]
    for _ in range(900):
        d = t(0.03)
        drop = np.sin(2 * np.pi * rng.uniform(1500, 5000) * d) * np.exp(-d * 180)
        add(out, drop, rng.uniform(0, n), rng.uniform(0.3, 1.4), rng.uniform(-1, 1))
    return out


def campfire():
    n = 40
    base = noise(n, 60, 420) * swell(n, (3, 7, 13, 21), 0.45)
    out = np.stack([base, base], axis=1) * 0.35
    for _ in range(420):
        length = rng.uniform(0.004, 0.03)
        d = t(length)
        snap = rng.standard_normal(len(d)) * np.exp(-d * 5 / length)
        add(out, snap, rng.uniform(0, n), rng.exponential(0.55), rng.uniform(-0.6, 0.6))
    return np.tanh(out * 1.6)


def wind():
    n = 48
    out = stereo(n)
    for low, high, cycles in ((120, 380, (2, 3, 7)), (380, 800, (3, 5, 11)), (800, 1500, (4, 7, 13))):
        level = swell(n, cycles, 0.05) ** 2
        for side in range(2):
            out[:, side] += noise(n, low, high) * level * (300 / low) ** 0.6
    return out


# --- Music ------------------------------------------------------------------

def tavern():
    beat = 60 / 112
    chords = [(50, (62, 65, 69)), (48, (60, 64, 67)), (46, (58, 62, 65)), (45, (57, 61, 64))]
    tune = [
        [74, None, 77, 76, 74, None], [72, None, 76, 74, 72, None],
        [70, 72, 74, None, 77, 74], [73, None, 76, None, 69, None],
        [74, None, 77, 79, 81, None], [79, 77, 76, None, 72, None],
        [74, 72, 70, None, 74, 77], [76, 73, 69, None, None, None],
    ]
    bar = 3 * beat
    out = stereo(16 * bar)
    for i in range(16):
        bass, chord = chords[i % 4]
        add(out, pluck(midi(bass - 12), 2.6, 0.1), i * bar, 1.1, -0.1)
        for b in (1, 2):
            for k, note in enumerate(chord):
                add(out, pluck(midi(note), 1.2, 0.3), (i * 3 + b) * beat + k * 0.012, 0.38, -0.35)
            add(out, drum(110, 0.25, 0.4), (i * 3 + b) * beat, 0.12, 0.1)
        for s, note in enumerate(tune[i % 8]):
            if note:
                add(out, pluck(midi(note), 1.8, 0.6), i * bar + s * beat / 2 + rng.uniform(0, 0.008), 0.8, 0.3)
    return out


def exploration():
    chords = [(45, 52, 57, 60, 64), (41, 48, 57, 60, 65), (43, 50, 55, 59, 62), (40, 47, 55, 59, 64)] * 2
    step = 7.0
    out = stereo(step * len(chords))
    scale = [69, 72, 74, 76, 79, 81]
    for i, chord in enumerate(chords):
        for k, note in enumerate(chord):
            add(out, pad(midi(note), step + 3), i * step, 0.5 / (1 + 0.15 * k), (k - 2) * 0.25)
        for _ in range(3):
            at = i * step + rng.integers(1, 13) * 0.5
            note = midi(int(rng.choice(scale)))
            for echo in range(4):
                add(out, pluck(note, 3, 0.2), at + echo * 0.42, 0.75 * 0.5**echo, 0.5 * (-1) ** echo)
    return out


def battle():
    beat = 60 / 138
    out = stereo(32 * 2 * beat)
    pattern = [1, 0, 0, 0.6, 0, 0, 0.85, 0.5]
    for bar in range(16):
        for s, level in enumerate(pattern):
            if level:
                add(out, drum(58, 1.0, 0.3), (bar * 4 + s / 2) * beat, level * 1.5, -0.15)
        if bar % 4 == 3:
            for s in range(8):
                add(out, drum(95, 0.4, 0.5), (bar * 4 + 2 + s / 4) * beat, 0.35 + s * 0.08, 0.3)
        root = [38, 38, 34, 36][(bar // 2) % 4]
        for s in range(8):
            x = t(beat * 0.42)
            f = midi(root + (12 if s in (3, 6) else 0))
            saw = sum(np.sin(2 * np.pi * f * n * x) / n for n in range(1, 16))
            add(out, saw * np.sin(np.pi * x / x[-1]) ** 0.4 * np.exp(-x * 4), (bar * 4 + s / 2) * beat, 0.42, 0.1)
        if bar % 2 == 0:
            for note in (root + 24, root + 31, root + 36):
                add(out, pad(midi(note), beat * 8 + 1.5), bar * 4 * beat, 0.16, 0.2)
    return out


# --- Effects ----------------------------------------------------------------

def thunder():
    n = 6
    x = t(n)
    crack = noise(n, 300, 5000) * np.exp(-x * 9) * 0.9
    rumble = noise(n, 25, 160) * np.exp(-x * 0.75) * np.minimum(1, x / 0.08) * swell(n, (5, 9, 14), 0.25)
    return crack + rumble


def sword():
    partials = [(1, 0.7, 5), (1.52, 0.8, 6), (2.31, 0.7, 7), (3.17, 0.6, 9), (4.63, 0.5, 12), (6.2, 0.35, 16)]
    ring = bell(1480, 1.4, partials)
    x = t(1.4)
    scrape = noise(1.4, 2500, 9000) * np.exp(-x * 28) * 1.2
    return ring + scrape


def knock():
    out = stereo(1.7)
    for at, level in ((0.0, 1), (0.36, 0.9), (0.72, 1)):
        x = t(0.3)
        body = np.sin(2 * np.pi * 165 * x) * np.exp(-x * 30) + 0.6 * np.sin(2 * np.pi * 390 * x) * np.exp(-x * 45)
        add(out, body + noise(0.3, 200, 1800) * np.exp(-x * 90) * 0.5, at, level)
    return out


def church_bell():
    return bell(196, 6, [(0.5, 0.5, 0.5), (1, 1, 0.8), (1.19, 0.7, 1.0), (1.5, 0.45, 1.3), (2, 0.8, 1.4),
                         (2.74, 0.35, 2.4), (3.76, 0.25, 3.5), (5.4, 0.15, 5)])


def magic():
    out = stereo(3.2)
    for i, note in enumerate((76, 79, 83, 86, 88, 91, 95, 98)):
        chime = bell(midi(note), 1.9, [(1, 1, 3), (2.76, 0.35, 5), (5.4, 0.15, 8)])
        add(out, chime, i * 0.075, 0.6 + i * 0.05, -0.7 + i * 0.2)
    x = t(3.2)
    out += (noise(3.2, 5000, 12000) * np.exp(-((x - 0.6) ** 2) / 0.12) * 0.12)[:, None]
    return out


def roar():
    n = 2.6
    x = t(n)
    pitch = 62 + 38 * np.exp(-((x - 0.6) ** 2) / 0.25) + 5 * np.sin(2 * np.pi * 23 * x)
    phase = 2 * np.pi * np.cumsum(pitch) / SR
    voice = sum(np.sin(phase * k + rng.random() * 6) / k**0.7 for k in range(1, 28))
    voice = np.tanh(voice * (1 + 0.6 * noise(n, 20, 90)) * 0.7)
    growl = band(voice, 90, 1100) + 0.12 * noise(n, 400, 2500)
    return growl * np.minimum(1, x / 0.18) * np.minimum(1, (n - x) / 1.3) ** 1.5


def coins():
    out = stereo(1.6)
    for at in np.sort(rng.uniform(0, 0.85, 13)):
        f = rng.uniform(3200, 6200)
        add(out, bell(f, 0.5, [(1, 1, 16), (1.47, 0.6, 20), (2.09, 0.4, 26)]), at, rng.uniform(0.3, 1), rng.uniform(-0.6, 0.6))
    return out


def heartbeat():
    out = stereo(4.4)
    for beat_no in range(4):
        add(out, drum(48, 0.5, 0.03), beat_no * 1.05, 1)
        add(out, drum(42, 0.5, 0.02), beat_no * 1.05 + 0.3, 0.7)
    return out


LIBRARY = [
    ("tavern-tune", "Tavern tune", "music", tavern, 0.7),
    ("quiet-road", "Quiet road", "music", exploration, 0.6),
    ("battle-drums", "Battle drums", "music", battle, 0.8),
    ("campfire", "Campfire", "ambience", campfire, 0.7),
    ("wind", "Wind", "ambience", wind, 0.6),
    ("rain", "Rain", "ambience", rain, 0.55),
    ("thunder", "Thunder", "effect", thunder, 0.9),
    ("sword-clash", "Sword clash", "effect", sword, 0.85),
    ("door-knock", "Door knock", "effect", knock, 0.8),
    ("church-bell", "Church bell", "effect", church_bell, 0.7),
    ("magic", "Magic", "effect", magic, 0.6),
    ("monster-roar", "Monster roar", "effect", roar, 0.55),
    ("coins", "Coins", "effect", coins, 0.5),
    ("heartbeat", "Heartbeat", "effect", heartbeat, 0.9),
]
SCENES = [
    ("tavern", "Tavern", "tavern-tune", {"campfire": 0.6}, 0.7, 0.6),
    ("on-the-road", "On the road", "quiet-road", {"wind": 0.5}, 0.6, 0.6),
    ("boss-fight", "Boss fight", "battle-drums", {"rain": 0.6, "wind": 0.4}, 0.85, 0.5),
]

if __name__ == "__main__":
    OUT.mkdir(exist_ok=True)
    for slug, _, kind, make, peak in LIBRARY:
        save(slug, make(), peak, loop=kind != "effect")
    starter = {
        "sounds": [{"id": s, "name": n, "kind": k, "file": f"{s}.mp3"} for s, n, k, _, _ in LIBRARY],
        "scenes": [
            {"id": s, "name": n, "musicId": m, "ambience": a, "mix": {"music": mv, "ambience": av}}
            for s, n, m, a, mv, av in SCENES
        ],
    }
    (OUT / "starter.json").write_text(json.dumps(starter, indent=2) + "\n")
