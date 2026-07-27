#engine v8
// ============================================================
// BortleEstimator.js — PixInsight Script  v1.2
//
// Estimates SKY QUALITY from a calibrated, PLATE-SOLVED light frame and
// prints to the Console:
//   • Sky background surface brightness  (mag/arcsec^2)  ← "SQM"
//   • Bortle dark-sky class (1–9)
//   • Estimated naked-eye limiting magnitude (NELM)
//   • Magnitude zero-point (auto-calibrated against the Gaia DR3 catalogue)
//   • Image limiting magnitude (robust faint percentile — cross-check)
//
// HOW THE ABSOLUTE ZERO-POINT IS OBTAINED
//   Surface brightness in mag/arcsec^2 cannot be recovered from pixel values
//   alone — it must be anchored to stars of KNOWN magnitude. This script:
//     1. reads the WCS plate solution from the image header,
//     2. queries the local Gaia catalogue (the PixInsight Gaia process) for the
//        field of view,
//     3. projects catalogue stars to pixel coordinates and matches them to
//        detected stars,
//     4. derives a robust photometric zero-point  ZP = median(magG + 2.5·log10(flux)),
//     5. measures the sky background and converts to SQM / Bortle.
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
//
// Ported & re-purposed from FindDimmestStar.js v2.1. Single self-contained file.
// Repo : https://github.com/awitwicki/BortleEstimator   (MIT)
// ============================================================

#feature-id    BortleEstimator : AW's scripts > BortleEstimator
#feature-info  Estimates sky-background surface brightness (mag/arcsec^2) and \
Bortle class from a plate-solved light frame, auto-calibrated against Gaia DR3. \
Requires PixInsight 1.9.4+ (V8 engine).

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

// — Aperture photometry radii (pixels) —
const AP_R   = 6;                 // star aperture radius
const SKY_R1 = 9;                 // inner sky-annulus radius
const SKY_R2 = 14;                // outer sky-annulus radius

// — Sky-background estimator (robust k-sigma clipped median) —
const CENTRAL_CROP_FRACTION = 0.80;
const SKY_CLIP_K            = 3.0;
const SKY_CLIP_ITERS        = 3;
const SKY_MAX_SAMPLES_AXIS  = 200; // ≤ ~40k samples — no freeze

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
const G_TO_V_OFFSET    = 0.0;     // optional Gaia-G → visual band offset (mag)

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
//  Robust sky background (k-sigma clipped median over a grid)
//  Returns { bkg, sigma, n }
// ============================================================
function skyBackground( image, ch ) {
   let W = image.width, H = image.height;
   let mx = Math.floor( W * (1 - CENTRAL_CROP_FRACTION) / 2 );
   let my = Math.floor( H * (1 - CENTRAL_CROP_FRACTION) / 2 );
   let x0 = mx, x1 = W - mx, y0 = my, y1 = H - my;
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
//  Auto zero-point via Gaia. Returns:
//    { calibrated:true,  zp, nAnchors, scatter, channel }
//    { calibrated:false, reason }
// ============================================================
function calibrateZeroPoint( image, win, wcs, stars, ch ) {
   if ( !wcs )
      return { calibrated: false, reason: "no WCS plate solution in header (run ImageSolver)" };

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
   let matched = 0, saturated = 0, lowflux = 0;
   for ( let i = 0; i < q.sources.length; ++i ) {
      let s = q.sources[i];
      let p = raDecToPixel( wcs, s[0], s[1] );
      if ( !p || p.x < 0 || p.y < 0 || p.x >= W || p.y >= H ) continue;
      let si = nearestStar( g, stars, p.x, p.y, MATCH_TOL_PX );
      if ( si < 0 ) continue;
      ++matched;
      let phot = aperturePhotometry( image, stars[si].pos.x, stars[si].pos.y, AP_R, SKY_R1, SKY_R2, ch );
      if ( phot.peak >= SATURATION_LEVEL ) { ++saturated; continue; }
      if ( phot.flux <= FLUX_FLOOR )       { ++lowflux;   continue; }
      let magG = s[5] + G_TO_V_OFFSET;
      zps.push( magG + 2.5 * safeLog10( phot.flux ) );
   }
   log( "  Matched anchors : " + matched + "   (rejected: "
        + saturated + " saturated, " + lowflux + " low-flux)" );

   if ( zps.length < MIN_ANCHORS )
      return { calibrated: false,
               reason: "only " + zps.length + " usable Gaia anchors matched (need "
                       + MIN_ANCHORS + ") — check the plate solution / star detection" };

   let rz = robustZeroPoint( zps, ZP_CLIP_K, ZP_CLIP_ITERS );
   return { calibrated: true, zp: rz.zp, nAnchors: rz.n, scatter: rz.scatter, channel: ch };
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
//  MAIN
// ============================================================
function main() {
   Console.show();
   log( "============================================================" );
   log( " BortleEstimator v1.2  —  sky quality from a light frame" );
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

   // ── Star detection ────────────────────────────────────────
   log( "Detecting stars ... (native StarDetector)" );
   Console.flush();
   let stars = detectStars( image );
   log( "Stars detected  : " + stars.length );

   // ── Zero-point: Gaia auto-calibration (or manual opt-in) ──
   let cal;
   if ( USE_MANUAL_ZP ) {
      cal = { calibrated: false, reason: "manual override (USE_MANUAL_ZP=true)", manual: true };
   } else {
      log( "Calibrating zero-point against Gaia ..." );
      cal = calibrateZeroPoint( image, win, wcs, stars, ch );
   }

   // ── Sky background ────────────────────────────────────────
   let sky = skyBackground( image, ch );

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
}

main();
