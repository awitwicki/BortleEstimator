#engine v8
// ============================================================
// BortleEstimator.js — PixInsight Script  v1.3
//
// Estimates SKY QUALITY from a calibrated, PLATE-SOLVED light frame and
// prints to the Console (and summarizes in a modal GUI results dialog that
// stays open until dismissed):
//   • Sky background surface brightness  (mag/arcsec^2)  ← "SQM"
//   • Bortle dark-sky class (1–9)
//   • Estimated naked-eye limiting magnitude (NELM)
//   • Magnitude zero-point (auto-calibrated against the Gaia DR3 catalogue,
//     transformed from Gaia G to Johnson V — see below)
//   • Image limiting magnitude (robust faint percentile — cross-check)
//   • Measured FWHM (px and arcsec) and the aperture-photometry radii and
//     aperture correction derived from it
//
// HOW THE ABSOLUTE ZERO-POINT IS OBTAINED
//   Surface brightness in mag/arcsec^2 cannot be recovered from pixel values
//   alone — it must be anchored to stars of KNOWN magnitude. This script:
//     1. reads the WCS plate solution from the image header,
//     2. queries the local Gaia catalogue (the PixInsight Gaia process) for the
//        field of view,
//     3. detects stars and measures their FWHM (DynamicPSF Moffat fit, with a
//        second-moment fallback) to size the photometry apertures and derive
//        an aperture correction,
//     4. projects catalogue stars to pixel coordinates, matches them to
//        detected stars, and transforms each anchor's Gaia G magnitude to
//        Johnson V (gaiaGToV — Riello et al. 2021 / Gaia DR3 documentation),
//     5. derives a robust photometric zero-point in Johnson V,
//        ZP = median(magV + 2.5·log10(flux)) + aperture correction,
//     6. measures the sky background — over a user-selected region if the
//        region-selection dialog is used, otherwise the central 80% crop —
//        and converts it to SQM / Bortle.
//   If the image is NOT plate-solved, or the Gaia catalogue is unavailable, or
//   too few anchors match, NO Bortle class is claimed — diagnostics are printed
//   and calibration is requested. (Set USE_MANUAL_ZP=true to force an
//   uncalibrated approximate estimate.)
//
// REQUIREMENTS
//   • PixInsight 1.9.4+ (V8 engine; #engine v8 below).
//   • For auto-calibration: a WCS plate solution (Script > ImageSolver) AND the
//     local Gaia DR3 database installed (the same one SPCC uses).
//   • A LINEAR image with NO background extraction (no DBE/ABE/GraXpert) and no
//     normalization that alters the pedestal — the background pedestal must be
//     real sky.
//   • A single sub-frame (not a stack), zenith field, moonless dark sky,
//     UV/IR-cut filter, debayered/mono — see the region-selection dialog's
//     "Usage recommendations" panel for the full checklist.
//
// Ported & re-purposed from FindDimmestStar.js v2.1. Single self-contained file.
// Repo : https://github.com/awitwicki/PI-Scripts   (MIT)
// ============================================================

#feature-id    BortleEstimator : AW's scripts > BortleEstimator
#feature-info  Estimates sky-background surface brightness (mag/arcsec^2) and \
Bortle class from a plate-solved light frame, auto-calibrated against Gaia DR3. \
Requires PixInsight 1.9.4+ (V8 engine).

#include <pjsr/TextAlign.jsh>
#include <pjsr/UndoFlag.jsh>
#include <pjsr/StdCursor.jsh>
#include <pjsr/ButtonCodes.jsh>
#include <pjsr/DataType.jsh>

CoreApplication.ensureMinimumVersion( 1, 9, 4 );

// ============================================================
// ===== BEGIN portable sky-quality math (tested by tools/selftest.js) =====
// Pure functions only — NO PixInsight globals. tools/selftest.js extracts this
// exact block and verifies it under Node.js, so the shipped math is the tested
// math. Keep it free of engine-specific APIs.
// ============================================================

var D2R = Math.PI / 180;
var R2D = 180 / Math.PI;

// log10 shim (harmless on V8, which has Math.log10).
function safeLog10( x ) {
   return Math.log10 ? Math.log10( x ) : Math.log( x ) / Math.LN10;
}

// Median of a plain Array (non-destructive).
function median( arr ) {
   if ( arr.length === 0 ) return 0;
   let s = arr.slice().sort( function( a, b ){ return a - b; } );
   let m = Math.floor( s.length / 2 );
   return ( s.length % 2 ) ? s[m] : ( s[m-1] + s[m] ) * 0.5;
}

// Median Absolute Deviation about a center (default = median).
function mad( arr, center ) {
   if ( arr.length === 0 ) return 0;
   let c = ( center === undefined ) ? median( arr ) : center;
   let dev = new Array( arr.length );
   for ( let i = 0; i < arr.length; ++i )
      dev[i] = Math.abs( arr[i] - c );
   return median( dev );
}

// Percentile (0..1) of a plain Array (non-destructive, nearest-rank).
function percentile( arr, p ) {
   if ( arr.length === 0 ) return 0;
   let s = arr.slice().sort( function( a, b ){ return a - b; } );
   let idx = Math.min( s.length - 1, Math.max( 0, Math.round( p * (s.length - 1) ) ) );
   return s[idx];
}

// Robust zero-point: sigma-clipped median of per-anchor ZP values.
// Returns { zp, n, scatter } (scatter = 1.4826·MAD of survivors).
function robustZeroPoint( zps, clipK, clipIters ) {
   let v = zps.slice();
   let z = median( v );
   for ( let it = 0; it < clipIters; ++it ) {
      let sigma = mad( v, z ) * 1.4826;
      if ( sigma <= 0 ) break;
      let kept = [];
      for ( let i = 0; i < v.length; ++i )
         if ( Math.abs( v[i] - z ) <= clipK * sigma ) kept.push( v[i] );
      if ( kept.length < 4 || kept.length === v.length ) { v = kept.length ? kept : v; break; }
      v = kept;
      z = median( v );
   }
   return { zp: z, n: v.length, scatter: mad( v, z ) * 1.4826 };
}

// Gaia DR3 G -> Johnson V photometric transformation.
//   G - V = c0 + c1*x + c2*x^2 + c3*x^3,   x = BP - RP
// Coefficients from the official Gaia DR3 archive documentation (Table 5.9,
// "Photometric relationships with other photometric systems", based on the
// EDR3 passband calibration of Riello et al. 2021, A&A 649, A3):
//   c0=-0.02704  c1=0.01424  c2=-0.2156  c3=0.01426
//   valid range -0.5 < BP-RP < 5.0, rms ~0.030 mag.
// Returns NaN if any input is non-finite (missing/invalid Gaia photometry) —
// callers must treat NaN as "skip this anchor", never silently zero it.
var GAIA_G_MINUS_V_COEFFS = [ -0.02704, 0.01424, -0.2156, 0.01426 ];
function gaiaGToV( magG, magBP, magRP ) {
   if ( !isFinite( magG ) || !isFinite( magBP ) || !isFinite( magRP ) )
      return NaN;
   let x = magBP - magRP;
   let c = GAIA_G_MINUS_V_COEFFS;
   let gMinusV = c[0] + x * ( c[1] + x * ( c[2] + x * c[3] ) );
   return magG - gMinusV;
}

// ── FWHM measurement + PSF-derived aperture-photometry math ──────────

// Gaussian FWHM from a fitted sigma (px).
function gaussianFWHM( sigma ) {
   return 2 * Math.sqrt( 2 * Math.LN2 ) * sigma;
}

// Fraction of a circular Gaussian PSF's total flux enclosed within radius r.
function gaussianEnclosedFraction( r, sigma ) {
   if ( !( sigma > 0 ) ) return 1;
   return 1 - Math.exp( -( r * r ) / ( 2 * sigma * sigma ) );
}

// Moffat FWHM from the fitted core-width parameter alpha (px) and shape
// exponent beta:  FWHM = 2*alpha*sqrt(2^(1/beta) - 1).
function moffatFWHM( alpha, beta ) {
   return 2 * alpha * Math.sqrt( Math.pow( 2, 1 / beta ) - 1 );
}

// Fraction of a circular Moffat PSF's total flux enclosed within radius r:
//   F(r)/F(inf) = 1 - (1 + (r/alpha)^2)^(1-beta)
function moffatEnclosedFraction( r, alpha, beta ) {
   if ( !( alpha > 0 ) ) return 1;
   return 1 - Math.pow( 1 + ( r / alpha ) * ( r / alpha ), 1 - beta );
}

// Aperture correction (mag) to ADD to a zero-point measured with an
// aperture that only captures `fraction` of a star's total flux. Invalid
// fractions (<=0 or >1) return 0 — i.e. no correction is applied.
function apertureCorrectionMag( fraction ) {
   if ( !( fraction > 0 ) || fraction > 1 ) return 0;
   return -2.5 * safeLog10( fraction );
}

// Aperture radii (px) derived from the measured median FWHM:
//   AP_R = round(2.5*FWHM), clamped to [minAP,maxAP]; SKY_R1 = AP_R+3;
//   SKY_R2 = SKY_R1+5.
function deriveApertureRadii( medianFWHM, minAP, maxAP ) {
   let apR = Math.max( minAP, Math.min( maxAP, Math.round( 2.5 * medianFWHM ) ) );
   return { apR: apR, skyR1: apR + 3, skyR2: apR + 3 + 5 };
}

