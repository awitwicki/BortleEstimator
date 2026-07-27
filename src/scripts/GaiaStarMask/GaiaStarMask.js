#engine v8
// ============================================================
// GaiaStarMask.js — PixInsight Script  v1.0
//
// Renders a STAR MASK from the local Gaia DR3 database for a plate-solved
// image. Mask membership is decided by the Gaia catalogue ALONE:
//   • every Gaia star in the field enters the mask — matched to a detected
//     star for its real measured size, or sized from a per-frame r(G) fit
//     when it cannot be matched (buried in nebulosity, blended);
//   • anything detected in the frame but absent from Gaia (galaxies, other
//     non-stellar objects) is NEVER masked.
// Intended use: remove real stars with StarNet while galaxies survive —
// either run StarNet through this mask, or (if StarNet ignores masks on
// your build) make a starless copy and PixelMath-blend:
//     result = mask*starless + (1-mask)*original
//
// KNOWN LIMITATION: the very brightest stars (G below ~2..3) are missing
// or have unreliable magnitudes in Gaia DR3 — their halos may need manual
// mask touch-up.
//
// REQUIREMENTS
//   • PixInsight 1.9.4+ (V8 engine; #engine v8 above).
//   • A WCS plate solution (Script > ImageSolver) AND the local Gaia DR3
//     database installed (the same one SPCC uses).
//
// Repo : https://github.com/awitwicki/BortleEstimator   (MIT)
// ============================================================

#feature-id    GaiaStarMask : AW's scripts > GaiaStarMask
#feature-info  Renders a star mask from the local Gaia DR3 catalogue for a plate-solved image: only catalogued stars are masked, so StarNet removes real stars and leaves galaxies untouched. Requires PixInsight 1.9.4+ (V8 engine).

#include <pjsr/TextAlign.jsh>
#include <pjsr/UndoFlag.jsh>

CoreApplication.ensureMinimumVersion( 1, 9, 4 );

// ============================================================
// ===== BEGIN portable mask math (tested by tools/selftest.js) =====
// Pure functions only — NO PixInsight globals. tools/selftest.js extracts
// this exact block and verifies it under Node.js. Keep it free of
// engine-specific APIs.
// ============================================================

var D2R = Math.PI / 180;
var R2D = 180 / Math.PI;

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

// Build a wcs object from an UPPERCASE FITS keyword dictionary
// (CD matrix or CDELT+CROTA2). Fallback path only — the primary WCS
// source is the view properties (see wcsFromProperties below the block).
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

// Robust linear fit  y = a + b·x  with iterative sigma clipping on the
// residuals. Used to fit star radius (px) vs Gaia G magnitude, so that
// unmatched catalogue stars get a radius calibrated on THIS frame.
// Returns { a, b, n, scatter } (scatter = 1.4826·MAD of final residuals),
// or null when fewer than 2 usable points.
function robustLinearFit( xs, ys, clipK, clipIters ) {
   let use = [];
   for ( let i = 0; i < Math.min( xs.length, ys.length ); ++i )
      if ( isFinite( xs[i] ) && isFinite( ys[i] ) )
         use.push( i );
   if ( use.length < 2 ) return null;

   // OLS fit on the given index subset. Kept separate so `fit` is always
   // refit whenever `use` changes — never left stale against a smaller set.
   function fitOLS( idx ) {
      let m = idx.length, sx = 0, sy = 0, sxx = 0, sxy = 0;
      for ( let k = 0; k < m; ++k ) {
         let x = xs[idx[k]], y = ys[idx[k]];
         sx += x; sy += y; sxx += x*x; sxy += x*y;
      }
      let den = m * sxx - sx * sx;
      if ( Math.abs( den ) < 1e-12 )
         // All x equal: horizontal line through the median.
         return { a: median( idx.map( function( i ){ return ys[i]; } ) ), b: 0 };
      let b = ( m * sxy - sx * sy ) / den;
      let a = ( sy - b * sx ) / m;
      return { a: a, b: b };
   }

   let fit = fitOLS( use );
   for ( let it = 0; it < clipIters; ++it ) {
      let res = use.map( function( i ){ return ys[i] - ( fit.a + fit.b * xs[i] ); } );
      let cr = median( res );
      let sigma = mad( res, cr ) * 1.4826;
      if ( sigma <= 0 )
         break;
      let kept = [];
      for ( let k = 0; k < use.length; ++k )
         if ( Math.abs( res[k] - cr ) <= clipK * sigma )
            kept.push( use[k] );
      if ( kept.length < 4 || kept.length === use.length )
         break;
      use = kept;
      fit = fitOLS( use );
   }
   let res = use.map( function( i ){ return ys[i] - ( fit.a + fit.b * xs[i] ); } );
   return { a: fit.a, b: fit.b, n: use.length, scatter: mad( res, median( res ) ) * 1.4826 };
}

