import { execFileSync, spawnSync } from 'node:child_process'
import { closeSync, existsSync, openSync, readSync, readdirSync } from 'node:fs'
import { join } from 'node:path'

const [, , mode, resources] = process.argv
if (!['sign', 'verify'].includes(mode) || !resources) throw new Error('Expected sign|verify and a Resources directory')

// Never let file(1) heuristics or a missing/symlinked runtime skip a required check.
const required = new Set([
  join(resources, 'runtime/node'),
  join(resources, 'node_modules/better-sqlite3/build/Release/better_sqlite3.node'),
])

// npm may ship extensionless helpers, universal binaries and other platforms'
// prebuilds together. Avoid spawning file(1) for every JS file in OpenClaw.
const machMagic = new Set([
  0xfeedface, 0xcefaedfe, 0xfeedfacf, 0xcffaedfe,
  0xcafebabe, 0xbebafeca, 0xcafebabf, 0xbfbafeca,
])
const header = Buffer.alloc(4)

function isNativeCode(path) {
  const fd = openSync(path, 'r')
  try {
    if (readSync(fd, header) !== 4 || !machMagic.has(header.readUInt32BE())) return false
  } finally {
    closeSync(fd)
  }
  // Exclude object files, static archives and Java classes with the same magic.
  const type = execFileSync('file', ['-b', path], { encoding: 'utf8' })
  return /Mach-O.*\b(executable|bundle|dynamically linked shared library)\b/.test(type)
}

function checkCode(path) {
  const verify = ['--verify', '--strict', '--all-architectures', path]
  if (mode === 'verify') {
    execFileSync('codesign', verify, { stdio: 'inherit' })
    return
  }
  // Preserve valid vendor signatures (notably Node's JIT and native module
  // entitlements). Do not enable hardened runtime on unsigned npm helpers.
  if (spawnSync('codesign', verify, { stdio: 'ignore' }).status === 0) return
  const args = ['--force', '--sign', '-', '--timestamp=none']
  if (spawnSync('codesign', ['--display', path], { stdio: 'ignore' }).status === 0) {
    args.push('--preserve-metadata=entitlements')
  }
  execFileSync('codesign', [...args, path], { stdio: 'inherit' })
}

function visit(dir) {
  for (const entry of readdirSync(dir, { withFileTypes: true })) {
    const path = join(dir, entry.name)
    if (entry.isDirectory()) {
      visit(path)
      if (entry.name.endsWith('.framework') || existsSync(join(path, 'Contents', 'MacOS'))) checkCode(path)
    } else if (entry.isFile() && (required.has(path) || isNativeCode(path))) {
      checkCode(path)
      required.delete(path)
    }
  }
}

visit(resources)
if (required.size) throw new Error(`Missing regular native files: ${[...required].join(', ')}`)
