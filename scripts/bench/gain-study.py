"""Offline CU8 gain sweep. From the root: python3 -I scripts/bench/gain-study.py
Requires NumPy. No captures other than the three committed synthetic fixtures.
Each row models 24 short observations, one per five seconds. The FFT uses
contiguous samples, so this tests distributions, not the live sampler's timing.
"""
from pathlib import Path

import numpy as np

# R820T (librtlsdr, as in packages/api-types/src/receiver-capabilities.ts).
GAINS = np.array([0, 9, 14, 27, 37, 77, 87, 125, 144, 157, 166, 197, 207, 229,
                  254, 280, 297, 328, 338, 364, 372, 386, 402, 421, 434, 439,
                  445, 480, 496]) / 10
N = 4096
WINDOWS = 24
CASES = ("weak", "busy", "neighbour", "two tones", "compression", "real images",
         "bursts", "impulses", "repeated pulses", "quiet", "agc",
         "wide overload", "strong carrier", "high duty", "converter noise")


def scene(name, rng):
    # Amplitudes in ADC codes at 49.6 dB, sample rate 2.048 Msps.
    def noise():
        return (rng.normal(size=(WINDOWS, N)) + 1j * rng.normal(size=(WINDOWS, N)))

    def tone(k):
        phase = rng.random((WINDOWS, 1)) + k * np.arange(N) / N
        return np.exp(2j * np.pi * phase)

    scale = rng.uniform(.8, 1.2)
    wanted = tone(47)
    x = (wanted * 2 + 5 * noise()) * scale
    if name in ("quiet", "converter noise"):
        x *= .1
    if name == "wide overload":
        x *= 40
    if name == "strong carrier":
        x += 200 * tone(307)
    if name == "busy":
        x += 38 * noise()
    if name in ("neighbour", "agc"):
        x += 120 * tone(307)
    if name in ("two tones", "compression", "real images"):
        x += 110 * (tone(307) + tone(567))
    if name == "real images":  # independent stations at a mirror and a product
        x += 14 * (tone(-307) + tone(827))
    if name == "bursts":
        x[::6] += 300 * tone(307)[::6]
    if name in ("impulses", "repeated pulses", "high duty"):
        duty = {"impulses": .002, "repeated pulses": .15, "high duty": .50}[name]
        x += (rng.random(x.shape) < duty) * 500 * noise()
    return x, (.35 if name == "converter noise" else .18) * noise(), wanted


def digitize(x, floor, gain, name):
    v = x * 10 ** ((gain - 49.6) / 20)
    if name == "compression":  # soft front-end limit below converter full scale
        v /= np.sqrt(1 + (np.abs(v) / 80) ** 2)
    if name == "agc":
        v *= 60 / np.sqrt(np.mean(np.abs(v) ** 2, axis=1, keepdims=True))
    v += floor
    # Analogue hard limit, THEN round to unsigned bytes.
    return np.rint(np.clip(v.view(np.float64), -127.5, 127.5) + 127.5).astype("u1")


def signs(u):
    def fraction(mask):
        return mask.mean(axis=1)

    left, right = fraction(u == 0), fraction(u == 255)
    rails = left + right
    outside = fraction((u < 64) | (u > 191))
    centre = fraction((u >= 126) & (u <= 129))
    rms = np.sqrt(np.mean((u.astype(float) - 127.5) ** 2, axis=1))
    # Sustained and bilateral. Exclude flat, pinned and sparse pulse trains.
    high = ((left >= .02) & (right >= .02) & (rails <= .70) & (outside >= .25)
            & (fraction(((u >= 16) & (u < 64)) | ((u >= 192) & (u < 240))) >= .10))
    low = (centre >= .999) & (fraction(u == 126) >= .001) & (fraction(u == 129) >= .001)
    severe = high & (left >= .12) & (right >= .12) & (fraction((u >= 120) & (u < 136)) <= .1)
    # A phase-locked carrier can round to both rails without analogue clipping.
    if severe.all():
        severe &= [np.count_nonzero(np.bincount(row)) >= 32 for row in u]
    narrow = low & (fraction((u == 127) | (u == 128)) >= .98)
    return {
        "severe": severe.all(), "narrow": narrow.all(),
        "mean rails": rails.mean() >= .01, "peak rails": rails.max() >= .01,
        "steady rails": (rails >= .01).all(), "loud": (rms >= 45).all(),
        "high": high.all(), "quiet RMS": (rms <= 1.27).all(),
        "four codes": (centre >= .999).all(), "low": low.all(),
    }


