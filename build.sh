#!/usr/bin/env bash
set -euo pipefail

cd "$(dirname "$0")"
ROOT="$(pwd)"

FILES=(
  manifest.json
  background.js
  content_main.js
  content_bridge.js
  popup.html
  popup.js
  popup.css
  export.js
)

die() {
  echo "error: $*" >&2
  exit 1
}

command -v zip >/dev/null 2>&1 || die "zip is required but was not found in PATH"
command -v node >/dev/null 2>&1 || die "node is required but was not found in PATH"

# Validate manifest.json, collect every file it references (directly, and
# through popup.html), and print the version. Exits 1 with a message on any
# invalid JSON or missing file.
version="$(node <<'NODE'
const fs = require('fs');

function fail(message) {
  console.error(`error: ${message}`);
  process.exit(1);
}

let manifest;
try {
  manifest = JSON.parse(fs.readFileSync('manifest.json', 'utf8'));
} catch (err) {
  fail(`manifest.json is not valid JSON: ${err.message}`);
}

if (typeof manifest.version !== 'string' || manifest.version.trim() === '') {
  fail('manifest.json has no valid "version" string');
}
if (!/^[0-9A-Za-z._+-]+$/.test(manifest.version)) {
  fail(`manifest.json version "${manifest.version}" is not a safe directory name`);
}

const referenced = new Set();
const add = (value) => {
  if (typeof value === 'string' && value.trim() !== '') referenced.add(value);
};

if (manifest.background) add(manifest.background.service_worker);
if (manifest.action) add(manifest.action.default_popup);
for (const script of manifest.content_scripts || []) {
  for (const js of script.js || []) add(js);
}

// Files referenced by popup.html (stylesheet, scripts).
if (fs.existsSync('popup.html')) {
  const html = fs.readFileSync('popup.html', 'utf8');
  for (const match of html.matchAll(/(?:href|src)="([^"]+)"/g)) {
    const ref = match[1];
    if (/^(https?:|data:|#|\/\/)/.test(ref)) continue;
    add(ref);
  }
}

const missing = [...referenced].filter((file) => !fs.existsSync(file));
if (missing.length > 0) {
  for (const file of missing) {
    console.error(`error: referenced file is missing: ${file}`);
  }
  process.exit(1);
}

process.stdout.write(manifest.version);
NODE
)"

OUT_DIR="dist/sitedetect-${version}"
ZIP_FILE="${ROOT}/dist/sitedetect-${version}.zip"

mkdir -p dist
rm -rf "$OUT_DIR"
mkdir -p "$OUT_DIR"
cp "${FILES[@]}" "$OUT_DIR/"

rm -f "$ZIP_FILE"
(
  cd "$OUT_DIR"
  zip -q -r -X "$ZIP_FILE" "${FILES[@]}"
)

bytes="$(wc -c < "$ZIP_FILE" | tr -d ' ')"
human="$(awk -v b="$bytes" 'BEGIN { printf "%.1f KiB", b / 1024 }')"

echo "version: ${version}"
echo "directory: ${OUT_DIR}/"
echo "zip: dist/sitedetect-${version}.zip"
echo "zip size: ${bytes} bytes (${human})"
