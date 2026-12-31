"""Synthetic 4FSK clock probe. Run in an isolated core image with numpy and node.
Bundle symbol-clock.mjs with esbuild --bundle --platform=node --format=cjs
--define:import.meta.url='"file:///app/dist/trial.cjs"' --outfile=trial.cjs.
Put both files in the working directory. No radio, application or network.
"""
import json
import os
from pathlib import Path
import socket
import subprocess as sp
import tempfile
import threading
import wave

import numpy as np

HERE = Path.cwd()
CENTER = 446500000


def native(fs, plan):
    r, w = os.pipe()
    with open("input", "rb") as source, sp.Popen([
        "wavekit-chan", "--generation", "1", "--input-format", "cu8",
        "--input-rate", str(fs), "--input-center", str(CENTER),
        "--usable-fraction", "0.8", "--block-samples", "16384",
        "--control-fd", str(r), "--socket-dir", os.getcwd(),
    ], pass_fds=(r,), stdin=sp.PIPE, stdout=sp.PIPE) as proc:
        os.close(r)

        def event(kind):
            for line in proc.stdout:
                msg = json.loads(line)
                assert msg["type"] not in ("rejected", "discontinuity", "error"), msg
                if msg["type"] == kind:
                    return msg
            raise RuntimeError(kind)

        def collect(client, name):
            with client, open(name, "wb") as target:
                while data := client.recv(65536):
                    target.write(data)

        event("ready")
        readers = []
        for name, spec in [("channel", plan), ("fm", dict(
                kind="demod", centerHz=plan["centerHz"], bandwidthHz=12500,
                modulation="nfm", format="s16le"))]:
            req = dict(v=1, type="open", id=name, queueBytes=1 << 22, **spec)
            os.write(w, (json.dumps(req) + "\n").encode())
            client = socket.socket(socket.AF_UNIX)
            client.connect(event("opened")["socket"])
            reader = threading.Thread(target=collect, args=(client, name))
            reader.start()
            readers.append(reader)
        while data := source.read(65536):
            proc.stdin.write(data)
        proc.stdin.close()
        assert event("input-eof")["inputSamples"] == source.tell() // 2
        os.close(w)
        assert proc.wait(timeout=15) == 0
        for reader in readers:
            reader.join()


def clock(name, rate, samples):
    # Four successive symbols form one cycle. Fit unwrapped phase over intact
    # spans only, leaving a margin for a splice, a filter transient or EOF.
    slopes = []
    size = int(rate / 20)
    for start in range(6, 55, 10):
        first = round(rate * start)
        blocks = samples[first:first + size * 160].reshape(160, size)
        carrier = np.exp(-2j * np.pi * 1200 / rate * np.arange(size))
        tone = (blocks * carrier).sum(axis=1)
        assert np.all(np.abs(tone) > 0.05 * np.abs(blocks).sum(axis=1)), name
        phase = np.unwrap(np.angle(tone))
        hz = np.polyfit(np.arange(160), phase, 1)[0] * rate / size / (2 * np.pi)
        slopes.append(((hz + round(1200 * size / rate) * rate / size) / 1200 - 1) * 1e6)
    expected = 490 if name == "control" else 0
    assert max(abs(x - expected) for x in slopes) < 20, (name, slopes)
    print(name, len(samples), f'{len(samples)/rate:.7f}s', 'ppm',
          *(round(x, 3) for x in (min(slopes), max(slopes))), flush=True)


def measure(name, rate, dtype):
    data = np.fromfile(name, dtype=dtype)
    if np.iscomplexobj(data):
        data = np.angle(data * np.conj(np.roll(data, 1)))
    clock(name, rate, data)


def pipeline(stages, path, source, rate):
    commands = []
    for stage in stages:
        commands.append(stage)
        if 'firdecimate' in stage:
            commands.append("tee decimated")
        if 'fmdemod' in stage:
            commands.append("tee discriminator")
        if '-o s16' in stage:
            commands.append("tee pcm")
    assert stages[-1].startswith('sox ')
    with open(source, 'rb') as iq, open(path, 'wb') as wav:
        sp.run(["bash", "-o", "pipefail", "-c", " | ".join(commands)],
               stdin=iq, stdout=wav, check=True, timeout=100)
    if source == "input":
        measure("decimated", rate, np.complex64)
    measure("discriminator", rate, np.float32)
    measure("pcm", rate, np.int16)


def trial(fs, offset, loss):
    print(fs, offset, loss, flush=True)
    # Integrate an exact periodic 4800 Bd pattern. The average deviation
    # is zero, so repeating one second is phase continuous.
    t = np.arange(fs) / fs
    cycles = 1200 * t
    index = np.floor(cycles * 4).astype(int) % 4
    phase = (np.array([0, 648, 2592, 1944])[index] +
             np.array([648, 1944, -648, -1944])[index] * (cycles * 4 % 1)) / 4800
    signal = np.exp(2j * np.pi * (offset * t + phase))
    second = np.rint(signal.view(float) * 100 + 127.5).astype('u1').tobytes()
    Path("second").write_bytes(second)
    with open("input", "wb") as f:
        for i in range(60):
            f.write(second[2 * fs * loss // 1000:] if i % 10 == 5 else second)
    print("input", Path("input").stat().st_size // 2)
    # Measure the source with the same estimator, mixing down and sampling
    # every 8th pair to keep the 60 s reference below 100 MB.
    pairs = np.frombuffer(second, np.uint8).astype(np.float32).reshape(-1, 2) - 127.5
    base = (pairs[:, 0] + 1j * pairs[:, 1]) * np.exp(-2j * np.pi * offset * t)
    z = base[::8]
    one = np.angle(z * np.roll(z.conj(), 1)).astype('f')
    skipped = loss * fs // 8000
    clock("source", fs / 8, np.concatenate([
        one[skipped:] if i % 10 == 5 else one for i in range(60)
    ]))
    del t, cycles, index, phase, signal, pairs, base, z
    node = ["node", str(HERE / "trial.cjs"), str(fs), str(offset)]
    sp.run(node, check=True)
    plan = json.loads(Path("plan.json").read_text())
    if not loss:
        print(plan, flush=True)
    native(fs, plan["channel"])
    measure("channel", 48000, np.complex64)
    measure("fm", 48000, np.int16)
    pipeline(plan["raw"], "raw.wav", "input", fs / round(fs / 48000))
    pipeline(plan["tail"], "tail.wav", "channel", 48000)
    sp.run(node + [str(loss)], check=True)
    for path in sorted(Path(".").glob("*.wav")):
        with wave.open(str(path)) as f:
            clock(path.name, f.getframerate(), np.frombuffer(f.readframes(4000000), '<i2'))


# A positive control: a fast source must not look nominal to this estimator.
control = np.arange(60 * 8000) / 8000
clock("control", 8000, np.sin(2 * np.pi * 1200 * 1.00049 * control))

for fs in (1024000, 2048000, 2400000):
    for offset in (40000, -125000):
        for loss in (0, 14):
            with tempfile.TemporaryDirectory(dir="/tmp") as directory:
                os.chdir(directory)
                trial(fs, offset, loss)
                os.chdir(HERE)
