<template>
  <div class="editor-tabs">
    <div ref="tabContainer" class="scrollable-tabs">
      <ul ref="tabDropContainer" class="tabs-container">
        <li
          v-for="file of tabs"
          :key="file.id"
          :title="file.pathname"
          :class="{ active: currentFile?.id === file.id, unsaved: !file.isSaved }"
          :data-id="file.id"
          @click.stop="selectFile(file)"
          @click.middle="closeTab(file.id)"
          @contextmenu.prevent="handleContextMenu($event, file)"
        >
          <el-icon v-if="file.isTerminal" class="tab-save-status tab-terminal-icon" :size="13">
            <Monitor />
          </el-icon>
          <el-tooltip
            v-else
            :content="file.isSaved ? t('contextMenu.tabs.saved') : t('contextMenu.tabs.unsaved')"
            placement="right"
            :fallback-placements="['left']"
            :offset="6"
            popper-class="tab-save-status-tooltip"
            :teleported="true"
            :z-index="2147483647"
            :show-after="400"
          >
            <el-icon
              class="tab-save-status"
              :class="file.isSaved ? 'saved' : 'unsaved'"
              :size="12"
              :aria-label="file.isSaved ? t('contextMenu.tabs.saved') : t('contextMenu.tabs.unsaved')"
            >
              <CircleCheckFilled v-if="file.isSaved" />
              <WarningFilled v-else />
            </el-icon>
          </el-tooltip>
          <span class="tab-title">{{ getDisplayFilename(file.filename) }}</span>
          <span v-if="kdbxCountdowns[file.id]" class="tab-kdbx-countdown">{{ kdbxCountdowns[file.id] }}</span>
          <button
            type="button"
            class="tab-close-button"
            :aria-label="t('contextMenu.tabs.close')"
            @click.stop="removeFileInTab(file)"
          >
            <el-icon class="close-icon" :size="11">
              <Close />
            </el-icon>
          </button>
        </li>
      </ul>
    </div>
  </div>
</template>

<script setup lang="ts">
import { ref, watch, nextTick, onMounted, onBeforeUnmount } from 'vue'
import { useEditorStore } from '@/store/editor'
import { useLayoutStore } from '@/store/layout'
import { storeToRefs } from 'pinia'
import autoScroll from 'dom-autoscroller'
import dragula from 'dragula'
import { CircleCheckFilled, Close, WarningFilled, Monitor } from '@element-plus/icons-vue'
import { showContextMenu } from '../../contextMenu/tabs'
import bus from '../../bus'
import type { IFileState } from '@shared/types/files'
import { useI18n } from 'vue-i18n'
import { stripDocumentExtension } from '@/util/noteWorkspace'

const editorStore = useEditorStore()
const layoutStore = useLayoutStore()

const { currentFile, tabs, kdbxCountdowns } = storeToRefs(editorStore)
const { t } = useI18n()

interface TabScrollState {
  show: boolean
  canLeft: boolean
  canRight: boolean
}

const emit = defineEmits<{
  (event: 'scroll-state-change', state: TabScrollState): void
}>()

interface AutoScroller {
  readonly down: boolean
  destroy: (forceCleanAnimation?: boolean) => void
}

const tabContainer = ref<HTMLElement | null>(null)
const tabDropContainer = ref<HTMLElement | null>(null)
const showTabScrollControls = ref(false)
const canScrollTabsLeft = ref(false)
const canScrollTabsRight = ref(false)
let autoScroller: AutoScroller | null = null
let drake: dragula.Drake | null = null
let tabResizeObserver: ResizeObserver | null = null

const getDisplayFilename = (filename: string) => stripDocumentExtension(filename)

const selectFile = (file: IFileState) => {
  if (file.id !== currentFile.value?.id) {
    editorStore.UPDATE_CURRENT_FILE(file)
  }
}

const removeFileInTab = (file: IFileState) => {
  const { isSaved } = file
  if (isSaved) {
    editorStore.FORCE_CLOSE_TAB(file)
  } else {
    editorStore.CLOSE_UNSAVED_TAB(file)
  }
}

