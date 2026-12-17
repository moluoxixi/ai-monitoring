import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import {
  chmodSync, copyFileSync, cpSync, existsSync, mkdirSync, mkdtempSync, readFileSync,
  readlinkSync, realpathSync, renameSync, rmSync, statSync, symlinkSync, writeFileSync,
} from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import test from 'node:test'
import { prepareOpenClawTemplate } from './desktop-openclaw-state.mjs'

const plugins = [
  ['openclaw-qqbot', '@tencent-connect/openclaw-qqbot', '2.0.1', 'npm/projects/tencent-connect-openclaw-qqbot-a7ec020d86/node_modules/@tencent-connect/openclaw-qqbot'],
  ['openclaw-weixin', '@tencent-weixin/openclaw-weixin', '2.4.6', 'npm/projects/tencent-weixin-openclaw-weixin-7783ac86ba/node_modules/@tencent-weixin/openclaw-weixin'],
  ['ai-monitor-replies', '@ai-monitor/openclaw-replies', '1.0.5', 'extensions/ai-monitor-replies'],
]
const source = 'plugins/openclaw-ai-monitor-replies'
const marker = '.ai-monitor-openclaw'
const database = root => join(root, 'state', 'openclaw.sqlite')
const ledger = "SELECT * FROM installed_plugin_index WHERE index_key = 'installed-plugin-index'"

function withDatabase(root, fn) {
  const db = new DatabaseSync(database(root))
  try {
    return fn(db)
  } finally {
    db.close()
  }
}

function put(path, content) {
  mkdirSync(dirname(path), { recursive: true })
  writeFileSync(path, content, { mode: 0o750 })
}

// Substitute only the CLI. The real bootstrap, ensure and Weixin patch scripts
// run in child processes against a genuine SQLite ledger, without npm/network.
function fakeCli() {
  const { OPENCLAW_STATE_DIR: state, OPENCLAW_CONFIG_PATH: config, LOG, FAIL } = process.env
  const args = process.argv.slice(2)
  assert.equal(config, join(state, 'openclaw.json'))
  assert.ok(!args.join(' ').includes(process.env.AIMONITOR_REPLY_TOKEN))
  appendFileSync(LOG, JSON.stringify(args) + '\n')
  const db = new DatabaseSync(join(state, 'state', 'openclaw.sqlite'))
  const row = db.prepare("SELECT * FROM installed_plugin_index WHERE index_key = 'installed-plugin-index'").get()
  const records = JSON.parse(row.install_records_json)
  const command = args.slice(0, 2).join(' ')
  if (command === 'plugins registry') {
    assert.ok(args.includes('--refresh'))
    if (FAIL === 'refresh') process.exit(1)
    const plugins = []
    for (const [id, record] of Object.entries(records)) {
      if (FAIL !== 'missing' && existsSync(join(record.installPath, 'package.json'))) {
        plugins.push({ id, rootDir: record.installPath, status: 'loaded' })
      }
      delete record.future
    }
    db.prepare("UPDATE installed_plugin_index SET plugins_json = ?, install_records_json = ? WHERE index_key = 'installed-plugin-index'")
      .run(JSON.stringify(plugins), JSON.stringify(records))
    console.log(JSON.stringify({ registry: { installRecords: records } }))
  } else if (command === 'plugins list') {
    console.log(JSON.stringify({ plugins: JSON.parse(row.plugins_json) }))
  } else if (command === 'plugins inspect') {
    assert.ok(args.includes('--runtime'))
    console.log(JSON.stringify({ typedHooks: [{ name: 'before_dispatch' }] }))
  } else if (command === 'config set') {
    assert.equal(args[2], '--batch-file')
    const [entry] = JSON.parse(readFileSync(args[3], 'utf8'))
    assert.equal(entry.path, 'plugins.entries.ai-monitor-replies.config')
    assert.equal(entry.value.replyToken, process.env.AIMONITOR_REPLY_TOKEN)
    if (process.platform !== 'win32') assert.equal(statSync(args[3]).mode & 0o777, 0o600)
    if (FAIL === 'config') process.exit(1)
  } else {
    assert.fail('Unexpected install or other OpenClaw mutation')
  }
  db.close()
}

