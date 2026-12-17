import {
  chmodSync, cpSync, existsSync, lstatSync, mkdirSync, readFileSync,
  readdirSync, realpathSync, renameSync, rmSync, writeFileSync,
} from 'node:fs'
import { spawnSync } from 'node:child_process'
import { createHash } from 'node:crypto'
import { dirname, join, resolve, sep } from 'node:path'
import { preserveInstallMetadata, relocateOpenClawState } from './desktop-openclaw-state.mjs'

const resourceRoot = resolve(process.env.AIMONITOR_RESOURCE_ROOT || resolve(import.meta.dirname, '..'))
const dataRoot = resolve(process.env.AIMONITOR_DATA_ROOT || join(resourceRoot, 'data'))
const stateRoot = resolve(process.env.OPENCLAW_STATE_DIR || join(dataRoot, 'openclaw-state'))
const templateRoot = join(resourceRoot, 'openclaw-state-template')
const openClawVersion = process.env.AIMONITOR_OPENCLAW_VERSION || '2026.7.1-2'
const qqPluginVersion = process.env.AI_MONITOR_QQBOT_PLUGIN_VERSION || '2.0.1'
const weixinPluginVersion = process.env.AI_MONITOR_WEIXIN_PLUGIN_VERSION || '2.4.6'
const replyPluginVersion = '1.0.5'
const replyToken = process.env.AIMONITOR_REPLY_TOKEN?.trim()
  || process.env.AIMONITOR_INGEST_TOKEN?.trim()
  || ''
const replyUrl = process.env.AIMONITOR_REPLY_URL?.trim()
  || 'http://127.0.0.1:8787/api/replies/inbound'
const configuredReplyTimeout = Number(process.env.AIMONITOR_REPLY_TIMEOUT_MS || 30_000)
const replyTimeoutMs = Number.isFinite(configuredReplyTimeout)
  ? Math.max(1_000, Math.min(configuredReplyTimeout, 60_000))
  : 30_000
const replyConfig = createHash('sha256')
  .update(JSON.stringify({ replyToken, replyUrl, replyTimeoutMs }))
  .digest('hex')
const markerPath = join(stateRoot, '.ai-monitor-openclaw')
const configPath = process.env.OPENCLAW_CONFIG_PATH?.trim() || join(stateRoot, 'openclaw.json')

// A read-only installer can leave its modes on the copy. Keep executable
// bits and never follow a peer link back into the signed application.
const makeCopyWritable = path => {
  const info = lstatSync(path)
  if (info.isSymbolicLink()) return
  if (!(info.mode & 0o200)) chmodSync(path, (info.mode & 0o777) | 0o200)
  if (info.isDirectory()) {
    for (const entry of readdirSync(path)) makeCopyWritable(join(path, entry))
  }
}

const copyTemplate = () => {
  if (!existsSync(templateRoot)) return
  if (readdirSync(stateRoot).length > 0) return
  for (const entry of readdirSync(templateRoot)) {
    const copy = join(stateRoot, entry)
    cpSync(join(templateRoot, entry), copy, { recursive: true, verbatimSymlinks: true })
    makeCopyWritable(copy)
  }
}

const readMarker = () => {
  if (!existsSync(markerPath)) return null
  try {
    return JSON.parse(readFileSync(markerPath, 'utf8'))
  } catch {
    return null
  }
}

const expected = {
  stateRoot,
  configPath,
  openclaw: openClawVersion,
  qqbot: qqPluginVersion,
  weixin: weixinPluginVersion,
  replies: replyPluginVersion,
  replyConfig,
}

// Keep the latest location for path repairs, but don't invalidate a verified
// install just because macOS mounted it at a new AppTranslocation path.
const writeMarker = () => {
  const temp = `${markerPath}.${process.pid}.tmp`
  writeFileSync(temp, `${JSON.stringify({ ...expected, resourceRoot }, null, 2)}\n`, {
    encoding: 'utf8', mode: 0o600, flag: 'wx',
  })
  try {
    renameSync(temp, markerPath)
  } finally {
    rmSync(temp, { force: true })
  }
}

if (existsSync(templateRoot)) {
  const resources = realpathSync(resourceRoot)
  for (const path of [stateRoot, configPath]) {
    let parent = resolve(resourceRoot, path)
    while (!existsSync(parent) && dirname(parent) !== parent) parent = dirname(parent)
    const target = realpathSync(parent)
    if (target === resources || target.startsWith(resources + sep)) {
      throw new Error('OpenClaw state must be outside the packaged resources')
    }
  }
}
mkdirSync(stateRoot, { recursive: true, mode: 0o700 })
copyTemplate()
const current = readMarker()
const relocated = relocateOpenClawState(stateRoot, resourceRoot, current, {
  'openclaw-qqbot': qqPluginVersion,
  'openclaw-weixin': weixinPluginVersion,
  'ai-monitor-replies': replyPluginVersion,
})
const matches = current && Object.entries(expected).every(([key, value]) => current[key] === value)
if (matches && relocated?.reusable && existsSync(configPath)) {
  if (current.resourceRoot !== resourceRoot) writeMarker()
  process.stdout.write(`OpenClaw state is ready at ${stateRoot}\n`)
  process.exit(0)
}
// A failed refresh must be retried even if the path repair already committed.
rmSync(markerPath, { force: true })

const env = {
  ...process.env,
  AIMONITOR_RESOURCE_ROOT: resourceRoot,
  AIMONITOR_PROJECT_ROOT: resourceRoot,
  AIMONITOR_DATA_ROOT: dataRoot,
  OPENCLAW_STATE_DIR: stateRoot,
  OPENCLAW_CONFIG_PATH: configPath,
  AI_MONITOR_QQBOT_PLUGIN_VERSION: qqPluginVersion,
  AI_MONITOR_WEIXIN_PLUGIN_VERSION: weixinPluginVersion,
}
const run = (script, ...args) => {
  const result = spawnSync(process.execPath, [join(resourceRoot, 'scripts', script), ...args], {
    cwd: resourceRoot,
    env,
    encoding: 'utf8',
    stdio: 'inherit',
    windowsHide: true,
  })
  if (result.error || result.status !== 0) {
    throw new Error(`OpenClaw 初始化失败: ${script}${result.error ? ` (${result.error.message})` : ''}`)
  }
}

try {
  run('ensure-openclaw-plugins.mjs', '--desktop')
  run('patch-openclaw-weixin.mjs')
} finally {
  preserveInstallMetadata(stateRoot, relocated?.records)
}
writeMarker()
process.stdout.write(`OpenClaw plugins are ready at ${stateRoot}\n`)
