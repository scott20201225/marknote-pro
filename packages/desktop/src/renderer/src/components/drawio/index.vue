<template>
  <div ref="surfaceRef" class="drawio-surface" />
</template>

<script setup lang="ts">
import { nextTick, onBeforeUnmount, onMounted, ref, watch } from 'vue'
import { storeToRefs } from 'pinia'
import { usePreferencesStore } from '@/store/preferences'
import { useLayoutStore } from '@/store/layout'
import { useEditorStore } from '@/store/editor'
import type { DrawioBounds } from '@shared/types/ipc'
import { getDrawioConfiguration } from '@/util/drawioConfiguration'

const surfaceRef = ref<HTMLDivElement | null>(null)
const preferencesStore = usePreferencesStore()
const layoutStore = useLayoutStore()
const editorStore = useEditorStore()
const { zoom } = storeToRefs(preferencesStore)
const { currentFile } = storeToRefs(editorStore)
const { preferenceLoaded } = storeToRefs(preferencesStore)
const { rightColumn, sideBarWidth, noteNavigationMode, noteListWidth } = storeToRefs(layoutStore)
let boundsSyncAnimationFrame = 0
let themeObserver: MutationObserver | null = null
let lastConfiguration = ''
let removeOpenedListener: (() => void) | null = null

const syncConfiguration = (): void => {
  const configuration = getDrawioConfiguration()
  const fingerprint = JSON.stringify(configuration)
  if (fingerprint === lastConfiguration) return
  lastConfiguration = fingerprint
  void window.electron.ipcRenderer.invoke('mt::drawio::configure', configuration)
}

const getBounds = (): DrawioBounds | null => {
  const rect = surfaceRef.value?.getBoundingClientRect()
  if (!rect) return null

  // In tree/list mode the note list may temporarily overflow the sidebar while
  // its width is being recalculated. BrowserView is outside the DOM stacking
  // context, so it would otherwise paint over that list. Use the rendered
  // panel edge rather than assuming the editor area's left edge is final.
  const noteListRect = document.querySelector<HTMLElement>('.note-list-panel')?.getBoundingClientRect()
  const left = noteListRect && noteListRect.right > rect.left
    ? Math.min(noteListRect.right, rect.right)
    : rect.left
  const titleBarBottom = document.querySelector<HTMLElement>('.title-bar')?.getBoundingClientRect().bottom ?? 0
  const top = Math.max(titleBarBottom, rect.top)
  const zoomFactor = window.electron.webFrame.getZoomFactor()
  return {
    x: left * zoomFactor,
    y: top * zoomFactor,
    width: Math.max(1, rect.right - left) * zoomFactor,
    height: Math.max(1, rect.bottom - top) * zoomFactor
  }
}

const showDrawio = async (): Promise<void> => {
  await nextTick()
  const bounds = getBounds()
  if (bounds) await window.electron.ipcRenderer.invoke('mt::drawio::show', bounds)
}

const resumeAfterHostOverlay = (): void => {
  if (currentFile.value?.isDrawing) {
    void showDrawio().then(() => {
      if (surfaceRef.value) surfaceRef.value.style.backgroundImage = ''
    })
  }
}

const syncBounds = (): void => {
  const bounds = getBounds()
  if (bounds) window.electron.ipcRenderer.send('mt::drawio::set-bounds', bounds)
}

const syncBoundsDuringZoom = (duration = 220): void => {
  if (boundsSyncAnimationFrame) window.cancelAnimationFrame(boundsSyncAnimationFrame)
  const startedAt = window.performance.now()
  const step = (): void => {
    syncBounds()
    if (window.performance.now() - startedAt < duration) {
      boundsSyncAnimationFrame = window.requestAnimationFrame(step)
    } else {
      boundsSyncAnimationFrame = 0
    }
  }
  boundsSyncAnimationFrame = window.requestAnimationFrame(step)
}

onMounted(() => {
  // The Drawio BrowserView is mounted before the parent finishes loading
  // persisted preferences. Do not cache the default language/theme as the
  // first configuration; the watcher below will send the real values once
  // preferences are ready.
  if (preferenceLoaded.value) syncConfiguration()
  void showDrawio()
  removeOpenedListener = window.electron.ipcRenderer.on('mt::drawio::opened', () => {
    void showDrawio()
  })
  window.addEventListener('resize', syncBounds)
  window.addEventListener('marknotepro:resume-native-editor', resumeAfterHostOverlay)
  window.addEventListener('marktextpro:resume-native-editor', resumeAfterHostOverlay)
  themeObserver = new MutationObserver(() => syncConfiguration())
  themeObserver.observe(document.body, { attributes: true, attributeFilter: ['class'] })
})

watch(preferenceLoaded, (loaded) => {
  if (loaded) nextTick(syncConfiguration)
})

watch(zoom, () => {
  syncBoundsDuringZoom()
})

watch(
  () => preferencesStore.language,
  () => syncConfiguration()
)

watch(
  () => preferencesStore.theme,
  () => nextTick(syncConfiguration)
)

watch(
  [rightColumn, sideBarWidth, noteNavigationMode, noteListWidth],
  () => {
    // Sidebar mode changes update after Vue lays out the split panels.
    nextTick(syncBounds)
  }
)

onBeforeUnmount(() => {
  if (surfaceRef.value) surfaceRef.value.style.backgroundImage = ''
  if (boundsSyncAnimationFrame) window.cancelAnimationFrame(boundsSyncAnimationFrame)
  themeObserver?.disconnect()
  themeObserver = null
  window.removeEventListener('resize', syncBounds)
  window.removeEventListener('marknotepro:resume-native-editor', resumeAfterHostOverlay)
  window.removeEventListener('marktextpro:resume-native-editor', resumeAfterHostOverlay)
  removeOpenedListener?.()
  removeOpenedListener = null
  window.electron.ipcRenderer.send('mt::drawio::hide')
})
</script>

<style scoped>
.drawio-surface {
  position: absolute;
  top: 0;
  left: 0;
  right: 8px;
  bottom: 0;
  min-width: 0;
  min-height: 0;
  overflow: hidden;
  border-radius: 12px;
  border: 1px solid color-mix(in srgb, var(--editorColor) 8%, transparent);
  box-shadow: 0 0 0 40px var(--editor-surround-bg);
  background: transparent;
}
</style>
