# CLAUDE.md

Guidance for Claude Code when working in this repository — a collection of
[PixInsight](https://pixinsight.com/) feature scripts written for the **V8
JavaScript runtime** introduced in PixInsight 1.9.4 "Lockhart". PJSR
(PixInsight JavaScript Runtime) is *not* plain Node/browser JS — it has its
own global object model, and code that looks idiomatic can throw at runtime
in ways `node --check` will never catch. This file exists so a new script
doesn't have to re-discover these facts by trial and error in a real
PixInsight session.

## Repository layout

```
src/scripts/BortleEstimator/   headless batch script (no GUI) — sky SQM/Bortle estimator
src/scripts/GaiaStarMask/      GUI script (Dialog) — Gaia-catalogue star mask generator
tools/selftest.js              Node harness: extracts + tests each script's
                                portable pure-math block (see below)
tools/build-package.sh         zips src/scripts (the whole collection) into the installable update package
```

Each script is a **single self-contained file** (no `#include` of *other
project scripts* — this repo has never split a script's own logic across
files, and the PixInsight Feature-Scripts installer expects one file per
feature). This does **not** forbid `#include`ing PixInsight's own standard
`pjsr/*.jsh` headers — see below, those are frequently required.

## Hard requirements for every script

- **`#engine v8` must be the literal first line of the file**, before any
  comment. PixInsight 1.9.4 replaced the legacy SpiderMonkey (`sm`) engine
  with V8; on Apple Silicon builds the legacy engine isn't available at all,
  so a missing directive fails immediately with "legacy 'sm' JavaScript
  engine is not available."
- Immediately after the `#feature-id`/`#feature-info`/`#include` directive
  block, call `CoreApplication.ensureMinimumVersion( 1, 9, 4 );` before
  touching any PixInsight API.
- `#feature-info` must be a **single line** — no `\` continuation. A
  continuation is invisible to the syntax-check trick below (it only strips
  lines starting with `#`, so continuation lines are left behind as bare
  text and can trip `node --check` with a confusing error) — BortleEstimator
  predates this rule and still uses a `\`-continued `#feature-info`; don't
  "fix" it reflexively, its syntax check has always failed for that specific
  reason while the script itself runs fine in PixInsight. New scripts should
  just keep it one line and avoid the whole issue.
- **`#feature-id` syntax is `UniqueId : Category > Menu Label`** (with the
  colon). All scripts share one PixInsight category: **`AW's scripts`**, e.g.
  `#feature-id    GaiaStarMask : AW's scripts > GaiaStarMask` — this is what
  groups every script from this repo under one folder in PixInsight's Script
  menu instead of scattering them across generic categories. Verified against
  all 94 `#feature-id` lines in the official scripts bundled with PixInsight
  (`/Applications/PixInsight/src/scripts/`) — every single one uses the
  colon form; the older `Category > Label` form (no id, no colon) that
  BortleEstimator/GaiaStarMask originally shipped with has no confirmed
  precedent and was replaced.

## PJSR global object model — read this before writing GUI code

PJSR exposes two very different kinds of "globals," and confusing them is
the single most common source of a script that silently does nothing or
throws a cryptic error under V8:

**1. Process/control classes are always global — no `#include` needed.**
`Dialog`, `ViewList`, `NumericControl`, `CheckBox`, `PushButton`, `Label`,
`HorizontalSizer`, `VerticalSizer`, `ImageWindow`, `StarDetector`, `Gaia`,
`Convolution`, `Console`, `CoreApplication`, etc. — these are bound directly
into the global scope by the PJSR runtime itself. Just use them.

**2. Enum/bitmask *constants* are NOT global — each family needs an
explicit `#include <pjsr/Xxx.jsh>`.** Things like `TextAlign_Right`,
`TextAlign_VertCenter`, `UndoFlag_NoSwapFile`, `StdIcon_Error`,
`StdButton_Yes`, `FrameStyle_Box`, `DataType_Float32` and dozens of others
live in header files under `<PixInsight install>/include/pjsr/*.jsh` and are
**silently undefined** — `ReferenceError: X is not defined` — unless you
include the matching header. This is easy to miss because omitting the
include produces no error until the exact line that reads the constant
actually executes (so it can hide behind an early return / dialog-open
path and only bite during a real user run).

  Grep the shipped file to find the constant, then include it:
  ```bash
  grep -rn "define TextAlign_Right" /Applications/PixInsight/include/pjsr/
  # -> pjsr/TextAlign.jsh
  ```
  Add near the top, after `#feature-info`, before `ensureMinimumVersion`:
  ```js
  #include <pjsr/TextAlign.jsh>
  #include <pjsr/UndoFlag.jsh>
  ```
  Before writing a dialog, grep your own draft for capitalized
  `Word_Word`-style identifiers and pre-empt every one of them:
  ```bash
  grep -noE '\b[A-Z][A-Za-z]+_[A-Za-z0-9]+' src/scripts/YourScript/YourScript.js | sort -u
  ```