// Radius (px) for magnitude magG from a robustLinearFit result, clamped.
function radiusFromFit( fit, magG, minR, maxR ) {
   return Math.min( maxR, Math.max( minR, fit.a + fit.b * magG ) );
}

// Conservative built-in fallback relation  r(G) = 16 − 0.7·G  (px),
// clamped — used when too few matched pairs exist to fit this frame.
var FALLBACK_R_A = 16.0;
var FALLBACK_R_B = -0.7;
function defaultRadiusForMag( magG, minR, maxR ) {
   return Math.min( maxR, Math.max( minR, FALLBACK_R_A + FALLBACK_R_B * magG ) );
}

// Clamped integer bounding box of a disk, or null if it misses the image.
function diskBBox( cx, cy, r, width, height ) {
   let x0 = Math.max( 0, Math.floor( cx - r ) );
   let x1 = Math.min( width - 1, Math.ceil( cx + r ) );
   let y0 = Math.max( 0, Math.floor( cy - r ) );
   let y1 = Math.min( height - 1, Math.ceil( cy + r ) );
   if ( x0 > x1 || y0 > y1 ) return null;
   return { x0: x0, x1: x1, y0: y0, y1: y1 };
}

// ============================================================
// ===== END portable mask math =====
// ============================================================

// ============================================================
//  CONFIGURATION  — edit these constants to taste
//  (user-facing parameters live in the dialog; these are internals)
// ============================================================

// — Gaia query —
const GAIA_MAG_LOW        = -2.0;    // do NOT skip bright stars: they must be masked
const GAIA_SOURCE_LIMIT   = 2000000;
const FIELD_RADIUS_MARGIN = 1.05;    // query a little beyond the corners

// — Matching / radius measurement —
const MATCH_TOL_PX   = 3.0;   // catalogue↔detected match tolerance (px)
const R_MAX          = 64;    // hard cap for any star radius (px)
const THRESH_K_SIGMA = 3.0;   // radial walk stops below skyBkg + K·sigma
const CONSEC_BELOW   = 3;     // ...after this many consecutive below-threshold steps
const MIN_FIT_PAIRS  = 10;    // min matched pairs for the per-frame r(G) fit
const FIT_CLIP_K     = 3.0;
const FIT_CLIP_ITERS = 3;

// — StarDetector tuning (same values as BortleEstimator) —
const STAR_SENSITIVITY   = 0.50;
const STAR_PEAK_RESPONSE = 0.80;
const STAR_UPPER_LIMIT   = 1.00;

// — Global sky statistics (threshold base for the radial walk) —
const SKY_MAX_SAMPLES_AXIS = 200;
const SKY_CLIP_K           = 3.0;
const SKY_CLIP_ITERS       = 3;

// — Dialog defaults —
const DEFAULT_FAINT_LIMIT  = 21.0;   // Gaia query depth (G mag)
const DEFAULT_RADIUS_SCALE = 1.2;    // safety multiplier on star radius
const DEFAULT_MIN_RADIUS   = 2;      // px floor for the faintest stars
const DEFAULT_SMOOTHNESS   = 2.0;    // sigma (px) of the final Gaussian blur

// ============================================================
//  Logging + small helpers
// ============================================================
function log( msg ) {
   Console.writeln( msg );
   Console.flush();
}

function trySet( obj, name, value ) {
   try { obj[ name ] = value; } catch ( e ) { /* property not on this build */ }
}

// Keyword dictionary (UPPERCASE name → trimmed string value).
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

// Channel used for radius measurement: green for colour/OSC, 0 for mono.
function chooseChannel( image ) {
   return image.numberOfChannels >= 3 ? 1 : 0;
}

