#!/usr/bin/env python3
"""Compare two pinned Linux dsd-fme builds with synthetic 48 kHz pipe input.

Run in an isolated runtime with Python 3, Node, SoX and scripts/{bench,fixtures}
    python3 scripts/bench/dsd-fme-reads.py /usr/local/bin/dsd-fme /tmp/candidate
Add --pairs 6 for the 12-minute CPU comparison. No radio or recordings needed.
"""

import argparse
import base64
from contextlib import ExitStack
from itertools import cycle, product
import os
from pathlib import Path
import random
import re
import select
import socket
import statistics
import subprocess as sp
import tempfile
import time

RATE = 96_000  # mono s16 bytes per second


def wrapped(raw):
    # Keep SoX's streaming header. The pinned /dev/stdin reader sees it as PCM.
    return sp.run(
        ["sox", "-t", "raw", "-r", "48000", "-c", "1", "-b", "16",
         "-e", "signed-integer", "-", "-t", "wav", "-"],
        input=raw, stdout=sp.PIPE, check=True,
    ).stdout


def decoder(binary, mode, output, log):
    return sp.Popen(
        [binary, "-i", "/dev/stdin", mode, "-o", output],
        stdin=sp.PIPE, stdout=log, stderr=log, bufsize=0,
    )


def write(child, block):
    if child.stdin.write(block) != len(block):
        raise AssertionError("short pipe write")


def counters(child):
    io = dict(line.split() for line in Path(f"/proc/{child.pid}/io").read_text().splitlines())
    return int(io["syscr:"]), int(io["rchar:"])


def measure(binary, inputs):
    # Only the five decoder processes contribute to CPU. Do not count the
    # feeder, SoX, startup file reads or the final EOF read in the read counts.
    with ExitStack() as stack:
        children = [stack.enter_context(decoder(binary, "-fs", "null", sp.DEVNULL))
                    for _ in inputs]
        time.sleep(0.15)
        before = list(map(counters, children))
        start = time.monotonic()
        for pos in range(0, len(inputs[0]), 4096):
            time.sleep(max(0, start + pos / RATE - time.monotonic()))
            for child, data in zip(children, inputs):
                block = data[pos:pos + 4096]
                write(child, block)
        time.sleep(0.12)
        after = list(map(counters, children))
        for child in children:
            child.stdin.close()
        cpu, reads = [], []
        for child, data, (r0, b0), (r1, b1) in zip(children, inputs, before, after):
            _, status, usage = os.wait4(child.pid, 0)
            child.returncode = os.waitstatus_to_exitcode(status)
            assert child.returncode == 0 and b1 - b0 == len(data), (binary, b1 - b0)
            cpu.append(round(usage.ru_utime + usage.ru_stime, 6))
            reads.append(r1 - r0)
        print(binary, "CPU seconds", cpu, "reads", reads, flush=True)
        return sum(cpu) / 60