// Flux-weighted second-moment FWHM estimate (Gaussian assumption) from a
// small background-subtracted pixel patch — the fallback path when
// DynamicPSF is unavailable or fails to fit. `patch` is a flat row-major
// array of length w*h; samples at or below 0 contribute no weight. Returns
// null if there isn't enough positive signal for a stable estimate.
function secondMomentFWHM( patch, w, h ) {
   let sum = 0, sumX = 0, sumY = 0;
   for ( let y = 0; y < h; ++y )
      for ( let x = 0; x < w; ++x ) {
         let v = patch[ y * w + x ];
         if ( v <= 0 ) continue;
         sum += v; sumX += v * x; sumY += v * y;
      }
   if ( sum <= 0 ) return null;
   let cx = sumX / sum, cy = sumY / sum;
   let sumXX = 0, sumYY = 0;
   for ( let y = 0; y < h; ++y )
      for ( let x = 0; x < w; ++x ) {
         let v = patch[ y * w + x ];
         if ( v <= 0 ) continue;
         let dx = x - cx, dy = y - cy;
         sumXX += v * dx * dx;
         sumYY += v * dy * dy;
      }
   let varX = sumXX / sum, varY = sumYY / sum;
   if ( !( varX > 0 ) || !( varY > 0 ) ) return null;
   let sigma = Math.sqrt( Math.sqrt( varX ) * Math.sqrt( varY ) );
   return gaussianFWHM( sigma );
}

// SQM (zenith) → Bortle class. Descending lower-bound thresholds (mag/arcsec^2).
const BORTLE_TABLE = [
   { min: 21.7,      cls: 1, label: "Excellent dark-sky site"   },
   { min: 21.5,      cls: 2, label: "Typical truly dark site"   },
   { min: 21.3,      cls: 3, label: "Rural sky"                  },
   { min: 20.4,      cls: 4, label: "Rural/suburban transition" },
   { min: 19.1,      cls: 5, label: "Suburban sky"              },
   { min: 18.5,      cls: 6, label: "Bright suburban sky"       },
   { min: 18.0,      cls: 7, label: "Suburban/urban transition" },
   { min: 17.5,      cls: 8, label: "City sky"                  },
   { min: -Infinity, cls: 9, label: "Inner-city sky"           }
];

function sqmToBortle( sqm ) {
   for ( let i = 0; i < BORTLE_TABLE.length; ++i )
      if ( sqm >= BORTLE_TABLE[i].min )
         return { cls: BORTLE_TABLE[i].cls, label: BORTLE_TABLE[i].label };
   return { cls: 9, label: "Inner-city sky" };
}

// SQM → naked-eye limiting magnitude (Unihedron "average observer").
function sqmToNELM( sqm ) {
   return 7.93 - 5 * safeLog10( Math.pow( 10, 4.316 - sqm / 5 ) + 1 );
}

// Per-pixel sky magnitude:  m_pix = ZP − 2.5·log10(B)
function perPixelMag( zeroPoint, background ) {
   return zeroPoint - 2.5 * safeLog10( background );
}

// Surface brightness (SQM), mag/arcsec^2:
//   SQM = m_pix + 5·log10(pixelScale)   [pixelScale in arcsec/px]
function surfaceBrightness( zeroPoint, background, pixelScaleArcsec ) {
   return perPixelMag( zeroPoint, background )
        + 5 * safeLog10( pixelScaleArcsec );
}

// ── WCS (TAN/gnomonic) — pure, given a parsed wcs object ─────
// wcs = { crval1, crval2, crpix1, crpix2, cd11, cd12, cd21, cd22 }
// Build wcs from an UPPERCASE keyword dictionary (CD matrix or CDELT+CROTA2).
function buildWCS( d ) {
   if ( d["CRVAL1"] === undefined || d["CRVAL2"] === undefined ||
        d["CRPIX1"] === undefined || d["CRPIX2"] === undefined )
      return null;
   let w = {
      crval1: parseFloat( d["CRVAL1"] ),
      crval2: parseFloat( d["CRVAL2"] ),
      crpix1: parseFloat( d["CRPIX1"] ),
      crpix2: parseFloat( d["CRPIX2"] )
   };
   if ( d["CD1_1"] !== undefined ) {
      w.cd11 = parseFloat( d["CD1_1"] );
      w.cd12 = parseFloat( d["CD1_2"] || "0" );
      w.cd21 = parseFloat( d["CD2_1"] || "0" );
      w.cd22 = parseFloat( d["CD2_2"] );
   } else if ( d["CDELT1"] !== undefined ) {
      let cdelt1 = parseFloat( d["CDELT1"] );
      let cdelt2 = parseFloat( d["CDELT2"] || d["CDELT1"] );
      let crota  = parseFloat( d["CROTA2"] || "0" ) * D2R;
      w.cd11 =  cdelt1 * Math.cos( crota );
      w.cd12 = -cdelt2 * Math.sin( crota );
      w.cd21 =  cdelt1 * Math.sin( crota );
      w.cd22 =  cdelt2 * Math.cos( crota );
   } else {
      return null;
   }
   if ( ![ w.crval1, w.crval2, w.crpix1, w.crpix2,
           w.cd11, w.cd12, w.cd21, w.cd22 ].every( isFinite ) )
      return null;
   return w;
}

// Pixel scale (arcsec/px) from a wcs object.
function pixelScaleFromWCSObj( w ) {
   let det = Math.abs( w.cd11 * w.cd22 - w.cd12 * w.cd21 );  // deg^2/px
   if ( !isFinite( det ) || det <= 0 ) return null;
   return Math.sqrt( det ) * 3600;
}

// Pixel (0-based) → { ra, dec } in degrees. TAN deprojection.
function pixelToRaDec( w, px, py ) {
   let dx = (px + 1) - w.crpix1;
   let dy = (py + 1) - w.crpix2;
   let xi  = (w.cd11 * dx + w.cd12 * dy) * D2R;   // radians
   let eta = (w.cd21 * dx + w.cd22 * dy) * D2R;
   let ra0 = w.crval1 * D2R, dec0 = w.crval2 * D2R;
   let denom = Math.cos( dec0 ) - eta * Math.sin( dec0 );
   let ra  = ra0 + Math.atan2( xi, denom );
   let dec = Math.atan2( eta * Math.cos( dec0 ) + Math.sin( dec0 ),
                         Math.sqrt( xi*xi + denom*denom ) );
   ra *= R2D; dec *= R2D;
   ra = ((ra % 360) + 360) % 360;
   return { ra: ra, dec: dec };
}

// { ra, dec } in degrees → pixel (0-based) { x, y }, or null if behind plane.
function raDecToPixel( w, ra, dec ) {
   let ra_r = ra * D2R, dec_r = dec * D2R;
   let ra0 = w.crval1 * D2R, dec0 = w.crval2 * D2R;
   let dra = ra_r - ra0;
   let cosc = Math.sin( dec0 ) * Math.sin( dec_r )
            + Math.cos( dec0 ) * Math.cos( dec_r ) * Math.cos( dra );
   if ( cosc <= 0 ) return null;
   let xi  = ( Math.cos( dec_r ) * Math.sin( dra ) / cosc ) * R2D;            // deg
   let eta = ( ( Math.cos( dec0 ) * Math.sin( dec_r )
              - Math.sin( dec0 ) * Math.cos( dec_r ) * Math.cos( dra ) ) / cosc ) * R2D;
   let det = w.cd11 * w.cd22 - w.cd12 * w.cd21;
   if ( det === 0 ) return null;
   let dx = (  w.cd22 * xi - w.cd12 * eta ) / det;
   let dy = ( -w.cd21 * xi + w.cd11 * eta ) / det;
   return { x: (w.crpix1 + dx) - 1, y: (w.crpix2 + dy) - 1 };
}

// Angular separation (deg) between two equatorial coords (haversine).
function angularSepDeg( ra1, dec1, ra2, dec2 ) {
   let p1 = dec1 * D2R, p2 = dec2 * D2R;
   let dp = (dec2 - dec1) * D2R, dl = (ra2 - ra1) * D2R;
   let a = Math.sin( dp/2 )*Math.sin( dp/2 )
         + Math.cos( p1 )*Math.cos( p2 )*Math.sin( dl/2 )*Math.sin( dl/2 );
   return 2 * Math.atan2( Math.sqrt( a ), Math.sqrt( 1 - a ) ) * R2D;
}

// ============================================================
// ===== END portable sky-quality math =====
// ============================================================


// ============================================================
//  CONFIGURATION  — edit these constants to taste
// ============================================================

// — Photometry channel: -1 = auto (green for colour/OSC, 0 for mono) —
const PHOTOMETRY_CHANNEL = -1;

// — StarDetector tuning —
const STAR_SENSITIVITY   = 0.50;  // higher = detect fainter stars
const STAR_PEAK_RESPONSE = 0.80;
const STAR_UPPER_LIMIT   = 1.00;

// — Aperture photometry radii (pixels) — DEFAULTS ONLY. Overridden after the
// FWHM measurement step (measureFWHM / deriveApertureRadii, see below); these
// values are used only as a last-resort fallback if that step fails outright.
let AP_R   = 6;                   // star aperture radius
let SKY_R1 = 9;                   // inner sky-annulus radius
let SKY_R2 = 14;                  // outer sky-annulus radius

// — FWHM measurement (DynamicPSF Moffat fit; second-moment fallback) —
const FWHM_SAMPLE_STARS  = 80;    // ~50-100 medium-brightness stars sampled for PSF fitting
const FWHM_MIN_FITTED    = 8;     // need at least this many good fits to trust the median
const FWHM_MOFFAT_BETA   = 4;     // Moffat beta shape parameter (PixInsight's common default)
const FWHM_MAD_MAX       = 0.1;   // reject DynamicPSF fits with mad above this (as in FWHMEccentricity.js)
const AP_R_MIN = 4, AP_R_MAX = 20; // clamp for the FWHM-derived aperture radius

// — Sky-background estimator (robust k-sigma clipped median) —
const CENTRAL_CROP_FRACTION = 0.80;   // fallback when the region dialog is cancelled/skipped
const SKY_CLIP_K            = 3.0;
const SKY_CLIP_ITERS        = 3;
const SKY_MAX_SAMPLES_AXIS  = 200; // ≤ ~40k samples — no freeze

