#!/bin/bash
# Both native Mac runners and the default local desktop build use this path.
set -euo pipefail
cd "$(dirname "$0")/.."

case "${1:-}" in
  arm64) arch=arm64; suffix=aarch64 ;;
  x64)   arch=x86_64; suffix=x64 ;;
  *) echo "Expected arm64 or x64" >&2; exit 1 ;;
esac

# Tauri's signing list does not cover the native code inside our npm resources.
node ../../node_modules/@tauri-apps/cli/tauri.js build --bundles app --no-sign
bundle="$PWD/src-tauri/target/release/bundle"
app="$bundle/macos/AI Monitor.app"
version="$(node -p "require('../../package.json').version")"
dmg="$bundle/dmg/AI Monitor_${version}_${suffix}.dmg"

node scripts/macos-native-code.mjs sign "$app/Contents/Resources"
codesign --force --sign - --timestamp=none "$app"

work="$(mktemp -d "${RUNNER_TEMP:-${TMPDIR:-/tmp}}/ai-monitor-dmg.XXXXXX")"
stage="$work/stage"
volume="$work/volume"
mounted=false
cleanup() {
  if [[ "$mounted" == true || -e "$volume/AI Monitor.app" ]]; then
    hdiutil detach "$volume" || hdiutil detach -force "$volume" || exit 1
  fi
  rm -rf "$work"
}
trap cleanup EXIT
trap 'exit 1' HUP INT TERM

mkdir -p "$stage" "$volume" "$bundle/dmg"
ditto "$app" "$stage/AI Monitor.app"
ln -s /Applications "$stage/Applications"
hdiutil create -volname "AI Monitor" -srcfolder "$stage" -ov -format UDZO "$dmg"

# Only the bytes shipped to users count. All checks below run on the read-only image.
hdiutil verify "$dmg"
hdiutil attach -readonly -nobrowse -mountpoint "$volume" "$dmg"
mounted=true
[[ "$(readlink "$volume/Applications")" == /Applications ]]
app="$volume/AI Monitor.app"
contents="$app/Contents"
main="$(plutil -extract CFBundleExecutable raw -o - "$contents/Info.plist")"
[[ -x "$contents/MacOS/$main" && -s "$contents/_CodeSignature/CodeResources" ]]
lipo "$contents/MacOS/$main" -verify_arch "$arch"
codesign --verify --deep --strict --verbose=2 "$app"
signature="$(codesign --display --verbose=4 "$app" 2>&1)"
printf '%s\n' "$signature"
grep -q '^Signature=adhoc$' <<< "$signature"
grep -Eq '^Info.plist entries=[1-9]' <<< "$signature"
grep -Eq '^Sealed Resources version=2 .*files=[1-9]' <<< "$signature"

resources="$contents/Resources"
node scripts/macos-native-code.mjs verify "$resources"
lipo "$resources/runtime/node" -verify_arch "$arch"
lipo "$resources/node_modules/better-sqlite3/build/Release/better_sqlite3.node" -verify_arch "$arch"
(
  cd "$resources"
  ./runtime/node --no-global-search-paths - "$1" <<'NODE'
const assert = require('node:assert/strict')
assert.equal(process.arch, process.argv[2])
const Database = require('./node_modules/better-sqlite3')
const db = new Database(':memory:')
assert.ok(require.cache[require.resolve('./node_modules/better-sqlite3/build/Release/better_sqlite3.node')])
assert.equal(db.prepare('SELECT 42').pluck().get(), 42)
db.close()
console.log('Verified bundled Node and SQLite', process.version, process.arch)
NODE
)
