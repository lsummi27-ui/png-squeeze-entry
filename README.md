[![make.fun · png-squeeze-01-run-20261127](https://make.fun/badge/png-squeeze-01-run-20261127.svg)](https://make.fun/bounty/png-squeeze-01-run-20261127?utm_source=github&utm_medium=readme&utm_campaign=png-squeeze-01-run-20261127)
[![rank](https://make.fun/badge/png-squeeze-01-run-20261127/lsummi27-ui/png-squeeze-entry/rank.svg)](https://make.fun/bounty/png-squeeze-01-run-20261127)
[![reward](https://make.fun/badge/png-squeeze-01-run-20261127/lsummi27-ui/png-squeeze-entry/reward.svg)](https://make.fun/bounty/png-squeeze-01-run-20261127)

<sub>Entered on [make.fun](https://make.fun/?ref=7yd20ms9&utm_source=github&utm_medium=readme&utm_campaign=png-squeeze-01-run-20261127) — see the bounty at [make.fun/bounty/png-squeeze-01-run-20261127](https://make.fun/bounty/png-squeeze-01-run-20261127).</sub>

# png-squeeze

Losslessly recompress 1280×720 screenshots into the smallest possible PNG.

`main.ts` (Node 22, no dependencies) reads `/input/<id>/image.png` for the
eight instances of a set and writes `/output/<id>/image.png` for each, in a
single run of well under the 60-second wall.

How it squeezes:

- **Forms.** Every lossless form the checker accepts is tried: palette by
  count and by luminance (≤ 256 colours), grey, grey+alpha, RGB, RGBA, and a
  `tRNS` transparent key when the image has a single fully-transparent value.
- **Filters.** Every filter choice is tried per form: each fixed filter, the
  minimum-sum and fewest-pairs heuristics, and per-row brute force scored by
  actually deflating each row with the preceding 32 KiB as dictionary.
- **Deflate.** Each trial is weighed by zlib, and the best are re-encoded
  with a custom optimal-parsing DEFLATE written from scratch: hash-chain
  matching, dynamic-programming parse, and per-block dynamic Huffman codes
  (exact Huffman lengths, two parse iterations). The smallest stream wins;
  zlib level 6 and level 9 are kept as fallbacks.

Everything is a pure function of the input pixels, so two runs write
identical bytes.

## Practice-set results

On the kit's practice set (score 0–1,000,000; house baseline fixed-paeth
scores 420,399):

| instance | theme | bytes | scale bytes | points |
|----------|-------|------:|------------:|-------:|
| i001 | flat | 12,496 | 13,547 | 718 |
| i002 | rich | 52,273 | 55,063 | 700 |
| i003 | alpha | 99,846 | 107,892 | 716 |
| i004 | grey | 101,182 | 110,521 | 723 |
| i005 | flat | 16,552 | 18,669 | 742 |
| i006 | rich | 170,605 | 185,295 | 720 |
| i007 | alpha | 60,890 | 64,285 | 702 |
| i008 | grey | 24,322 | 26,807 | 728 |

**Total practice score: 718,786**, all 8 instances answered exactly.

## Run locally

```sh
mkdir -p out && MAKEFUN_INPUT_DIR=kit/practice/input MAKEFUN_OUTPUT_DIR=out node main.ts
```
