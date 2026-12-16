<script setup lang="ts">
import { computed, ref, watch } from 'vue'
import type { SessionFormat, SessionMatch } from '../../types/session-source'

const props = defineProps<{ format: SessionFormat; results: SessionMatch[] }>()
const sample = defineModel<string>({ required: true })
const scroll = ref(0)
const field = ref<HTMLTextAreaElement>()
const matched = computed(() => new Set(props.results.filter(item => item.hit).map(item => item.line)))
watch(sample, () => {
  if (field.value && document.activeElement !== field.value) field.value.scrollTop = 0
}, { flush: 'post' })

// Keep native editing and selection. Bound the read-only syntax layer independently of the preview API.
const lines = computed(() => {
  if (sample.value.length > 65536) return []
  const rows = sample.value.split('\n')
  if (rows.length > 1200) return []
  const output = []
  let budget = 4000
  for (const row of rows) {
    const parts = []
    let index = 0
    for (const token of row.matchAll(/"(?:\\.|[^"\\])*"|\b(?:true|false|null)\b|-?\d+(?:\.\d+)?(?:[eE][+-]?\d+)?/g)) {
      if (--budget < 0) return []
      if (token.index > index) parts.push({ text: row.slice(index, token.index), kind: '' })
      index = token.index + token[0].length
      const kind = token[0][0] !== '"' ? 'literal' : /^\s*:/.test(row.slice(index)) ? 'key' : 'string'
      parts.push({ text: token[0], kind })
    }
    if (row.length > index) parts.push({ text: row.slice(index), kind: '' })
    output.push(parts)
  }
  return output
})
</script>

<template>
  <div class="editor">
    <div class="toolbar"><b>{{ format.toUpperCase() }}</b><span>{{ results.length }} 条记录</span></div>
    <div class="code-area">
      <div v-if="lines.length" aria-hidden="true" class="paint" :style="{ transform: 'translateY(-' + scroll + 'px)' }">
        <div
          v-for="(line, index) in lines" :key="index" class="code-line"
          :class="{ matched: format === 'jsonl' && matched.has(index + 1) }" :data-line="index + 1"
        ><span v-for="(token, i) in line" :key="i" :class="token.kind">{{ token.text }}</span></div>
      </div>
      <textarea
        id="sample" ref="field" v-model="sample" aria-label="样本内容" aria-describedby="sample-hint"
        maxlength="1048576" spellcheck="false" autocapitalize="off" @scroll="scroll = field?.scrollTop ?? 0"
      />
    </div>
  </div>
</template>

<style scoped>
.editor { overflow: hidden; border-radius: 10px; background: #181e30; color: #d6def5; }
.toolbar { display: flex; justify-content: space-between; padding: 8px 15px; background: #242c42; font-size: 12px; color: #b7c4e3; }
.toolbar b { color: #cfcbff; letter-spacing: .5px; font-family: var(--mono); }
.code-area { position: relative; height: 202px; overflow: hidden; direction: ltr; --gutter: 44px; --leading: 22px; }
textarea, .paint {
  position: absolute; inset: 0 0 auto; width: 100%; border: 0; margin: 0; white-space: pre-wrap;
  overflow-wrap: anywhere; tab-size: 2; font: 13px/var(--leading) var(--mono); font-variant-ligatures: none;
}
textarea {
  height: 100%; padding: 12px; resize: none; background: transparent; caret-color: white; color: #e4ecff;
  overflow: auto; scrollbar-width: none; word-break: break-all;
}
textarea::-webkit-scrollbar { display: none; }
textarea:focus { outline: 2px solid #9e96ff; outline-offset: -2px; }
.paint { padding: 12px 0; pointer-events: none; user-select: none; }
.paint + textarea { padding-left: var(--gutter); word-break: normal; }
.paint + textarea:not(:focus), .code-area:focus-within .paint span { color: transparent; }
.code-line { position: relative; min-height: var(--leading); padding: 0 12px 0 var(--gutter); }
.code-line::before { content: attr(data-line); position: absolute; left: 0; width: calc(var(--gutter) - 11px); color: #8998b9; text-align: right; font-size: 12px; }
.matched { background: #22413f; box-shadow: inset 3px 0 #42d6a4; }
.matched::before { color: #58e7b6; }
.key { color: #a4c4ff; }
.string { color: #b1eed3; }
.literal { color: #ffc499; }
@media (max-width: 570px) {
  .code-area { height: 260px; --gutter: 34px; --leading: 20px; }
  textarea, .paint { font-size: 12px; }
}
@media (forced-colors: active) {
  .paint { display: none; }
  .paint + textarea:not(:focus) { color: CanvasText; }
}
</style>
