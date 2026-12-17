import {
  existsSync, lstatSync, mkdirSync, readFileSync, realpathSync,
  rmSync, symlinkSync, unlinkSync,
} from 'node:fs'
import { isAbsolute, join, relative, sep } from 'node:path'
import { DatabaseSync } from 'node:sqlite'

const indexKey = 'installed-plugin-index'
const managed = {
  'openclaw-qqbot': '@tencent-connect/openclaw-qqbot',
  'openclaw-weixin': '@tencent-weixin/openclaw-weixin',
  'ai-monitor-replies': '@ai-monitor/openclaw-replies',
}
const replySource = 'plugins/openclaw-ai-monitor-replies'

export function assertInside(root, path) {
  const part = relative(realpathSync(root), realpathSync(path))
  if (!part || part === '..' || part.startsWith(`..${sep}`) || isAbsolute(part)) {
    throw new Error('OpenClaw plugin state resolves outside its data directory')
  }
}

// OpenClaw 2026.7 keeps the authoritative install ledger and its derived
// registry in the same row. Only the ledger is input to "registry --refresh".
function editLedger(stateRoot, edit, building = false) {
  const file = join(stateRoot, 'state', 'openclaw.sqlite')
  if (!existsSync(file) && !building) return
  assertInside(stateRoot, file)
  const db = new DatabaseSync(file)
  try {
    db.exec('PRAGMA busy_timeout = 5000; BEGIN IMMEDIATE')
    if (!building && !db.prepare("SELECT 1 FROM sqlite_master WHERE type='table' AND name='installed_plugin_index'").get()) return
    const row = db.prepare('SELECT install_records_json FROM installed_plugin_index WHERE index_key = ?').get(indexKey)
    if (!row && !building) return
    if (!row) throw new Error('OpenClaw template has no plugin install ledger')
    const records = JSON.parse(row.install_records_json)
    if (!records || Array.isArray(records) || typeof records !== 'object') throw new Error('Invalid OpenClaw plugin ledger')
    const before = JSON.stringify(records)
    edit(records)
    const after = JSON.stringify(records)
    if (before !== after) {
      db.prepare('UPDATE installed_plugin_index SET install_records_json = ? WHERE index_key = ?').run(after, indexKey)
    }
    if (building) {
      // Only the disposable build state may discard caches and audit paths.
      db.prepare("UPDATE installed_plugin_index SET plugins_json = '[]', diagnostics_json = '[]' WHERE index_key = ?").run(indexKey)
      if (db.prepare("SELECT 1 FROM sqlite_master WHERE type='table' AND name='config_health_entries'").get()) {
        db.exec('DELETE FROM config_health_entries')
      }
    }
    db.exec('COMMIT')
    if (building) db.exec('VACUUM')
    return records
  } finally {
    db.close()
  }
}

function relativeInstallPath(raw, stateRoot, previousRoot) {
  if (typeof raw !== 'string') return
  const path = raw.replaceAll('\\', '/')
  for (const root of [stateRoot, previousRoot]) {
    if (typeof root !== 'string') continue
    const prefix = root.replaceAll('\\', '/') + '/'
    if (path.startsWith(prefix)) return path.slice(prefix.length)
  }
  // Also recognize pre-fix installations copied from a CI machine. Never
  // dereference that prefix, even if the build tree still exists locally.
  return path.match(/(?:^|\/)openclaw-state-template\/(.+)$/)?.[1]
}