def benchmark(binaries, signals, pairs):
    def minute(raw):
        return wrapped((raw * (60 * RATE // len(raw) + 1))[:60 * RATE])

    inputs = [minute(signals["bench"])] + [minute(signals["noise"])] * 4
    gains = []
    for i in range(pairs):
        costs = {b: measure(b, inputs) for b in (binaries if i % 2 == 0 else reversed(binaries))}
        gains.append(costs[binaries[0]] - costs[binaries[1]])
    print("Cores saved per pair", gains, "median", statistics.median(gains))


def replay(binary, mode, data, udp, *, split=False, stop=False):
    packets = []
    first = None
    output = f"udp:127.0.0.1:{udp.getsockname()[1]}"
    with tempfile.TemporaryFile() as log, decoder(binary, mode, output, log) as child:
        time.sleep(0.1)
        start = time.monotonic()

        def receive_until(deadline):
            nonlocal first
            while select.select([udp], [], [], max(0, deadline - time.monotonic()))[0]:
                packet = udp.recv(65535)
                packets.append(packet)
                if first is None and any(packet):
                    first = (pos, round(1000 * (time.monotonic() - start), 2))

        pos = 0
        pause = 0
        for size in cycle([959, 1, 257, 4095, 2, 127] if split else [960]):
            if pos == len(data):
                break
            block = data[pos:pos + size]
            write(child, block)
            pos += len(block)
            if split and not pause and pos > RATE // 2 and pos % 2:
                pause = 0.15  # hold half a sample across a producer stall
            receive_until(start + pos / RATE + pause)
        if stop:
            child.terminate()
        child.stdin.close()
        status = child.wait(timeout=2)
        assert status == 0, (binary, status)
        receive_until(time.monotonic() + 0.02)
        log.seek(0)
        text = re.sub(rb"\d\d:\d\d:\d\d ", b"", log.read())
        return text, packets, first


def first_word(binaries, data, udp):
    # Find the exact input sample that produces non-silent DMR, then pace
    # right up to it. Leave stdin OPEN after that sample to expose fill waits.
    output = f"udp:127.0.0.1:{udp.getsockname()[1]}"

    def audible(timeout):
        heard = False
        end = time.monotonic() + timeout
        while select.select([udp], [], [], timeout)[0]:
            heard |= any(udp.recv(65535))
            timeout = 0 if heard else max(0, end - time.monotonic())
        return heard

    lo, hi = 0, len(data) // 2
    while hi - lo > 1:
        mid = (lo + hi) // 2
        with decoder(binaries[0], "-fs", output, sp.DEVNULL) as child:
            child.communicate(input=data[:2 * mid], timeout=3)
            assert child.returncode == 0
        if audible(0):
            hi = mid
        else:
            lo = mid

    for binary, tail in product(binaries, (1, 63)):
        cut = 2 * (hi - tail)
        with decoder(binary, "-fs", output, sp.DEVNULL) as child:
            start = time.monotonic()
            for pos in range(0, cut, 960):
                time.sleep(max(0, start + pos / RATE - time.monotonic()))
                write(child, data[pos:min(pos + 960, cut)])
            time.sleep(0.1)
            assert not audible(0), (binary, "early audio")
            sent = time.monotonic()
            write(child, data[cut:2 * hi])
            assert audible(0.1), (binary, "waited for more than the first word")
            print(binary, "first voice at sample", hi, "tail", tail, "ms after write",
                  round(1000 * (time.monotonic() - sent), 3), flush=True)
            child.stdin.close()
            child.wait(timeout=2)
            audible(0)


def verify(binaries, signals):
    cases = {
        "dmr": ("-fs", [b"SLOT 1 TGT=4321", b"SLOT 2 TGT=4322"]),
        "private": ("-fs", [b"Encrypted"]),
        "p25": ("-f1", [b"Group 4321 Source 1234567"]),
        "ysf": ("-fy", [b"N0CALL"]),
        "dstar": ("-fd", [b"N0CALL"]),
        "nxdn48": ("-fi", [b"Src=1234"]),
        "nxdn96": ("-fn", [b"Src=1234"]),
        "noise": ("-fa", []),
        "silence": ("-fa", []),
    }
    with socket.socket(socket.AF_INET, socket.SOCK_DGRAM) as udp:
        udp.bind(("127.0.0.1", 0))
        udp.setsockopt(socket.SOL_SOCKET, socket.SO_RCVBUF, 1 << 20)

        def compare(name, mode, data, **options):
            a, b = [replay(binary, mode, data, udp, **options) for binary in binaries]
            print(name, "UDP bytes", sum(map(len, a[1])), "first nonzero (bytes sent, ms)",
                  a[2], b[2], flush=True)
            assert a[0] == b[0], (name, "decoder text differs")
            assert a[1] == b[1], (name, "voice packets differ")
            return a[:2]

        for name, (mode, markers) in cases.items():
            data = wrapped(signals[name] + bytes(RATE // 4))
            text, packets = compare(name, mode, data)
            for marker in markers:
                assert marker in text, (name, marker, text[-1800:])
            if name == "private":
                assert packets and not any(map(any, packets)), "private audio was audible"
            elif markers:
                assert packets and any(map(any, packets)), (name, "no audible voice output")
            if name == "dmr":
                # Stereo S16LE, one channel per slot.
                pcm = b"".join(packets)
                for channel in (0, 2):
                    assert any(pcm[channel::4]) or any(pcm[channel + 1::4]), "silent DMR slot"
                split = compare("split + pause", mode, data, split=True)
                assert split == (text, packets)
                first_word(binaries, data, udp)
                compare("abrupt EOF", mode, data[:RATE + 1], split=True)
                compare("stop during voice", mode, data[:RATE], stop=True)
        compare("empty EOF", "-fs", b"")
        compare("stop on empty pipe", "-fs", b"", stop=True)
        compare("stop on split sample", "-fs", b"\0" * 959, stop=True)


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("baseline")
    parser.add_argument("candidate")
    parser.add_argument("--pairs", type=int, default=0)
    args = parser.parse_args()
    if not __debug__:
        parser.error("checks require Python assertions")
    binaries = [args.baseline, args.candidate]
    script = Path(__file__).with_name("dsd-fme-inputs.mjs")
    lines = sp.check_output(["node", script]).splitlines()
    signals = {key.decode(): base64.b64decode(raw) for key, raw in map(bytes.split, lines)}
    signals["noise"] = random.Random(55).randbytes(6 * RATE)
    signals["silence"] = bytes(RATE)
    verify(binaries, signals)
    if args.pairs:
        benchmark(binaries, signals, args.pairs)


if __name__ == "__main__":
    main()
