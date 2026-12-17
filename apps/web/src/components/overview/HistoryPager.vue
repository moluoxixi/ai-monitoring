<script setup lang="ts">
defineProps<{ limit: number; total: number; label: string }>()
const page = defineModel<number>({ required: true })
</script>

<template>
  <nav v-if="total > limit" :aria-label="label">
    <el-pagination
      v-model:current-page="page"
      size="small"
      layout="prev, pager, next"
      :page-size="limit"
      :total="total"
      :pager-count="5"
    />
  </nav>
</template>

<style scoped>
.el-pagination {
  --el-pagination-bg-color: transparent;
  --el-pagination-button-disabled-bg-color: transparent;
  --el-pagination-text-color: var(--muted);
  --el-pagination-button-color: var(--ink);
  --el-pagination-button-disabled-color: var(--faint);
}
.el-pagination :deep(.el-pager li.is-active) {
  border-radius: 5px;
  background: var(--green-soft);
  color: var(--green);
}
</style>
