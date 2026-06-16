# BortleEstimator

A [PixInsight](https://pixinsight.com/) script that estimates **sky quality**
from a single calibrated light frame and prints to the Console:

- **Sky magnitude** — sky-background surface brightness in `mag/arcsec²` (the
  "SQM" / Sky Quality Meter value)
- **Bortle class** (1–9)
- Estimated naked-eye limiting magnitude (NELM)
- The magnitude **zero-point** used and where it came from
- An **image limiting magnitude** cross-check (robust faint-percentile of
  detected stars)

It is a port and re-purpose of the older `FindDimmestStar.js`, rewritten for the
**V8 JavaScript runtime** introduced in **PixInsight 1.9.4 "Lockhart"** and
packaged as a PixInsight **update repository**.

> **Requires PixInsight 1.9.4 or newer.** The script begins with `#engine v8`
> and calls `CoreApplication.ensureMinimumVersion(1, 9, 4)`. PixInsight 1.9.4
> replaced the legacy SpiderMonkey (`sm`) engine with V8; on recent builds
> (e.g. native Apple Silicon) the legacy engine is gone, so a script with no
> `#engine` directive fails with *"The legacy 'sm' JavaScript engine is not
> available in this PixInsight build."* This script targets V8 directly.

Example run (a plate-solved city-sky OSC stack — this reading was validated
against a known **Bortle 8** site):

```
============================================================
 BortleEstimator v1.2  —  sky quality from a light frame
============================================================
Image           : city_stack   6248 x 4176  (3 ch; photometry on channel 1)
WCS             : found — native astrometric solution (view properties)
Pixel scale     : 2.90 "/px   (source: WCS)
Detecting stars ... (native StarDetector)
Stars detected  : 1507
Calibrating zero-point against Gaia ...
  Field center    : RA 170.1566  Dec 13.1973   radius 3.170 deg
  Gaia sources    : 8981 (G 8..16)
  Matched anchors : 1530   (rejected: 14 saturated, 1 low-flux)
Zero-point      : 10.70   (source: Gaia DR3 (1353 anchors, scatter 0.16 mag))
------------------------------------------------------------
 Sky background  : 17.64 mag/arcsec^2     <-- SQM
 Bortle class    : 8   (City sky)
 Est. NELM       : 3.7
 Limiting mag    : 14.3 (image 95th-pct; depends on optics/exposure)
============================================================

>>> Sky magnitude : 17.64 mag/arcsec^2
>>> Bortle level  : 8 (City sky)
```

---

## Why "faintest star" ≠ sky quality

The original script reported the **faintest detected star** — that is your
*telescope's* limiting magnitude, which depends on aperture, exposure, tracking
and seeing. Sky quality (SQM) is instead a **surface-brightness** measurement of
the **sky background** in `mag/arcsec²`, and the Bortle scale is tied to that
surface brightness. They are different physical quantities.

BortleEstimator therefore computes the SQM from the sky background and reports
the faintest star only as a labelled cross-check (never converted to Bortle).

## How it works

1. **WCS / pixel scale** — reads the plate solution from the **native
   astrometric solution stored in view properties** (`PCL:AstrometricSolution:*`,
   PixInsight core 1.8.9-2+), falling back to FITS WCS keywords (`CD`/`CDELT`).
   This matters: a freshly-solved image in PixInsight carries its WCS in
   properties, **not** FITS keywords (those are written only when you save to
   FITS). Pixel scale comes from the WCS; FITS optics headers (`FOCALLEN`,
   `XPIXSZ`, `XBINNING`) are a display-only fallback — absolute SQM needs the WCS.
2. **Magnitude zero-point — auto-calibrated against Gaia DR3.** The script reads
   the WCS, queries the local **Gaia** catalogue (PixInsight's Gaia process) for
   the field, projects catalogue stars to pixels and matches them to detected
   stars, then takes a sigma-clipped robust zero-point
   `ZP = median( magG + 2.5·log10(flux) )` over the matched anchors.
3. **Sky background** `B` — a robust k-sigma-clipped median sampled on a grid
   over the central region (no slow full-image pixel loop).
4. **Surface brightness** — `SQM = (ZP − 2.5·log10(B)) + 5·log10(pixelScale)`.
5. **Bortle class** — looked up from the SQM (table below).
6. **NELM** — from the SQM via the Unihedron relation.

### Absolute SQM requires calibration — there is no way around it

Surface brightness in mag/arcsec² **cannot be recovered from pixel values
alone**: the flux→magnitude zero-point depends on your aperture, QE, exposure,
gain and filter, so it must be anchored to stars of *known* magnitude. This
script does that automatically from Gaia — but only if the image is
**plate-solved** and the **Gaia DR3 database is installed**. If it can't
calibrate (no WCS, no Gaia, or too few anchors matched), it prints
`CALIBRATION REQUIRED` with the specific reason and **does not invent a Bortle
class**. (Set `USE_MANUAL_ZP = true` to force a rough uncalibrated estimate from
`MANUAL_ZP`, clearly flagged `(approx)`.)

## Requirements for a good result

| Input | Needed for | How to get it |
| --- | --- | --- |
| Plate solution (WCS) | pixel scale **and** Gaia field query | `Script > Image Analysis > ImageSolver` |
| Local Gaia DR3 database | absolute zero-point | install via the **Gaia** process (same DB as SPCC) |
| Linear frame, no DBE/ABE | real sky-background pedestal | don't background-extract before measuring |

A **linear** frame with a **real background pedestal** is essential — running
DBE/ABE/GraXpert or pedestal-altering normalization makes `mag/arcsec²`
meaningless. Heavily nebula-filled frames bias the background bright (use the
central-crop / clipping options below, or a frame with real sky).

### Quick start

1. Open a **linear, calibrated** light or integration (no DBE/ABE).
2. **Plate-solve** it: `Script → Image Analysis → ImageSolver`.
3. Make sure the **Gaia DR3** database is installed (`Process → Gaia`, or the
   one you already use for SPCC).
4. Run BortleEstimator. It auto-calibrates against Gaia and prints the SQM +
   Bortle. If it prints `CALIBRATION REQUIRED`, the reason tells you which of
   the above is missing.

## Installation

### Option A — Manual install (no signing required, works today)

1. Clone or download this repository.
2. In PixInsight: **Script → Feature Scripts… → Add**, and select the folder
   `src/scripts/BortleEstimator`.
3. Click **OK**. The script appears under **Script → Image Analysis →
   BortleEstimator**.

Or just run it ad-hoc via **Script → Execute Script File…** and pick
`src/scripts/BortleEstimator/BortleEstimator.js`. It is a single self-contained
file — no companion files or `#include`s required.

### Option B — PixInsight update repository

1. In PixInsight: **Resources → Updates → Manage Repositories → Add**.
2. Repository URL:
   ```
   https://raw.githubusercontent.com/awitwicki/BortleEstimator/main/repository/
   ```
   (PixInsight fetches `…/repository/updates.xri`.)
3. **Resources → Updates → Check for Updates**, then install and restart.

> **Signing caveat.** PixInsight only *installs* update packages whose
> `updates.xri` is cryptographically **signed** with an RSA key whose
> certificate is registered with the PixInsight/PTeam. This repository ships a
> ready-to-fill `repository/updates.xri` template and a build script, but
> producing the signature requires a developer certificate **you** must obtain
> from the PixInsight team. Until then, use **Option A** — it needs no signing.

## Configuration

All tunables are documented `const`s at the top of
[`BortleEstimator.js`](src/scripts/BortleEstimator/BortleEstimator.js):

| Constant | Purpose |
| --- | --- |
| `PHOTOMETRY_CHANNEL` | `-1` = auto (green for colour/OSC, 0 for mono), or pick a channel |
| `STAR_SENSITIVITY`, `STAR_PEAK_RESPONSE`, `STAR_UPPER_LIMIT` | StarDetector tuning |
| `AP_R`, `SKY_R1`, `SKY_R2` | aperture-photometry radii (px) |
| `CENTRAL_CROP_FRACTION` | fraction of frame used for the background (avoid vignetting) |
| `SKY_CLIP_K`, `SKY_CLIP_ITERS` | background star/hot-pixel rejection |
| `GAIA_MAG_MIN`, `GAIA_MAG_MAX` | catalogue magnitude window for anchors (bright cut avoids saturation) |
| `MATCH_TOL_PX` | catalogue↔detected match tolerance (px) |
| `SATURATION_LEVEL` | reject anchors with a pixel above this (normalized) |
| `MIN_ANCHORS` | minimum matched Gaia anchors required to claim a result |
| `LIMIT_MAG_PERCENTILE` | robust faint percentile for the limiting-mag cross-check |
| `G_TO_V_OFFSET` | optional Gaia-G → visual band offset (mag) |
| `USE_MANUAL_ZP`, `MANUAL_ZP` | force an uncalibrated approximate estimate |
| `FOCALLEN_MM`, `PIXSIZE_UM`, `BINNING` | pixel-scale display overrides when no WCS |

## SQM → Bortle table

Approximate zenith correlation used by the script. The Bortle class is taken
**directly from the SQM**, not from NELM.

| Bortle | Description | SQM (mag/arcsec²) |
| ---: | --- | --- |
| 1 | Excellent dark-sky site | ≥ 21.7 |
| 2 | Typical truly dark site | 21.5 – 21.7 |
| 3 | Rural sky | 21.3 – 21.5 |
| 4 | Rural/suburban transition | 20.4 – 21.3 |
| 5 | Suburban sky | 19.1 – 20.4 |
| 6 | Bright suburban sky | 18.5 – 19.1 |
| 7 | Suburban/urban transition | 18.0 – 18.5 |
| 8 | City sky | 17.5 – 18.0 |
| 9 | Inner-city sky | < 17.5 |

> **Note on NELM.** The reported NELM uses the Unihedron "average observer"
> relation `NELM = 7.93 − 5·log10(10^(4.316 − SQM/5) + 1)`. It intentionally
> runs ~0.5–1 mag *below* the experienced-observer NELM values often paired with
> the Bortle scale, so don't be alarmed if (e.g.) a Bortle-1 sky reports
> NELM ≈ 6.6 here. The headline Bortle class comes from the SQM, not the NELM.

## Repository layout

```
src/scripts/BortleEstimator/
  BortleEstimator.js     the single, self-contained feature script (#engine v8)
repository/
  updates.xri            update-repository manifest (template — must be signed)
  BortleEstimator-1.0.0.zip   built package (regenerate with the tool below)
tools/
  build-package.sh       zips src/ into the package; prints sha1 + size for updates.xri
  selftest.js            Node verification of the math (no PixInsight needed)
```

## Development

The pure SQM/Bortle/NELM math lives in a clearly delimited
`BEGIN/END portable sky-quality math` block inside
[`BortleEstimator.js`](src/scripts/BortleEstimator/BortleEstimator.js). The test
harness **extracts that exact block** from the shipped file and verifies it under
Node.js — so the tested math is the math that runs in PixInsight, with no second
copy to drift:

```bash
node tools/selftest.js
```

Rebuild the update package and print the sha1/size to paste into `updates.xri`:

```bash
tools/build-package.sh 1.0.0
```

## References

- Sky Quality Meter (Unihedron) — SQM↔NELM conversion:
  <https://www.unihedron.com/projects/darksky/NELM2BCalc.html>
- John E. Bortle, *Introducing the Bortle Dark-Sky Scale*, Sky & Telescope (2001).
- PixInsight PJSR / StarDetector reference: <https://pixinsight.com/developer/>

## License

[MIT](LICENSE) © 2026 Andrew Witwicki