function fixture(t) {
  const root = mkdtempSync(join(tmpdir(), 'AI Monitor 临时 '))
  t.after(() => rmSync(root, { recursive: true, force: true }))
  const resources = join(root, 'AI Monitor.app', 'Resources')
  const state = join(root, 'Application Support', 'openclaw-state')
  const home = join(root, 'home')
  const template = join(resources, 'openclaw-state-template')
  const runtime = join(resources, 'node_modules', 'openclaw')
  const log = join(root, 'argv.log')
  const runner = '/Users/runner/work/project/resources/openclaw-state-template/'
  mkdirSync(home)
  mkdirSync(join(resources, 'scripts'), { recursive: true })
  for (const file of ['desktop-openclaw-bootstrap.mjs', 'desktop-openclaw-state.mjs', 'ensure-openclaw-plugins.mjs', 'patch-openclaw-weixin.mjs']) {
    copyFileSync(new URL(file, import.meta.url), join(resources, 'scripts', file))
  }
  put(join(runtime, 'openclaw.mjs'), `
    import assert from 'node:assert/strict'
    import { appendFileSync, existsSync, readFileSync, statSync } from 'node:fs'
    import { join } from 'node:path'
    import { DatabaseSync } from 'node:sqlite'
    ;(${fakeCli.toString()})()
  `)
  put(join(template, 'openclaw.json'), '{"plugins":{}}')
  put(join(template, 'logs', 'config-audit.jsonl'), runner)
  const records = {}
  for (const [id, name, version, path] of plugins) {
    const reply = id === 'ai-monitor-replies'
    const dir = join(template, path)
    put(join(dir, 'package.json'), JSON.stringify({ name, version }))
    put(join(dir, 'openclaw.plugin.json'), JSON.stringify({ id, activation: { onCapabilities: ['hook'] } }))
    if (!reply) {
      mkdirSync(join(dir, 'node_modules'))
      if (process.platform !== 'win32') symlinkSync('/Users/runner/resources/node_modules/openclaw', join(dir, 'node_modules/openclaw'))
    }
    records[id] = {
      source: reply ? 'path' : 'npm', installPath: runner + path, version, future: { keep: true },
      ...(reply ? { sourcePath: '/Users/runner/resources/' + source } : { resolvedName: name }),
    }
  }
  const weixin = join(template, plugins[1][3])
  for (const file of ['src/channel.ts', 'dist/src/channel.js']) put(join(weixin, file), '// AI_MONITOR_CONTEXT_RESTORE_PATCH')
  mkdirSync(join(template, 'state'))
  withDatabase(template, db => {
    db.exec(`
      CREATE TABLE installed_plugin_index (index_key TEXT PRIMARY KEY, install_records_json TEXT, plugins_json TEXT, diagnostics_json TEXT);
      CREATE TABLE config_health_entries (config_path TEXT);
    `)
    db.prepare('INSERT INTO config_health_entries VALUES (?)').run(runner)
    db.prepare('INSERT INTO installed_plugin_index VALUES (?, ?, ?, ?)').run(
      'installed-plugin-index', JSON.stringify(records), JSON.stringify([{ rootDir: runner }]), '[]',
    )
  })
  const run = (failure = '', target = state, location = resources, env = {}) => {
    const result = spawnSync(process.execPath, [join(location, 'scripts/desktop-openclaw-bootstrap.mjs')], {
      encoding: 'utf8',
      cwd: location,
      env: {
        PATH: process.env.PATH, SystemRoot: process.env.SystemRoot,
        HOME: home, USERPROFILE: home, TEMP: home, TMP: home, TMPDIR: home,
        OPENCLAW_STATE_DIR: target, AIMONITOR_RESOURCE_ROOT: location,
        AIMONITOR_REPLY_TOKEN: 'fake-private-token', LOG: log, FAIL: failure, ...env,
      },
    })
    assert.ifError(result.error)
    assert.doesNotMatch(result.stdout + result.stderr, /fake-private-token/)
    if (failure) assert.notEqual(result.status, 0)
    else assert.equal(result.status, 0, result.stderr)
    return result
  }
  const calls = () => readFileSync(log, 'utf8').trim().split('\n').map(line => JSON.parse(line))
  return { root, state, template, resources, runtime, run, calls }
}

