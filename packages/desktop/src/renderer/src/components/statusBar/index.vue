<template>
  <footer class="editor-status-bar">
    <div class="status-left">
      <button
        v-if="hasFile"
        type="button"
        class="status-save-pill"
        :class="isSaved ? 'is-saved' : 'is-unsaved'"
        :title="isSaved ? t('contextMenu.tabs.saved') : t('contextMenu.tabs.unsaved')"
        @click="handleSaveClick"
      >
        <span class="status-dot" />
        <span>{{ isSaved ? t('contextMenu.tabs.saved') : t('contextMenu.tabs.unsaved') }}</span>
      </button>
      <span
        v-if="pathDisplay"
        class="status-path text-overflow"
        :title="pathname || pathDisplay"
      >{{ pathDisplay }}</span>
    </div>

    <div class="status-right">
      <el-tooltip
        v-if="wordCount"
        placement="top-end"
      >
        <template #content>
          <div class="title-item">
            <span class="front">{{ t('menu.counter.words') }}:</span>
            <span class="text">{{ wordCount.word }}</span>
          </div>
          <div class="title-item">
            <span class="front">{{ t('menu.counter.characters') }}:</span>
            <span class="text">{{ wordCount.character }}</span>
          </div>
          <div class="title-item">
            <span class="front">{{ t('menu.counter.paragraphs') }}:</span>
            <span class="text">{{ wordCount.paragraph }}</span>
          </div>
        </template>
        <button
          type="button"
          class="status-chip status-word-count"
          @click.stop="cycleWordMetric"
        >
          <span>{{ wordSummary }}</span>
        </button>
      </el-tooltip>

      <span v-if="hasTextMeta" class="status-chip status-meta">{{ lineEndingLabel }}</span>
      <span v-if="hasTextMeta" class="status-chip status-meta">{{ encodingLabel }}</span>
    </div>
  </footer>
</template>

<script setup lang="ts">
import { computed, ref } from 'vue'
import { useI18n } from 'vue-i18n'
import type { FileWordCount, IFileState } from '@shared/types/files'
import { getNotePathDisplay } from '@/util/noteWorkspace'
import { useEditorStore } from '@/store/editor'

interface ProjectInfo {
  pathname?: string
  [key: string]: unknown
}

const props = defineProps<{
  project?: ProjectInfo | null
  currentFile?: IFileState | null
  wordCount?: FileWordCount | null
}>()

const { t, locale } = useI18n()
const editorStore = useEditorStore()

const show = ref<'word' | 'paragraph' | 'character' | 'all'>('word')

const METRIC_ORDER = ['word', 'paragraph', 'character', 'all'] as const
const METRIC_LABELS = {
  word: { short: 'W' },
  character: { short: 'C' },
  paragraph: { short: 'P' },
  all: { short: 'A' }
} as const

const hasFile = computed(() => !!props.currentFile)
const isSaved = computed(() => props.currentFile?.isSaved ?? true)
const pathname = computed(() => props.currentFile?.pathname ?? '')

const pathDisplay = computed(() => {
  if (!props.currentFile) return ''
  const rootPath = typeof props.project?.pathname === 'string' ? props.project.pathname : null
  return getNotePathDisplay(rootPath, props.currentFile.pathname ?? null)
})

const hasTextMeta = computed(() => {
  const f = props.currentFile
  if (!f) return false
  return !f.isDrawing && !f.isGeoGebra && !f.isMindMap && !f.isPdf && !f.isKdbx && !f.isTerminal
})

const lineEndingLabel = computed(() => {
  const ending = props.currentFile?.lineEnding
  return ending === 'crlf' ? 'CRLF' : 'LF'
})

const encodingLabel = computed(() => {
  const enc = props.currentFile?.encoding?.encoding
  return (enc ? enc.toUpperCase() : 'UTF-8')
})

const wordSummary = computed(() => {
  if (!props.wordCount) return ''
  if (show.value === 'word') {
    const words = Number(props.wordCount.word) || 0
    const mins = Math.max(1, Math.ceil(words / 300))
    const isZh = String(locale.value || '').toLowerCase().startsWith('zh')
    return isZh ? `${words} 词 · 约 ${mins} 分钟` : `${words} words · ~${mins} min`
  }
  return `${METRIC_LABELS[show.value].short} ${props.wordCount[show.value]}`
})

const cycleWordMetric = (): void => {
  const idx = METRIC_ORDER.indexOf(show.value)
  show.value = METRIC_ORDER[(idx + 1) % METRIC_ORDER.length]!
}

const handleSaveClick = (): void => {
  if (!props.currentFile || props.currentFile.isSaved) return
  editorStore.SAVE_FILE()
}
</script>

<style scoped>
.editor-status-bar {
  flex: 0 0 var(--statusBarHeight, 26px);
  height: var(--statusBarHeight, 26px);
  padding: 0 14px 0 8px;
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 12px;
  user-select: none;
  font-size: 11px;
  line-height: 1;
  color: color-mix(in srgb, var(--editorColor) 52%, transparent);
  background: var(--editorBgColor);
  border-top: 1px solid color-mix(in srgb, var(--editorColor) 7%, transparent);
}

.status-left,
.status-right {
  display: flex;
  align-items: center;
  gap: 8px;
  min-width: 0;
}

.status-left {
  flex: 1;
}

.status-right {
  flex: 0 0 auto;
}

.status-save-pill {
  display: inline-flex;
  align-items: center;
  gap: 5px;
  padding: 2px 7px;
  border: none;
  border-radius: 6px;
  background: transparent;
  color: color-mix(in srgb, var(--editorColor) 64%, transparent);
  font-size: 11px;
  cursor: default;
  flex-shrink: 0;
  transition: background-color 0.14s ease, color 0.14s ease;
}

.status-save-pill.is-unsaved {
  color: #e6a23c;
  cursor: pointer;
}

.status-save-pill.is-unsaved:hover {
  background: color-mix(in srgb, #e6a23c 12%, transparent);
}

.status-dot {
  width: 6px;
  height: 6px;
  border-radius: 50%;
  background: #22c55e;
  opacity: 0.78;
}

.status-save-pill.is-unsaved .status-dot {
  background: #e6a23c;
  opacity: 1;
}

.status-path {
  min-width: 0;
  color: color-mix(in srgb, var(--editorColor) 44%, transparent);
}

.status-chip {
  display: inline-flex;
  align-items: center;
  padding: 2px 6px;
  border: none;
  border-radius: 5px;
  background: transparent;
  color: color-mix(in srgb, var(--editorColor) 52%, transparent);
  font-size: 11px;
  font-variant-numeric: tabular-nums;
}

.status-word-count {
  cursor: pointer;
  transition: background-color 0.14s ease, color 0.14s ease;
}

.status-word-count:hover {
  background: color-mix(in srgb, var(--editorColor) 7%, transparent);
  color: var(--editorColor80);
}
</style>