function updatePeerLink(stateRoot, installPath, resourceRoot, building, moved) {
  // The npm installer creates an absolute peer link inside each channel.
  // Leave real dependency directories intact (some packagers flatten links).
  const modules = join(installPath, 'node_modules')
  const link = join(modules, 'openclaw')
  const target = join(resourceRoot, 'node_modules', 'openclaw')
  if (!building && !existsSync(target)) return
  mkdirSync(modules, { recursive: true })
  assertInside(stateRoot, modules)
  const info = lstatSync(link, { throwIfNoEntry: false })
  if (info) {
    // The old mount can still resolve to the same files during relocation,
    // then disappear later. Bind the link to this launch's actual path.
    if (!info.isSymbolicLink() || (!building && !moved && existsSync(link) && realpathSync(link) === realpathSync(target))) return
    unlinkSync(link)
  }
  if (!building) symlinkSync(target, link, process.platform === 'win32' ? 'junction' : 'dir')
}

function rebase({ stateRoot, resourceRoot, previous, versions, building = false }) {
  let reusable = typeof previous?.resourceRoot === 'string' && isAbsolute(previous.resourceRoot)
  const moved = reusable && previous.resourceRoot !== resourceRoot
  const ledger = editLedger(stateRoot, records => {
    for (const [id, name] of Object.entries(managed)) {
      const record = records[id]
      const part = relativeInstallPath(record?.installPath, stateRoot, previous?.stateRoot)
      const reply = id === 'ai-monitor-replies'
      const npmName = part?.match(/^npm\/(?:projects\/[\w-]+\/)?node_modules\/(.+)$/)?.[1]
      const owned = reply
        ? record?.source === 'path' && part === 'extensions/ai-monitor-replies'
        : record?.source === 'npm' && npmName === name && (!record.resolvedName || record.resolvedName === name)
      if (!owned) {
        if (building) throw new Error(`Unexpected OpenClaw template install path for ${id}`)
        reusable = false
        continue
      }
      const installPath = join(stateRoot, part)
      if (!building && !existsSync(installPath)) {
        reusable = false
        continue
      }
      assertInside(stateRoot, installPath)
      const pkg = JSON.parse(readFileSync(join(installPath, 'package.json'), 'utf8'))
      if (pkg.name !== name) throw new Error(`Refusing to relocate unowned OpenClaw plugin: ${id}`)
      // A moved .app only changes peer links and the reply plugin's source.
      // Moving or restoring the installed packages themselves requires a full
      // refresh. Check all of them even when the startup marker matches.
      if (record.installPath !== installPath || pkg.version !== versions?.[id]
        || (record.version && record.version !== pkg.version)) reusable = false
      if (reply) {
        const source = typeof record.sourcePath === 'string' ? record.sourcePath.replaceAll('\\', '/') : ''
        if (reusable && record.sourcePath !== join(previous.resourceRoot, replySource)
          && record.sourcePath !== join(resourceRoot, replySource)) reusable = false
        if (building || record.installPath !== installPath || !source || source.endsWith('/' + replySource)) {
          record.sourcePath = building ? replySource : join(resourceRoot, replySource)
        }
      } else {
        updatePeerLink(stateRoot, installPath, resourceRoot, building, moved)
      }
      record.installPath = building ? `openclaw-state-template/${part}` : installPath
    }
  }, building)
  if (ledger) return { records: ledger, reusable }
}

export function prepareOpenClawTemplate(stateRoot, resourceRoot) {
  rebase({ stateRoot, resourceRoot, building: true })
  rmSync(join(stateRoot, 'logs'), { recursive: true, force: true })
}

export function relocateOpenClawState(stateRoot, resourceRoot, previous, versions) {
  return rebase({ stateRoot, resourceRoot, previous, versions })
}

// OpenClaw normalizes records on refresh, dropping fields outside its current
// schema. Preserve extensions and other plugins while retaining new installs.
export function preserveInstallMetadata(stateRoot, original) {
  if (!original) return
  editLedger(stateRoot, records => {
    for (const [id, record] of Object.entries(original)) {
      if (!Object.hasOwn(managed, id)) {
        Object.defineProperty(records, id, { value: record, enumerable: true, configurable: true })
      } else if (records[id] && records[id].version === record?.version) {
        records[id] = { ...record, ...records[id] }
      }
    }
  })
}