**3. Dialog subclassing MUST use real ES6 `class ... extends Dialog`.**
Countless older PJSR examples (and PixInsight's own SpiderMonkey-era sample
scripts) use this idiom:
```js
// BROKEN under the V8 engine — do not use.
function MyDialog() {
   this.__base__ = Dialog;
   this.__base__();   // throws: "The 'Dialog' class constructor cannot be
                       //          invoked without 'new'"
   ...
}
MyDialog.prototype = new Dialog;
```
Under V8, `Dialog` (and other GUI base classes) are implemented as genuine
ES6 classes, which unconditionally reject being invoked without `new` —
`this.__base__()` is a plain method call, not a `new` expression, so it
throws even though `this` is bound correctly. The fix is to use real class
syntax, which several of PixInsight's own bundled scripts have already
migrated to (e.g. `MaskMerge.js`):
```js
var MyDialog = class extends Dialog {
   constructor() {
      super();
      var self = this;          // still needed for closures (onClick, etc.)
      this.windowTitle = "...";
      ...
   }
};
// no `.prototype = new Dialog` line needed — `extends` wires the chain.
```
Instantiate exactly as before: `let dlg = new MyDialog();` / `new MyDialog`.

**4. Native/PJSR exceptions are often thrown as plain strings, not `Error`
objects.** `e.message` and `e.stack` may both be `undefined` even for a real,
informative failure — the actual text is in `e` itself (`typeof e ===
"string"`). Any top-level catch-all should do:
```js
log( "ERROR: " + ( e && e.message ? e.message : String( e ) ) );
```
never just `e.message`, or you'll print the literal string `"undefined"` for
exactly the errors you most need to see.

## When something "just doesn't work" in PixInsight

`node tools/selftest.js` and the syntax-check trick below only cover pure
JS syntax and the Node-testable math blocks — **none of the GUI/process API
surface is exercised until a human runs the script inside real PixInsight.**
When a script mysteriously does nothing, or throws something opaque:

1. **Confirm you're editing the file PixInsight is actually running.** If
   development happens in a worktree (`.claude/worktrees/...` or similar)
   while PixInsight's Feature Scripts / Script Editor points at the main
   checkout path, the two can silently diverge — PixInsight keeps running a
   stale snapshot while every edit lands in the worktree copy. Symptom: the
   script "runs" (prints nothing, no error, UI stays responsive) because
   it's actually executing an old partial version with no `main()` call at
   the end. Diff the file PixInsight's path reports in its "Processing
   script file: ..." line against your dev copy before debugging anything
   else.
2. **Bisect with temporary `Console.writeln()`/`log()` checkpoints** around
   suspect top-level statements and around any construction of a native
   class (`new Dialog`, `new SomeProcess`). Anything at true top level
   (outside `main()`/its `try/catch`) that throws will abort the script
   *before* your own banner or error handler ever prints — that silence is
   itself diagnostic (it tells you the failure is upstream of `main()`).
3. **When an exception's `.message` is `undefined`, log `String(e)`,
   `typeof e`, and `for (let k in e) ...`** in one shot rather than
   iterating — PJSR's thrown value is very often a plain string (see point 4
   above) and this gets you the real message in a single round-trip instead
   of several.
4. **Cross-check against the scripts actually shipped with the user's
   PixInsight install** (typically `/Applications/PixInsight/src/scripts/`
   on macOS) — they run under the exact engine/build in question and are
   the fastest way to confirm whether a pattern is broken in general or
   just in your script. `grep -rn "<the pattern>" /Applications/PixInsight/src/scripts`
   settles most "is this a known-good idiom" questions in seconds.
5. Always remove temporary debug instrumentation once the root cause is
   confirmed — don't leave `[DEBUG]` checkpoints in a script you hand back
   to the user.

## Previously documented gotchas (BortleEstimator)

- **WCS plate solutions live in VIEW PROPERTIES, not FITS keywords** since
  PixInsight core 1.8.9-2: `PCL:AstrometricSolution:ReferenceCelestialCoordinates`
  (CRVAL), `ReferenceImageCoordinates` (CRPIX), `LinearTransformationMatrix`
  (CD matrix). FITS keywords are a fallback only, present when a file was
  saved to FITS. Reference implementation:
  `/Applications/PixInsight/src/scripts/AdP/WCSmetadata.jsh`.
- **`Gaia` process output** (`server.sources`) is an array of flat records:
  `[ra, dec, parx, pmra, pmdec, magG, magBP, magRP, flags, flux]` — G
  magnitude is `s[5]`.
