<template>
  <div
    class="editor-with-tabs"
    :style="{ 'max-width': `calc(100vw - ${effectiveSideBarWidth}px)` }"
  >
    <div class="container">
      <toc
        v-if="showDocumentToc && hasMarkdownFile"
        class="document-toc-panel"
      />
      <div
        ref="editorContentRef"
        class="editor-content"
        :style="adaptiveEditorStyle"
      >
        <editor
          :markdown="markdown"
          :cursor="cursor"
          :text-direction="textDirection"
          :platform="platform"
        />
        <source-code
          v-if="sourceCode"
          :markdown="markdown"
          :muya-index-cursor="muyaIndexCursor"
          :text-direction="textDirection"
        />
        <editor-search />
        <floating-minimap-toc
          v-if="hasMarkdownFile"
          :interactive="!showDocumentToc"
          :container-el="editorContentRef"
        />
      </div>
    </div>
    <tab-notifications />
  </div>
</template>

<script setup lang="ts">
import { computed, ref, onMounted, onBeforeUnmount, watch, nextTick } from 'vue'
import { useLayoutStore } from '@/store/layout'
import { useEditorStore } from '@/store/editor'
import { usePreferencesStore } from '@/store/preferences'
import { storeToRefs } from 'pinia'
import Editor from './editor.vue'
import SourceCode from './sourceCode.vue'
import EditorSearch from '../search/index.vue'
import TabNotifications from './notifications.vue'
import Toc from '../sideBar/toc.vue'
import FloatingMinimapToc from './FloatingMinimapToc.vue'
import { setEditorWidth } from '@/util/theme'

defineProps<{
  markdown: string
  // `cursor` originates as `IFileState.cursor` which is `unknown`
  // (see src/shared/types/files.ts); align here instead of forcing every
  // caller to widen.
  cursor: unknown
  muyaIndexCursor?: unknown
  sourceCode: boolean
  textDirection: string
  platform: string
}>()

const layoutStore = useLayoutStore()
const editorStore = useEditorStore()
const preferencesStore = usePreferencesStore()
const { effectiveSideBarWidth, showDocumentToc } = storeToRefs(layoutStore)
const { currentFile } = storeToRefs(editorStore)
const { editorLineWidth } = storeToRefs(preferencesStore)

const editorContentRef = ref<HTMLElement | null>(null)
const contentWidth = ref<number>(0)
let contentResizeObserver: ResizeObserver | null = null

const updateContentWidth = () => {
  if (editorContentRef.value) {
    contentWidth.value = editorContentRef.value.clientWidth
  }
}

const hasMarkdownFile = computed(
  () =>
    !!currentFile.value &&
    !currentFile.value.isDrawing &&
    !currentFile.value.isGeoGebra &&
    !currentFile.value.isMindMap &&
    !currentFile.value.isKdbx
)

const adaptiveEditorStyle = computed(() => {
  if (editorLineWidth.value && editorLineWidth.value.trim() !== '') {
    return {}
  }

  const width = contentWidth.value
  if (!width || width <= 0) {
    return {}
  }

  const isTocExpanded = showDocumentToc.value && hasMarkdownFile.value
  let targetAreaWidth: number

  if (isTocExpanded) {
    // When TOC is open: reserve generous side margins (~14% on each side, min 80px, max 180px)
    const sideMargin = Math.max(80, Math.min(180, Math.floor(width * 0.14)))
    targetAreaWidth = Math.max(320, width - sideMargin * 2)
  } else {
    // When TOC is closed: reserve larger side margins (~16% on each side, min 100px, max 220px)
    const sideMargin = Math.max(100, Math.min(220, Math.floor(width * 0.16)))
    targetAreaWidth = Math.max(360, width - sideMargin * 2)
  }

  targetAreaWidth = Math.min(targetAreaWidth, width)

  return {
    '--editor-area-width': `${targetAreaWidth}px`,
    '--editorAreaWidth': `${targetAreaWidth}px`
  }
})

// Keep root variables in sync for floating elements / global tools when adaptive
watch(
  adaptiveEditorStyle,
  (style) => {
    if (editorLineWidth.value && editorLineWidth.value.trim() !== '') {
      return
    }
    const widthStr = (style as Record<string, string>)['--editor-area-width']
    if (widthStr) {
      document.documentElement.style.setProperty('--editor-area-width', widthStr)
      document.documentElement.style.setProperty('--editorAreaWidth', widthStr)
    }
  },
  { immediate: true }
)

watch(editorLineWidth, (val) => {
  if (val && val.trim() !== '') {
    document.documentElement.style.removeProperty('--editor-area-width')
    document.documentElement.style.removeProperty('--editorAreaWidth')
    setEditorWidth(val)
  } else {
    updateContentWidth()
  }
})

watch([showDocumentToc, hasMarkdownFile], () => {
  nextTick(() => {
    updateContentWidth()
  })
})

onMounted(() => {
  updateContentWidth()
  if (editorContentRef.value) {
    contentResizeObserver = new ResizeObserver((entries) => {
      for (const entry of entries) {
        if (entry.contentBoxSize && entry.contentBoxSize[0]) {
          contentWidth.value = entry.contentBoxSize[0].inlineSize
        } else {
          contentWidth.value = entry.contentRect.width
        }
      }
    })
    contentResizeObserver.observe(editorContentRef.value)
  }
})

onBeforeUnmount(() => {
  if (contentResizeObserver) {
    contentResizeObserver.disconnect()
    contentResizeObserver = null
  }
  document.documentElement.style.removeProperty('--editor-area-width')
  document.documentElement.style.removeProperty('--editorAreaWidth')
})
</script>

<style scoped>
.editor-with-tabs {
  position: relative;
  flex: 1;
  min-height: 0;
  display: flex;
  flex-direction: column;
  padding: 0 8px 0 0;
  box-sizing: border-box;
  overflow: hidden;
  background: transparent;
  & > .container {
    flex: 1;
    min-height: 0;
    display: flex;
    overflow: hidden;
    border-radius: 12px;
    border: 1px solid color-mix(in srgb, var(--editorColor) 8%, transparent);
    background: var(--editor-card-bg);
    box-shadow: 0 0 0 40px var(--editor-surround-bg);
  }
}

.document-toc-panel {
  flex: 0 0 250px;
  width: 250px;
  overflow: hidden;
  border-right: 1px solid color-mix(in srgb, var(--editorColor) 7%, transparent);
}

.editor-content {
  position: relative;
  flex: 1;
  min-width: 0;
  overflow: hidden;
}
</style>
