<script setup lang="ts">
import { computed, onMounted, ref, watch } from 'vue'
import {
  ArrowDown, ArrowLeft, ArrowRight, Box, CircleCheck, Document, Download, Folder,
  FolderOpened, InfoFilled, List, Lock, Monitor, Operation, Plus, RefreshLeft, Remove, Upload, Warning,
} from '@element-plus/icons-vue'
import { useSessionSources } from '../composables/useSessionSources'
import SessionSample from '../components/extensions/SessionSample.vue'
import { templates } from '../utils/session-rules'
import { formatTime } from '../utils/presentation'

defineProps<{ visibleExtensions: string[] }>()
const emit = defineEmits<{ close: []; changed: [] }>()
const {
  catalog, editor, selection, source, custom, template, roots, customSources, authorized, paths,
  busy, problem, checking, feedback, results, hits, rule, canSave,
  select, refresh, refreshStatus, chooseRoot, switchFormat, pickDirectory, save, remove, upload, download,
} = useSessionSources(() => emit('changed'))

onMounted(refresh)

const icons = { codex: Monitor, 'claude-desktop': Operation, 'qoder-cli': Box, json: Document, jsonl: List }
const form = computed(() => editor.value.form)
const matches = ref<HTMLElement>()
const onlyHits = ref(false)
const visibleRows = computed(() => onlyHits.value ? results.value.filter(item => item.hit) : results.value)
const summary = computed(() => checking.value ? '校验中' : feedback.value ? '待校验' : hits.value + ' 条完成')
const saveLabel = computed(() => {
  if (source.value?.enabled === editor.value.enabled) return '保存规则'
  return editor.value.enabled ? '保存并启用' : source.value ? '保存并停用' : '保存规则'
})
const selectProps = computed(() => ({
  popperClass: 'session-options', fitInputWidth: true, showArrow: false, offset: 6, disabled: busy.value,
}))
const savedOptions = computed(() => customSources.value.map(item => ({
  value: item.id, label: item.rule.name + (item.enabled ? ' · 已启用' : ' · 已停用'),
})))
const jump = () => {
  matches.value?.focus({ preventScroll: true })
  matches.value?.scrollIntoView({ block: 'center' })
}
watch(hits, count => { if (!count) onlyHits.value = false })
</script>