const updateTabScrollState = () => {
  const tabsEl = tabContainer.value
  if (!tabsEl) return

  const maxLeft = Math.max(0, tabsEl.scrollWidth - tabsEl.clientWidth)
  showTabScrollControls.value = maxLeft > 1
  canScrollTabsLeft.value = tabsEl.scrollLeft > 1
  canScrollTabsRight.value = tabsEl.scrollLeft < maxLeft - 1
  emit('scroll-state-change', {
    show: showTabScrollControls.value,
    canLeft: canScrollTabsLeft.value,
    canRight: canScrollTabsRight.value
  })
}

const scrollActiveTabIntoView = () => {
  const container = tabContainer.value
  if (!container) return
  const activeTab = container.querySelector<HTMLElement>('li.active')
  if (!activeTab) return

  const containerRect = container.getBoundingClientRect()
  const tabRect = activeTab.getBoundingClientRect()
  if (tabRect.left < containerRect.left) {
    container.scrollLeft -= containerRect.left - tabRect.left
  } else if (tabRect.right > containerRect.right) {
    container.scrollLeft += tabRect.right - containerRect.right
  }
  updateTabScrollState()
}

const scrollTabs = (direction: 'left' | 'right') => {
  const tabsEl = tabContainer.value
  if (!tabsEl) return

  const distance = Math.max(160, Math.floor(tabsEl.clientWidth * 0.6))
  const maxLeft = Math.max(0, tabsEl.scrollWidth - tabsEl.clientWidth)
  const nextLeft =
    direction === 'left'
      ? Math.max(0, tabsEl.scrollLeft - distance)
      : Math.min(maxLeft, tabsEl.scrollLeft + distance)
  tabsEl.scrollTo({ left: nextLeft, behavior: 'smooth' })
}

const handleTabScroll = (event: WheelEvent) => {
  const tabsEl = tabContainer.value
  if (!tabsEl || tabsEl.scrollWidth <= tabsEl.clientWidth) return

  event.preventDefault()

  let delta = event.deltaY
  if (event.deltaX !== 0) {
    delta = event.deltaX
  }

  const maxLeft = tabsEl.scrollWidth - tabsEl.clientWidth
  const newLeft = Math.max(0, Math.min(tabsEl.scrollLeft + delta, maxLeft))
  tabsEl.scrollLeft = newLeft
  updateTabScrollState()
}

const closeTab = (tabId: unknown) => {
  const tab = tabs.value.find((f) => f.id === tabId)
  if (tab) {
    editorStore.CLOSE_TAB(tab)
  }
}

const closeOthers = (tabId: unknown) => {
  const tab = tabs.value.find((f) => f.id === tabId)
  if (tab) {
    editorStore.CLOSE_OTHER_TABS(tab)
  }
}

const closeSaved = () => {
  editorStore.CLOSE_SAVED_TABS()
}

const closeAll = () => {
  editorStore.CLOSE_ALL_TABS()
}

const changeMaxWidth = (width: unknown) => {
  layoutStore.CHANGE_SIDE_BAR_WIDTH(width as number)
}

const rename = (tabId: unknown) => {
  const tab = tabs.value.find((f) => f.id === tabId)
  if (tab && tab.pathname) {
    editorStore.RENAME_FILE(tab)
  }
}

const copyPath = (tabId: unknown) => {
  const tab = tabs.value.find((f) => f.id === tabId)
  if (tab && tab.pathname) {
    window.electron.clipboard.writeText(tab.pathname)
  }
}

const showInFolder = (tabId: unknown) => {
  const tab = tabs.value.find((f) => f.id === tabId)
  if (tab && tab.pathname) {
    window.electron.shell.showItemInFolder(tab.pathname)
  }
}

const shareLan = (tabId: unknown) => {
  const tab = tabs.value.find((f) => f.id === tabId)
  if (tab && tab.pathname) {
    bus.emit('LAN_SHARE::open-create-modal', {
      pathname: tab.pathname,
      isDirectory: false,
      title: tab.filename || tab.title
    })
  }
}

const handleContextMenu = (event: MouseEvent, tab: IFileState) => {
  if (tab.id) {
    showContextMenu(event, tab)
  }
}

watch(
  () => currentFile.value?.id,
  () => {
    nextTick(scrollActiveTabIntoView)
  }
)

watch(
  () => tabs.value.map((file) => file.id).join('|'),
  () => {
    nextTick(updateTabScrollState)
  }
)