// — Region-selection dialog (Task 3) —
const REGION_DEFAULT_SIZE = 1024;              // default square region side, full-res px
const REGION_MIN_SIZE     = 128;
const REGION_MAX_SIZE     = 8192;
const REGION_SIZE_STEP    = 128;
const REGION_SIZE_PRESETS = [ 512, 1024, 2048 ];
const PREVIEW_MAX_DIM     = 1000;              // longest preview-bitmap side, px
const STF_SHADOWS_CLIP    = -1.25;             // display-only auto-stretch (Conejero AutoSTF)
const STF_TARGET_BKG      = 0.25;
const SETTINGS_KEY_SKIP_REGION_DIALOG = "BortleEstimator/skipRegionDialog";

// — Gaia auto-calibration —
const GAIA_MAG_MIN     = 8.0;     // skip stars brighter than this (saturation)
const GAIA_MAG_MAX     = 16.0;    // faint limit of catalogue query
const GAIA_SOURCE_LIMIT = 500000;
const FIELD_RADIUS_MARGIN = 1.05; // query a little beyond the corners
const MATCH_TOL_PX     = 3.0;     // catalogue↔detected match tolerance
const SATURATION_LEVEL = 0.92;    // reject anchors with a pixel above this (normalized)
const MIN_ANCHORS      = 8;       // need at least this many matched anchors
const ZP_CLIP_K        = 3.0;     // sigma-clip for zero-point
const ZP_CLIP_ITERS    = 3;
const GAIA_BP_RP_MIN   = 0.0;     // colour-range guard for G->V anchors (BP-RP)
const GAIA_BP_RP_MAX   = 2.5;     // stays within the well-behaved core of the transform

// — Limiting-magnitude cross-check —
const LIMIT_MAG_PERCENTILE = 0.95; // robust faint percentile (avoids single outliers)
const FLUX_FLOOR           = 1e-7; // fluxes at/below this are treated as noise

// — Manual fallback (uncalibrated; only if you opt in) —
const USE_MANUAL_ZP = false;      // true = skip Gaia, use MANUAL_ZP, flag "approx"
const MANUAL_ZP     = 20.0;

// — Pixel-scale display fallback (used only if no WCS; SQM still needs WCS) —
const FOCALLEN_MM = 0;   // 0 = from header (FOCALLEN)
const PIXSIZE_UM  = 0;   // 0 = from header (XPIXSZ/PIXSIZE)
const BINNING     = 0;   // 0 = from header (XBINNING), default 1

// ============================================================
//  Logging helper
// ============================================================
function log( msg ) {
   Console.writeln( msg );
   Console.flush();
}