<template>
  <section class="session-lab" :aria-busy="busy">
    <button class="back" @click="emit('close')"><el-icon><ArrowLeft /></el-icon>返回扩展</button>
    <div class="row heading">
      <div>
        <h1>会话文件规则</h1>
        <p class="muted">选择 Agent 模板，设置会话路径和完成条件，用样本验证规则。</p>
      </div>
      <div class="group tools">
        <label class="button"><el-icon><Upload /></el-icon>导入规则<input type="file" accept=".json" :disabled="busy" @change="upload($event, 'rule')" /></label>
        <button :disabled="!hits || busy" @click="download"><el-icon><Download /></el-icon>导出规则</button>
        <button class="primary desktop-only" :disabled="!canSave" @click="save"><el-icon><CircleCheck /></el-icon>{{ saveLabel }}</button>
      </div>
    </div>
    <div v-if="problem" role="alert" class="notice issue">
      <span>{{ problem }}</span><button :disabled="busy" @click="refresh">重新加载</button>
    </div>
    <p v-if="!selection && busy" class="muted">正在读取来源…</p>
    <fieldset v-if="selection" :disabled="busy">
      <nav class="row tabs" aria-label="来源模板">
        <button
          v-for="(preset, key) in templates" :key="key" :aria-pressed="selection === key" :data-key="key" @click="select(key)"
        >
          <el-icon><component :is="icons[key]" /></el-icon>{{ preset.label }}
        </button>
        <el-select
          v-if="savedOptions.length" v-bind="selectProps" aria-label="已保存的自定义来源"
          :model-value="custom && source ? selection : ''" :placeholder="'已保存的来源 (' + savedOptions.length + ')'"
          :class="{ current: custom && source }" @change="select"
        >
          <el-option v-for="item in savedOptions" :key="item.value" v-bind="item" />
        </el-select>
      </nav>
      <div class="picker">
        <label for="session-template">来源模板</label>
        <el-select id="session-template" v-bind="selectProps" :model-value="selection" @change="select">
          <el-option v-for="(preset, key) in templates" :key="key" :label="preset.label" :value="key" />
          <el-option-group v-if="savedOptions.length" label="已保存的来源">
            <el-option v-for="item in savedOptions" :key="item.value" v-bind="item" />
          </el-option-group>
        </el-select>
      </div>
      <div class="layout">
        <div class="column">
          <section class="card">
            <div class="row">
              <h2><el-icon><Folder /></el-icon>会话来源</h2>
              <span v-if="source" class="pill" :class="{ off: !source.enabled }">{{ source.enabled ? '已启用' : '已停用' }}</span>
              <span v-else class="muted">新来源</span>
            </div>
            <label v-if="custom">来源名称<input v-model="form.name" maxlength="80" /></label>
            <label for="root">会话目录</label>
            <div class="group">
              <el-select
                id="root" v-bind="selectProps" class="root-select" popper-class="session-options session-directories"
                :model-value="authorized ? editor.rootId : ''" :title="authorized ? form.root : undefined"
                placeholder="请选择授权目录" no-data-text="暂无授权目录" @change="chooseRoot"
              >
                <template #label="{ label }"><bdi dir="ltr">{{ label }}</bdi></template>
                <el-option v-for="item in roots" :key="item.id" :value="item.id" :label="item.path" />
              </el-select>
              <button v-if="catalog.canPickDirectory" @click="pickDirectory"><el-icon><FolderOpened /></el-icon>选择目录</button>
            </div>
            <p v-if="!authorized" class="hint">
              草稿路径为 {{ form.root }}。{{ catalog.canPickDirectory ? '请确认目录。' : '请从已授权目录中选择。管理员可通过 AIMONITOR_SESSION_ROOTS 添加目录。' }}
            </p>
            <div class="pair">
              <label>文件匹配<input v-model="form.pattern" maxlength="255" spellcheck="false" /></label>
              <div class="select-field">
                <label for="session-format">文件格式</label>
                <el-select
                  id="session-format" v-bind="selectProps" :model-value="form.format" :disabled="busy || !custom"
                  :suffix-icon="custom ? ArrowDown : Lock" @change="switchFormat"
                >
                  <el-option value="jsonl" label="JSONL · 逐行追加" /><el-option value="json" label="JSON · 整体更新" />
                </el-select>
              </div>
            </div>
            <label v-if="form.format === 'json'">记录数组路径（单个对象留空）<input v-model="form.records" placeholder="例如 turns 或顶层数组 $" /></label>
            <p class="hint">试配只检查样本路径和内容。保存并启用后才监听目录。</p>
          </section>
          <section class="card">
            <h2><el-icon><Operation /></el-icon>完成条件</h2>
            <div class="pair condition">
              <label>字段路径<input v-model="form.field" list="rowKeys" spellcheck="false" /></label>
              <span>=</span>
              <label>完成值<input v-model="form.value" spellcheck="false" /></label>
            </div>
            <label for="session-kind">值类型</label>
            <el-select id="session-kind" v-model="form.kind" v-bind="selectProps">
              <el-option value="string" label="文本" />
              <el-option value="boolean" label="布尔值 · true / false" />
              <el-option value="number" label="数字" />
            </el-select>
            <details v-if="custom" :key="selection" :open="!!form.guard || !!form.expected">
              <summary><el-icon><Plus /></el-icon>附加条件（同时满足）</summary>
              <div class="pair">
                <label>字段路径<input v-model="form.guard" list="rowKeys" placeholder="例如 role" /></label>
                <label>文本值<input v-model="form.expected" placeholder="例如 assistant" /></label>
              </div>
            </details>
            <p class="notice"><el-icon><InfoFilled /></el-icon>{{ templates[template].note }}</p>
          </section>
          <section v-if="custom" class="card">
            <h2><el-icon><List /></el-icon>字段映射</h2>
            <div class="pair">
              <label>会话 ID<input v-model="form.sessionId" list="mappedKeys" /></label>
              <label>回合或消息 ID<input v-model="form.turnId" list="mappedKeys" /></label>
            </div>
            <label>回答字段（可选）<input v-model="form.answer" list="mappedKeys" /></label>
            <p class="hint">用点号选择嵌套字段。{{ form.format === 'json' ? '@root 从 JSON 根对象取值。' : '@first 从 JSONL 第一条记录取值。' }}</p>
          </section>
          <details class="card output">
            <summary><el-icon><Document /></el-icon>查看规则 JSON<el-icon><ArrowRight /></el-icon></summary>
            <pre>{{ rule.value ? JSON.stringify(rule.value, null, 2) : rule.error }}</pre>
          </details>
          <section class="card">
            <div class="row">
              <h2><el-icon><Monitor /></el-icon>监听与通知</h2>
              <button v-if="source" class="back" @click="refreshStatus"><el-icon><RefreshLeft /></el-icon>刷新状态</button>
            </div>
            <div class="pair">
              <label class="check"><input v-model="editor.enabled" type="checkbox" />启用文件监听</label>
              <label class="check"><input v-model="editor.notify" type="checkbox" />发送到已绑定通道</label>
            </div>
            <p v-if="source && source.enabled" class="hint">
              {{ source.files === undefined ? '等待扫描' : '已发现 ' + source.files + ' 个文件' }} · 最近读取 {{ source.lastReadAt ? formatTime(source.lastReadAt) : '暂无' }}
              · 最近完成 {{ source.lastMatchAt ? formatTime(source.lastMatchAt) : '暂无' }}
            </p>
            <p v-if="source?.enabled && custom && !visibleExtensions.includes(source.id)" class="notice issue">
              此来源已在监听。要显示消息和接收通知，请在「扩展设置 → 显示平台」中勾选它。
            </p>
            <p v-if="source?.diagnostic" class="notice issue">{{ source.diagnostic }}</p>
            <div class="row manage">
              <button @click="select(selection, true)"><el-icon><RefreshLeft /></el-icon>还原{{ source ? '已保存规则' : '示例' }}</button>
              <button v-if="custom && source" class="delete" @click="remove">移除来源</button>
              <button class="primary desktop-only" :disabled="!canSave" @click="save">{{ saveLabel }}</button>
            </div>
          </section>
        </div>
        <div class="column preview">
          <section class="card">
            <div class="row">
              <h2><el-icon><Document /></el-icon>试配样本</h2>
              <label class="button"><el-icon><Upload /></el-icon>选择本地文件<input accept=".json,.jsonl" type="file" @change="upload($event, 'sample')" /></label>
            </div>
            <p id="sample-hint" class="hint">样本会发送给当前 AI Monitor 服务试配，不会保存。请使用 1 MiB 以内的脱敏记录。</p>
            <label class="path">样本相对路径<input v-model="editor.filename" spellcheck="false" /></label>
            <SessionSample v-model="editor.sample" :format="form.format" :results="results" />
          </section>
          <section ref="matches" class="card" tabindex="-1">
            <div class="row">
              <div class="group">
                <h2><el-icon><CircleCheck /></el-icon>匹配结果</h2>
                <span role="status" class="pill" :class="{ off: !hits }">{{ summary }}</span>
              </div>
              <label class="check"><input v-model="onlyHits" :disabled="!hits" type="checkbox" />仅看完成</label>
            </div>
            <p v-if="!checking && !hits" class="notice issue" role="alert">{{ feedback || '未找到完成记录，请检查样本和完成条件。' }}</p>
            <div v-if="visibleRows.length" class="results">
              <div v-for="row in visibleRows.slice(0, 100)" :key="row.line" class="result" :class="{ hit: row.hit, other: row.other }">
                <span :title="form.format === 'jsonl' ? '原始行号' : '记录序号'">{{ String(row.line).padStart(2, '0') }}</span>
                <strong>
                  <el-icon><component :is="row.hit ? CircleCheck : row.other ? Warning : Remove" /></el-icon>
                  {{ row.hit ? '完成' : row.other ? '终态' : '跳过' }}
                </strong>
                <span>{{ row.hit || row.other || row.skip }}</span>
              </div>
              <p v-if="visibleRows.length > 100" class="hint">仅展示前 100 条，统计包含全部记录。</p>
            </div>
          </section>
        </div>
      </div>
      <div class="row mobile-tools">
        <button class="back" @click="jump">{{ feedback ? '查看问题' : summary }}<el-icon><ArrowRight /></el-icon></button>
        <button class="primary" :disabled="!canSave" @click="save">{{ saveLabel }}</button>
      </div>
      <datalist id="rowKeys"><option v-for="key in paths.row" :key="key" :value="key" /></datalist>
      <datalist id="mappedKeys"><option v-for="key in paths.mapped" :key="key" :value="key" /></datalist>
    </fieldset>
  </section>
</template>

<style scoped src="../styles/session-sources.css"></style>
