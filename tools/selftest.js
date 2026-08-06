// ============================================================
// tools/selftest.js — Node.js verification of the portable math blocks.
//
// Run:  node tools/selftest.js
//
// EXTRACTS the "portable ... math" blocks straight out of the shipped
// scripts (between their BEGIN/END markers) and evaluates them under
// Node. So the math tested here is byte-for-byte the math that runs in
// PixInsight — no second copy to drift.
// ============================================================

const fs   = require( "node:fs" );
const path = require( "node:path" );
const vm   = require( "node:vm" );

// Extract the marked block from a script and evaluate it in an isolated
// VM context. Returns an object exposing the named symbols.
function extractBlock( relPath, beginMarker, endMarker, exportNames ) {
   const file = path.join( __dirname, "..", relPath );
   const src = fs.readFileSync( file, "utf8" );
   const bi = src.indexOf( beginMarker );
   const ei = src.indexOf( endMarker );
   if ( bi < 0 || ei < 0 ) {
      console.error( "FATAL: could not find the math block markers in " + file );
      process.exit( 2 );
   }
   const block = src.slice( src.indexOf( "\n", bi ) + 1, src.lastIndexOf( "\n", ei ) );
   const sandbox = { module: { exports: {} } };
   vm.createContext( sandbox );
   vm.runInContext(
      block + "\nmodule.exports = { " + exportNames.join( ", " ) + " };",
      sandbox, { filename: path.basename( relPath ) + ".extracted.js" } );
   console.log( "== math block extracted from " + relPath + " (" + block.length + " chars) ==" );
   return sandbox.module.exports;
}

let failures = 0;
function approx( a, b, eps ) { return Math.abs( a - b ) <= (eps === undefined ? 1e-9 : eps); }
function check( name, got, want, eps ) {
   const ok = (typeof want === "number") ? approx( got, want, eps ) : (got === want);
   console.log( (ok ? "  PASS  " : "  FAIL  ") + name
              + "   got=" + JSON.stringify( got )
              + (ok ? "" : "  want=" + JSON.stringify( want )) );
   if ( !ok ) ++failures;
}

// ============================================================
//  BortleEstimator — sky-quality math
// ============================================================
const sky = extractBlock(
   path.join( "src", "scripts", "BortleEstimator", "BortleEstimator.js" ),
   "BEGIN portable sky-quality math", "END portable sky-quality math",
   [ "safeLog10", "median", "mad", "percentile", "robustZeroPoint",
     "gaiaGToV", "BORTLE_TABLE", "sqmToBortle", "sqmToNELM", "perPixelMag",
     "surfaceBrightness", "buildWCS", "pixelScaleFromWCSObj",
     "pixelToRaDec", "raDecToPixel", "angularSepDeg",
     "deriveApertureRadii", "gaussianFWHM", "gaussianEnclosedFraction",
     "moffatFWHM", "moffatEnclosedFraction", "apertureCorrectionMag",
     "secondMomentFWHM" ] );

console.log( "== safeLog10 / median / mad / percentile ==" );
check( "safeLog10(1000)",       sky.safeLog10( 1000 ),       3 );
check( "median([3,1,2])",       sky.median( [3,1,2] ),       2 );
check( "median([4,1,3,2])",     sky.median( [4,1,3,2] ),     2.5 );
check( "mad([1,2,3,100], 2)",   sky.mad( [1,2,3,100], 2 ),   1 );
check( "percentile([10,20,30,40],0)",   sky.percentile( [10,20,30,40], 0 ),   10 );
check( "percentile([10,20,30,40],1)",   sky.percentile( [10,20,30,40], 1 ),   40 );

console.log( "== robustZeroPoint (clips an outlier) ==" );
const rz = sky.robustZeroPoint(
   [20.0, 20.1, 19.9, 20.2, 19.8, 20.05, 19.95, 20.15, 19.85, 30.0], 3, 3 );