// ============================================================
//  Keyword dictionary (UPPERCASE name → trimmed string value)
// ============================================================
function keywordDict( win ) {
   let kw = win.keywords;
   let d = {};
   for ( let i = 0; i < kw.length; ++i ) {
      let nm = kw[i].name.trim().toUpperCase();
      let vl = String( kw[i].value ).trim().replace( /'/g, "" ).trim();
      d[ nm ] = vl;
   }
   return d;
}

function trySet( obj, name, value ) {
   try { obj[ name ] = value; } catch ( e ) { /* property not on this build */ }
}

// Choose the photometry channel.
function chooseChannel( image ) {
   if ( PHOTOMETRY_CHANNEL >= 0 )
      return Math.min( PHOTOMETRY_CHANNEL, image.numberOfChannels - 1 );
   return image.numberOfChannels >= 3 ? 1 /*green ≈ V*/ : 0;
}

// ============================================================
//  Aperture photometry → { flux, peak, n }  (background-subtracted)
// ============================================================
function aperturePhotometry( image, cx, cy, apR, skyR1, skyR2, ch ) {
   let W = image.width, H = image.height;
   let x0 = Math.max( 0, Math.floor( cx - skyR2 ) );
   let x1 = Math.min( W - 1, Math.ceil( cx + skyR2 ) );
   let y0 = Math.max( 0, Math.floor( cy - skyR2 ) );
   let y1 = Math.min( H - 1, Math.ceil( cy + skyR2 ) );

   let starSum = 0, starN = 0, peak = 0, skyBuf = [];
   for ( let y = y0; y <= y1; ++y )
      for ( let x = x0; x <= x1; ++x ) {
         let dx = x - cx, dy = y - cy;
         let r = Math.sqrt( dx*dx + dy*dy );
         let v = image.sample( x, y, ch );
         if ( r <= apR ) { starSum += v; ++starN; if ( v > peak ) peak = v; }
         else if ( r >= skyR1 && r <= skyR2 ) skyBuf.push( v );
      }
   if ( starN === 0 ) return { flux: 0, peak: peak, n: 0 };
   let flux = starSum - median( skyBuf ) * starN;
   return { flux: flux, peak: peak, n: starN };
}

// ============================================================
//  Star detection (native StarDetector)
// ============================================================
function detectStars( image ) {
   let sd = new StarDetector();
   trySet( sd, "sensitivity",  STAR_SENSITIVITY );
   trySet( sd, "peakResponse", STAR_PEAK_RESPONSE );
   trySet( sd, "upperLimit",   STAR_UPPER_LIMIT );
   let stars = sd.stars( image );
   return stars || [];
}

// ============================================================
//  FWHM measurement — DynamicPSF Moffat4 fit on a random subsample of
//  medium-brightness, non-saturated stars, with a second-moment (Gaussian)
//  fallback if DynamicPSF is unavailable or fails to produce enough fits.
//  Follows the same views/stars/psf table protocol as the bundled
//  FWHMEccentricity.js script.
// ============================================================

// Pick up to `count` candidate star indices from the medium-brightness band
// (35th-85th flux percentile — skips both the faintest, low-S/N detections
// and the brightest, likely-saturated ones), screened for a non-saturated
// central pixel, in random order.
function selectFWHMCandidates( stars, image, ch, count ) {
   let idx = [];
   for ( let i = 0; i < stars.length; ++i )
      if ( isFinite( stars[i].flux ) && stars[i].flux > 0 )
         idx.push( i );
   idx.sort( function( a, b ){ return stars[a].flux - stars[b].flux; } );
   let lo = Math.floor( idx.length * 0.35 );
   let hi = Math.floor( idx.length * 0.85 );
   let band = idx.slice( lo, hi );
   for ( let i = band.length - 1; i > 0; --i ) {
      let j = Math.floor( Math.random() * ( i + 1 ) );
      let t = band[i]; band[i] = band[j]; band[j] = t;
   }
   let W = image.width, H = image.height;
   let picked = [];
   for ( let k = 0; k < band.length && picked.length < count; ++k ) {
      let s = stars[ band[k] ];
      let px = Math.round( s.pos.x ), py = Math.round( s.pos.y );
      if ( px < 0 || py < 0 || px >= W || py >= H ) continue;
      if ( image.sample( px, py, ch ) >= SATURATION_LEVEL ) continue;
      picked.push( band[k] );
   }
   return picked;
}

// DynamicPSF Moffat4 (beta=4) fit. Returns { fwhm, alpha, n, method } (px)
// or null if the process is unavailable, throws, or yields too few good
// fits (mad < FWHM_MAD_MAX, deduplicated by star index — same protocol as
// FWHMEccentricity.js).
function fitFWHMWithDynamicPSF( win, stars, indices ) {
   if ( typeof DynamicPSF === "undefined" ) return null;
   try {
      let dpsf = new DynamicPSF;
      trySet( dpsf, "autoPSF",       false );
      trySet( dpsf, "circularPSF",   false );
      trySet( dpsf, "gaussianPSF",   false );
      trySet( dpsf, "moffatPSF",     false );
      trySet( dpsf, "moffat10PSF",   false );
      trySet( dpsf, "moffat8PSF",    false );
      trySet( dpsf, "moffat6PSF",    false );
      trySet( dpsf, "moffat4PSF",    true );   // beta = FWHM_MOFFAT_BETA
      trySet( dpsf, "moffat25PSF",   false );
      trySet( dpsf, "moffat15PSF",   false );
      trySet( dpsf, "lorentzianPSF", false );
      trySet( dpsf, "regenerate",    true );

      dpsf.views = [ [ win.mainView.id ] ];

      let rows = [];
      for ( let k = 0; k < indices.length; ++k ) {
         let s = stars[ indices[k] ];
         let r = Math.max( 3, Math.ceil( Math.sqrt( s.size ) ) );
         rows.push( [ 0, 0, DynamicPSF.Star_DetectedOk,
                      s.pos.x - r, s.pos.y - r, s.pos.x + r, s.pos.y + r,
                      s.pos.x, s.pos.y ] );
      }
      if ( rows.length === 0 ) return null;
      dpsf.stars = rows;

      if ( !dpsf.executeGlobal() ) return null;

      let psfTable = dpsf.psf;
      if ( !psfTable || psfTable.length === 0 ) return null;

      let fwhms = [], alphas = [], seen = {};
      for ( let i = 0; i < psfTable.length; ++i ) {
         let row = psfTable[i];
         if ( row[ DynamicPSF.psf_status ] !== DynamicPSF.PSF_FittedOk ) continue;
         if ( !( row[ DynamicPSF.psf_mad ] < FWHM_MAD_MAX ) ) continue;
         let starIx = row[ DynamicPSF.psf_starIndex ];
         if ( seen[ starIx ] ) continue;
         seen[ starIx ] = true;
         let alpha = Math.sqrt( row[ DynamicPSF.psf_sx ] * row[ DynamicPSF.psf_sy ] );
         let fwhm = moffatFWHM( alpha, FWHM_MOFFAT_BETA );
         if ( isFinite( fwhm ) && fwhm > 0 && isFinite( alpha ) && alpha > 0 ) {
            fwhms.push( fwhm ); alphas.push( alpha );
         }
      }
      if ( fwhms.length < FWHM_MIN_FITTED ) return null;
      return { fwhm: median( fwhms ), alpha: median( alphas ), n: fwhms.length,
               method: "DynamicPSF (Moffat, beta=" + FWHM_MOFFAT_BETA + ")" };
   } catch ( e ) {
      log( "  WARNING: DynamicPSF fit threw — " + ( e && e.message ? e.message : String( e ) ) );
      return null;
   }
}

// Second-moment (Gaussian) FWHM fallback, using each star's own local
// background (StarData.bkg) — no dependency on DynamicPSF at all.
function fitFWHMBySecondMoment( image, ch, stars, indices ) {
   let R = 12, side = 2 * R + 1;
   let W = image.width, H = image.height;
   let fwhms = [];
   for ( let k = 0; k < indices.length; ++k ) {
      let s = stars[ indices[k] ];
      let cx = Math.round( s.pos.x ), cy = Math.round( s.pos.y );
      let x0 = cx - R, y0 = cy - R;
      if ( x0 < 0 || y0 < 0 || x0 + side > W || y0 + side > H ) continue;
      let bkg = isFinite( s.bkg ) ? s.bkg : 0;
      let patch = new Array( side * side );
      for ( let y = 0; y < side; ++y )
         for ( let x = 0; x < side; ++x )
            patch[ y * side + x ] = image.sample( x0 + x, y0 + y, ch ) - bkg;
      let f = secondMomentFWHM( patch, side, side );
      if ( f !== null && isFinite( f ) && f > 0 ) fwhms.push( f );
   }
   if ( fwhms.length < FWHM_MIN_FITTED ) return null;
   return { fwhm: median( fwhms ), n: fwhms.length, method: "second-moment estimate (Gaussian, fallback)" };
}

// Orchestrator. Returns:
//   { ok:true,  fwhm, n, method, model:"moffat", alpha, beta } (DynamicPSF), or
//   { ok:true,  fwhm, n, method, model:"gaussian", sigma }     (fallback), or
//   { ok:false, reason }
function measureFWHM( image, win, ch, stars ) {
   let candidates = selectFWHMCandidates( stars, image, ch, FWHM_SAMPLE_STARS );
   log( "  Candidates      : " + candidates.length
        + " medium-brightness, non-saturated stars sampled (of " + stars.length + " detected)" );
   if ( candidates.length < FWHM_MIN_FITTED )
      return { ok: false, reason: "too few usable candidate stars (" + candidates.length
                                   + ", need " + FWHM_MIN_FITTED + ")" };

   let dyn = fitFWHMWithDynamicPSF( win, stars, candidates );
   if ( dyn )
      return { ok: true, fwhm: dyn.fwhm, n: dyn.n, method: dyn.method,
               model: "moffat", alpha: dyn.alpha, beta: FWHM_MOFFAT_BETA };

   log( "  DynamicPSF unavailable or failed — falling back to a second-moment FWHM estimate." );
   let mom = fitFWHMBySecondMoment( image, ch, stars, candidates );
   if ( mom )
      return { ok: true, fwhm: mom.fwhm, n: mom.n, method: mom.method,
               model: "gaussian", sigma: mom.fwhm / ( 2 * Math.sqrt( 2 * Math.LN2 ) ) };

   return { ok: false, reason: "both DynamicPSF and the second-moment fallback failed to produce enough usable fits" };
}

// ============================================================
//  Robust sky background (k-sigma clipped median over a grid).
//  robustSkyStatsInRect does the actual work over an arbitrary pixel
//  rectangle; skyBackground (whole-frame central crop) and
//  skyBackgroundInRegion (user-selected region, Task 3 dialog) are thin
//  wrappers so both paths share one implementation.
//  Returns { bkg, sigma, n }
// ============================================================
function robustSkyStatsInRect( image, ch, x0, y0, x1, y1 ) {
   let stepX = Math.max( 1, Math.floor( (x1 - x0) / SKY_MAX_SAMPLES_AXIS ) );
   let stepY = Math.max( 1, Math.floor( (y1 - y0) / SKY_MAX_SAMPLES_AXIS ) );

   let vals = [];
   for ( let y = y0; y < y1; y += stepY )
      for ( let x = x0; x < x1; x += stepX )
         vals.push( image.sample( x, y, ch ) );

   let b = median( vals );
   for ( let it = 0; it < SKY_CLIP_ITERS; ++it ) {
      let s = mad( vals, b ) * 1.4826;
      if ( s <= 0 ) break;
      let hi = b + SKY_CLIP_K * s, lo = b - SKY_CLIP_K * s;
      let kept = [];
      for ( let i = 0; i < vals.length; ++i )
         if ( vals[i] >= lo && vals[i] <= hi ) kept.push( vals[i] );
      if ( kept.length < 16 ) break;
      vals = kept; b = median( vals );
   }
   return { bkg: b, sigma: mad( vals, b ) * 1.4826, n: vals.length };
}

function skyBackground( image, ch ) {
   let W = image.width, H = image.height;
   let mx = Math.floor( W * (1 - CENTRAL_CROP_FRACTION) / 2 );
   let my = Math.floor( H * (1 - CENTRAL_CROP_FRACTION) / 2 );
   return robustSkyStatsInRect( image, ch, mx, my, W - mx, H - my );
}

// rect = { x0, y0, x1, y1 } in full-resolution 0-based pixel coordinates
// (x1/y1 exclusive), already clamped to the image bounds by the caller.
function skyBackgroundInRegion( image, ch, rect ) {
   return robustSkyStatsInRect( image, ch, rect.x0, rect.y0, rect.x1, rect.y1 );
}

// ============================================================
//  Pixel-scale display fallback from FITS optics headers
// ============================================================
function pixelScaleFromHeaders( d ) {
   let foc = FOCALLEN_MM > 0 ? FOCALLEN_MM : parseFloat( d["FOCALLEN"] );
   let pix = PIXSIZE_UM  > 0 ? PIXSIZE_UM  :
             parseFloat( d["XPIXSZ"] !== undefined ? d["XPIXSZ"] : d["PIXSIZE"] );
   let bin = BINNING > 0 ? BINNING :
             ( d["XBINNING"] !== undefined ? parseFloat( d["XBINNING"] ) : 1 );
   if ( !isFinite( foc ) || !isFinite( pix ) || foc <= 0 || pix <= 0 ) return null;
   if ( !isFinite( bin ) || bin <= 0 ) bin = 1;
   return 206.265 * ( pix * bin ) / foc;
}

// ============================================================
//  Native astrometric solution from VIEW PROPERTIES.
//  Since PixInsight core 1.8.9-2 the WCS lives in properties, not FITS
//  keywords (those are only written when saving to FITS). Read them and
//  build the same plain { crval1.. cd22 } object buildWCS() produces.
// ============================================================
function vec2( p ) {
   if ( p == null ) return null;
   if ( typeof p.at === "function" ) return [ p.at( 0 ), p.at( 1 ) ];
   if ( p.length >= 2 ) return [ p[0], p[1] ];
   return null;
}
function mat22( L ) {
   if ( L == null ) return null;
   if ( typeof L.at === "function" ) return [ L.at(0,0), L.at(0,1), L.at(1,0), L.at(1,1) ];
   if ( L.length >= 4 ) return [ L[0], L[1], L[2], L[3] ];   // row-major fallback
   return null;
}
function wcsFromProperties( view ) {
   let P = "PCL:AstrometricSolution:";
   try {
      if ( !view.hasProperty || !view.hasProperty( P + "ReferenceCelestialCoordinates" )
                             || !view.hasProperty( P + "ReferenceImageCoordinates" )
                             || !view.hasProperty( P + "LinearTransformationMatrix" ) )
         return null;
      let cc = vec2(  view.propertyValue( P + "ReferenceCelestialCoordinates" ) );
      let ic = vec2(  view.propertyValue( P + "ReferenceImageCoordinates" ) );
      let L  = mat22( view.propertyValue( P + "LinearTransformationMatrix" ) );
      if ( !cc || !ic || !L ) return null;
      let w = { crval1: cc[0], crval2: cc[1], crpix1: ic[0], crpix2: ic[1],
                cd11: L[0], cd12: L[1], cd21: L[2], cd22: L[3] };
      if ( view.hasProperty( P + "ProjectionSystem" ) )
         w.projection = view.propertyValue( P + "ProjectionSystem" );
      if ( ![ w.crval1, w.crval2, w.crpix1, w.crpix2,
              w.cd11, w.cd12, w.cd21, w.cd22 ].every( isFinite ) )
         return null;
      return w;
   } catch ( e ) {
      return null;
   }
}

// Resolve a WCS: native properties first, then FITS keywords.
// Returns { wcs, source } or { wcs:null }.
function resolveWCS( view, d ) {
   let w = wcsFromProperties( view );
   if ( w ) return { wcs: w, source: "native astrometric solution (view properties)" };
   w = buildWCS( d );
   if ( w ) return { wcs: w, source: "FITS WCS keywords" };
   return { wcs: null };
}

// ============================================================
//  Spatial grid over detected stars (for fast catalogue matching)
// ============================================================
function buildStarGrid( stars, cell ) {
   let grid = {};
   for ( let i = 0; i < stars.length; ++i ) {
      let cx = Math.floor( stars[i].pos.x / cell );
      let cy = Math.floor( stars[i].pos.y / cell );
      let key = cx + "_" + cy;
      ( grid[key] || ( grid[key] = [] ) ).push( i );
   }
   return { grid: grid, cell: cell };
}

function nearestStar( g, stars, x, y, tol ) {
   let cx = Math.floor( x / g.cell ), cy = Math.floor( y / g.cell );
   let best = -1, bestD2 = tol * tol;
   for ( let ox = -1; ox <= 1; ++ox )
      for ( let oy = -1; oy <= 1; ++oy ) {
         let arr = g.grid[ (cx+ox) + "_" + (cy+oy) ];
         if ( !arr ) continue;
         for ( let k = 0; k < arr.length; ++k ) {
            let si = arr[k];
            let dx = stars[si].pos.x - x, dy = stars[si].pos.y - y;
            let d2 = dx*dx + dy*dy;
            if ( d2 < bestD2 ) { bestD2 = d2; best = si; }
         }
      }
   return best;
}

// ============================================================
//  Gaia catalogue query → { ok, sources?, reason? }
//  sources[i] = [ ra, dec, parx, pmra, pmdec, magG, magBP, magRP, flags, flux ]
// ============================================================
function queryGaia( centerRA, centerDec, radiusDeg ) {
   if ( typeof Gaia === "undefined" )
      return { ok: false, reason: "the Gaia process / DR3 database is not installed" };

   let server = new Gaia;
   trySet( server, "dataRelease", Gaia.prototype.DataRelease_BestAvailable );
   server.command       = "search";
   server.centerRA      = centerRA;
   server.centerDec     = centerDec;
   server.radius        = radiusDeg;
   server.magnitudeLow  = GAIA_MAG_MIN;   // bright cut
   server.magnitudeHigh = GAIA_MAG_MAX;   // faint cut
   trySet( server, "sourceLimit", GAIA_SOURCE_LIMIT );
   trySet( server, "sortBy", Gaia.prototype.SortBy_G );
   trySet( server, "exclusionFlags", (typeof GaiaFlag_NoPM !== "undefined") ? GaiaFlag_NoPM : 0 );
   trySet( server, "generateTextOutput", false );
   trySet( server, "verbosity", 1 );

   let ok = false;
   try { ok = server.executeGlobal(); }
   catch ( e ) { return { ok: false, reason: "Gaia search threw: " + e.message }; }
   if ( !ok ) return { ok: false, reason: "Gaia search command failed (is a DR3 database installed?)" };

   let src = server.sources;
   if ( !src || src.length === 0 )
      return { ok: false, reason: "Gaia returned 0 sources for this field" };
   return { ok: true, sources: src };
}

// ============================================================
//  Auto zero-point via Gaia, anchored to Johnson V (gaiaGToV transform).
//  apCorrectionMag (optional, mag): analytic aperture correction from the
//  FWHM/PSF step (see measureFWHM), added to the final zero-point to
//  compensate for flux missed outside the (now FWHM-sized) AP_R aperture.
//  Returns:
//    { calibrated:true,  zp, nAnchors, scatter, channel, gvMedian, gvCount }
//    { calibrated:false, reason }
// ============================================================
function calibrateZeroPoint( image, win, wcs, stars, ch, apCorrectionMag ) {
   if ( !wcs )
      return { calibrated: false, reason: "no WCS plate solution in header (run ImageSolver)" };
   if ( apCorrectionMag === undefined || !isFinite( apCorrectionMag ) ) apCorrectionMag = 0;

   let W = image.width, H = image.height;
   let center = pixelToRaDec( wcs, W/2, H/2 );
   let corner = pixelToRaDec( wcs, 0, 0 );
   let radius = angularSepDeg( center.ra, center.dec, corner.ra, corner.dec ) * FIELD_RADIUS_MARGIN;
   log( "  Field center    : RA " + center.ra.toFixed( 4 ) + "  Dec " + center.dec.toFixed( 4 )
        + "   radius " + radius.toFixed( 3 ) + " deg" );

   let q = queryGaia( center.ra, center.dec, radius );
   if ( !q.ok ) return { calibrated: false, reason: q.reason };
   log( "  Gaia sources    : " + q.sources.length
        + " (G " + GAIA_MAG_MIN + ".." + GAIA_MAG_MAX + ")" );

   let g = buildStarGrid( stars, MATCH_TOL_PX );
   let zps = [];
   let gvCorrections = [];
   let matched = 0, saturated = 0, lowflux = 0, noColor = 0, badColor = 0;
   for ( let i = 0; i < q.sources.length; ++i ) {
      let s = q.sources[i];
      let p = raDecToPixel( wcs, s[0], s[1] );
      if ( !p || p.x < 0 || p.y < 0 || p.x >= W || p.y >= H ) continue;
      let si = nearestStar( g, stars, p.x, p.y, MATCH_TOL_PX );
      if ( si < 0 ) continue;
      ++matched;
      let magG = s[5], magBP = s[6], magRP = s[7];
      if ( !isFinite( magBP ) || !isFinite( magRP ) || magBP === 0 || magRP === 0 ) {
         ++noColor; continue;
      }
      let bpRp = magBP - magRP;
      if ( bpRp < GAIA_BP_RP_MIN || bpRp > GAIA_BP_RP_MAX ) { ++badColor; continue; }
      let phot = aperturePhotometry( image, stars[si].pos.x, stars[si].pos.y, AP_R, SKY_R1, SKY_R2, ch );
      if ( phot.peak >= SATURATION_LEVEL ) { ++saturated; continue; }
      if ( phot.flux <= FLUX_FLOOR )       { ++lowflux;   continue; }
      let magV = gaiaGToV( magG, magBP, magRP );
      gvCorrections.push( magG - magV );
      zps.push( magV + 2.5 * safeLog10( phot.flux ) + apCorrectionMag );
   }
   log( "  Matched anchors : " + matched + "   (rejected: "
        + saturated + " saturated, " + lowflux + " low-flux, "
        + noColor + " no BP/RP, " + badColor + " colour outside "
        + GAIA_BP_RP_MIN.toFixed( 1 ) + ".." + GAIA_BP_RP_MAX.toFixed( 1 ) + ")" );

   if ( zps.length < MIN_ANCHORS )
      return { calibrated: false,
               reason: "only " + zps.length + " usable Gaia anchors matched (need "
                       + MIN_ANCHORS + ") — check the plate solution / star detection" };

   let gvMedian = gvCorrections.length ? median( gvCorrections ) : NaN;
   log( "  Photometric band: Johnson V (Gaia G -> V, Riello et al. 2021 transform)"
        + "   median (G-V) = " + ( isFinite( gvMedian ) ? gvMedian.toFixed( 3 ) : "n/a" ) + " mag"
        + "   [" + gvCorrections.length + " anchors]" );
   if ( apCorrectionMag !== 0 )
      log( "  Aperture correction applied to zero-point: "
           + ( apCorrectionMag >= 0 ? "+" : "" ) + apCorrectionMag.toFixed( 3 ) + " mag" );

   let rz = robustZeroPoint( zps, ZP_CLIP_K, ZP_CLIP_ITERS );
   return { calibrated: true, zp: rz.zp, nAnchors: rz.n, scatter: rz.scatter, channel: ch,
            gvMedian: gvMedian, gvCount: gvCorrections.length };
}

// ============================================================
//  Image limiting magnitude (robust faint percentile) — cross-check
// ============================================================
function limitingMagnitude( image, stars, zp, ch ) {
   let mags = [];
   for ( let i = 0; i < stars.length; ++i ) {
      let phot = aperturePhotometry( image, stars[i].pos.x, stars[i].pos.y, AP_R, SKY_R1, SKY_R2, ch );
      if ( phot.flux <= FLUX_FLOOR || phot.peak >= SATURATION_LEVEL ) continue;
      mags.push( zp - 2.5 * safeLog10( phot.flux ) );
   }
   if ( mags.length === 0 ) return null;
   return { mag: percentile( mags, LIMIT_MAG_PERCENTILE ), n: mags.length };
}

// ============================================================
//  Region-selection dialog (Task 3) — lets the user pan/zoom a downsampled
//  preview and pick a square region; sky-background measurement (ONLY) is
//  then restricted to it. Star detection and Gaia zero-point calibration
//  always use the whole frame, regardless of this selection.
// ============================================================

// Settings persistence for the "skip dialog" checkbox.
function loadSkipRegionDialogSetting() {
   let v = Settings.read( SETTINGS_KEY_SKIP_REGION_DIALOG, DataType_Boolean );
   return Settings.lastReadOK ? !!v : false;
}
function saveSkipRegionDialogSetting( v ) {
   try { Settings.write( SETTINGS_KEY_SKIP_REGION_DIALOG, DataType_Boolean, !!v ); }
   catch ( e ) { /* persistence is a convenience, not a requirement */ }
}

function uniqueViewId( baseId ) {
   let id = baseId;
   // View.viewById() returns plain null (not a "null view" object) when no
   // view with that id exists — unlike ImageWindow.windowById(). Matches the
   // truthy/falsy check used by the bundled FWHMEccentricity.js.
   for ( let i = 1; View.viewById( id ); ++i )
      id = baseId + i;
   return id;
}

// Midtones-balance bisection + STF AutoStretch (median/avgDev shadows
// clipping), matching PixInsight's own "STF AutoStretch" algorithm as
// implemented in the bundled AdP/AutoStretch.js (Conejero). Runs on the
// view's ACTUAL pixel data (display-only — always called on a throwaway
// preview copy, never on the real linear measurement data).
function findMidtonesBalance( v0, v1 ) {
   if ( v1 <= 0 ) return 0;
   if ( v1 >= 1 ) return 1;
   v0 = Math.range( v0, 0, 1 );
   let m0, m1;
   if ( v1 < v0 ) { m0 = 0; m1 = 0.5; } else { m0 = 0.5; m1 = 1; }
   for ( let it = 0; it < 40; ++it ) {
      let m = ( m0 + m1 ) / 2;
      let v = Math.mtf( m, v1 );
      if ( Math.abs( v - v0 ) < 5e-5 ) return m;
      if ( v < v0 ) m1 = m; else m0 = m;
   }
   return ( m0 + m1 ) / 2;
}
function autoStretchView( view, ch ) {
   view.image.resetSelections();
   view.image.selectedChannel = ch;
   let med = view.image.median();
   let dev = view.image.avgDev();
   view.image.resetSelections();
   let c0 = Math.range( med + STF_SHADOWS_CLIP * dev, 0, 1 );
   let m  = findMidtonesBalance( STF_TARGET_BKG, med - c0 );
   let HT = new HistogramTransformation;
   HT.H = [ [ 0, 0.5, 1, 0, 1 ], [ 0, 0.5, 1, 0, 1 ], [ 0, 0.5, 1, 0, 1 ],
            [ c0, m, 1, 0, 1 ], [ 0, 0.5, 1, 0, 1 ] ];
   HT.executeOn( view, false );   // no swap file
}

// Builds a downsampled, display-stretched preview Bitmap from the (full-
// resolution, linear) measurement image. The expensive step — shrinking
// the frame, however large — is a single native Image.resample() call, no
// per-pixel JS loop over the original data; only the already-small result
// is touched by PixelMath-adjacent steps (auto-stretch, render).
// Returns { bitmap, scale, width, height }, where scale = previewPx/fullPx.
function buildPreviewBitmap( image, ch ) {
   let maxDim = Math.max( image.width, image.height );
   let scale = maxDim > PREVIEW_MAX_DIM ? PREVIEW_MAX_DIM / maxDim : 1;

   let previewImage = new Image( image );          // one-time full-res copy
   if ( scale < 1 ) previewImage.resample( scale ); // native downsample

   let tmpId  = uniqueViewId( "bortle_preview_tmp" );
   let tmpWin = new ImageWindow( previewImage.width, previewImage.height,
                                  previewImage.numberOfChannels, 32, true,
                                  previewImage.isColor, tmpId );
   tmpWin.mainView.beginProcess( UndoFlag_NoSwapFile );
   tmpWin.mainView.image.assign( previewImage );
   tmpWin.mainView.endProcess();
   previewImage = null;   // release the copy — the temp window now owns the data

   autoStretchView( tmpWin.mainView, Math.min( ch, tmpWin.mainView.image.numberOfChannels - 1 ) );

   let stretched = new Image( tmpWin.mainView.image );
   tmpWin.forceClose();

   return { bitmap: stretched.render(), scale: scale, width: stretched.width, height: stretched.height };
}

// ── Pan/zoom preview control with a square selection overlay ─────────
var PreviewControl = class extends Control {
   constructor( parent, previewInfo, fullW, fullH ) {
      super( parent );
      let self = this;

      this.bitmap  = previewInfo.bitmap;   // stretched preview Bitmap
      this.dsScale = previewInfo.scale;    // previewPx = fullPx * dsScale
      this.bmpW    = previewInfo.width;
      this.bmpH    = previewInfo.height;
      this.fullW   = fullW;
      this.fullH   = fullH;

      this.zoom    = 1;                    // on-screen scale of the bitmap
      this.minZoom = 0.05;
      this.maxZoom = 16;
      this.pan     = new Point( 0, 0 );    // viewport top-left, bitmap-px coords
      this.dragging = false;
      this.moved    = false;
      this.dragOrigin = new Point( 0, 0 );
      this.panOrigin  = new Point( 0, 0 );
      this._everFit   = false;

      this.selSize   = REGION_DEFAULT_SIZE;                 // full-res px
      this.selCenter = new Point( fullW / 2, fullH / 2 );   // full-res px
      this.onSelectionChanged = null;   // set by the dialog

      this.setMinSize( 760, 560 );
      this.cursor = new Cursor( StdCursor_OpenHand );

      this.onResize = function() {
         if ( !self._everFit ) { self._everFit = true; self.fitToViewport(); }
         else self.update();
      };

      this.onMouseWheel = function( x, y, delta, buttons, modifiers ) {
         self.zoomAt( new Point( x, y ), delta > 0 ? 1 : -1 );
      };

      this.onMousePress = function( x, y, button, buttons, modifiers ) {
         if ( button !== MouseButton_Left ) return;
         self.dragging = true;
         self.moved = false;
         self.dragOrigin = new Point( x, y );
         self.panOrigin  = new Point( self.pan.x, self.pan.y );
         self.cursor = new Cursor( StdCursor_ClosedHand );
      };

      this.onMouseMove = function( x, y, buttons, modifiers ) {
         if ( !self.dragging ) return;
         let dx = x - self.dragOrigin.x, dy = y - self.dragOrigin.y;
         if ( Math.abs( dx ) > 2 || Math.abs( dy ) > 2 ) self.moved = true;
         self.pan = new Point( self.panOrigin.x - dx / self.zoom, self.panOrigin.y - dy / self.zoom );
         self.update();
      };

      this.onMouseRelease = function( x, y, button, buttons, modifiers ) {
         self.cursor = new Cursor( StdCursor_OpenHand );
         if ( self.dragging && !self.moved )
            self.placeSelectionAtScreen( x, y );
         self.dragging = false;
      };

      this.onPaint = function( x0, y0, x1, y1 ) {
         self.paint();
      };
   }

   fitToViewport() {
      let vw = Math.max( 1, this.width ), vh = Math.max( 1, this.height );
      let z = Math.min( vw / this.bmpW, vh / this.bmpH );
      this.zoom = Math.max( this.minZoom, Math.min( this.maxZoom, z ) );
      this.pan = new Point( ( this.bmpW - vw / this.zoom ) / 2, ( this.bmpH - vh / this.zoom ) / 2 );
      this.update();
   }

   zoomAt( screenPt, dir ) {
      let factor = 1.25;
      let newZoom = Math.max( this.minZoom, Math.min( this.maxZoom,
                                dir > 0 ? this.zoom * factor : this.zoom / factor ) );
      if ( newZoom === this.zoom ) return;
      let bx = screenPt.x / this.zoom + this.pan.x, by = screenPt.y / this.zoom + this.pan.y;
      this.zoom = newZoom;
      this.pan = new Point( bx - screenPt.x / this.zoom, by - screenPt.y / this.zoom );
      this.update();
   }

   clampSelCenter() {
      let half = this.selSize / 2;
      let cx = ( half >= this.fullW / 2 ) ? this.fullW / 2 : Math.min( this.fullW - half, Math.max( half, this.selCenter.x ) );
      let cy = ( half >= this.fullH / 2 ) ? this.fullH / 2 : Math.min( this.fullH - half, Math.max( half, this.selCenter.y ) );
      this.selCenter = new Point( cx, cy );
      if ( this.onSelectionChanged ) this.onSelectionChanged();
   }

   placeSelectionAtScreen( x, y ) {
      let bx = x / this.zoom + this.pan.x, by = y / this.zoom + this.pan.y;
      this.selCenter = new Point( bx / this.dsScale, by / this.dsScale );
      this.clampSelCenter();
      this.update();
   }

   setSelectionSize( px ) {
      this.selSize = Math.max( REGION_MIN_SIZE, Math.min( REGION_MAX_SIZE, px ) );
      this.clampSelCenter();
      this.update();
   }

   paint() {
      let g = new Graphics( this );
      g.fillRect( 0, 0, this.width, this.height, new Brush( 0xff202020 ) );
      if ( this.bitmap && !this.bitmap.isEmpty ) {
         g.scaleTransformation( this.zoom );
         g.translateTransformation( -this.pan.x, -this.pan.y );
         g.drawBitmap( 0, 0, this.bitmap );

         let bx = this.selCenter.x * this.dsScale, by = this.selCenter.y * this.dsScale;
         let bhalf = ( this.selSize / 2 ) * this.dsScale;
         g.pen = new Pen( 0xffffff00, 2 );
         g.drawRect( bx - bhalf, by - bhalf, bx + bhalf, by + bhalf );
      }
      g.end();
   }
};

// ── Dialog ─────────────────────────────────────────────────────────
var RegionSelectDialog = class extends Dialog {
   constructor( image, ch ) {
      super();
      let self = this;
      this.fullW = image.width;
      this.fullH = image.height;

      this.windowTitle = "BortleEstimator — select sky-measurement region";

      this.adviceLabel = new Label( this );
      this.adviceLabel.wordWrapping = true;
      this.adviceLabel.useRichText = true;
      this.adviceLabel.text =
         "<p><b>Before you measure — for a valid SQM/Bortle result:</b></p>" +
         "<ul style='margin-left:-20px;'>" +
         "<li>Shoot the <b>zenith</b> (or as close as possible) — Bortle/SQM refer to zenith sky.</li>" +
         "<li>Use a <b>single linear sub-frame</b>, not a stack (stacking normalization/rejection " +
         "breaks the photometric pedestal). No DBE/ABE/GraXpert, no stretch.</li>" +
         "<li><b>Moonless</b> night, no clouds/haze; wait for full darkness.</li>" +
         "<li><b>UV/IR-cut filter only</b> — do NOT use dual-band / narrowband filters.</li>" +
         "<li>Choose an <b>empty field</b>: avoid the Milky Way, large nebulae and galaxies in the " +
         "selected measurement region.</li>" +
         "<li>The frame must be <b>plate-solved</b> (ImageSolver) and the local <b>Gaia DR3</b> " +
         "database installed (same as for SPCC).</li>" +
         "<li><b>Debayered</b> colour or mono frames only — not a raw undebayered CFA mosaic.</li>" +
         "</ul>";
      this.adviceBox = new GroupBox( this );
      this.adviceBox.title = "Usage recommendations";
      this.adviceBox.sizer = new VerticalSizer;
      this.adviceBox.sizer.margin = 6;
      this.adviceBox.sizer.add( this.adviceLabel );

      log( "Building preview bitmap ... (native downsample + display-only auto-stretch)" );
      Console.flush();
      let previewInfo = buildPreviewBitmap( image, ch );
      this.previewControl = new PreviewControl( this, previewInfo, this.fullW, this.fullH );
      this.previewControl.onSelectionChanged = function() { self.updateCoordLabel(); };

      this.zoomOutButton = new PushButton( this );
      this.zoomOutButton.text = "-";
      this.zoomOutButton.toolTip = "Zoom out";
      this.zoomOutButton.onClick = function() {
         self.previewControl.zoomAt( new Point( self.previewControl.width / 2, self.previewControl.height / 2 ), -1 );
      };
      this.zoomInButton = new PushButton( this );
      this.zoomInButton.text = "+";
      this.zoomInButton.toolTip = "Zoom in";
      this.zoomInButton.onClick = function() {
         self.previewControl.zoomAt( new Point( self.previewControl.width / 2, self.previewControl.height / 2 ), 1 );
      };
      this.fitButton = new PushButton( this );
      this.fitButton.text = "Fit";
      this.fitButton.toolTip = "Reset pan/zoom to fit the whole preview";
      this.fitButton.onClick = function() { self.previewControl.fitToViewport(); };

      this.panZoomLabel = new Label( this );
      this.panZoomLabel.text = "Pan: drag.  Zoom:";

      this.zoomSizer = new HorizontalSizer;
      this.zoomSizer.spacing = 4;
      this.zoomSizer.add( this.panZoomLabel );
      this.zoomSizer.add( this.zoomOutButton );
      this.zoomSizer.add( this.zoomInButton );
      this.zoomSizer.add( this.fitButton );
      this.zoomSizer.addStretch();

      this.sizeLabel = new Label( this );
      this.sizeLabel.text = "Region size (px):";
      this.sizeLabel.textAlignment = TextAlign_Right | TextAlign_VertCenter;
      this.sizeSpin = new SpinBox( this );
      this.sizeSpin.minValue = REGION_MIN_SIZE;
      this.sizeSpin.maxValue = REGION_MAX_SIZE;
      this.sizeSpin.stepSize = REGION_SIZE_STEP;
      this.sizeSpin.value = REGION_DEFAULT_SIZE;
      this.sizeSpin.toolTip = "Side length of the square sky-measurement region, in full-resolution pixels.";
      this.sizeSpin.onValueUpdated = function( value ) { self.previewControl.setSelectionSize( value ); };

      this.presetSizer = new HorizontalSizer;
      this.presetSizer.spacing = 4;
      this.presetSizer.add( this.sizeLabel );
      this.presetSizer.add( this.sizeSpin );
      for ( let i = 0; i < REGION_SIZE_PRESETS.length; ++i ) {
         let presetPx = REGION_SIZE_PRESETS[i];
         let b = new PushButton( this );
         b.text = presetPx + "";
         b.onClick = function() { self.sizeSpin.value = presetPx; self.previewControl.setSelectionSize( presetPx ); };
         this.presetSizer.add( b );
      }
      this.presetSizer.addStretch();

      this.coordLabel = new Label( this );
      this.coordLabel.useRichText = false;
      this.updateCoordLabel();

      this.skipBox = new CheckBox( this );
      this.skipBox.text = "Skip dialog, use central crop";
      this.skipBox.checked = false;
      this.skipBox.toolTip = "Persisted — future runs will skip this dialog and use the central 80% crop directly.";
      this.skipBox.onCheck = function( checked ) { saveSkipRegionDialogSetting( checked ); };

      this.ok_Button = new PushButton( this );
      this.ok_Button.text = "OK";
      this.ok_Button.onClick = function() { self.ok(); };
      this.cancel_Button = new PushButton( this );
      this.cancel_Button.text = "Cancel (use central 80% crop)";
      this.cancel_Button.onClick = function() { self.cancel(); };
      this.buttonSizer = new HorizontalSizer;
      this.buttonSizer.spacing = 8;
      this.buttonSizer.add( this.skipBox );
      this.buttonSizer.addStretch();
      this.buttonSizer.add( this.ok_Button );
      this.buttonSizer.addSpacing( 8 );
      this.buttonSizer.add( this.cancel_Button );

      this.sizer = new VerticalSizer;
      this.sizer.margin = 8;
      this.sizer.spacing = 6;
      this.sizer.add( this.adviceBox );
      this.sizer.add( this.previewControl, 100 );
      this.sizer.add( this.zoomSizer );
      this.sizer.add( this.presetSizer );
      this.sizer.add( this.coordLabel );
      this.sizer.addSpacing( 4 );
      this.sizer.add( this.buttonSizer );

      this.adjustToContents();
      this.setMinWidth( 800 );
   }

   updateCoordLabel() {
      let r = this.getSelectedRect();
      this.coordLabel.text = "Region: x " + r.x0 + ".." + r.x1 + "   y " + r.y0 + ".." + r.y1
                            + "   (" + ( r.x1 - r.x0 ) + " x " + ( r.y1 - r.y0 ) + " px)";
   }

   getSelectedRect() {
      let half = this.previewControl.selSize / 2;
      let cx = this.previewControl.selCenter.x, cy = this.previewControl.selCenter.y;
      let x0 = Math.max( 0, Math.round( cx - half ) );
      let y0 = Math.max( 0, Math.round( cy - half ) );
      let x1 = Math.min( this.fullW, x0 + Math.round( this.previewControl.selSize ) );
      let y1 = Math.min( this.fullH, y0 + Math.round( this.previewControl.selSize ) );
      return { x0: x0, y0: y0, x1: x1, y1: y1 };
   }
};

// Returns { rect } — a user-selected { x0,y0,x1,y1 } full-res rectangle, or
// rect:null to fall back to the central-crop default (dialog cancelled,
// skipped via the persisted Settings checkbox, or construction failed).
function getMeasurementRegion( image, ch ) {
   if ( loadSkipRegionDialogSetting() ) {
      log( "Region dialog   : skipped (persisted setting) — using central "
           + ( CENTRAL_CROP_FRACTION * 100 ).toFixed( 0 ) + "% crop." );
      return { rect: null };
   }
   try {
      let dlg = new RegionSelectDialog( image, ch );
      if ( !dlg.execute() ) {
         log( "Region dialog   : cancelled — using central "
              + ( CENTRAL_CROP_FRACTION * 100 ).toFixed( 0 ) + "% crop." );
         return { rect: null };
      }
      let rect = dlg.getSelectedRect();
      log( "Region dialog   : region selected — x " + rect.x0 + ".." + rect.x1
           + "  y " + rect.y0 + ".." + rect.y1 );
      return { rect: rect };
   } catch ( e ) {
      log( "  WARNING: region-selection dialog failed — " + ( e && e.message ? e.message : String( e ) )
           + "; using the central-crop default." );
      return { rect: null };
   }
}

// ============================================================
//  Results dialog — GUI summary shown at the end of a run, in addition to
//  the Console output. Modal; stays open until the user closes it (no
//  auto-dismiss), so results remain visible after the script finishes.
// ============================================================
var ResultsDialog = class extends Dialog {
   constructor( title, html ) {
      super();
      let self = this;
      this.windowTitle = title;

      this.contentLabel = new Label( this );
      this.contentLabel.useRichText = true;
      this.contentLabel.wordWrapping = true;
      this.contentLabel.text = html;

      this.ok_Button = new PushButton( this );
      this.ok_Button.text = "OK";
      this.ok_Button.defaultButton = true;
      this.ok_Button.onClick = function() { self.ok(); };
      this.buttonSizer = new HorizontalSizer;
      this.buttonSizer.addStretch();
      this.buttonSizer.add( this.ok_Button );

      this.sizer = new VerticalSizer;
      this.sizer.margin = 12;
      this.sizer.spacing = 10;
      this.sizer.add( this.contentLabel );
      this.sizer.add( this.buttonSizer );

      this.adjustToContents();
      this.setMinWidth( 460 );
   }
};

// Shows `html` in a modal ResultsDialog. Never throws — a failure to show
// the GUI summary must not take down a run whose Console output already
// succeeded, so it is caught and logged instead.
function showResultsDialog( title, html ) {
   try {
      ( new ResultsDialog( title, html ) ).execute();
   } catch ( e ) {
      log( "  WARNING: could not display the results dialog — "
           + ( e && e.message ? e.message : String( e ) ) );
   }
}

// ============================================================
//  MAIN
// ============================================================
function main() {
   Console.show();
   log( "============================================================" );
   log( " BortleEstimator v1.3  —  sky quality from a light frame" );
   log( "============================================================" );

   let win = ImageWindow.activeWindow;
   if ( win.isNull ) {
      log( "ERROR: No active image window. Open a calibrated, plate-solved frame first." );
      return;
   }

   let view  = win.mainView;
   let image = view.image;
   let d     = keywordDict( win );
   let ch    = chooseChannel( image );
   log( "Image           : " + view.fullId + "   " + image.width + " x " + image.height
        + "  (" + image.numberOfChannels + " ch; photometry on channel " + ch + ")" );

   // ── WCS + pixel scale ─────────────────────────────────────
   let rw  = resolveWCS( view, d );
   let wcs = rw.wcs;
   if ( wcs ) {
      log( "WCS             : found — " + rw.source );
      if ( wcs.projection && wcs.projection !== "Gnomonic" )
         log( "  NOTE: projection '" + wcs.projection + "' — script assumes TAN/Gnomonic;"
              + " matches may be less accurate far from center." );
   } else {
      log( "WCS             : none found (not plate-solved, or solution not present)." );
   }

   let scale, scaleSrc;
   if ( wcs ) {
      scale = pixelScaleFromWCSObj( wcs ); scaleSrc = "WCS";
   } else {
      scale = pixelScaleFromHeaders( d ); scaleSrc = "FITS optics headers";
   }
   if ( scale )
      log( "Pixel scale     : " + scale.toFixed( 2 ) + " \"/px   (source: " + scaleSrc + ")" );
   else
      log( "Pixel scale     : UNKNOWN (no WCS and no usable optics headers)" );

   // ── Region-selection dialog (Task 3) — restricts sky background ONLY;
   // star detection and Gaia zero-point calibration always use the whole frame.
   let region = getMeasurementRegion( image, ch );

   // ── Star detection ────────────────────────────────────────
   log( "Detecting stars ... (native StarDetector)" );
   Console.flush();
   let stars = detectStars( image );
   log( "Stars detected  : " + stars.length );

   // ── FWHM measurement -> adaptive photometry radii (Task 2) ─
   let apCorrectionMag = 0;
   let fwhmInfo = null;   // kept for the GUI results summary at the end of main()
   if ( stars.length >= FWHM_MIN_FITTED ) {
      log( "Measuring FWHM ... (DynamicPSF Moffat fit on a random star subsample)" );
      Console.flush();
      let fwhmResult = measureFWHM( image, win, ch, stars );
      if ( fwhmResult.ok ) {
         let arcsecTxt = scale ? "   (" + ( fwhmResult.fwhm * scale ).toFixed( 2 ) + " arcsec)" : "";
         log( "FWHM measured   : " + fwhmResult.fwhm.toFixed( 2 ) + " px" + arcsecTxt
              + "   [" + fwhmResult.method + ", " + fwhmResult.n + " stars]" );

         let radii = deriveApertureRadii( fwhmResult.fwhm, AP_R_MIN, AP_R_MAX );
         AP_R = radii.apR; SKY_R1 = radii.skyR1; SKY_R2 = radii.skyR2;
         log( "Photometry radii: AP_R=" + AP_R + "  SKY_R1=" + SKY_R1 + "  SKY_R2=" + SKY_R2
              + " px  (derived from FWHM)" );

         let fraction = ( fwhmResult.model === "moffat" )
                       ? moffatEnclosedFraction( AP_R, fwhmResult.alpha, fwhmResult.beta )
                       : gaussianEnclosedFraction( AP_R, fwhmResult.sigma );
         apCorrectionMag = apertureCorrectionMag( fraction );
         log( "Aperture corr.  : " + ( apCorrectionMag >= 0 ? "+" : "" ) + apCorrectionMag.toFixed( 3 )
              + " mag  (enclosed fraction " + ( fraction * 100 ).toFixed( 1 ) + "% at AP_R=" + AP_R + ")" );
         fwhmInfo = { fwhmPx: fwhmResult.fwhm, arcsecTxt: arcsecTxt, method: fwhmResult.method,
                      n: fwhmResult.n, apCorrectionMag: apCorrectionMag, fraction: fraction };
      } else {
         log( "FWHM measurement: FAILED — " + fwhmResult.reason + ". Using default radii AP_R=" + AP_R
              + "  SKY_R1=" + SKY_R1 + "  SKY_R2=" + SKY_R2 + " px." );
      }
   } else {
      log( "FWHM measurement: skipped — too few detected stars (" + stars.length
           + "). Using default radii AP_R=" + AP_R + "  SKY_R1=" + SKY_R1 + "  SKY_R2=" + SKY_R2 + " px." );
   }

   // ── Zero-point: Gaia auto-calibration (or manual opt-in) ──
   let cal;
   if ( USE_MANUAL_ZP ) {
      cal = { calibrated: false, reason: "manual override (USE_MANUAL_ZP=true)", manual: true };
   } else {
      log( "Calibrating zero-point against Gaia ..." );
      cal = calibrateZeroPoint( image, win, wcs, stars, ch, apCorrectionMag );
   }

   // ── Sky background — restricted to the selected region, if any ─
   let sky = region.rect ? skyBackgroundInRegion( image, ch, region.rect ) : skyBackground( image, ch );
   log( "Sky region      : " + ( region.rect
        ? "user-selected (" + (region.rect.x1-region.rect.x0) + " x " + (region.rect.y1-region.rect.y0) + " px)"
        : "central " + ( CENTRAL_CROP_FRACTION * 100 ).toFixed( 0 ) + "% crop (default)" ) );

   // ── If we could not calibrate, report diagnostics and stop ─
   if ( !cal.calibrated && !USE_MANUAL_ZP ) {
      log( "------------------------------------------------------------" );
      log( " CALIBRATION REQUIRED — cannot report an absolute SQM/Bortle." );
      log( "   Reason : " + cal.reason );
      log( "   Diagnostics (relative only):" );
      log( "     Sky background level : " + sky.bkg.toPrecision( 4 ) + " (linear, ch " + ch + ")" );
      log( "     Pixel scale          : " + (scale ? scale.toFixed( 2 ) + " \"/px" : "unknown") );
      log( "     Stars detected       : " + stars.length );
      log( "   To get an absolute SQM/Bortle:" );
      log( "     1. Plate-solve the image:  Script > Image Analysis > ImageSolver" );
      log( "     2. Ensure the local Gaia DR3 database is installed (as for SPCC)" );
      log( "     3. Use a LINEAR frame with NO background extraction (no DBE/ABE)" );
      log( "     4. Re-run BortleEstimator" );
      log( "   (Or set USE_MANUAL_ZP=true for a rough, uncalibrated estimate.)" );
      log( "============================================================" );
      showResultsDialog( "BortleEstimator — calibration required",
         "<p><b style='color:#b00;'>Calibration required — no absolute SQM/Bortle can be reported.</b></p>" +
         "<p><b>Reason:</b> " + cal.reason + "</p>" +
         "<p><b>Diagnostics (relative only):</b><br>" +
         "Sky background level: " + sky.bkg.toPrecision( 4 ) + " (linear, ch " + ch + ")<br>" +
         "Pixel scale: " + ( scale ? scale.toFixed( 2 ) + " \"/px" : "unknown" ) + "<br>" +
         "Stars detected: " + stars.length + "</p>" +
         "<p><b>To get an absolute SQM/Bortle:</b><br>" +
         "1. Plate-solve the image: Script &gt; Image Analysis &gt; ImageSolver<br>" +
         "2. Ensure the local Gaia DR3 database is installed (as for SPCC)<br>" +
         "3. Use a LINEAR frame with NO background extraction (no DBE/ABE)<br>" +
         "4. Re-run BortleEstimator</p>" +
         "<p>(Or set USE_MANUAL_ZP=true in the script for a rough, uncalibrated estimate.)</p>" );
      return;
   }

   // ── Resolve zero-point + label ────────────────────────────
   let zp, zpLabel, approx;
   if ( cal.calibrated ) {
      zp = cal.zp;
      zpLabel = "Gaia DR3 (" + cal.nAnchors + " anchors, scatter "
              + cal.scatter.toFixed( 2 ) + " mag)";
      approx = "";
   } else {
      zp = MANUAL_ZP;
      zpLabel = "manual MANUAL_ZP (UNCALIBRATED)";
      approx = "  (approx)";
   }
   log( "Zero-point      : " + zp.toFixed( 2 ) + "   (source: " + zpLabel + ")" );

   if ( !scale ) {
      log( "ERROR: no pixel scale — cannot compute surface brightness. Plate-solve the image." );
      return;
   }
   if ( sky.bkg <= 0 ) {
      log( "ERROR: non-positive sky background (" + sky.bkg + "). Is the image linear with a real pedestal?" );
      return;
   }

   // ── SQM → Bortle → NELM ───────────────────────────────────
   let sqm    = surfaceBrightness( zp, sky.bkg, scale );
   let bortle = sqmToBortle( sqm );
   let nelm   = sqmToNELM( sqm );
   let lim    = stars.length > 0 ? limitingMagnitude( image, stars, zp, ch ) : null;

   log( "------------------------------------------------------------" );
   log( " Sky background  : " + sqm.toFixed( 2 ) + " mag/arcsec^2" + approx + "     <-- SQM" );
   log( " Bortle class    : " + bortle.cls + "   (" + bortle.label + ")" + approx );
   log( " Est. NELM       : " + nelm.toFixed( 1 ) + approx );
   if ( lim )
      log( " Limiting mag    : " + lim.mag.toFixed( 1 )
           + " (image " + (LIMIT_MAG_PERCENTILE*100).toFixed( 0 ) + "th-pct; depends on optics/exposure)" );
   log( "============================================================" );
   log( "" );
   log( ">>> Sky magnitude : " + sqm.toFixed( 2 ) + " mag/arcsec^2" + approx );
   log( ">>> Bortle level  : " + bortle.cls + " (" + bortle.label + ")" + approx );
   log( "" );
   if ( cal.calibrated && cal.scatter > 0.25 )
      log( "NOTE: zero-point scatter " + cal.scatter.toFixed( 2 )
           + " mag is high — check focus/tracking/plate solution; SQM may be uncertain by ~"
           + cal.scatter.toFixed( 1 ) + " mag." );

   // ── GUI results summary — stays open until the user closes it ─
   let html =
      "<p style='font-size:13pt;'><b>Bortle " + bortle.cls + "</b> — " + bortle.label + approx + "</p>" +
      "<p style='font-size:11pt;'><b>" + sqm.toFixed( 2 ) + " mag/arcsec&sup2;</b> sky background (SQM)</p>" +
      "<p><b>Est. NELM:</b> " + nelm.toFixed( 1 ) + approx +
      ( lim ? "<br><b>Limiting mag (image):</b> " + lim.mag.toFixed( 1 )
              + " (" + (LIMIT_MAG_PERCENTILE*100).toFixed( 0 ) + "th-pct)" : "" ) + "</p>" +
      "<p><b>Zero-point:</b> " + zp.toFixed( 2 ) + " (" + zpLabel + ")<br>" +
      "<b>Pixel scale:</b> " + scale.toFixed( 2 ) + " \"/px<br>" +
      "<b>Sky region:</b> " + ( region.rect
         ? "user-selected (" + (region.rect.x1-region.rect.x0) + " x " + (region.rect.y1-region.rect.y0) + " px)"
         : "central " + ( CENTRAL_CROP_FRACTION * 100 ).toFixed( 0 ) + "% crop" ) +
      ( fwhmInfo ? "<br><b>FWHM:</b> " + fwhmInfo.fwhmPx.toFixed( 2 ) + " px" + fwhmInfo.arcsecTxt
                 + " (" + fwhmInfo.method + ")<br>" +
                 "<b>Aperture correction:</b> " + ( fwhmInfo.apCorrectionMag >= 0 ? "+" : "" )
                 + fwhmInfo.apCorrectionMag.toFixed( 3 ) + " mag" : "" ) + "</p>" +
      ( cal.calibrated && cal.scatter > 0.25
         ? "<p style='color:#b60;'><b>NOTE:</b> zero-point scatter " + cal.scatter.toFixed( 2 )
           + " mag is high — check focus/tracking/plate solution; SQM may be uncertain by ~"
           + cal.scatter.toFixed( 1 ) + " mag.</p>"
         : "" ) +
      ( approx ? "<p style='color:#b00;'><b>NOTE:</b> uncalibrated manual zero-point — this result is approximate.</p>" : "" );
   showResultsDialog( "BortleEstimator — results", html );
}

main();