function assertInstalled(state, resources) {
  withDatabase(state, db => {
    const row = db.prepare(ledger).get()
    const records = JSON.parse(row.install_records_json)
    const loaded = JSON.parse(row.plugins_json)
    for (const [id, , , path] of plugins) {
      const dir = join(state, path)
      assert.equal(records[id].installPath, dir)
      assert.equal(records[id].future.keep, true)
      assert.equal(loaded.find(plugin => plugin.id === id)?.status, 'loaded')
      if (id !== 'ai-monitor-replies') {
        assert.equal(realpathSync(join(dir, 'node_modules/openclaw')), realpathSync(join(resources, 'node_modules/openclaw')))
      }
    }
    assert.equal(records['ai-monitor-replies'].sourcePath, join(resources, source))
  })
}

test('portable template boots offline at a different path and a second launch reuses it', t => {
  const { template, resources, state, run, calls } = fixture(t)
  prepareOpenClawTemplate(template, resources)
  const signed = readFileSync(database(template))
  assert.equal(signed.includes('/Users/runner'), false)
  assert.equal(existsSync(join(template, 'logs')), false)
  if (process.platform !== 'win32') {
    chmodSync(database(template), 0o400)
    chmodSync(join(template, plugins[1][3], 'src/channel.ts'), 0o550)
    put(join(resources, 'signed/helper'), 'signed')
    chmodSync(join(resources, 'signed/helper'), 0o500)
    symlinkSync(join(resources, 'signed'), join(template, 'linked'))
  }
  run()
  if (process.platform !== 'win32') {
    assert.equal(statSync(database(template)).mode & 0o777, 0o400)
    assert.equal(statSync(database(state)).mode & 0o777, 0o600)
    assert.equal(statSync(join(state, plugins[1][3], 'src/channel.ts')).mode & 0o777, 0o750)
    assert.equal(statSync(join(resources, 'signed/helper')).mode & 0o777, 0o500)
  }
  assertInstalled(state, resources)
  const first = calls()
  assert.deepEqual(first[0].slice(0, 3), ['plugins', 'registry', '--refresh'])
  assert.ok(first.some(args => args[1] === 'inspect'))
  assert.equal(existsSync(first.find(args => args[1] === 'set')[3]), false)
  run()
  assert.deepEqual(calls(), first)
  assert.deepEqual(readFileSync(database(template)), signed)
  const moved = state + ' moved'
  renameSync(state, moved)
  run('', moved)
  assert.equal(calls()[first.length][1], 'registry')
  assertInstalled(moved, resources)
})

test('AppTranslocation only repairs the reply source and peer links, preserving login data without CLI calls', t => {
  const { root, template, resources, state, run, calls } = fixture(t)
  prepareOpenClawTemplate(template, resources)
  run()
  const account = join(state, 'openclaw-weixin/accounts/private.json')
  put(account, 'account fixture')
  const config = join(state, 'openclaw.json')
  const saved = readFileSync(config)
  const first = calls()
  const alias = join(root, 'overlapping-mount')
  symlinkSync(resources, alias, 'junction')
  run('', state, alias)
  assert.match(readlinkSync(join(state, plugins[0][3], 'node_modules/openclaw')), /overlapping-mount/)
  assert.deepEqual(calls(), first)
  let previous = resources
  for (const mount of ['initial', 'second']) {
    const moved = join(root, 'AppTranslocation', mount, 'd', 'AI Monitor.app', 'Contents', 'Resources')
    mkdirSync(dirname(moved), { recursive: true })
    renameSync(previous, moved)
    run('', state, moved)
    assertInstalled(state, moved)
    assert.deepEqual(calls(), first)
    assert.equal(JSON.parse(readFileSync(join(state, marker), 'utf8')).resourceRoot, moved)
    assert.deepEqual(readFileSync(config), saved)
    assert.equal(readFileSync(account, 'utf8'), 'account fixture')
    previous = moved
  }
  run('', state, previous, { AIMONITOR_REPLY_URL: 'http://127.0.0.1:20000/api/replies/inbound' })
  assert.equal(calls()[first.length][1], 'registry')
  assertInstalled(state, previous)
})