check( "robustZeroPoint zp", rz.zp, 20, 0.2 );
check( "robustZeroPoint dropped outlier (n<=9)", rz.n <= 9, true );

console.log( "== gaiaGToV (Gaia DR3 G -> Johnson V transform) ==" );
// BP-RP = 0  =>  G-V = -0.02704  =>  V = G + 0.02704
check( "gaiaGToV bp-rp=0", sky.gaiaGToV( 15, 10, 10 ), 15 + 0.02704, 1e-9 );
// BP-RP = 1  =>  G-V = -0.02704+0.01424-0.2156+0.01426 = -0.2143
check( "gaiaGToV bp-rp=1", sky.gaiaGToV( 12, 11, 10 ),
       12 - ( -0.02704 + 0.01424 - 0.2156 + 0.01426 ), 1e-9 );
check( "gaiaGToV missing BP -> NaN", Number.isNaN( sky.gaiaGToV( 12, Number.NaN, 10 ) ), true );
check( "gaiaGToV missing RP -> NaN", Number.isNaN( sky.gaiaGToV( 12, 11, undefined ) ), true );

console.log( "== FWHM / PSF aperture math ==" );
check( "gaussianFWHM(sigma=2)", sky.gaussianFWHM( 2 ), 2 * Math.sqrt( 2 * Math.LN2 ) * 2, 1e-9 );
check( "gaussianEnclosedFraction(r=sigma)", sky.gaussianEnclosedFraction( 2, 2 ),
       1 - Math.exp( -0.5 ), 1e-9 );
check( "gaussianEnclosedFraction(r=0)", sky.gaussianEnclosedFraction( 0, 2 ), 0, 1e-9 );
check( "moffatFWHM(alpha=1,beta=4)", sky.moffatFWHM( 1, 4 ),
       2 * Math.sqrt( Math.pow( 2, 0.25 ) - 1 ), 1e-9 );
check( "moffatEnclosedFraction(r=0)", sky.moffatEnclosedFraction( 0, 1, 4 ), 0, 1e-9 );
check( "moffatEnclosedFraction(r=alpha,beta=4)", sky.moffatEnclosedFraction( 1, 1, 4 ), 0.875, 1e-9 );
check( "apertureCorrectionMag(1)", sky.apertureCorrectionMag( 1 ), 0, 1e-9 );
check( "apertureCorrectionMag(0.5)", sky.apertureCorrectionMag( 0.5 ), -2.5 * Math.log10( 0.5 ), 1e-9 );
check( "apertureCorrectionMag(0) -> 0 (guard)", sky.apertureCorrectionMag( 0 ), 0 );
check( "apertureCorrectionMag(1.5) -> 0 (guard)", sky.apertureCorrectionMag( 1.5 ), 0 );

console.log( "== deriveApertureRadii ==" );
let dr1 = sky.deriveApertureRadii( 3, 4, 20 );
check( "deriveApertureRadii(3) apR", dr1.apR, 8 );
check( "deriveApertureRadii(3) skyR1", dr1.skyR1, 11 );
check( "deriveApertureRadii(3) skyR2", dr1.skyR2, 16 );
let dr2 = sky.deriveApertureRadii( 1, 4, 20 );
check( "deriveApertureRadii(1) clamps to min", dr2.apR, 4 );
let dr3 = sky.deriveApertureRadii( 20, 4, 20 );
check( "deriveApertureRadii(20) clamps to max", dr3.apR, 20 );

console.log( "== secondMomentFWHM (synthetic Gaussian patch) ==" );
(function() {
   let sigma = 2.0, w = 21, h = 21, cx = 10, cy = 10;
   let patch = new Array( w * h );
   for ( let y = 0; y < h; ++y )
      for ( let x = 0; x < w; ++x ) {
         let dx = x - cx, dy = y - cy;
         patch[y * w + x] = Math.exp( -( dx * dx + dy * dy ) / ( 2 * sigma * sigma ) );
      }
   let fwhm = sky.secondMomentFWHM( patch, w, h );
   check( "secondMomentFWHM ~ 2.3548*sigma", fwhm, sky.gaussianFWHM( sigma ), 0.05 );
})();
check( "secondMomentFWHM all-zero patch -> null", sky.secondMomentFWHM( new Array( 9 ).fill( 0 ), 3, 3 ), null );

