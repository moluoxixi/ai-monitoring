import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import { copyFileSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, symlinkSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import test from 'node:test'
import { load } from 'js-yaml'

test('both Mac runners verify their own DMG before upload', () => {
  const workflow = load(readFileSync(new URL('../../../.github/workflows/desktop-build.yml', import.meta.url), 'utf8'))
  const { steps, strategy } = workflow.jobs.package
  const mac = steps.find(step => step.run?.includes('package-macos.sh'))
  assert.equal(mac.if, "runner.os == 'macOS'")
  assert.ok(mac.run.includes('${{ matrix.node_arch }}'))
  assert.equal(mac['continue-on-error'], undefined)
  assert.deepEqual(strategy.matrix.include.filter(job => job.node_arch).map(job => [job.os, job.node_arch]), [
    ['macos-15-intel', 'x64'], ['macos-15', 'arm64'],
  ])
  const upload = steps.find(step => step.uses?.startsWith('actions/upload-artifact@'))
  assert.ok(steps.indexOf(mac) < steps.indexOf(upload))
  assert.equal(upload.if, undefined)
  assert.equal(steps.find(step => step.run === 'npm run desktop:build').if, "runner.os == 'Windows'")
})

// Run the actual packaging scripts against disposable bundles. Stub Apple tools
// even on macOS so a negative test never mounts a disk or needs a signing key.
function packageFixture(t, arch, failure = '') {
  const root = mkdtempSync(join(tmpdir(), 'AI Monitor test '))
  t.after(() => rmSync(root, { recursive: true, force: true }))
  const scripts = join(root, 'apps/desktop/scripts')
  const contents = join(root, 'apps/desktop/src-tauri/target/release/bundle/macos/AI Monitor.app/Contents')
  const resources = join(contents, 'Resources')
  const bin = join(root, 'bin')
  const temp = join(root, 'temp')
  const log = join(root, 'commands')
  function put(path, data) {
    mkdirSync(dirname(path), { recursive: true })
    writeFileSync(path, data, { mode: 0o755 })
  }
  mkdirSync(scripts, { recursive: true })
  mkdirSync(temp)
  for (const name of ['package-macos.sh', 'macos-native-code.mjs']) {
    copyFileSync(new URL(name, import.meta.url), join(scripts, name))
  }
  put(join(root, 'package.json'), '{"version":"1.2.3"}')
  put(join(root, 'node_modules/@tauri-apps/cli/tauri.js'), `
    require('node:assert/strict').deepEqual(process.argv.slice(2), ['build', '--bundles', 'app', '--no-sign'])
  `)
  put(join(contents, 'MacOS/monitor'), 'main')
  put(join(contents, '_CodeSignature/CodeResources'), 'sealed')
  put(join(resources, 'runtime/node'), `#!/bin/bash
echo "runtime $PWD $*" >> "$LOG"
[[ "$FAIL" != sqlite ]]
`)
  // Real little-endian Mach-O headers exercise file(1) and the native code filter.
  const header = Buffer.alloc(32)
  header.writeUInt32LE(0xfeedfacf)
  header.writeUInt32LE(0x0100000c, 4)
  header.writeUInt32LE(8, 12)
  put(join(resources, 'node_modules/better-sqlite3/build/Release/better_sqlite3.node'), header)
  header.writeUInt32LE(2, 12)
  put(join(resources, 'signed-helper'), header)
  symlinkSync('signed-helper', join(resources, 'alias'))
  put(join(resources, 'foreign.node'), 'not Mach-O')
  for (const [name, stub] of Object.entries({
    ditto: 'cp -R "$1" "$2"',
    plutil: 'echo monitor',
    lipo: '[[ "$FAIL" != arch ]]',
    hdiutil: `if [[ $1 == attach ]]; then cp -R "$5/../stage/." "$5/"; fi`,
    codesign: `case "$1" in
  --display)
    [[ "$*" == *'AI Monitor.app' ]] || exit 1
    echo 'Signature=adhoc' >&2
    if [[ "$FAIL" != plist ]]; then echo 'Info.plist entries=12' >&2; fi
    if [[ "$FAIL" != seal ]]; then echo 'Sealed Resources version=2 rules=13 files=45' >&2; fi ;;
  --verify)
    if [[ "$*" == */volume/* ]]; then
      [[ "$FAIL" != verify && ! ( "$FAIL" == nested && "$*" == */runtime/node ) ]]
    else [[ "$*" == *signed-helper || "$*" == */runtime/node ]]; fi ;;
esac`,
  })) {
    put(join(bin, name), `#!/bin/bash\nset -eu\necho "${name} $*" >> "$LOG"\n${stub}\n`)
  }
  const result = spawnSync('bash', [join(scripts, 'package-macos.sh'), arch], {
    env: { ...process.env, PATH: bin + ':' + process.env.PATH, RUNNER_TEMP: temp, LOG: log, FAIL: failure },
    encoding: 'utf8',
  })
  assert.ifError(result.error)
  const commands = readFileSync(log, 'utf8')
  assert.match(commands, /hdiutil detach .*\/volume/, result.stderr)
  assert.deepEqual(readdirSync(temp), [])
  if (failure) assert.notEqual(result.status, 0)
  else assert.equal(result.status, 0, result.stderr)
  return commands
}

const options = { skip: process.platform === 'win32' }
for (const [arch, mach, suffix] of [['arm64', 'arm64', 'aarch64'], ['x64', 'x86_64', 'x64']]) {
  test(`sign native code before sealing ${arch} app and check the mounted image`, options, t => {
    const log = packageFixture(t, arch)
    assert.match(log, /codesign --force --sign - .*better_sqlite3\.node\n[\s\S]*codesign --force --sign - .*AI Monitor\.app\n[\s\S]*hdiutil create /)
    assert.doesNotMatch(log, /codesign --force .*?(signed-helper|runtime\/node|foreign\.node|alias|\/volume\/)/)
    assert.ok(log.includes(`AI Monitor_1.2.3_${suffix}.dmg`))
    assert.match(log, /hdiutil attach -readonly -nobrowse -mountpoint /)
    assert.match(log, /codesign --verify --deep --strict --verbose=2 .*\/volume\/AI Monitor\.app/)
    assert.match(log, /codesign --verify --strict --all-architectures .*\/volume\/.*runtime\/node/)
    assert.match(log, /codesign --verify --strict --all-architectures .*\/volume\/.*better_sqlite3\.node/)
    assert.match(log, /codesign --verify --strict --all-architectures .*\/volume\/.*signed-helper/)
    assert.equal(log.split(`-verify_arch ${mach}\n`).length - 1, 3)
    assert.match(log, /runtime .*\/volume\/AI Monitor\.app\/Contents\/Resources --no-global-search-paths/)
  })
}

for (const failure of ['verify', 'seal', 'plist', 'nested', 'arch', 'sqlite']) {
  test(`reject a failing ${failure} check and still detach`, options, t => packageFixture(t, 'x64', failure))
}