onMounted(() => {
  bus.on('TABS::close-this', closeTab)
  bus.on('TABS::close-others', closeOthers)
  bus.on('TABS::close-saved', closeSaved)
  bus.on('TABS::close-all', closeAll)
  bus.on('TABS::rename', rename)
  bus.on('TABS::copy-path', copyPath)
  bus.on('TABS::show-in-folder', showInFolder)
  bus.on('TABS::share-lan', shareLan)
  bus.on('EDITOR_TABS::change-max-width', changeMaxWidth)

  const tabsEl = tabContainer.value
  if (!tabsEl || !tabDropContainer.value) return

  tabsEl.addEventListener('wheel', handleTabScroll, { passive: false })
  tabsEl.addEventListener('scroll', updateTabScrollState)
  tabResizeObserver = new ResizeObserver(updateTabScrollState)
  tabResizeObserver.observe(tabsEl)
  nextTick(updateTabScrollState)

  drake = dragula([tabDropContainer.value], {
    direction: 'horizontal',
    revertOnSpill: true,
    mirrorContainer: tabDropContainer.value,
    ignoreInputTextSelection: false
  }).on('drop', (el, _target, _source, sibling) => {
    const droppedId = el?.getAttribute('data-id')
    const nextTabId = sibling ? sibling.getAttribute('data-id') : null
    const isLastTab = !sibling || sibling.classList.contains('gu-mirror')
    if (!droppedId || (sibling && !nextTabId)) {
      console.error('Tab reorder error: invalid tab IDs')
      return
    }

    editorStore.EXCHANGE_TABS_BY_ID({
      fromId: droppedId,
      toId: isLastTab ? null : nextTabId
    })
  })

  autoScroller = autoScroll([tabsEl], {
    margin: 20,
    maxSpeed: 6,
    scrollWhenOutside: false,
    autoScroll: () => {
      return autoScroller!.down && drake?.dragging
    }
  })
})

onBeforeUnmount(() => {
  const tabsEl = tabContainer.value
  if (tabsEl) {
    tabsEl.removeEventListener('wheel', handleTabScroll)
    tabsEl.removeEventListener('scroll', updateTabScrollState)
  }
  tabResizeObserver?.disconnect()

  if (autoScroller) {
    autoScroller.destroy(true)
  }
  if (drake) {
    drake.destroy()
  }

  bus.off('TABS::close-this', closeTab)
  bus.off('TABS::close-others', closeOthers)
  bus.off('TABS::close-saved', closeSaved)
  bus.off('TABS::close-all', closeAll)
  bus.off('TABS::rename', rename)
  bus.off('TABS::copy-path', copyPath)
  bus.off('TABS::show-in-folder', showInFolder)
  bus.off('TABS::share-lan', shareLan)
  bus.off('EDITOR_TABS::change-max-width', changeMaxWidth)
})

defineExpose({
  scrollTabs
})
</script>

<style scoped>
.tab-save-status {
  flex: 0 0 auto;
  color: var(--editorColor50);
}

.tab-save-status.saved {
  color: rgba(64, 158, 255, 0.85);
}

.tab-save-status.unsaved {
  color: #e6a23c;
}

:global(.tab-save-status-tooltip.el-popper) {
  z-index: 10000 !important;
  border-radius: 8px !important;
  background: color-mix(in srgb, var(--floatBgColor) 82%, transparent) !important;
  backdrop-filter: blur(18px) saturate(1.4) !important;
  -webkit-backdrop-filter: blur(18px) saturate(1.4) !important;
  color: var(--floatFontColor) !important;
  border: 1px solid var(--floatBorderColor) !important;
  box-shadow: var(--floatShadow) !important;
}

:global(.tab-save-status-tooltip.el-popper .el-popper__arrow::before) {
  background: var(--floatBgColor) !important;
  border-color: var(--floatBorderColor) !important;
}

.tab-close-button {
  position: relative;
  display: inline-flex;
  align-items: center;
  justify-content: center;
  flex: 0 0 auto;
  width: 18px;
  height: 18px;
  margin-left: 2px;
  margin-right: -2px;
  padding: 0;
  border: none;
  border-radius: 50%;
  background: transparent;
  color: color-mix(in srgb, var(--editorColor) 55%, transparent);
  cursor: pointer;
  transition: background-color 0.14s ease, color 0.14s ease, opacity 0.14s ease;
}

