"""Generates the built-in sounds in starter/. Needs numpy and ffmpeg.

Run it without arguments to make all of them, or name the ones to make again:

    python3 tools/make_starter_sounds.py thunder rain

Everything here is synthesised, so the files have no licence conditions.
"""
import json
import pathlib
import re
import subprocess
import sys
import zlib
from concurrent.futures import ProcessPoolExecutor

import numpy as np

SR = 44100
OUT = pathlib.Path(__file__).resolve().parent.parent / "starter"
FOLDERS = {"music": "music", "ambience": "ambience", "effect": "effects"}
# Loudness each kind is brought to, in LUFS. The app levels your own files to the same values.
TARGET = {"music": -20, "ambience": -26, "effect": -17}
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


def reverb(x, seconds=1.8, wet=0.3, dark=3500, loop=False):
    """A room made from decaying noise. For loops the tail wraps round to the start."""
    if x.ndim == 1:
        x = np.stack([x, x], axis=1)
    n = len(x) if loop else len(x) + int(seconds * SR)
    d = t(seconds)
    size = n if loop else 2 ** int(np.ceil(np.log2(n + len(d))))
    out = np.zeros((n, 2))
    for side in range(2):
        room = noise(seconds, 120, dark) * np.exp(-d * 6.5 / seconds) * np.minimum(1, d / 0.012)
        room = np.pad(room / np.sqrt(np.sum(room**2)), (0, max(0, size - len(room))))[:size]
        out[:, side] = np.fft.irfft(np.fft.rfft(x[:, side], size) * np.fft.rfft(room), size)[:n]
    dry = x if loop else np.pad(x, ((0, n - len(x)), (0, 0)))
    return dry * (1 - wet) + out * wet


def loudness(args, pcm=None):
    log = subprocess.run(["ffmpeg", "-hide_banner", "-nostats", *args, "-af", "ebur128", "-f", "null", "-"],
                         input=pcm, capture_output=True, check=True).stderr.decode()
    momentary = [float(m) for m in re.findall(r"M:\s*(-?[\d.]+)", log)]
    return float(re.findall(r"I:\s*(-?[\d.]+) LUFS", log)[-1]), max(momentary, default=-70)