def trial(u, wanted):
    z = u.astype(float) - 127.5
    iq = z[:, ::2] + 1j * z[:, 1::2]
    bins = np.fft.fft(iq, axis=1) / N
    # Estimate the wanted coherent amplitude using its independent random phase
    # in each block. Count distortion (including IM3 on bin 47) in the residual.
    band = bins[:, 35:60].copy()
    phase = wanted[:, 0]
    amplitude = np.mean(band[:, 12] * phase.conj())
    band[:, 12] -= amplitude * phase
    cnr = 10 * np.log10(abs(amplitude) ** 2 / np.sum(abs(band) ** 2, axis=1).mean())
    power = np.mean(abs(bins) ** 2, axis=0)
    # Give spectral tests the true blocker bins and require a visible parent.
    flags = signs(u)
    flags["mirror"] = power[-307] > .001 * power[307] and power[307] > 1
    flags["IM3"] = power[827] > .001 * power[307] and min(power[307], power[567]) > 1
    return cnr, flags


def sweep(seeds):
    rows = []
    for seed in seeds:
        rng = np.random.default_rng(seed)
        for name in CASES:
            x, floor, wanted = scene(name, rng)
            results = [trial(digitize(x, floor, g, name), wanted) for g in GAINS]
            for i, g in enumerate(GAINS):
                cnr, flags = results[i]
                flags["narrow"] &= g <= GAINS[-1] - 6
                for direction in [-1, 1]:
                    j = np.argmin(abs(GAINS - (g + 6 * direction)))
                    delta = results[j][0] - cnr
                    active = name != "agc" and i != j
                    rows.append((name, g, direction, active and delta >= 1,
                                 {k: active and v for k, v in flags.items()}, delta))
    for k in rows[0][4]:
        side = 1 if k in ("quiet RMS", "four codes", "low", "narrow") else -1
        samples = [r for r in rows if r[2] == side]
        false = [r for r in samples if r[4][k] and not r[3]]
        missed = [r for r in samples if not r[4][k] and r[3]]
        print(f"{k:14} positives {sum(r[3] for r in samples):3}/{len(samples)}"
              f" false {len(false):3} missed {len(missed):3}"
              f" (of false, {sum(r[5] <= 0 for r in false):3} non-positive)")
        if k in ("severe", "narrow"):
            for name in CASES:
                hits = [r[5] for r in samples if r[0] == name and r[4][k]]
                if hits:
                    print(f"  {name}: {len(hits)} calls, min {min(hits):+.2f} dB")


if __name__ == "__main__":
    carrier = (127.25 + 73.25j) * np.array([1, 1j, -1, -1j])
    control = digitize(np.tile(carrier, (WINDOWS, N // 4)), 0, 49.6, "coherent")
    assert signs(control)["high"] and not signs(control)["severe"]
    for seeds in ([31, 32, 33], [201, 202, 203, 204, 205]):
        print("Seeds", seeds)
        sweep(seeds)
    for path in ("aprs/aprs_144800_c144600_cnr20", "lora/lora_longfast_dc_snr10",
                 "lora/lora_longfast_dc_snrm5"):
        u = np.fromfile(Path("fixtures") / (path + ".cu8"), dtype="u1")
        flags = signs(u[:u.size // WINDOWS * WINDOWS].reshape(WINDOWS, -1))
        print(path, "rail %", 100 * np.mean((u == 0) | (u == 255)),
              "active signs", [k for k, v in flags.items() if v])
