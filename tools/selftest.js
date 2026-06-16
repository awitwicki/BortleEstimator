// ============================================================
// tools/selftest.js — Node.js verification of the sky-quality math.
//
// Run:  node tools/selftest.js
//
// EXTRACTS the "portable sky-quality math" block straight out of the shipped
// BortleEstimator.js (between its BEGIN/END markers) and evaluates it under
// Node. So the math tested here is byte-for-byte the math that runs in
// PixInsight — no second copy to drift.
// ============================================================

const fs   = require( "node:fs" );
const path = require( "node:path" );
const vm   = require( "node:vm" );

const SCRIPT = path.join( __dirname, "..", "src", "scripts",
                          "BortleEstimator", "BortleEstimator.js" );
const src = fs.readFileSync( SCRIPT, "utf8" );

const bi = src.indexOf( "BEGIN portable sky-quality math" );
const ei = src.indexOf( "END portable sky-quality math" );
if ( bi < 0 || ei < 0 ) {
   console.error( "FATAL: could not find the math block markers in " + SCRIPT );
   process.exit( 2 );
}
const block = src.slice( src.indexOf( "\n", bi ) + 1, src.lastIndexOf( "\n", ei ) );

// Run the trusted, repo-local math block in an isolated VM context.
const sandbox = { module: { exports: {} } };
vm.createContext( sandbox );
vm.runInContext(
   block + "\nmodule.exports = { safeLog10, median, mad, percentile, robustZeroPoint, " +
           "BORTLE_TABLE, sqmToBortle, sqmToNELM, perPixelMag, surfaceBrightness, " +
           "buildWCS, pixelScaleFromWCSObj, pixelToRaDec, raDecToPixel, angularSepDeg };",
   sandbox, { filename: "skyquality-math.extracted.js" } );
const lib = sandbox.module.exports;

let failures = 0;
function approx( a, b, eps ) { return Math.abs( a - b ) <= (eps === undefined ? 1e-9 : eps); }
function check( name, got, want, eps ) {
   const ok = (typeof want === "number") ? approx( got, want, eps ) : (got === want);
   console.log( (ok ? "  PASS  " : "  FAIL  ") + name
              + "   got=" + JSON.stringify( got )
              + (ok ? "" : "  want=" + JSON.stringify( want )) );
   if ( !ok ) ++failures;
}

console.log( "== math block extracted from BortleEstimator.js (" + block.length + " chars) ==" );

console.log( "== safeLog10 / median / mad / percentile ==" );
check( "safeLog10(1000)",       lib.safeLog10( 1000 ),       3 );
check( "median([3,1,2])",       lib.median( [3,1,2] ),       2 );
check( "median([4,1,3,2])",     lib.median( [4,1,3,2] ),     2.5 );
check( "mad([1,2,3,100], 2)",   lib.mad( [1,2,3,100], 2 ),   1 );
check( "percentile([10,20,30,40],0)",   lib.percentile( [10,20,30,40], 0 ),   10 );
check( "percentile([10,20,30,40],1)",   lib.percentile( [10,20,30,40], 1 ),   40 );

console.log( "== robustZeroPoint (clips an outlier) ==" );
const rz = lib.robustZeroPoint(
   [20.0, 20.1, 19.9, 20.2, 19.8, 20.05, 19.95, 20.15, 19.85, 30.0], 3, 3 );
check( "robustZeroPoint zp", rz.zp, 20, 0.2 );
check( "robustZeroPoint dropped outlier (n<=9)", rz.n <= 9, true );

console.log( "== sqmToBortle (table boundaries) ==" );
check( "sqmToBortle(22.0).cls", lib.sqmToBortle( 22.0 ).cls, 1 );
check( "sqmToBortle(21.7).cls", lib.sqmToBortle( 21.7 ).cls, 1 );
check( "sqmToBortle(21.6).cls", lib.sqmToBortle( 21.6 ).cls, 2 );
check( "sqmToBortle(20.85).cls",lib.sqmToBortle( 20.85 ).cls,4 );
check( "sqmToBortle(18.2).cls", lib.sqmToBortle( 18.2 ).cls, 7 );
check( "sqmToBortle(16.0).cls", lib.sqmToBortle( 16.0 ).cls, 9 );

console.log( "== sqmToNELM (Unihedron 'average observer') ==" );
check( "NELM(22.0)", lib.sqmToNELM( 22.0 ), 6.625, 1e-3 );
check( "NELM(18.0)", lib.sqmToNELM( 18.0 ), 3.968, 1e-3 );

console.log( "== surfaceBrightness ==" );
check( "perPixelMag(17,0.01)", lib.perPixelMag( 17, 0.01 ), 22, 1e-9 );
check( "surfaceBrightness(17,0.01,1.83)",
       lib.surfaceBrightness( 17, 0.01, 1.83 ),
       22 + 5 * Math.log10( 1.83 ), 1e-9 );
check( "surfaceBrightness with 1\"/px == perPixelMag",
       lib.surfaceBrightness( 20, 0.02, 1 ), lib.perPixelMag( 20, 0.02 ), 1e-12 );

console.log( "== WCS: build + pixel scale ==" );
// Synthetic TAN solution: 2.9 "/px, RA=180, Dec=0, ref pixel (1000,1000), 1-based.
const wd = {
   CRVAL1: "180", CRVAL2: "0", CRPIX1: "1000", CRPIX2: "1000",
   CD1_1: String( -2.9/3600 ), CD1_2: "0", CD2_1: "0", CD2_2: String( 2.9/3600 )
};
const wcs = lib.buildWCS( wd );
check( "buildWCS not null", wcs !== null, true );
check( "pixelScaleFromWCSObj == 2.9", lib.pixelScaleFromWCSObj( wcs ), 2.9, 1e-6 );

console.log( "== WCS: pixel -> RA/Dec -> pixel round-trip ==" );
for ( const [px, py] of [[1000,1000],[1234,567],[0,0],[1999,1999]] ) {
   const rd = lib.pixelToRaDec( wcs, px, py );
   const back = lib.raDecToPixel( wcs, rd.ra, rd.dec );
   check( "roundtrip x @(" + px + "," + py + ")", back.x, px, 1e-4 );
   check( "roundtrip y @(" + px + "," + py + ")", back.y, py, 1e-4 );
}
// Reference pixel maps exactly to CRVAL (1-based CRPIX 1000 == 0-based 999).
const c = lib.pixelToRaDec( wcs, 999, 999 );
check( "CRPIX -> CRVAL ra",  c.ra,  180, 1e-9 );
check( "CRPIX -> CRVAL dec", c.dec, 0,   1e-9 );

console.log( "== angular separation ==" );
check( "sep( (0,0),(0,90) ) == 90", lib.angularSepDeg( 0, 0, 0, 90 ), 90, 1e-9 );
check( "sep along RA at dec0 ~ dRA", lib.angularSepDeg( 180, 0, 180.01, 0 ), 0.01, 1e-6 );

console.log( "" );
if ( failures === 0 ) {
   console.log( "ALL TESTS PASSED" );
   process.exit( 0 );
} else {
   console.log( failures + " TEST(S) FAILED" );
   process.exit( 1 );
}