test('a correct marker cannot hide package version drift', t => {
  const { template, resources, state, run, calls } = fixture(t)
  prepareOpenClawTemplate(template, resources)
  run()
  const first = calls()
  const [, name, , path] = plugins[0]
  put(join(state, path, 'package.json'), JSON.stringify({ name, version: '2.0.0' }))
  run('refresh')
  assert.equal(calls()[first.length][1], 'registry')
  assert.equal(existsSync(join(state, marker)), false)
})

test('legacy user state is repaired before trusting its marker and survives a failed refresh', t => {
  const { template, resources, state, run, calls } = fixture(t)
  cpSync(template, state, { recursive: true, verbatimSymlinks: true })
  const account = join(state, 'openclaw-weixin/accounts/private.json')
  put(account, 'account fixture')
  const user = { source: 'path', installPath: '/Users/runner/custom-plugin', future: 'unchanged' }
  const other = join(state, 'extensions/custom-plugin/tool')
  put(other, 'my executable')
  const mode = statSync(other).mode
  withDatabase(state, db => {
    const records = JSON.parse(db.prepare(ledger).get().install_records_json)
    records.custom = user
    records['openclaw-weixin'].installPath = records['openclaw-weixin'].installPath.replaceAll('/', '\\')
    db.prepare('UPDATE installed_plugin_index SET install_records_json=?').run(JSON.stringify(records))
    db.exec("INSERT INTO installed_plugin_index VALUES ('other','{}','[]','[]')")
  })
  put(join(state, marker), '{"openclaw":"2026.7.1-2"}')
  run('refresh')
  assert.equal(existsSync(join(state, marker)), false)
  run()
  assertInstalled(state, resources)
  assert.equal(readFileSync(account, 'utf8'), 'account fixture')
  assert.equal(readFileSync(other, 'utf8'), 'my executable')
  assert.equal(statSync(other).mode, mode)
  withDatabase(state, db => {
    assert.deepEqual(JSON.parse(db.prepare(ledger).get().install_records_json).custom, user)
    assert.equal(db.prepare("SELECT install_records_json AS data FROM installed_plugin_index WHERE index_key='other'").get().data, '{}')
    assert.equal(db.prepare('SELECT count(*) AS n FROM config_health_entries').get().n, 1)
  })
  const first = calls()
  run()
  assert.deepEqual(calls(), first)
  assert.equal(first.some(args => args[1] === 'install'), false)

  // Even a current marker must not hide a restored, stale install ledger.
  withDatabase(state, db => {
    const records = JSON.parse(db.prepare(ledger).get().install_records_json)
    records['openclaw-qqbot'].installPath = '/Users/runner/openclaw-state-template/' + plugins[0][3]
    db.prepare("UPDATE installed_plugin_index SET install_records_json=? WHERE index_key='installed-plugin-index'")
      .run(JSON.stringify(records))
  })
  run()
  assert.equal(calls()[first.length][1], 'registry')
  assertInstalled(state, resources)
})

test('failed configuration removes the private batch file and leaves no success marker', t => {
  const { run, state, calls } = fixture(t)
  run('config')
  assert.equal(existsSync(calls().find(args => args[1] === 'set')[3]), false)
  assert.equal(existsSync(join(state, marker)), false)
})

test('a foreign package with a managed id is never force-installed or patched', t => {
  const { template, run, state } = fixture(t)
  put(join(template, plugins[1][3], 'package.json'), '{"name":"other-plugin","version":"2.4.6"}')
  assert.match(run('unowned').stderr, /unowned OpenClaw plugin/)
  assert.equal(existsSync(join(state, marker)), false)
})

test('a missing listing after refresh cannot trigger a second install over an existing package', t => {
  const { run, calls, state } = fixture(t)
  assert.match(run('missing').stderr, /did not load after registry refresh/)
  assert.equal(calls().some(args => args[1] === 'install'), false)
  assert.equal(existsSync(join(state, marker)), false)
})

test('the packaged template is never accepted as writable state', t => {
  const { run, template } = fixture(t)
  const signed = readFileSync(database(template))
  assert.match(run('package', template).stderr, /outside the packaged resources/)
  assert.deepEqual(readFileSync(database(template)), signed)
})
