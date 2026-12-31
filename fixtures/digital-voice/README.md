# Synthetic digital voice headers

The tests run `scripts/fixtures/gen-digital-voice.mjs` in a temporary directory.
WaveKit generators (AGPL-3.0-or-later) produce one transmission per centred
48 kS/s CU8 sample. The identifiers are fictional and the payloads contain
seeded bits. There is no recorded speech.

Each run verifies the samples against its own `SHA256SUMS` before removing the
temporary files. Floating-point filtering and noise can round differently on
different hosts. The unit test compares two runs byte for byte on the same host
and checks duration, quiet padding, carrier level and FM deviation against the
expected transmissions on every platform.

| Sample         | Expected metadata                                                   |
| -------------- | ------------------------------------------------------------------- |
| dstar          | N0CALL to CQCQCQ, DIRECT                                            |
| p25            | Phase 1, NAC 2A5, group 4321, source 1234567                        |
| nxdn48, nxdn96 | RAN 5, group 5678, source 1234                                      |
| dpmr           | Channel code 05, group 0001234, source 0005678 in decoder text only |

Run `pnpm exec vitest run tests/unit/fixtures/replay-truth.test.ts` for signal
and recorded text checks. Run `pnpm exec vitest run tests/integration/fixtures/digital-voice.test.ts`
with csdr, sox and dsd-fme or set `WAVEKIT_SYNTH_IMAGE` to a local core image.
The IQ replay checks metadata only. For dPMR the adapter keeps the unverified
identities out of the call record.
