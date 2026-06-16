#!/usr/bin/env bash
# ============================================================
# build-package.sh — build the PixInsight update package.
#
# Zips the installable tree (src/scripts/BortleEstimator/*) into
# repository/BortleEstimator-<version>.zip and prints the sha1
# and byte size you must paste into repository/updates.xri.
#
# Usage:  tools/build-package.sh [version]
#         (version defaults to 1.0.0)
# ============================================================
set -euo pipefail

VERSION="${1:-1.0.0}"
ROOT="$(cd "$(dirname "$0")/.." && pwd)"
PKG_NAME="BortleEstimator-${VERSION}.zip"
OUT="${ROOT}/repository/${PKG_NAME}"

cd "${ROOT}"
mkdir -p repository

# The zip's internal paths must mirror PixInsight's install tree so the
# package extracts files to <PixInsight>/src/scripts/BortleEstimator/.
rm -f "${OUT}"
zip -r -X "${OUT}" src/scripts/BortleEstimator -x '*.DS_Store' >/dev/null

# sha1 + size for the <package> entry in updates.xri
if command -v sha1sum >/dev/null 2>&1; then
   SHA1="$(sha1sum "${OUT}" | awk '{print $1}')"
else
   SHA1="$(shasum -a 1 "${OUT}" | awk '{print $1}')"   # macOS
fi
SIZE="$(wc -c < "${OUT}" | tr -d ' ')"

echo "Built : repository/${PKG_NAME}"
echo "sha1  : ${SHA1}"
echo "size  : ${SIZE} bytes"
echo
echo "Paste into repository/updates.xri  <package> element:"
echo "    fileName=\"${PKG_NAME}\""
echo "    sha1=\"${SHA1}\""
echo "    releaseDate=\"$(date -u +%Y%m%d)\""
echo
echo "NOTE: updates.xri must then be SIGNED with your PixInsight developer"
echo "      certificate before PixInsight will install it. See README."