- Guard optional native-object properties with a `trySet(obj, name, value)`
  helper (`try { obj[name] = value } catch(e){}`) — property availability
  can vary across PixInsight builds.
- **`View.viewById(id)` returns plain `null` for a missing view — NOT a
  "null view" object with `.isNull`.** This is the opposite convention from
  `ImageWindow.windowById(id)`, which DOES return a null-object (check via
  `win.isNull`). Mixing them up — e.g. writing
  `!View.viewById(id).isNull` to test "does this view exist yet" — throws
  `Cannot read properties of null (reading 'isNull')` on the very first call
  for an id that doesn't exist yet, which is exactly the case a
  unique-id-generator loop hits immediately. The bundled
  `FWHMEccentricity.js`'s `uniqueViewIdNoLeadingZero()` gets this right by
  testing `View.viewById(id)` directly for truthiness:
  ```js
  function uniqueViewId( baseId ) {
     let id = baseId;
     for ( let i = 1; View.viewById( id ); ++i )   // truthy/falsy, no .isNull
        id = baseId + i;
     return id;
  }
  ```
  This bit BortleEstimator's region-selection dialog in real testing: the
  script ran fine end-to-end and printed valid results because the caller
  (`getMeasurementRegion`) wraps dialog construction in a `try/catch` that
  falls back to the central-crop default — so the dialog simply never
  appeared, with only a WARNING line in the Console giving it away. A
  silently-swallowed exception behind a graceful fallback is easy to miss;
  when a GUI feature "does nothing" but the script otherwise completes
  normally, grep the Console output for that WARNING/catch line before
  assuming the feature itself is unimplemented or misconfigured.

## Testing workflow

- **Pure math**: keep engine-agnostic math (no PixInsight globals) inside a
  clearly marked `// ===== BEGIN portable ... math ===== ... END =====`
  block in the script. `tools/selftest.js` extracts that exact block via
  `extractBlock()` and runs it under Node with real numeric assertions — so
  the tested math is byte-for-byte the shipped math. Run after every change:
  ```bash
  node tools/selftest.js
  ```
- **Syntax check** (catches real JS syntax errors, NOT missing `#include`s
  or PJSR-specific runtime issues — see the section above for those):
  ```bash
  TMP="$(mktemp -u).js" && sed '/^#/d' src/scripts/YourScript/YourScript.js > "$TMP" && node --check "$TMP" && echo SYNTAX-OK; rm -f "$TMP"
  ```
- **Everything else — GUI construction, process calls, catalogue queries,
  image I/O — has no substitute for running inside real PixInsight.** Don't
  claim a GUI script "works" from Node-side checks alone.

## Release workflow

Changes to a script go through three stages, in order — don't skip ahead:

1. **Develop + test as a Feature Script.** Run `node tools/selftest.js` and
   the syntax-check trick after every change, then have the user actually
   run the script inside PixInsight (Script Editor or an installed Feature
   Script pointing at this checkout) until they confirm it works. Node-side
   checks alone are never sufficient for anything touching the GUI/process
   API — see "When something 'just doesn't work'" and "Testing workflow"
   above.
2. **Once — and only once — the user confirms it works, pack the
   collection into the installable update package:**
   ```bash
   tools/build-package.sh <version>       # e.g. next minor: 1.2.0
   ```
   This zips all of `src/scripts/` into `repository/PI-Scripts-<version>.zip`
   and prints a sha1 + byte size. Then:
   - Update `repository/updates.xri`: bump the `<package>` element's
     `fileName`, `sha1`, and `releaseDate` (UTC `YYYYMMDD`) to match, and
     bump `<title>` too. Worth a one-line addition to the package
     `<description>` summarizing what changed, since that's the only
     changelog a user adding this repository as a PixInsight update source
     ever sees.
   - Delete the now-superseded `repository/PI-Scripts-<old-version>.zip` —
     `updates.xri` only ever points at one package, so the old zip is dead
     weight, not history worth keeping (git history already has it).
   - Update the two version-string mentions in `README.md` (package
     filename in the repository-layout tree, and the `tools/build-package.sh`
     example invocation) so they don't go stale.
   - This step is package-version, not per-script-version — do NOT confuse
     it with an individual script's own internal `vX.Y` header/banner (e.g.
     `BortleEstimator.js`'s "PixInsight Script  v1.3" comment and console
     banner), which is bumped separately, in the script file itself, when
     that script's own functionality changes.
3. **Commit.** Only after the package is rebuilt and `updates.xri`/README
   are in sync with it — a commit that changes a script but leaves the
   packaged zip and manifest stale silently breaks the "add this repository
   as a PixInsight update source" install path for every existing user.