.tab-close-button:hover {
  background: color-mix(in srgb, var(--editorColor) 11%, transparent);
  color: var(--tab-active-text-color);
}

.tab-close-button .close-icon {
  opacity: 0;
  transition: opacity 0.14s ease;
}

.editor-tabs {
  position: relative;
  display: flex;
  flex-direction: row;
  align-items: center;
  flex: 1 1 auto;
  width: 100%;
  max-width: 100%;
  min-width: 0;
  height: var(--tabBarHeight, 40px);
  user-select: none;
  background: transparent !important;
  box-shadow: none !important;
  overflow: hidden;
}

.editor-tabs::after,
.editor-tabs ul.tabs-container::after {
  display: none !important;
  content: none !important;
}

.scrollable-tabs {
  -webkit-app-region: drag;
  flex: 1 1 auto;
  min-width: 0;
  height: var(--tabBarHeight, 40px);
  box-sizing: border-box;
  background: transparent !important;
  overflow-x: auto;
  overflow-y: hidden;
  scrollbar-width: none;
  display: flex;
  align-items: center;
}

.scrollable-tabs::-webkit-scrollbar {
  display: none;
}

:global(body) {
  --tab-text-color: color-mix(in srgb, var(--editorColor) 62%, transparent);
  --tab-active-text-color: color-mix(in srgb, var(--editorColor80) 92%, #000000 8%);
}

:global(body.dark) {
  --tab-text-color: color-mix(in srgb, var(--editorColor) 65%, transparent);
  --tab-active-text-color: #f3f4f6;
}

.tabs-container {
  min-width: min-content;
  list-style: none;
  margin: 0;
  padding: 0 4px;
  height: var(--tabBarHeight, 40px);
  position: relative;
  display: flex;
  flex-direction: row;
  align-items: center;
  gap: 4px;
  z-index: 2;
  & > li {
    -webkit-app-region: no-drag;
    flex: 0 0 auto;
    transition: background-color 0.15s ease, color 0.15s ease, box-shadow 0.15s ease;
    position: relative;
    padding: 0 9px 0 11px;
    gap: 5px;
    border-radius: 8px;
    border: none !important;
    background: transparent !important;
    color: var(--tab-text-color);
    font-size: 12.5px;
    line-height: 30px;
    height: 30px;
    max-width: 240px;
    display: flex;
    align-items: center;
    cursor: pointer;
    &[aria-grabbed='true'] {
      color: var(--editorColor30) !important;
    }
    &:focus {
      outline: none;
    }
    &:hover {
      background: color-mix(in srgb, var(--editorColor) 6%, transparent) !important;
      color: var(--tab-active-text-color);
    }
    &:hover .tab-close-button .close-icon {
      opacity: 1;
    }
    & > span.tab-title {
      overflow: hidden;
      text-overflow: ellipsis;
      white-space: nowrap;
      color: inherit;
    }
    & > span.tab-kdbx-countdown {
      flex: 0 0 auto;
      overflow: visible;
      white-space: nowrap;
      padding: 1px 6px;
      border-radius: 999px;
      background: color-mix(in srgb, var(--deleteColor, #ff6969) 14%, transparent);
      color: var(--deleteColor, #ff6969);
      font-size: 11px;
      line-height: 1.3;
      font-weight: 600;
      font-variant-numeric: tabular-nums;
    }
  }
  & > li.active {
    background: color-mix(in srgb, var(--editorColor) 9%, var(--editorBgColor) 91%) !important;
    border: none !important;
    box-shadow:
      0 1px 3px rgba(0, 0, 0, 0.14),
      inset 0 0 0 1px color-mix(in srgb, var(--editorColor) 11%, transparent);
    color: var(--tab-active-text-color);
    font-weight: 500;
    z-index: 3;
    &::after {
      display: none !important;
      content: none !important;
    }
    & .tab-close-button .close-icon {
      opacity: 1;
    }
  }
}

/* dragula effects */
.gu-mirror {
  position: fixed !important;
  margin: 0 !important;
  z-index: 9999 !important;
  opacity: 0.8;
  cursor: var(--mu-grabbing-cursor, grabbing);
}
.gu-hide {
  display: none !important;
}
.gu-unselectable {
  user-select: none !important;
}
.gu-transit {
  opacity: 0.2;
}
</style>