def save(file, audio, kind):
    if audio.ndim == 1:
        audio = np.stack([audio, audio], axis=1)
    if kind == "effect":
        audio = audio.copy()
        level = np.abs(audio).max(axis=1)
        audio = audio[: np.nonzero(level > level.max() * 0.002)[0][-1] + 1]
        tail = min(len(audio), int(0.05 * SR))
        audio[-tail:] *= np.linspace(1, 0, tail)[:, None]
    audio = audio / np.max(np.abs(audio)) * 0.89
    raw = ["-f", "s16le", "-ar", str(SR), "-ac", "2", "-i", "-"]
    # Short sounds are measured with silence after them, because the meter needs 0.4 seconds.
    padded = np.pad(audio, ((0, SR // 2), (0, 0)))
    overall, loudest = loudness(raw, (padded * 32767).astype("<i2").tobytes())
    gain = 10 ** ((TARGET[kind] - (loudest if kind == "effect" else overall)) / 20)
    audio = audio * gain
    # What would clip is rounded off instead of cut.
    audio = np.where(np.abs(audio) > 0.7, np.sign(audio) * (0.7 + 0.22 * np.tanh((np.abs(audio) - 0.7) / 0.22)), audio)
    file.parent.mkdir(parents=True, exist_ok=True)
    subprocess.run(
        ["ffmpeg", "-v", "error", "-y", *raw, "-map_metadata", "-1", "-b:a", "160k", str(file)],
        input=(audio * 32767).astype("<i2").tobytes(), check=True)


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
    return reverb(out, 1.4, 0.22, loop=True)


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
    return reverb(out, 3, 0.35, loop=True)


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
    return reverb(out, 1.6, 0.22, loop=True)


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


# --- More ambience ----------------------------------------------------------

def chirp(start, end, seconds, wobble=0.0, rate=30):
    """A short whistled note that slides from one pitch to another."""
    x = t(seconds)
    f = start * (end / start) ** (x / seconds) * (1 + wobble * np.sin(2 * np.pi * rate * x))
    return np.sin(2 * np.pi * np.cumsum(f) / SR) * np.sin(np.pi * x / seconds) ** 1.5


def cave():
    n = 45
    out = stereo(n)
    for side in range(2):
        out[:, side] = noise(n, 40, 180) * swell(n, (2, 3, 5), 0.5) * 0.05
    for _ in range(34):
        f = rng.uniform(700, 1900)
        drop = chirp(f, f * rng.uniform(1.3, 1.9), rng.uniform(0.04, 0.09))
        add(out, drop, rng.uniform(0, n), rng.uniform(0.2, 1), rng.uniform(-0.9, 0.9))
    return reverb(out, 4, 0.6, 2600, loop=True)


def forest():
    n = 50
    leaves = np.stack([noise(n, 500, 4500) * swell(n, (2, 5, 8), 0.2) for _ in range(2)], axis=1) * 0.12
    birds = stereo(n)
    for _ in range(7):  # Each bird has its own place, pitch and song.
        pan, base, level = rng.uniform(-1, 1), rng.uniform(2300, 4800), rng.uniform(0.25, 0.9)
        song = [(rng.uniform(0.8, 1.3), rng.uniform(0.75, 1.35), rng.uniform(0.05, 0.16)) for _ in range(rng.integers(2, 6))]
        for at in np.sort(rng.uniform(0, n, rng.integers(4, 8))):
            for start, bend, length in song * int(rng.integers(1, 3)):
                add(birds, chirp(base * start, base * start * bend, length, 0.02), at, level, pan)
                at += length + rng.uniform(0.03, 0.09)
    return leaves + reverb(birds, 2, 0.45, 5000, loop=True)


def night():
    n = 40
    out = np.stack([noise(n, 150, 900) * 0.05 for _ in range(2)], axis=1)
    for _ in range(6):  # Crickets: fast pulses at a fixed pitch.
        pitch, pan, level = rng.uniform(3600, 5200), rng.uniform(-1, 1), rng.uniform(0.08, 0.3)
        period = n / round(n / rng.uniform(0.7, 1.4))
        x = t(0.36)
        pulse = np.sin(2 * np.pi * pitch * x) * np.maximum(0, np.sin(2 * np.pi * 26 * x)) ** 2 * np.sin(np.pi * x / 0.36)
        for i in range(round(n / period)):
            add(out, pulse, i * period + rng.uniform(0, 0.04), level * rng.uniform(0.7, 1), pan)
    for at in (9, 28):
        for k, length in enumerate((0.28, 0.7)):
            hoot = chirp(390, 350, length) + 0.2 * chirp(780, 700, length)
            add(out, hoot, at + k * 0.5, 0.35, -0.6)
    return reverb(out, 1.5, 0.25, loop=True)


def river():
    n = 40
    out = np.stack([noise(n, 250, 2600) * 0.5 + noise(n, 80, 300) * 0.4 for _ in range(2)], axis=1)
    for _ in range(1500):
        f = rng.uniform(350, 1500)
        add(out, chirp(f, f * rng.uniform(1.1, 1.7), rng.uniform(0.02, 0.07)), rng.uniform(0, n), rng.uniform(0.1, 0.9), rng.uniform(-1, 1))
    return out


def ocean():
    n = 54
    out = stereo(n)
    x = t(n)
    for wave in range(6):
        distance = (x - wave * 9 - 3 + n / 2) % n - n / 2
        swellup = np.where(distance < 0, np.exp(distance / 1.6), np.exp(-distance / 2.6))
        for side in range(2):
            out[:, side] += (noise(n, 90, 900) + noise(n, 900, 6000) * 0.5 * swellup) * swellup
    for side in range(2):
        out[:, side] += noise(n, 60, 500) * 0.25
    return out


def crowd():
    """Many unintelligible voices: buzzing sources through moving vowel shapes."""
    n = 40
    out = stereo(n)
    vowels = [(700, 1150), (450, 1900), (350, 900), (550, 1000), (300, 2200)]
    for voice in range(22):
        base = rng.uniform(95, 135) if voice % 5 < 3 else rng.uniform(170, 230)
        pan, level, at = rng.uniform(-1, 1), rng.uniform(0.25, 1), rng.uniform(0, 5)
        while at < n:
            for _ in range(rng.integers(4, 14)):
                length = rng.uniform(0.09, 0.24)
                x = t(length)
                f = base * rng.uniform(0.85, 1.25) * (1 + 0.08 * np.sin(np.pi * x / length))
                phase = 2 * np.pi * np.cumsum(f) / SR
                f1, f2 = vowels[rng.integers(len(vowels))]
                h = np.arange(1, int(3200 / base))
                weight = (np.exp(-((h * base - f1) / 160) ** 2) + 0.45 * np.exp(-((h * base - f2) / 220) ** 2) + 0.05) / h**0.3
                add(out, (np.sin(phase[:, None] * h) @ weight) * np.sin(np.pi * x / length) ** 0.7, at, level, pan)
                at += length * rng.uniform(0.9, 1.3)
            at += rng.exponential(2.2) + 0.4
    for _ in range(16):  # Mugs and plates.
        add(out, bell(rng.uniform(1700, 3600), 0.3, [(1, 1, 24), (2.3, 0.5, 34)]), rng.uniform(0, n), rng.uniform(0.6, 2), rng.uniform(-1, 1))
    return reverb(out, 1.1, 0.4, 2600, loop=True)


def dungeon():
    n = 48
    x = t(n)
    out = stereo(n)
    for f, level in ((41, 1), (61.5, 0.6), (82.2, 0.4), (123.4, 0.18)):
        f = round(f * n) / n  # Whole periods, so the loop has no seam.
        for side in range(2):
            out[:, side] += np.sin(2 * np.pi * f * x + rng.random() * 6) * level * swell(n, (2, 3, 7), 0.3)
    for side in range(2):
        out[:, side] += noise(n, 150, 600) * swell(n, (3, 4, 9), 0.0) ** 2 * 0.35
    for _ in range(7):  # Far-away iron.
        clank = bell(rng.uniform(180, 420), 2.5, [(1, 1, 2.5), (2.7, 0.7, 4), (5.1, 0.5, 6), (7.9, 0.3, 9)])
        add(out, clank, rng.uniform(0, n), rng.uniform(0.15, 0.5), rng.uniform(-1, 1))
    return reverb(out, 4.5, 0.5, 1500, loop=True)


# --- More music -------------------------------------------------------------

def choir(freq, seconds):
    x = t(seconds)
    out = np.zeros_like(x)
    for detune in (0.994, 1.0, 1.006):
        f = freq * detune * (1 + 0.004 * np.sin(2 * np.pi * rng.uniform(4.5, 5.5) * x + rng.random() * 6))
        phase = 2 * np.pi * np.cumsum(f) / SR + rng.random() * 6
        for h in range(1, int(3000 / freq) + 1):
            w = np.exp(-((h * freq - 550) / 260) ** 2) + 0.35 * np.exp(-((h * freq - 1000) / 250) ** 2) + 0.12 / h
            out += w * np.sin(phase * h)
    edge = np.minimum(1, np.minimum(x / 0.9, (seconds - x) / 1.2))
    return out * np.sin(edge * np.pi / 2) ** 2


def brass(freq, seconds):
    x = t(seconds)
    level = np.minimum(1, x / 0.12) * np.minimum(1, (seconds - x) / 0.35)
    f = freq * (1 - 0.02 * np.exp(-x * 14))
    phase = 2 * np.pi * np.cumsum(f) / SR
    # Brighter while louder, which is what makes it sound blown.
    return sum(np.sin(phase * h) * level ** (1 + 0.35 * h) / h**0.75 for h in range(1, 13) if freq * h < 8000)


def long_rest():
    beat = 60 / 66
    chords = [(48, 55, 64, 71), (45, 52, 60, 67), (41, 48, 57, 64), (43, 50, 59, 62)] * 3
    out = stereo(len(chords) * 4 * beat)
    tune = {0: [(0, 76), (2, 79)], 1: [(0, 72), (3, 74)], 2: [(0, 76), (2, 72)], 3: [(1, 74)],
            4: [(0, 79), (2, 83), (3, 81)], 5: [(0, 79), (2, 76)], 6: [(0, 77), (2, 76)], 7: [(0, 74)]}
    for i, chord in enumerate(chords):
        order = [0, 1, 2, 3, 2, 1, 2, 3]
        for s, k in enumerate(order):
            add(out, pluck(midi(chord[k]), 3.5, 0.15), (i * 4 + s / 2) * beat + rng.uniform(0, 0.015), 0.6, -0.4 + k * 0.2)
        add(out, pad(midi(chord[0]), 4 * beat + 2), i * 4 * beat, 0.25)
        for at, note in tune.get(i, []):
            add(out, pluck(midi(note), 4, 0.35), (i * 4 + at) * beat, 0.8, 0.25)
    return reverb(out, 2.6, 0.35, loop=True)


def old_ruins():
    n = 64
    out = stereo(n)
    for i, (low, fifth, colour) in enumerate([(38, 45, 53), (39, 46, 55), (38, 45, 52), (36, 43, 51)] * 2):
        add(out, choir(midi(low + 12), 11), i * 8, 0.34, -0.3)
        add(out, choir(midi(fifth + 12), 11), i * 8, 0.24, 0.3)
        add(out, pad(midi(colour + 12), 11), i * 8, 0.4)
        add(out, pad(midi(low), 11), i * 8, 0.7)
    for at in np.arange(3, n, 5.3):
        note = midi(int(rng.choice([74, 75, 77, 81, 82, 86])))
        for echo in range(3):
            add(out, bell(note, 4, [(1, 1, 1.4), (2.76, 0.3, 3), (5.4, 0.1, 6)]), at + echo * 0.75, 0.5 * 0.45**echo, 0.7 * (-1) ** echo)
    return reverb(out, 4, 0.45, loop=True)


def sneaking():
    beat = 60 / 92
    line = [38, None, 41, None, 44, 43, None, 38, None, 38, 41, None, 45, None, 44, None]
    out = stereo(64 * beat)
    for bar in range(16):
        shift = (0, 0, 3, -1)[(bar // 2) % 4]
        for s in range(8):
            note = line[(bar % 2) * 8 + s]
            if note:
                add(out, pluck(midi(note + shift), 0.7, 0.1), (bar * 4 + s / 2) * beat, 1.2, -0.2)
            if s % 2:
                x = t(0.05)
                add(out, noise(0.05, 5000, 12000) * np.exp(-x * 90), (bar * 4 + s / 2) * beat, 0.07, 0.4)
        if bar % 4 == 1:
            for k, note in enumerate((74, 73, 69)):
                add(out, pluck(midi(note + shift), 1.5, 0.5), (bar * 4 + 1 + k * 0.5) * beat, 0.45, 0.5)
        if bar % 4 == 0:
            add(out, drum(50, 1.2, 0.1), bar * 4 * beat, 0.8)
            add(out, pad(midi(50 + shift), 8 * beat), bar * 4 * beat, 0.22, 0.3)
    return reverb(out, 1.5, 0.25, loop=True)


def boss():
    beat = 60 / 76
    out = stereo(48 * beat)
    for bar in range(12):
        root = [38, 38, 34, 33][bar % 4]
        start = bar * 4 * beat
        for s, level in ((0, 1.6), (1.5, 0.9), (2, 1.5), (3.5, 0.7), (3.75, 0.8)):
            add(out, drum(46, 1.4, 0.3), start + s * beat, level)
        for s in (1, 3):
            add(out, drum(140, 0.3, 1.2), start + s * beat, 0.5, 0.25)
        for note, level in ((root, 0.55), (root + 12, 0.4), (root + 19, 0.25)):
            add(out, brass(midi(note), 2.7 * beat), start, level, -0.25)
        for note in (root + 24, root + 27, root + 31):
            add(out, choir(midi(note), 4 * beat + 1), start, 0.16, 0.2)
        if bar % 4 == 3:
            for k, note in enumerate((57, 58, 61)):
                add(out, brass(midi(note), 0.9 * beat), start + (1 + k) * beat, 0.42, 0.3)
    return reverb(out, 2.6, 0.3, loop=True)


# --- More effects -----------------------------------------------------------

def sword_variation(pitch, delay):
    def make():
        partials = [(1, 0.7, 6), (1.47, 0.8, 7), (2.36, 0.7, 8), (3.3, 0.6, 10), (4.7, 0.5, 13), (6.4, 0.3, 17)]
        out = stereo(1.2)
        add(out, bell(pitch, 1.0, partials), delay, 1)
        x = t(0.15)
        add(out, noise(0.15, 2500, 9000) * np.exp(-x * 40), delay, 1.0)
        if delay:
            add(out, whoosh(0.2, 1200) * 0.7, 0)
        return reverb(out, 0.8, 0.18, 6000)
    return make


def whoosh(seconds, centre):
    x = t(seconds)
    return noise(seconds, centre * 0.5, centre * 1.8) * np.sin(np.pi * (x / seconds) ** 0.7) ** 3


def shield():
    x = t(0.6)
    wood = np.sin(2 * np.pi * 130 * x) * np.exp(-x * 20) + 0.6 * np.sin(2 * np.pi * 310 * x) * np.exp(-x * 32)
    metal = bell(620, 0.6, [(1, 0.4, 11), (2.4, 0.4, 14), (3.9, 0.25, 20)])
    return reverb(wood + metal + noise(0.6, 300, 4000) * np.exp(-x * 70), 0.8, 0.2)


def arrow():
    out = stereo(0.95)
    x = t(0.25)
    add(out, np.sin(2 * np.pi * 170 * x) * np.exp(-x * 25) * 0.7, 0, 1, -0.5)
    add(out, whoosh(0.4, 2600), 0.05, 0.9)
    thud = np.sin(2 * np.pi * 120 * x) * np.exp(-x * 30) + noise(0.25, 300, 3000) * np.exp(-x * 80)
    add(out, thud, 0.45, 2.2, 0.5)
    return reverb(out, 0.6, 0.15)


def footsteps(seed_pitch):
    def make():
        out = stereo(2.6)
        for i in range(4):
            x = t(0.25)
            step = np.sin(2 * np.pi * seed_pitch * x) * np.exp(-x * 28) + noise(0.25, 150, 1400) * np.exp(-x * 45) * 0.6
            add(out, step, i * 0.62 + rng.uniform(0, 0.03), rng.uniform(0.8, 1), 0.25 * (-1) ** i)
        return reverb(out, 1.4, 0.3, 2000)
    return make


def creak():
    n = 2.2
    x = t(n)
    rate = 34 + 40 * np.sin(np.pi * x / n) ** 2 + 9 * np.sin(2 * np.pi * 1.7 * x)
    phase = np.cumsum(rate) / SR
    ticks = np.diff(np.floor(phase), prepend=0) * rng.uniform(0.5, 1, len(x))
    out = sum(band(ticks, f * 0.93, f * 1.07) * a for f, a in ((520, 1), (910, 0.9), (1480, 0.7), (2350, 0.5)))
    out = out / np.max(np.abs(out)) * np.minimum(1, x / 0.1)
    buffer = stereo(2.8)
    add(buffer, out, 0)
    d = t(0.4)
    add(buffer, np.sin(2 * np.pi * 85 * d) * np.exp(-d * 18) + noise(0.4, 100, 900) * np.exp(-d * 35) * 0.4, 2.2, 1.0)
    return reverb(buffer, 1.6, 0.3, 2500)


def fireball():
    n = 3.2
    x = t(n)
    fly = noise(n, 200, 1600) * np.where(x < 0.7, (x / 0.7) ** 2.5, 0) * 0.5
    d = np.maximum(0, x - 0.7)
    on = x >= 0.7
    boom = np.sin(2 * np.pi * (38 * d + 9 * (1 - np.exp(-d * 9)))) * np.exp(-d * 3.2) * 2.4
    blast = noise(n, 60, 2200) * np.exp(-d * 4.2) * 1.1 + noise(n, 300, 3500) * np.exp(-d * 1.6) * 0.14
    return reverb(np.tanh(fly + (boom + blast) * on), 1.8, 0.25, 1800)


def frost():
    out = stereo(2.2)
    for _ in range(70):
        at = 1.4 * rng.random() ** 1.7
        add(out, bell(rng.uniform(2600, 8200), 0.35, [(1, 1, 18), (1.7, 0.5, 26)]), at, rng.uniform(0.15, 0.7), rng.uniform(-1, 1))
    x = t(2.2)
    out += (noise(2.2, 3000, 11000) * np.exp(-x * 2.5) * 0.12)[:, None]
    return reverb(out, 2, 0.35, 8000)


def healing():
    out = stereo(3)
    for k, note in enumerate((60, 64, 67, 72)):
        add(out, choir(midi(note), 3) * 0.32, 0, 1, -0.4 + k * 0.27)
    for i, note in enumerate((72, 76, 79, 84, 88, 91)):
        add(out, bell(midi(note), 1.6, [(1, 1, 2.6), (2.0, 0.3, 4)]), 0.25 + i * 0.16, 0.9, rng.uniform(-0.6, 0.6))
    return reverb(out, 2.4, 0.4, 6000)


def teleport():
    n = 1.5
    x = t(n)
    f = 180 * 2 ** (4.2 * (x / n) ** 1.6)
    phase = 2 * np.pi * np.cumsum(f * (1 + 0.04 * np.sin(2 * np.pi * 17 * x))) / SR
    rise = (np.sin(phase) + 0.5 * np.sin(phase * 1.5) + noise(n, 1500, 9000) * 0.25) * (x / n) ** 1.2
    out = stereo(2)
    add(out, rise * np.minimum(1, (n - x) / 0.02), 0)
    add(out, drum(70, 0.5, 0.8), n, 1.4)
    return reverb(out, 2, 0.35, 6000)


def lightning():
    n = 1.3
    x = t(n)
    gate = np.repeat(rng.random(int(n * 90) + 1) > 0.35, SR // 90 + 1)[: len(x)]
    buzz = np.sign(np.sin(2 * np.pi * 110 * x + 5 * np.sin(2 * np.pi * 47 * x))) * 0.35
    zap = (noise(n, 1500, 12000) * 0.6 + buzz) * gate * np.exp(-x * 2.2)
    crack = noise(n, 400, 9000) * np.exp(-x * 35) * 2.5
    return reverb(np.tanh(zap + crack), 1.2, 0.2, 6000)


def beast(low, high, seconds, rough, breath):
    """A big throat: buzzing voice with a slow pitch arc, distorted, through a chest-sized filter."""
    def make():
        x = t(seconds)
        pitch = low + (high - low) * np.sin(np.pi * np.minimum(1, x / seconds) ** 0.6) ** 2
        phase = 2 * np.pi * np.cumsum(pitch * (1 + 0.05 * noise(seconds, 15, 60))) / SR
        voice = sum(np.sin(phase * k + rng.random() * 6) / k**0.6 for k in range(1, 30))
        voice = np.tanh(voice * (1 + rough * noise(seconds, 20, 80)) * 0.7)
        out = band(voice, 80, 1000) + band(voice, 1000, 2600) * 0.4 + breath * noise(seconds, 500, 4000)
        out *= np.minimum(1, x / 0.15) * np.minimum(1, (seconds - x) / (seconds * 0.45)) ** 1.4
        return reverb(out, 2, 0.28, 2500)
    return make


def howl(top, seconds):
    def make():
        x = t(seconds)
        u = x / seconds
        f = np.interp(u, [0, 0.14, 0.3, 0.7, 1], [top * 0.55, top * 0.9, top, top * 0.96, top * 0.62])
        phase = 2 * np.pi * np.cumsum(f * (1 + 0.006 * np.sin(2 * np.pi * 5.3 * x))) / SR
        voice = np.sin(phase) + 0.45 * np.sin(2 * phase) + 0.16 * np.sin(3 * phase) + 0.05 * noise(seconds, 400, 2000)
        return reverb(voice * np.minimum(1, u / 0.1) * np.minimum(1, (1 - u) / 0.3) ** 1.3, 3, 0.5, 2200)
    return make


def ghost():
    n = 4
    x = t(n)
    out = stereo(n)
    for k, base in enumerate((330, 349, 494)):
        f = base * (1 + 0.12 * np.sin(2 * np.pi * (0.35 + 0.1 * k) * x + k) + 0.015 * np.sin(2 * np.pi * 6 * x))
        phase = 2 * np.pi * np.cumsum(f) / SR
        add(out, (np.sin(phase) + 0.3 * np.sin(2 * phase)) * np.sin(np.pi * x / n) ** 1.3, 0, 1, (k - 1) * 0.7)
    out += (noise(n, 600, 2500) * np.sin(np.pi * x / n) ** 2 * 0.14)[:, None]
    return reverb(out, 3.5, 0.55, 3000)


def horn():
    out = stereo(3.4)
    for at, note, length in ((0, 50, 0.75), (0.8, 57, 2.4)):
        add(out, brass(midi(note), length), at, 1)
        add(out, brass(midi(note) * 1.004, length), at + 0.01, 0.6, 0.4)
    return reverb(out, 3, 0.4, 2500)


def gong():
    out = bell(98, 6, [(1, 1, 0.6), (1.34, 0.8, 0.8), (1.83, 0.8, 0.9), (2.41, 0.7, 1.1), (3.12, 0.6, 1.4),
                       (3.97, 0.5, 1.7), (5.23, 0.4, 2.1), (6.71, 0.3, 2.7), (8.9, 0.2, 3.4)])
    x = t(6)
    shimmer = noise(6, 800, 4500) * np.minimum(1, x / 0.35) * np.exp(-x * 1.5) * 0.35
    return reverb(out + shimmer, 2.5, 0.25)


def glass():
    out = stereo(1.6)
    for i in range(60):
        at = 0 if i < 14 else 0.05 + rng.exponential(0.25)
        f = rng.uniform(2200, 9000)
        if at < 1.3:
            add(out, bell(f, 0.3, [(1, 1, 28), (1.61, 0.7, 36), (2.3, 0.4, 48)]), at, rng.uniform(0.2, 1), rng.uniform(-0.8, 0.8))
    x = t(0.12)
    add(out, noise(0.12, 2500, 12000) * np.exp(-x * 45), 0, 1.6)
    return reverb(out, 0.8, 0.18, 8000)


def splash():
    n = 1.8
    x = t(n)
    out = stereo(n)
    add(out, noise(n, 300, 5000) * np.minimum(1, x / 0.01) * np.exp(-x * 5) + drum(70, n, 0) * 0.8, 0)
    for _ in range(60):
        f = rng.uniform(450, 1700)
        add(out, chirp(f, f * rng.uniform(1.2, 1.9), rng.uniform(0.02, 0.07)), 0.12 + rng.exponential(0.35), rng.uniform(0.2, 0.8), rng.uniform(-0.8, 0.8))
    return reverb(out, 1.0, 0.2)


def suspense():
    out = stereo(3.2)
    add(out, drum(40, 1.8, 0.2), 0, 2.2)
    for note, level in ((38, 0.6), (44, 0.4), (45, 0.4), (51, 0.3)):
        add(out, brass(midi(note), 2.4), 0, level, rng.uniform(-0.5, 0.5))
    return reverb(out, 3, 0.35, 2500)


def fanfare():
    out = stereo(3)
    for at, notes, length in ((0, (60, 64, 67), 0.2), (0.22, (60, 64, 67), 0.2), (0.44, (60, 64, 67), 0.2),
                              (0.66, (65, 69, 72), 0.5), (1.2, (67, 71, 74), 0.4), (1.62, (72, 76, 79), 1.3)):
        for k, note in enumerate(notes):
            add(out, brass(midi(note), length), at, 0.6, (k - 1) * 0.4)
    add(out, drum(65, 1, 0.4), 1.62, 1.5)
    return reverb(out, 1.8, 0.28, 4500)


def dice(seed_shift):
    def make():
        out = stereo(1.3)
        at, gap = 0.0, 0.05 + seed_shift
        while at < 1.0:
            x = t(0.06)
            f = rng.uniform(900, 2100)
            click = np.sin(2 * np.pi * f * x) * np.exp(-x * 110) + noise(0.06, 800, 6000) * np.exp(-x * 160) * 0.6
            add(out, click, at, rng.uniform(0.5, 1) * (1.1 - at), rng.uniform(-0.4, 0.4))
            at += gap * rng.uniform(0.6, 1.4)
            gap *= 1.13
        return reverb(out, 0.4, 0.12)
    return make


def lock():
    out = stereo(1.0)
    for at, f, level in ((0, 2300, 0.5), (0.16, 1900, 0.5), (0.3, 2500, 0.5), (0.62, 900, 1.6)):
        x = t(0.12)
        add(out, bell(f, 0.12, [(1, 1, 50), (2.6, 0.7, 70), (4.2, 0.4, 90)]) * (x < 0.12), at, level)
        add(out, noise(0.12, 1000, 7000) * np.exp(-x * 120), at, level * 0.7)
    return reverb(out, 0.7, 0.18)


# --- Library ----------------------------------------------------------------

# id, name, kind, folder, one function per variation
LIBRARY = [
    ("tavern-tune", "Tavern tune", "music", "Calm", [tavern]),
    ("quiet-road", "Quiet road", "music", "Calm", [exploration]),
    ("long-rest", "Long rest", "music", "Calm", [long_rest]),
    ("old-ruins", "Old ruins", "music", "Danger", [old_ruins]),
    ("sneaking", "Sneaking", "music", "Danger", [sneaking]),
    ("battle-drums", "Battle drums", "music", "Combat", [battle]),
    ("boss-approaches", "Boss approaches", "music", "Combat", [boss]),
    ("campfire", "Campfire", "ambience", "", [campfire]),
    ("wind", "Wind", "ambience", "", [wind]),
    ("rain", "Rain", "ambience", "", [rain]),
    ("cave", "Dripping cave", "ambience", "", [cave]),
    ("dungeon", "Dungeon hum", "ambience", "", [dungeon]),
    ("forest", "Forest birds", "ambience", "", [forest]),
    ("night", "Night crickets", "ambience", "", [night]),
    ("river", "River", "ambience", "", [river]),
    ("ocean", "Ocean", "ambience", "", [ocean]),
    ("crowd", "Tavern crowd", "ambience", "", [crowd]),
    ("sword-clash", "Sword clash", "effect", "Combat",
     [sword_variation(1480, 0), sword_variation(1710, 0.12), sword_variation(1290, 0), sword_variation(1580, 0.1)]),
    ("shield", "Shield block", "effect", "Combat", [shield]),
    ("arrow", "Arrow", "effect", "Combat", [arrow]),
    ("war-horn", "War horn", "effect", "Combat", [horn]),
    ("fireball", "Fireball", "effect", "Magic", [fireball]),
    ("lightning", "Lightning", "effect", "Magic", [lightning]),
    ("frost", "Frost", "effect", "Magic", [frost]),
    ("healing", "Healing", "effect", "Magic", [healing]),
    ("teleport", "Teleport", "effect", "Magic", [teleport]),
    ("magic", "Magic", "effect", "Magic", [magic]),
    ("monster-roar", "Monster roar", "effect", "Creatures", [roar, beast(55, 105, 2.2, 0.7, 0.14), beast(70, 130, 1.7, 0.5, 0.1)]),
    ("dragon", "Dragon", "effect", "Creatures", [beast(34, 78, 4.2, 0.9, 0.22)]),
    ("wolf-howl", "Wolf howl", "effect", "Creatures", [howl(560, 3.4), howl(640, 2.8), howl(500, 3.8)]),
    ("ghost", "Ghost", "effect", "Creatures", [ghost]),
    ("thunder", "Thunder", "effect", "World", [thunder, thunder, thunder]),
    ("door-knock", "Door knock", "effect", "World", [knock]),
    ("door-creak", "Door creak", "effect", "World", [creak]),
    ("lock", "Lock", "effect", "World", [lock]),
    ("footsteps", "Footsteps", "effect", "World", [footsteps(95), footsteps(80), footsteps(110)]),
    ("glass", "Breaking glass", "effect", "World", [glass]),
    ("splash", "Splash", "effect", "World", [splash]),
    ("coins", "Coins", "effect", "World", [coins]),
    ("church-bell", "Church bell", "effect", "World", [church_bell]),
    ("gong", "Gong", "effect", "Drama", [gong]),
    ("suspense", "Suspense", "effect", "Drama", [suspense]),
    ("heartbeat", "Heartbeat", "effect", "Drama", [heartbeat]),
    ("fanfare", "Fanfare", "effect", "Drama", [fanfare]),
    ("dice", "Dice roll", "effect", "Drama", [dice(0), dice(0.02)]),
]


def files_of(sound):
    slug, _, kind, _, makers = sound
    numbers = [""] if len(makers) == 1 else [f"-{i + 1}" for i in range(len(makers))]
    return [f"{FOLDERS[kind]}/{slug}{n}.mp3" for n in numbers]


def generate(job):
    global rng
    index, variation = job
    sound = LIBRARY[index]
    # Every file has its own seed, so changing one sound leaves the others as they are.
    rng = np.random.default_rng(zlib.crc32(f"{sound[0]}{variation}".encode()))
    save(OUT / files_of(sound)[variation], sound[4][variation](), sound[2])


if __name__ == "__main__":
    wanted = set(sys.argv[1:])
    jobs = [(i, v) for i, s in enumerate(LIBRARY) for v in range(len(s[4])) if not wanted or s[0] in wanted]
    with ProcessPoolExecutor() as pool:
        list(pool.map(generate, jobs))
    listing = [{"id": s[0], "name": s[1], "kind": s[2], "folder": s[3], "files": files_of(s)} for s in LIBRARY]
    (OUT / "starter.json").write_text(json.dumps({"sounds": listing}, indent=2) + "\n")