// ============================================================
//  Native astrometric solution from VIEW PROPERTIES.
//  Since PixInsight core 1.8.9-2 the WCS lives in properties, not FITS
//  keywords (those are only written when saving to FITS).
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
//  Gaia catalogue query → { ok, sources?, reason? }
//  sources[i] = [ ra, dec, parx, pmra, pmdec, magG, magBP, magRP, flags, flux ]
// ============================================================
function queryGaia( centerRA, centerDec, radiusDeg, magLow, magHigh ) {
   if ( typeof Gaia === "undefined" )
      return { ok: false, reason: "the Gaia process / DR3 database is not installed" };

   let server = new Gaia;
   trySet( server, "dataRelease", Gaia.prototype.DataRelease_BestAvailable );
   server.command       = "search";
   server.centerRA      = centerRA;
   server.centerDec     = centerDec;
   server.radius        = radiusDeg;
   server.magnitudeLow  = magLow;
   server.magnitudeHigh = magHigh;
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
//  Star detection (native StarDetector) — used ONLY to measure real
//  star sizes for matched Gaia sources, never to decide mask membership.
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
//  Robust global sky statistics (k-sigma clipped median over a grid).
//  The radial-walk threshold is bkg + THRESH_K_SIGMA·sigma. Using the
//  GLOBAL background intentionally biases radii larger on nebulosity —
//  oversizing a mask spot is harmless, undersizing leaves star residue.
// ============================================================
function globalSkyStats( image, ch ) {
   let W = image.width, H = image.height;
   let stepX = Math.max( 1, Math.floor( W / SKY_MAX_SAMPLES_AXIS ) );
   let stepY = Math.max( 1, Math.floor( H / SKY_MAX_SAMPLES_AXIS ) );

   let vals = [];
   for ( let y = 0; y < H; y += stepY )
      for ( let x = 0; x < W; x += stepX )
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
//  Star radius by radial profile: walk outward from the centroid in
//  8 directions in 1 px steps; a direction ends after CONSEC_BELOW
//  consecutive samples below `thresh`. Radius = MAX over directions
//  (covers saturated/elongated stars), clamped to rMax. Uses only
//  image.sample() — no assumptions about StarDetector object fields.
// ============================================================
const WALK_DIRS = [ [ 1, 0 ], [ -1, 0 ], [ 0, 1 ], [ 0, -1 ],
                    [ 0.7071, 0.7071 ], [ 0.7071, -0.7071 ],
                    [ -0.7071, 0.7071 ], [ -0.7071, -0.7071 ] ];

function measureStarRadius( image, cx, cy, ch, thresh, rMax ) {
   let W = image.width, H = image.height;
   let best = 1;
   for ( let d = 0; d < WALK_DIRS.length; ++d ) {
      let dx = WALK_DIRS[d][0], dy = WALK_DIRS[d][1];
      let below = 0, lastAbove = 0;
      for ( let r = 1; r <= rMax; ++r ) {
         let x = Math.round( cx + dx * r );
         let y = Math.round( cy + dy * r );
         if ( x < 0 || y < 0 || x >= W || y >= H )
            break;
         if ( image.sample( x, y, ch ) > thresh ) {
            lastAbove = r;
            below = 0;
         } else if ( ++below >= CONSEC_BELOW )
            break;
      }
      if ( lastAbove > best ) best = lastAbove;
   }
   return Math.min( best, rMax );
}

// ============================================================
//  Match Gaia sources to detected stars (inside the frame only) and
//  measure the real radius of each matched star. Detections without a
//  Gaia counterpart are IGNORED — that is exactly what makes galaxies
//  survive. Returns per-source radii (null = unmatched) plus the
//  (magG, radius) pairs feeding the r(G) fit.
// ============================================================
function measureMatchedRadii( image, wcs, sources, stars, ch, thresh ) {
   let W = image.width, H = image.height;
   let g = buildStarGrid( stars, MATCH_TOL_PX );
   let radii = new Array( sources.length );
   let pairsG = [], pairsR = [];
   let matched = 0;
   for ( let i = 0; i < sources.length; ++i ) {
      radii[i] = null;
      let s = sources[i];
      let p = raDecToPixel( wcs, s[0], s[1] );
      if ( !p || p.x < 0 || p.y < 0 || p.x >= W || p.y >= H )
         continue;                              // matching only inside the frame
      let si = nearestStar( g, stars, p.x, p.y, MATCH_TOL_PX );
      if ( si < 0 )
         continue;                              // Gaia star not detected here
      ++matched;
      let r = measureStarRadius( image, stars[si].pos.x, stars[si].pos.y, ch, thresh, R_MAX );
      radii[i] = r;
      if ( isFinite( s[5] ) ) {
         pairsG.push( s[5] );
         pairsR.push( r );
      }
   }
   return { radii: radii, pairsG: pairsG, pairsR: pairsR, matched: matched };
}

// ============================================================
//  Paint every Gaia source as a filled white disk. Radius priority:
//    1. measured radius (matched star),
//    2. per-frame fit r(G),
//    3. built-in fallback relation.
//  Then scaled by `scale`. Sources slightly outside the frame still
//  paint their in-frame part (diskBBox clips; null = fully outside).
// ============================================================
function renderMask( maskImage, wcs, sources, radii, fit, minR, scale ) {
   let W = maskImage.width, H = maskImage.height;
   let painted = 0, rLo = Infinity, rHi = 0;
   for ( let i = 0; i < sources.length; ++i ) {
      let s = sources[i];
      let p = raDecToPixel( wcs, s[0], s[1] );
      if ( !p )
         continue;
      let magG = isFinite( s[5] ) ? s[5] : 12.0;   // rare missing G: mid-range guess
      let r;
      if ( radii[i] !== null )
         r = Math.min( R_MAX, Math.max( minR, radii[i] ) );
      else if ( fit )
         r = radiusFromFit( fit, magG, minR, R_MAX );
      else
         r = defaultRadiusForMag( magG, minR, R_MAX );
      r *= scale;
      let bb = diskBBox( p.x, p.y, r, W, H );
      if ( !bb )
         continue;
      let r2 = r * r;
      for ( let y = bb.y0; y <= bb.y1; ++y )
         for ( let x = bb.x0; x <= bb.x1; ++x ) {
            let dx = x - p.x, dy = y - p.y;
            if ( dx*dx + dy*dy <= r2 )
               maskImage.setSample( 1, x, y, 0 );
         }
      ++painted;
      if ( r < rLo ) rLo = r;
      if ( r > rHi ) rHi = r;
   }
   return { painted: painted, rMin: rLo, rMax: rHi };
}

// ============================================================
//  One Gaussian blur pass over the finished mask (soft edges for a
//  seamless StarNet/PixelMath blend). Returns false if the Convolution
//  process is unavailable/incompatible — the caller keeps the hard mask.
// ============================================================
function smoothMask( maskWin, sigma ) {
   try {
      let P = new Convolution;
      P.mode = Convolution.prototype.Parametric;
      trySet( P, "sigma", sigma );
      trySet( P, "shape", 2.0 );          // 2 = Gaussian
      trySet( P, "aspectRatio", 1.0 );
      trySet( P, "rotationAngle", 0 );
      return P.executeOn( maskWin.mainView );
   } catch ( e ) {
      return false;
   }
}

// ============================================================
//  Dialog
// ============================================================
var GaiaStarMaskDialog = class extends Dialog {
   constructor() {
      super();
      var self = this;

      this.windowTitle = "GaiaStarMask v1.0";

      this.helpLabel = new Label( this );
      this.helpLabel.wordWrapping = true;
      this.helpLabel.useRichText = true;
      this.helpLabel.text =
         "<p><b>GaiaStarMask</b> — renders a star mask from the local Gaia DR3 " +
         "database for a plate-solved image. Only catalogued Gaia stars enter the " +
         "mask, so StarNet driven through it removes real stars and leaves " +
         "galaxies untouched.</p>";

      this.viewLabel = new Label( this );
      this.viewLabel.text = "Target image:";
      this.viewLabel.textAlignment = TextAlign_Right | TextAlign_VertCenter;
      this.viewList = new ViewList( this );
      this.viewList.getMainViews();
      if ( !ImageWindow.activeWindow.isNull )
         this.viewList.currentView = ImageWindow.activeWindow.mainView;
      this.viewSizer = new HorizontalSizer;
      this.viewSizer.spacing = 4;
      this.viewSizer.add( this.viewLabel );
      this.viewSizer.add( this.viewList, 100 );

      function makeNumeric( label, lo, hi, precision, value, tip ) {
         let n = new NumericControl( self );
         n.label.text = label;
         n.setRange( lo, hi );
         n.slider.setRange( 0, 1000 );
         n.setPrecision( precision );
         n.setValue( value );
         n.toolTip = tip;
         return n;
      }
      this.faintLimit = makeNumeric( "Faint limit (G mag):", 12, 22, 1, DEFAULT_FAINT_LIMIT,
         "Gaia query depth. 21.0 covers essentially the whole DR3 catalogue; stars fainter than this are not masked." );
      this.radiusScale = makeNumeric( "Radius scale:", 0.5, 3.0, 2, DEFAULT_RADIUS_SCALE,
         "Safety multiplier applied to every star radius. >1 masks a margin around each star." );
      this.minRadius = makeNumeric( "Min radius (px):", 1, 10, 0, DEFAULT_MIN_RADIUS,
         "Radius floor so the faintest stars still get a visible spot." );
      this.smoothness = makeNumeric( "Smoothness (px):", 0, 10, 1, DEFAULT_SMOOTHNESS,
         "Sigma of the final Gaussian blur (soft mask edges). 0 disables smoothing." );

      this.applyMaskBox = new CheckBox( this );
      this.applyMaskBox.text = "Apply as mask to target";
      this.applyMaskBox.checked = false;
      this.applyMaskBox.toolTip = "Attach the generated mask to the target image window.";

      this.ok_Button = new PushButton( this );
      this.ok_Button.text = "Run";
      this.ok_Button.onClick = function() { self.ok(); };
      this.cancel_Button = new PushButton( this );
      this.cancel_Button.text = "Cancel";
      this.cancel_Button.onClick = function() { self.cancel(); };
      this.buttonSizer = new HorizontalSizer;
      this.buttonSizer.addStretch();
      this.buttonSizer.add( this.ok_Button );
      this.buttonSizer.addSpacing( 8 );
      this.buttonSizer.add( this.cancel_Button );

      this.sizer = new VerticalSizer;
      this.sizer.margin = 8;
      this.sizer.spacing = 6;
      this.sizer.add( this.helpLabel );
      this.sizer.addSpacing( 4 );
      this.sizer.add( this.viewSizer );
      this.sizer.add( this.faintLimit );
      this.sizer.add( this.radiusScale );
      this.sizer.add( this.minRadius );
      this.sizer.add( this.smoothness );
      this.sizer.add( this.applyMaskBox );
      this.sizer.addSpacing( 4 );
      this.sizer.add( this.buttonSizer );

      this.adjustToContents();
      this.setMinWidth( 420 );
   }
};

// ============================================================
//  MAIN
// ============================================================
function main() {
   Console.show();
   log( "============================================================" );
   log( " GaiaStarMask v1.0  —  star mask from the Gaia DR3 catalogue" );
   log( "============================================================" );

   let dlg = new GaiaStarMaskDialog;
   if ( !dlg.execute() )
      return;                                   // cancelled

   let view = dlg.viewList.currentView;
   if ( !view || view.isNull ) {
      log( "ERROR: No target image selected. Open an image and pick it in the dialog." );
      return;
   }
   let faintLimit  = dlg.faintLimit.value;
   let radiusScale = dlg.radiusScale.value;
   let minRadius   = Math.round( dlg.minRadius.value );
   let smoothness  = dlg.smoothness.value;
   let applyMask   = dlg.applyMaskBox.checked;

   let win   = view.window;
   let image = view.image;
   let d     = keywordDict( win );
   let ch    = chooseChannel( image );
   let W = image.width, H = image.height;
   log( "Target          : " + view.fullId + "   " + W + " x " + H
        + "  (" + image.numberOfChannels + " ch; measuring on channel " + ch + ")" );
   log( "Parameters      : G <= " + faintLimit.toFixed( 1 )
        + "   radius x" + radiusScale.toFixed( 2 )
        + "   min r " + minRadius + " px   smooth " + smoothness.toFixed( 1 ) + " px" );

   // ── WCS ───────────────────────────────────────────────────
   let rw = resolveWCS( view, d );
   let wcs = rw.wcs;
   if ( !wcs ) {
      log( "ERROR: no WCS plate solution. Run Script > Image Analysis > ImageSolver first." );
      return;
   }
   log( "WCS             : found — " + rw.source );
   if ( wcs.projection && wcs.projection !== "Gnomonic" )
      log( "  NOTE: projection '" + wcs.projection + "' — script assumes TAN/Gnomonic;"
           + " star placement may drift far from center." );

   // ── Gaia query ────────────────────────────────────────────
   let center = pixelToRaDec( wcs, W/2, H/2 );
   let corner = pixelToRaDec( wcs, 0, 0 );
   let radius = angularSepDeg( center.ra, center.dec, corner.ra, corner.dec ) * FIELD_RADIUS_MARGIN;
   log( "Field center    : RA " + center.ra.toFixed( 4 ) + "  Dec " + center.dec.toFixed( 4 )
        + "   radius " + radius.toFixed( 3 ) + " deg" );
   let q = queryGaia( center.ra, center.dec, radius, GAIA_MAG_LOW, faintLimit );
   if ( !q.ok ) {
      log( "ERROR: " + q.reason );
      log( "  Install/check the local Gaia DR3 database (the same one SPCC uses)." );
      return;
   }
   log( "Gaia sources    : " + q.sources.length
        + " (G " + GAIA_MAG_LOW + ".." + faintLimit.toFixed( 1 ) + ")" );

   // ── Detection + radius calibration ────────────────────────
   log( "Detecting stars ... (native StarDetector; sizes only, never membership)" );
   let stars = detectStars( image );
   log( "Stars detected  : " + stars.length );

   let sky = globalSkyStats( image, ch );
   let thresh = sky.bkg + THRESH_K_SIGMA * sky.sigma;
   log( "Sky background  : " + sky.bkg.toPrecision( 4 )
        + "   sigma " + sky.sigma.toPrecision( 4 )
        + "   walk threshold " + thresh.toPrecision( 4 ) );

   let cal = measureMatchedRadii( image, wcs, q.sources, stars, ch, thresh );
   log( "Matched         : " + cal.matched + " of " + q.sources.length + " Gaia sources" );

   let fit = null;
   if ( cal.pairsG.length >= MIN_FIT_PAIRS ) {
      fit = robustLinearFit( cal.pairsG, cal.pairsR, FIT_CLIP_K, FIT_CLIP_ITERS );
      if ( fit )
         log( "r(G) fit        : r = " + fit.a.toFixed( 2 ) + " " +
              (fit.b < 0 ? "- " : "+ ") + Math.abs( fit.b ).toFixed( 3 ) + "*G   ("
              + fit.n + " pairs, scatter " + fit.scatter.toFixed( 2 ) + " px)" );
   }
   if ( !fit )
      log( "WARNING: only " + cal.pairsG.length + " matched pairs (need " + MIN_FIT_PAIRS
           + ") — unmatched stars use the built-in fallback r(G) = "
           + FALLBACK_R_A + " " + FALLBACK_R_B + "*G." );

   // ── Render ────────────────────────────────────────────────
   let maskId = view.id + "_gaia_mask";
   let maskWin = new ImageWindow( W, H, 1, 32, true, false, maskId );
   let maskView = maskWin.mainView;
   maskView.beginProcess( UndoFlag_NoSwapFile );
   maskView.image.fill( 0 );
   let rr = renderMask( maskView.image, wcs, q.sources, cal.radii, fit, minRadius, radiusScale );
   maskView.endProcess();
   log( "Painted         : " + rr.painted + " stars   (radius "
        + ( rr.painted ? rr.rMin.toFixed( 1 ) + ".." + rr.rMax.toFixed( 1 ) : "-" ) + " px)" );

   // ── Smooth ────────────────────────────────────────────────
   if ( smoothness > 0 ) {
      if ( smoothMask( maskWin, smoothness ) )
         log( "Smoothing       : Gaussian sigma " + smoothness.toFixed( 1 ) + " px" );
      else
         log( "WARNING: Convolution failed on this build — mask left unsmoothed." );
   } else
      log( "Smoothing       : disabled" );

   maskWin.show();

   if ( applyMask ) {
      try {
         win.mask = maskWin;
         win.maskEnabled = true;
         log( "Mask applied to : " + view.fullId );
      } catch ( e ) {
         log( "WARNING: could not attach mask to the target window: " + e.message );
      }
   }

   log( "------------------------------------------------------------" );
   log( " Mask window     : " + maskWin.mainView.fullId );
   log( " Remember: everything the mask does NOT cover is, by definition," );
   log( " not a Gaia star — StarNet through this mask leaves it alone." );
   log( "============================================================" );
}

try {
   main();
} catch ( e ) {
   // PJSR native errors are often thrown as plain strings (no .message/.stack),
   // not Error objects — fall back to String(e) so the console always shows
   // the real reason instead of "undefined".
   log( "ERROR: unexpected exception — " + ( e && e.message ? e.message : String( e ) ) );
}
