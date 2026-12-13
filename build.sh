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
command -v npx >/dev/null 2>&1 || die "npx is required but was not found in PATH (esbuild is run through npx; install Node.js with npm)"

# Only rendered PNGs ship; the SVG sources stay out of the package.
shopt -s nullglob
ICON_FILES=(icons/icon-*.png)
shopt -u nullglob
[ ${#ICON_FILES[@]} -gt 0 ] || die "no icons/icon-*.png found (see icons/icon.svg, icons/icon-small.svg)"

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

// Icons: manifest "icons" and action "default_icon" (string or size map).
const addIcons = (icons) => {
  if (typeof icons === 'string') add(icons);
  else if (icons && typeof icons === 'object') Object.values(icons).forEach(add);
};
addIcons(manifest.icons);
if (manifest.action) addIcons(manifest.action.default_icon);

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
mkdir -p "$OUT_DIR/icons"
cp "${ICON_FILES[@]}" "$OUT_DIR/icons/"

# Minify in place inside $OUT_DIR, after the copy and before zipping. esbuild
# handles one file at a time (no bundling, no --target change), so every asset
# stays a plain script or stylesheet, exactly like its source. Any esbuild
# failure aborts the build through set -e.
size_of() {
  wc -c < "$1" | tr -d ' '
}

total_before=0
total_after=0

report_size() {
  local name="$1" before="$2" after="$3"
  total_before=$((total_before + before))
  total_after=$((total_after + after))
  printf '  %-18s %8d -> %8d bytes\n' "$name" "$before" "$after"
}

echo "minified in place:"

for file in "$OUT_DIR"/*.js "$OUT_DIR"/popup.css; do
  [ -f "$file" ] || continue
  name="$(basename "$file")"
  before="$(size_of "$file")"
  npx --yes esbuild "$file" --minify --allow-overwrite --outfile="$file" --log-level=warning
  report_size "$name" "$before" "$(size_of "$file")"
done

# popup.html: drop HTML comments and whitespace between tags. Inline <script>
# and <style> blocks are cut out first and restored untouched, and attribute
# values are never rewritten.
html_file="$OUT_DIR/popup.html"
html_before="$(size_of "$html_file")"
node -e '
const fs = require("fs");
const file = process.argv[1];
const held = [];
const stash = (block) => { held.push(block); return "\u0000" + (held.length - 1) + "\u0000"; };
let html = fs.readFileSync(file, "utf8");
html = html.replace(/\s*(<(script|style)\b[^>]*>[\s\S]*?<\/\2>)\s*/gi, (match, block) => stash(block));
html = html.replace(/<!--[\s\S]*?-->/g, "");
html = html.replace(/>\s+</g, "><").replace(/^\s+|\s+$/g, "");
html = html.replace(/\u0000(\d+)\u0000/g, (match, index) => held[index]);
fs.writeFileSync(file, html);
' "$html_file"
report_size popup.html "$html_before" "$(size_of "$html_file")"

# manifest.json: compact re-serialization.
manifest_file="$OUT_DIR/manifest.json"
manifest_before="$(size_of "$manifest_file")"
node -e '
const fs = require("fs");
const file = process.argv[1];
const manifest = JSON.parse(fs.readFileSync(file, "utf8"));
fs.writeFileSync(file, JSON.stringify(manifest));
' "$manifest_file"
report_size manifest.json "$manifest_before" "$(size_of "$manifest_file")"

saved=$((total_before - total_after))
pct="$(awk -v a="$total_before" -v b="$total_after" 'BEGIN { if (a > 0) printf "%.1f", (a - b) * 100 / a; else printf "0.0" }')"
printf '  %-18s %8d -> %8d bytes (saved %d, %s%%)\n' "total" "$total_before" "$total_after" "$saved" "$pct"

rm -f "$ZIP_FILE"
(
  cd "$OUT_DIR"
  zip -q -r -X "$ZIP_FILE" "${FILES[@]}" icons
)

bytes="$(wc -c < "$ZIP_FILE" | tr -d ' ')"
human="$(awk -v b="$bytes" 'BEGIN { printf "%.1f KiB", b / 1024 }')"

echo "version: ${version}"
echo "directory: ${OUT_DIR}/"
echo "icons: ${#ICON_FILES[@]} png"
echo "zip: dist/sitedetect-${version}.zip"
echo "zip size: ${bytes} bytes (${human})"
