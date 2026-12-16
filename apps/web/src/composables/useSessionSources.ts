import { computed, ref, shallowRef, watch } from 'vue'
import { ElMessage, ElMessageBox } from 'element-plus'
import { sessionApi } from '../api/session-sources'
import type { SessionCatalog, SessionMatch, SessionRule, SessionSource, SessionTemplate } from '../types/session-source'
import { editRule, newRule, readDraft, suggestPaths, templateFor, templates, toRule } from '../utils/session-rules'

const makeEditor = (rule: SessionRule, source?: SessionSource) => ({
  form: editRule(rule),
  rootId: source?.rootId || '',
  enabled: source?.enabled ?? true,
  notify: source?.notify ?? false,
  filename: templates[templateFor(rule)].filename,
  sample: templates[templateFor(rule)].sample,
  source,
})

const message = (error: unknown) => error instanceof Error ? error.message : '请求失败，请重试'
const sampleLimit = 1024 * 1024

export function useSessionSources(changed: () => void) {
  const catalog = shallowRef<SessionCatalog>({ roots: [], sources: [], canPickDirectory: false })
  const editor = ref(makeEditor(newRule('jsonl')))
  const selection = ref('')
  const busy = ref(false)
  const problem = ref('')
  const checking = ref(false)
  const feedback = ref('')
  const results = shallowRef<SessionMatch[]>([])
  const buffers = new Map<string, ReturnType<typeof makeEditor>>()
  const source = computed(() => editor.value.source)
  const custom = computed(() => editor.value.form.preset === 'custom')
  const template = computed<SessionTemplate>(() => {
    const { preset, format } = editor.value.form
    return preset === 'custom' ? format : preset
  })
  const roots = computed(() => catalog.value.roots.filter(root => !root.preset || root.preset === editor.value.form.preset))
  const customSources = computed(() => catalog.value.sources.filter(item => item.rule.preset === 'custom'))
  const paths = computed(() => suggestPaths(editor.value.sample, editor.value.form.format, editor.value.form.records))
  const hits = computed(() => results.value.filter(item => item.hit).length)
  const rule = computed(() => {
    try {
      return { value: toRule(editor.value.form), error: '' }
    } catch (error) {
      return { value: undefined, error: message(error) }
    }
  })
  const authorized = computed(() => roots.value.some(root => root.id === editor.value.rootId && root.path === editor.value.form.root))
  // Saved sources can change activation and delivery without revalidating a synthetic sample.
  const unchanged = computed(() => !!source.value && editor.value.rootId === source.value.rootId
    && JSON.stringify(rule.value.value) === JSON.stringify(toRule(editRule(source.value.rule))))
  const settingsChanged = computed(() => source.value?.enabled !== editor.value.enabled
    || source.value?.notify !== editor.value.notify)
  const canSave = computed(() => !busy.value && authorized.value && !!rule.value.value
    && ((!checking.value && hits.value > 0) || (unchanged.value && settingsChanged.value)))

  // Abort stale requests immediately, including on template switch and unmount.
  watch([rule, () => editor.value.filename, () => editor.value.sample], ([parsed, filename, sample], _, onCleanup) => {
    results.value = []
    feedback.value = parsed.error
    checking.value = false
    const input = parsed.value
    if (!selection.value || !input) return
    if (new TextEncoder().encode(sample).length > sampleLimit) {
      feedback.value = '样本超过 1 MiB，请截取部分记录后重试。'
      return
    }
    checking.value = true
    const controller = new AbortController()
    const timer = window.setTimeout(async () => {
      try {
        const response = await sessionApi.preview(input, filename.trim(), sample, controller.signal)
        if (!controller.signal.aborted) results.value = response.results
      } catch (error) {
        if (!controller.signal.aborted) feedback.value = message(error)
      } finally {
        if (!controller.signal.aborted) checking.value = false
      }
    }, 250)
    onCleanup(() => {
      window.clearTimeout(timer)
      controller.abort()
    })
  })

  const select = (id: string, reset = false) => {
    if (selection.value && !reset) buffers.set(selection.value, editor.value)
    const saved = catalog.value.sources.find(item => item.id === id)
    const next = saved?.rule || (id === 'json' || id === 'jsonl' ? newRule(id) : null)
    if (!next) return
    selection.value = id
    editor.value = (!reset && buffers.get(id)) || makeEditor(next, saved)
    buffers.delete(id)
    problem.value = ''
  }

  const operate = async (operation: () => Promise<void>) => {
    if (busy.value) return
    busy.value = true
    problem.value = ''
    try {
      await operation()
    } catch (error) {
      problem.value = message(error)
      ElMessage.error(problem.value)
    } finally {
      busy.value = false
    }
  }

  const refresh = () => operate(async () => {
    catalog.value = await sessionApi.list()
    buffers.clear()
    const current = selection.value
    select(catalog.value.sources.some(item => item.id === current) ? current : 'codex', true)
  })

  const refreshStatus = () => operate(async () => {
    const saved = source.value
    if (!saved) return
    const current = (await sessionApi.list()).sources.find(item => item.id === saved.id)
    if (!current || current.revision !== saved.revision) throw new Error('来源配置已变更，请重新加载后再保存。')
    editor.value.source = current
  })

  const chooseRoot = (id: string) => {
    const root = roots.value.find(item => item.id === id)
    if (!root) return
    editor.value.form.root = root.path
    editor.value.rootId = id
  }

  const switchFormat = (format: string) => {
    if (!custom.value || (format !== 'json' && format !== 'jsonl')) return
    if (!source.value) return select(format)
    const next = newRule(format)
    next.name = editor.value.form.name
    next.root = editor.value.form.root
    // Changing a saved format retains the source ID and grants, and resets incompatible field paths.
    Object.assign(editor.value, {
      form: editRule(next), sample: templates[format].sample, filename: templates[format].filename,
    })
  }

  const pickDirectory = () => operate(async () => {
    const { root } = await sessionApi.pickDirectory()
    if (!root) return
    if (root.preset && root.preset !== editor.value.form.preset) throw new Error('该目录已保留给其他内置来源。')
    catalog.value = { ...catalog.value, roots: [...catalog.value.roots.filter(item => item.id !== root.id), root] }
    chooseRoot(root.id)
  })

  const save = () => {
    const input = rule.value.value
    if (!canSave.value || !input) return
    return operate(async () => {
      const { source: saved, enabled, notify, rootId, sample, filename } = editor.value
      const before = new Set(catalog.value.sources.map(item => item.id))
      const updated = await sessionApi.save({
        id: saved?.id, revision: saved?.revision, rule: input, enabled, notify, rootId,
      })
      const item = updated.sources.find(next => saved ? next.id === saved.id : !before.has(next.id)
        && next.rootId === rootId && next.rule.name === input.name && next.rule.pattern === input.pattern)
      catalog.value = updated
      select(item?.id ?? 'codex', true)
      if (item) Object.assign(editor.value, { sample, filename })
      ElMessage.success('会话规则已保存')
      changed()
    })
  }

  const remove = async () => {
    const item = source.value
    if (!item || !custom.value) return
    try {
      await ElMessageBox.confirm('移除「' + item.rule.name + '」后将停止监听，保留历史事件和原始文件。', '移除来源', {
        confirmButtonText: '移除', cancelButtonText: '取消', type: 'warning',
      })
    } catch { return }
    await operate(async () => {
      catalog.value = await sessionApi.remove(item.id, item.revision)
      select('codex', true)
      changed()
      ElMessage.success('来源已移除')
    })
  }

  const upload = (event: Event, kind: 'rule' | 'sample') => {
    const target = event.target as HTMLInputElement
    const file = target.files?.[0]
    target.value = ''
    if (!file) return
    return operate(async () => {
      if (file.size > sampleLimit) throw new Error('请选择 1 MiB 以内的文件。')
      const text = await file.text()
      if (kind === 'sample') {
        editor.value.filename = file.name
        editor.value.sample = text.replace(/\r\n?/g, '\n')
        return
      }
      const imported = readDraft(text)
      const key = templateFor(imported)
      select(key)
      editor.value.form = editRule(imported)
      editor.value.rootId = ''
      editor.value.notify = false
      ElMessage.info('已载入草稿，请重新选择授权目录并确认通知设置。')
    })
  }

  const download = () => {
    if (!rule.value.value) return
    const link = document.createElement('a')
    link.href = URL.createObjectURL(new Blob([JSON.stringify(rule.value.value, null, 2) + '\n'], { type: 'application/json' }))
    link.download = template.value + '-session-rule.json'
    link.click()
    window.setTimeout(() => URL.revokeObjectURL(link.href), 1000)
  }

  return {
    catalog, editor, selection, source, custom, template, roots, customSources, authorized, paths,
    busy, problem, checking, feedback, results, hits, rule, canSave,
    select, refresh, refreshStatus, chooseRoot, switchFormat, pickDirectory, save, remove, upload, download,
  }
}