console.log( "== sqmToBortle (table boundaries) ==" );
check( "sqmToBortle(22.0).cls", sky.sqmToBortle( 22.0 ).cls, 1 );
check( "sqmToBortle(21.7).cls", sky.sqmToBortle( 21.7 ).cls, 1 );
check( "sqmToBortle(21.6).cls", sky.sqmToBortle( 21.6 ).cls, 2 );
check( "sqmToBortle(20.85).cls",sky.sqmToBortle( 20.85 ).cls,4 );
check( "sqmToBortle(18.2).cls", sky.sqmToBortle( 18.2 ).cls, 7 );
check( "sqmToBortle(16.0).cls", sky.sqmToBortle( 16.0 ).cls, 9 );

console.log( "== sqmToNELM (Unihedron 'average observer') ==" );
check( "NELM(22.0)", sky.sqmToNELM( 22.0 ), 6.625, 1e-3 );
check( "NELM(18.0)", sky.sqmToNELM( 18.0 ), 3.968, 1e-3 );

console.log( "== surfaceBrightness ==" );
check( "perPixelMag(17,0.01)", sky.perPixelMag( 17, 0.01 ), 22, 1e-9 );
check( "surfaceBrightness(17,0.01,1.83)",
       sky.surfaceBrightness( 17, 0.01, 1.83 ),
       22 + 5 * Math.log10( 1.83 ), 1e-9 );
check( "surfaceBrightness with 1\"/px == perPixelMag",
       sky.surfaceBrightness( 20, 0.02, 1 ), sky.perPixelMag( 20, 0.02 ), 1e-12 );

console.log( "== WCS: build + pixel scale ==" );
// Synthetic TAN solution: 2.9 "/px, RA=180, Dec=0, ref pixel (1000,1000), 1-based.
const wd = {
   CRVAL1: "180", CRVAL2: "0", CRPIX1: "1000", CRPIX2: "1000",
   CD1_1: String( -2.9/3600 ), CD1_2: "0", CD2_1: "0", CD2_2: String( 2.9/3600 )
};
const wcs = sky.buildWCS( wd );
check( "buildWCS not null", wcs !== null, true );
check( "pixelScaleFromWCSObj == 2.9", sky.pixelScaleFromWCSObj( wcs ), 2.9, 1e-6 );

console.log( "== WCS: pixel -> RA/Dec -> pixel round-trip ==" );
for ( const [px, py] of [[1000,1000],[1234,567],[0,0],[1999,1999]] ) {
   const rd = sky.pixelToRaDec( wcs, px, py );
   const back = sky.raDecToPixel( wcs, rd.ra, rd.dec );
   check( "roundtrip x @(" + px + "," + py + ")", back.x, px, 1e-4 );
   check( "roundtrip y @(" + px + "," + py + ")", back.y, py, 1e-4 );
}
// Reference pixel maps exactly to CRVAL (1-based CRPIX 1000 == 0-based 999).
const c = sky.pixelToRaDec( wcs, 999, 999 );
check( "CRPIX -> CRVAL ra",  c.ra,  180, 1e-9 );
check( "CRPIX -> CRVAL dec", c.dec, 0,   1e-9 );

console.log( "== angular separation ==" );
check( "sep( (0,0),(0,90) ) == 90", sky.angularSepDeg( 0, 0, 0, 90 ), 90, 1e-9 );
check( "sep along RA at dec0 ~ dRA", sky.angularSepDeg( 180, 0, 180.01, 0 ), 0.01, 1e-6 );

// ============================================================

// ============================================================
//  GaiaStarMask — mask math
// ============================================================
const msk = extractBlock(
   path.join( "src", "scripts", "GaiaStarMask", "GaiaStarMask.js" ),
   "BEGIN portable mask math", "END portable mask math",
   [ "median", "mad", "buildWCS", "pixelToRaDec", "raDecToPixel",
     "angularSepDeg", "robustLinearFit", "radiusFromFit",
     "defaultRadiusForMag", "diskBBox" ] );

console.log( "== GaiaStarMask: robustLinearFit ==" );
const gx = [8, 10, 12, 14, 16, 18];
const gy = gx.map( x => 16 - 0.7 * x );
const f1 = msk.robustLinearFit( gx, gy, 3, 3 );
check( "fit exact a", f1.a, 16, 1e-9 );
check( "fit exact b", f1.b, -0.7, 1e-9 );
check( "fit exact n", f1.n, 6 );
const f2 = msk.robustLinearFit( gx.concat( [12] ), gy.concat( [40] ), 3, 3 );
check( "fit clips outlier a", f2.a, 16, 1e-6 );
check( "fit clips outlier b", f2.b, -0.7, 1e-6 );
check( "fit clips outlier n", f2.n, 6 );
const f3 = msk.robustLinearFit( [5, 5, 5], [1, 2, 3], 3, 3 );
check( "fit degenerate b", f3.b, 0 );
check( "fit degenerate a", f3.a, 2 );
check( "fit too few -> null", msk.robustLinearFit( [1], [2], 3, 3 ), null );

console.log( "== GaiaStarMask: radius helpers ==" );
const ft = { a: 16, b: -0.7 };
check( "radiusFromFit mid",    msk.radiusFromFit( ft, 10, 2, 64 ), 9, 1e-9 );
check( "radiusFromFit minclamp", msk.radiusFromFit( ft, 21, 2, 64 ), 2 );
check( "radiusFromFit maxclamp", msk.radiusFromFit( ft, 0, 2, 12 ), 12 );
check( "defaultRadiusForMag mid", msk.defaultRadiusForMag( 10, 2, 64 ), 9, 1e-9 );
check( "defaultRadiusForMag minclamp", msk.defaultRadiusForMag( 21, 2, 64 ), 2 );
check( "defaultRadiusForMag maxclamp", msk.defaultRadiusForMag( 0, 2, 12 ), 12 );

console.log( "== GaiaStarMask: diskBBox ==" );
const bb1 = msk.diskBBox( 10, 10, 3, 100, 100 );
check( "bbox x0", bb1.x0, 7 );
check( "bbox x1", bb1.x1, 13 );
check( "bbox y0", bb1.y0, 7 );
check( "bbox y1", bb1.y1, 13 );
const bb2 = msk.diskBBox( -2, 50, 5, 100, 100 );   // partially outside: clamped
check( "bbox clamp x0", bb2.x0, 0 );
check( "bbox clamp x1", bb2.x1, 3 );
check( "bbox fully outside -> null", msk.diskBBox( -10, 50, 3, 100, 100 ), null );

console.log( "== GaiaStarMask: WCS copy round-trip ==" );
const mwcs = msk.buildWCS( wd );   // reuse the `wd` fixture defined above
check( "msk buildWCS not null", mwcs !== null, true );
const mrd = msk.pixelToRaDec( mwcs, 1234, 567 );
const mback = msk.raDecToPixel( mwcs, mrd.ra, mrd.dec );
check( "msk roundtrip x", mback.x, 1234, 1e-4 );
check( "msk roundtrip y", mback.y, 567, 1e-4 );
check( "msk sep((0,0),(0,90))", msk.angularSepDeg( 0, 0, 0, 90 ), 90, 1e-9 );
check( "msk median([3,1,2])", msk.median( [3,1,2] ), 2 );
//  Summary
// ============================================================
console.log( "" );
if ( failures === 0 ) {
   console.log( "ALL TESTS PASSED" );
   process.exit( 0 );
} else {
   console.log( failures + " TEST(S) FAILED" );
   process.exit( 1 );
}
