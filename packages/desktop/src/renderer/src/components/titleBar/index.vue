<template>
  <header
    class="title-bar tabs-visible"
    :class="[
      { active: active },
      { frameless: titleBarStyle === 'custom' },
      { isOsx: isOsx },
      { fullscreen: isFullScreen },
      { 'sidebar-collapsed': isSidebarCollapsed },
      { 'native-frame': !showTitleBar }
    ]"
    @dblclick.self="toggleMaxmizeOnMacOS"
  >
    <div
      class="title-bar-left"
      :style="leftClusterStyle"
      @dblclick.self="toggleMaxmizeOnMacOS"
    >
      <div
        v-if="showCustomTitleBar"
        class="left-toolbar title-no-drag"
      >
        <div
          class="frameless-titlebar-menu title-no-drag"
          @click.stop="handleMenuClick"
        >
          <span class="text-center-vertical">&#9776;</span>
        </div>
      </div>

      <div class="title-bar-left-actions title-no-drag">
        <el-tooltip
          :content="t('titleBar.toggleSideBar')"
          placement="bottom"
          :open-delay="400"
        >
          <button
            type="button"
            class="titlebar-quick-button titlebar-left-button"
            :aria-label="t('titleBar.toggleSideBar')"
            :aria-pressed="!isSidebarCollapsed"
            @click.stop="toggleSideBar"
          >
            <svg width="17" height="17" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round">
              <rect x="3" y="4" width="18" height="16" rx="2" />
              <line x1="9" y1="4" x2="9" y2="20" />
            </svg>
          </button>
        </el-tooltip>

        <el-tooltip
          :content="t('titleBar.previousTab')"
          placement="bottom"
          :open-delay="400"
        >
          <button
            type="button"
            class="titlebar-quick-button titlebar-left-button"
            :disabled="tabs.length <= 1"
            :aria-label="t('titleBar.previousTab')"
            @click.stop="switchTab(false)"
          >
            <svg width="17" height="17" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round">
              <line x1="19" y1="12" x2="5" y2="12" />
              <polyline points="12 19 5 12 12 5" />
            </svg>
          </button>
        </el-tooltip>

        <el-tooltip
          :content="t('titleBar.nextTab')"
          placement="bottom"
          :open-delay="400"
        >
          <button
            type="button"
            class="titlebar-quick-button titlebar-left-button"
            :disabled="tabs.length <= 1"
            :aria-label="t('titleBar.nextTab')"
            @click.stop="switchTab(true)"
          >
            <svg width="17" height="17" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round">
              <line x1="5" y1="12" x2="19" y2="12" />
              <polyline points="12 5 19 12 12 19" />
            </svg>
          </button>
        </el-tooltip>

        <el-tooltip
          :content="t('titleBar.searchWorkspaceFiles')"
          placement="bottom"
          :open-delay="400"
        >
          <button
            type="button"
            class="titlebar-quick-button titlebar-left-button"
            :aria-label="t('titleBar.searchWorkspaceFiles')"
            @click.stop="openWorkspaceFileSearch"
          >
            <svg width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round">
              <circle cx="11" cy="11" r="7" />
              <line x1="20" y1="20" x2="16.2" y2="16.2" />
            </svg>
          </button>
        </el-tooltip>

        <el-popover
          v-model:visible="sortPopoverVisible"
          placement="bottom-start"
          trigger="click"
          :width="184"
          popper-class="toc-mode-popover sort-mode-popover"
        >
          <template #reference>
            <span class="sort-popover-trigger">
              <el-tooltip
                :content="t('titleBar.sortFiles')"
                placement="bottom"
                :open-delay="400"
              >
                <button
                  type="button"
                  class="titlebar-quick-button titlebar-left-button"
                  :class="{ 'is-active': sortPopoverVisible }"
                  :aria-label="t('titleBar.sortFiles')"
                  :aria-expanded="sortPopoverVisible"
                >
                  <svg width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round">
                    <path d="M7 4v16" />
                    <path d="m3 8 4-4 4 4" />
                    <path d="M17 20V4" />
                    <path d="m13 16 4 4 4-4" />
                  </svg>
                </button>
              </el-tooltip>
            </span>
          </template>
          <div class="sort-menu">
            <div class="sort-order-switch" role="group" :aria-label="t('preferences.general.sidebar.fileSortOrder.title')">
              <button
                type="button"
                class="sort-order-pill"
                :class="{ 'is-selected': fileSortOrder === 'asc' }"
                @click="setFileSortOrder('asc')"
              >
                <span>↑</span>
                <span>{{ t('titleBar.sortAscending') }}</span>
              </button>
              <button
                type="button"
                class="sort-order-pill"
                :class="{ 'is-selected': fileSortOrder === 'desc' }"
                @click="setFileSortOrder('desc')"
              >
                <span>↓</span>
                <span>{{ t('titleBar.sortDescending') }}</span>
              </button>
            </div>
            <div class="sort-menu-divider" />
            <div class="toc-mode-menu">
              <button
                v-for="option of sortByOptions"
                :key="option.value"
                type="button"
                class="toc-mode-option"
                :class="{ 'is-selected': fileSortBy === option.value }"
                @click="setFileSortBy(option.value)"
              >
                <span class="toc-mode-dot" />
                <span>{{ option.label }}</span>
              </button>
            </div>
          </div>
        </el-popover>

        <el-tooltip
          :content="t('titleBar.refreshWorkspace')"
          placement="bottom"
          :open-delay="400"
        >
          <button
            type="button"
            class="titlebar-quick-button titlebar-left-button"
            :class="{ 'is-refreshing': isRefreshingWorkspace }"
            :disabled="!workspaceRootPath"
            :aria-label="t('titleBar.refreshWorkspace')"
            @click.stop="refreshWorkspace"
          >
            <svg width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round">
              <path d="M21 12a9 9 0 0 0-9-9 9.75 9.75 0 0 0-6.74 2.74L3 8" />
              <path d="M3 3v5h5" />
              <path d="M3 12a9 9 0 0 0 9 9 9.75 9.75 0 0 0 6.74-2.74L21 16" />
              <path d="M16 16h5v5" />
            </svg>
          </button>
        </el-tooltip>

        <el-tooltip
          :content="t('titleBar.locateActiveFile')"
          placement="bottom"
          :open-delay="400"
        >
          <button
            type="button"
            class="titlebar-quick-button titlebar-left-button"
            :disabled="!canLocateActiveFile"
            :aria-label="t('titleBar.locateActiveFile')"
            @click.stop="locateActiveFile"
          >
            <svg width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round">
              <circle cx="12" cy="12" r="7" />
              <circle cx="12" cy="12" r="2.2" />
              <line x1="12" y1="2" x2="12" y2="5" />
              <line x1="12" y1="19" x2="12" y2="22" />
              <line x1="2" y1="12" x2="5" y2="12" />
              <line x1="19" y1="12" x2="22" y2="12" />
            </svg>
          </button>
        </el-tooltip>

        <el-tooltip
          v-if="showFrostedGlassControl"
          :content="frostedGlass ? t('titleBar.frostedGlassEnabled') : t('titleBar.frostedGlassDisabled')"
          placement="bottom"
          :open-delay="400"
        >
          <button
            type="button"
            class="titlebar-quick-button titlebar-left-button"
            :class="{ 'is-active': frostedGlass }"
            :aria-label="frostedGlass ? t('titleBar.frostedGlassEnabled') : t('titleBar.frostedGlassDisabled')"
            :aria-pressed="frostedGlass"
            @click.stop="toggleFrostedGlass"
          >
            <svg width="17" height="17" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round">
              <rect x="4" y="4" width="16" height="16" rx="4" />
              <line x1="9" y1="9" x2="14" y2="9" opacity="0.7" />
              <line x1="9" y1="14" x2="15" y2="14" opacity="0.45" />
            </svg>
          </button>
        </el-tooltip>
      </div>
    </div>

    <div class="title-bar-tabs-slot" @dblclick.self="toggleMaxmizeOnMacOS">
      <slot name="tabs" />
    </div>

    <div class="title-bar-actions title-no-drag">
      <heading-numbering-controls v-if="hasMarkdownFile" />
      <el-tooltip
        v-if="hasMarkdownFile"
        :content="t('menu.view.sourceCodeMode')"
        placement="bottom"
        :open-delay="400"
      >
        <button
          type="button"
          class="titlebar-quick-button"
          :class="{ 'is-active': sourceCode }"
          :aria-label="t('menu.view.sourceCodeMode')"
          @click.stop="toggleSourceCodeMode"
        >
          <svg width="17" height="17" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round">
            <polyline points="16 18 22 12 16 6" />
            <polyline points="8 6 2 12 8 18" />
          </svg>
        </button>
      </el-tooltip>
      <el-popover
        v-if="hasMarkdownFile"
        placement="bottom-end"
        trigger="hover"
        :width="172"
        :show-after="150"
        :hide-after="120"
        popper-class="toc-mode-popover"
      >
        <template #reference>
          <button
            type="button"
            class="titlebar-quick-button"
            :class="{ 'is-active': showDocumentToc }"
            :aria-label="showDocumentToc ? t('sideBar.toc.leftFixed') : t('sideBar.toc.rightDynamic')"
            @click.stop="layoutStore.TOGGLE_DOCUMENT_TOC()"
          >
            <svg width="17" height="17" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round">
              <rect x="3" y="4" width="18" height="16" rx="2" />
              <line x1="15" y1="4" x2="15" y2="20" />
            </svg>
          </button>
        </template>
        <div class="toc-mode-menu">
          <button
            type="button"
            class="toc-mode-option"
            :class="{ 'is-selected': !showDocumentToc }"
            @click="setDocumentTocMode(false)"
          >
            <span class="toc-mode-dot" />
            <span>{{ t('sideBar.toc.rightDynamic') }}</span>
          </button>
          <button
            type="button"
            class="toc-mode-option"
            :class="{ 'is-selected': showDocumentToc }"
            @click="setDocumentTocMode(true)"
          >
            <span class="toc-mode-dot" />
            <span>{{ t('sideBar.toc.leftFixed') }}</span>
          </button>
        </div>
      </el-popover>

      <template v-if="titleBarStyle === 'custom' && !isFullScreen && !isOsx">
        <div
          class="frameless-titlebar-button frameless-titlebar-minimize"
          @click.stop="handleMinimizeClick"
        >
          <div>
            <svg width="10" height="10">
              <path :d="windowIconMinimize" />
            </svg>
          </div>
        </div>
        <div
          class="frameless-titlebar-button frameless-titlebar-toggle"
          @click.stop="handleMaximizeClick"
        >
          <div>
            <svg width="10" height="10">
              <path v-show="!isMaximized" :d="windowIconMaximize" />
              <path v-show="isMaximized" :d="windowIconRestore" />
            </svg>
          </div>
        </div>
      </template>
    </div>
  </header>
</template>

<script setup lang="ts">
import { usePreferencesStore } from '@/store/preferences.js'
import { useLayoutStore } from '@/store/layout'
import { useProjectStore } from '@/store/project'
import { ref, computed, watch, onMounted, onBeforeUnmount } from 'vue'
import { storeToRefs } from 'pinia'
import { minimizePath, restorePath, maximizePath } from '../../assets/window-controls.js'
import { isOsx as isOsxPlatform } from '@/util'
import { shouldShowInAppTitleBar } from './visibility'
import { useEditorStore } from '@/store/editor'
import { useI18n } from 'vue-i18n'
import { stripDocumentExtension } from '@/util/noteWorkspace'
import HeadingNumberingControls from '@/components/editorWithTabs/headingNumberingControls.vue'
import bus from '@/bus'
import type { FileWordCount } from '@shared/types/files'

interface ProjectInfo {
  name?: string
  [key: string]: unknown
}

const props = defineProps<{
  project?: ProjectInfo | null
  filename?: string
  pathname?: string
  active?: boolean
  wordCount?: FileWordCount | null
  platform?: string
  isSaved?: boolean
}>()

const preferencesStore = usePreferencesStore()
const editorStore = useEditorStore()
const layoutStore = useLayoutStore()
const projectStore = useProjectStore()
const { t } = useI18n()

const isOsx = isOsxPlatform
const showFrostedGlassControl = false
const windowIconMinimize = minimizePath
const windowIconRestore = restorePath
const windowIconMaximize = maximizePath

const isFullScreen = ref(false)
const isMaximized = ref(false)

onMounted(async () => {
  try {
    const [fs, max] = await Promise.all([
      window.electron.windowControl.isFullScreen(),
      window.electron.windowControl.isMaximized()
    ])
    isFullScreen.value = !!fs
    isMaximized.value = !!max
  } catch {}
})

const { titleBarStyle, sourceCode, frostedGlass, fileSortBy, fileSortOrder } = storeToRefs(preferencesStore)
const { effectiveSideBarWidth, showDocumentToc } = storeToRefs(layoutStore)
const { currentFile, tabs } = storeToRefs(editorStore)
const { projectTree } = storeToRefs(projectStore)
const sortPopoverVisible = ref(false)
const isRefreshingWorkspace = ref(false)
let refreshSpinTimer: ReturnType<typeof setTimeout> | null = null

const workspaceRootPath = computed(() => projectTree.value?.pathname || '')

const canLocateActiveFile = computed(() => {
  const rootPath = workspaceRootPath.value
  const activePath = currentFile.value?.pathname || ''
  if (!rootPath || !activePath) return false
  if (typeof window.fileUtils?.isSamePathSync === 'function' && window.fileUtils.isSamePathSync(rootPath, activePath)) {
    return true
  }
  if (typeof window.fileUtils?.isChildOfDirectory === 'function') {
    return window.fileUtils.isChildOfDirectory(rootPath, activePath)
  }
  return false
})

watch(sortPopoverVisible, (visible) => {
  if (visible) {
    bus.emit('host-overlay:show', 'titlebar-sort')
  } else {
    bus.emit('host-overlay:hide', 'titlebar-sort')
  }
})

const sortByOptions = computed(() => [
  { value: 'title', label: t('preferences.general.sidebar.fileSortBy.filename') },
  { value: 'created', label: t('preferences.general.sidebar.fileSortBy.creationTime') },
  { value: 'modified', label: t('preferences.general.sidebar.fileSortBy.modificationTime') },
  { value: 'type', label: t('preferences.general.sidebar.fileSortBy.fileType') },
  { value: 'size', label: t('preferences.general.sidebar.fileSortBy.fileSize') }
])

const isSidebarCollapsed = computed(() => effectiveSideBarWidth.value < 120)

const leftClusterStyle = computed(() => {
  if (!isSidebarCollapsed.value) {
    return { width: `${effectiveSideBarWidth.value}px` }
  }
  return undefined
})

const hasMarkdownFile = computed(
  () =>
    !!currentFile.value &&
    !currentFile.value.isDrawing &&
    !currentFile.value.isMindMap &&
    !currentFile.value.isKdbx &&
    !currentFile.value.isTerminal &&
    !currentFile.value.isCodeFile &&
    !currentFile.value.isPdf
)

const showCustomTitleBar = computed(() => {
  return titleBarStyle.value === 'custom' && !isOsx
})

const showTitleBar = computed(() => {
  return shouldShowInAppTitleBar(titleBarStyle.value, isOsx)
})

const toggleSourceCodeMode = () => {
  bus.emit('view:toggle-view-entry', 'sourceCode')
}

const setDocumentTocMode = (leftFixed: boolean) => {
  if (showDocumentToc.value !== leftFixed) {
    layoutStore.TOGGLE_DOCUMENT_TOC()
  }
}

const toggleSideBar = () => {
  layoutStore.TOGGLE_SIDE_BAR()
}

const switchTab = (next: boolean) => {
  if (tabs.value.length <= 1) return
  editorStore.CYCLE_TABS(next)
}

const openWorkspaceFileSearch = () => {
  bus.emit('cmd::execute', 'file.quick-open')
}

const refreshWorkspace = () => {
  const rootPath = workspaceRootPath.value
  if (!rootPath) return
  if (refreshSpinTimer) {
    clearTimeout(refreshSpinTimer)
  }
  isRefreshingWorkspace.value = true
  window.electron.ipcRenderer.send('mt::reload-workspace', rootPath)
  refreshSpinTimer = setTimeout(() => {
    isRefreshingWorkspace.value = false
    refreshSpinTimer = null
  }, 550)
}

const locateActiveFile = () => {
  const activePath = currentFile.value?.pathname
  if (!canLocateActiveFile.value || !activePath) return
  layoutStore.showSideBar = true
  layoutStore.SET_LAYOUT({ rightColumn: 'files' })
  projectStore.REVEAL_FILE_IN_TREE(activePath)
}

const setFileSortBy = (value: string) => {
  preferencesStore.SET_SINGLE_PREFERENCE({
    type: 'fileSortBy',
    value
  })
}

const setFileSortOrder = (value: 'asc' | 'desc') => {
  preferencesStore.SET_SINGLE_PREFERENCE({
    type: 'fileSortOrder',
    value
  })
}

const toggleFrostedGlass = () => {
  if (!showFrostedGlassControl) return
  preferencesStore.SET_SINGLE_PREFERENCE({
    type: 'frostedGlass',
    value: !frostedGlass.value
  })
}

watch(
  () => props.filename,
  (value) => {
    // Set filename when hover on dock
    const hasOpenFolder = !!(props.project && props.project.name)
    const projectName = props.project?.name ?? ''
    const displayName = value ? stripDocumentExtension(value) : ''
    let title = ''
    if (displayName) {
      title = hasOpenFolder ? `${displayName} - ${projectName}` : `${displayName}`
    } else {
      title = hasOpenFolder ? projectName : ''
    }

    document.title = title
  }
)

const handleMaximizeClick = async () => {
  if (isFullScreen.value) {
    window.electron.windowControl.setFullScreen(false)
    return
  }
  if (isMaximized.value) window.electron.windowControl.unmaximize()
  else window.electron.windowControl.maximize()
}

const toggleMaxmizeOnMacOS = () => {
  if (isOsx) {
    handleMaximizeClick()
  }
}

const handleMinimizeClick = () => {
  window.electron.windowControl.minimize()
}

const handleMenuClick = () => {
  window.electron.windowControl.popupApplicationMenu({ x: 23, y: 20 })
}

const rename = () => {
  if (props.platform === 'darwin') {
    editorStore.RESPONSE_FOR_RENAME()
  }
}

const onMaximize = () => {
  isMaximized.value = true
}
const onUnmaximize = () => {
  isMaximized.value = false
}
const onEnterFullScreen = () => {
  isFullScreen.value = true
}
const onLeaveFullScreen = () => {
  isFullScreen.value = false
}

const offMaximize = window.electron.ipcRenderer.on('mt::window-maximize', onMaximize)
const offUnmaximize = window.electron.ipcRenderer.on('mt::window-unmaximize', onUnmaximize)
const offEnterFullScreen = window.electron.ipcRenderer.on(
  'mt::window-enter-full-screen',
  onEnterFullScreen
)
const offLeaveFullScreen = window.electron.ipcRenderer.on(
  'mt::window-leave-full-screen',
  onLeaveFullScreen
)

onBeforeUnmount(() => {
  bus.emit('host-overlay:hide', 'titlebar-sort')
  offMaximize()
  offUnmaximize()
  offEnterFullScreen()
  offLeaveFullScreen()
})
</script>

<style scoped>
.title-bar {
  -webkit-app-region: drag;
  user-select: none;
  background: var(--editor-surround-bg, color-mix(in srgb, var(--sideBarBgColor) 74%, transparent));
  border-bottom: none;
  height: var(--titleBarHeight, 44px);
  flex: 0 0 var(--titleBarHeight, 44px);
  width: 100%;
  box-sizing: border-box;
  padding: 0 10px 0 0;
  color: var(--editorColor50);
  position: relative;
  display: flex;
  align-items: center;
  gap: 0;
  z-index: 20;
  transition: color 0.25s ease;
  cursor: default;
}

.title-bar-left {
  height: 100%;
  display: flex;
  align-items: center;
  gap: 6px;
  flex-shrink: 0;
  min-width: max-content;
  box-sizing: border-box;
  padding: 0 8px 0 10px;
  transition: padding-left 0.16s ease;
}

.title-bar.isOsx:not(.fullscreen) .title-bar-left {
  padding-left: 90px;
}

.title-bar.isOsx.fullscreen .title-bar-left {
  padding-left: 12px;
}

.title-bar-left-actions {
  display: inline-flex;
  align-items: center;
  gap: 4px;
  flex-shrink: 0;
}

.sort-popover-trigger {
  display: inline-flex;
  align-items: center;
}

.title-bar.sidebar-collapsed .title-bar-tabs-slot {
  padding-left: 6px;
}

.title-bar.native-frame {
  -webkit-app-region: no-drag;
}

.active {
  color: var(--editorColor);
}

.left-toolbar {
  height: 100%;
  display: flex;
  flex-direction: row;
  align-items: center;
  flex-shrink: 0;
}

.title-bar-tabs-slot {
  flex: 1;
  min-width: 0;
  height: 100%;
  display: flex;
  align-items: center;
}

.title-bar-actions {
  height: 100%;
  display: flex;
  align-items: center;
  gap: 5px;
  flex-shrink: 0;
}

:deep(.titlebar-quick-button) {
  display: inline-flex;
  align-items: center;
  justify-content: center;
  width: 32px;
  height: 32px;
  padding: 0;
  border: none;
  border-radius: 8px;
  background: transparent;
  color: color-mix(in srgb, var(--editorColor) 55%, transparent);
  cursor: pointer;
  transition: background-color 0.14s ease, color 0.14s ease;
}

:deep(.titlebar-quick-button.titlebar-left-button) {
  width: 31px;
  height: 31px;
}

:deep(.titlebar-quick-button:hover:not(:disabled)) {
  background: color-mix(in srgb, var(--editorColor) 7%, transparent);
  color: var(--editorColor80);
}

:deep(.titlebar-quick-button:disabled) {
  opacity: 0.35;
  cursor: default;
}

:deep(.titlebar-quick-button.is-active) {
  background: color-mix(in srgb, var(--themeColor) 14%, transparent);
  color: var(--themeColor);
}

:deep(.titlebar-quick-button.is-refreshing svg) {
  animation: titlebar-spin 0.55s linear;
}

@keyframes titlebar-spin {
  from {
    transform: rotate(0deg);
  }
  to {
    transform: rotate(360deg);
  }
}

.title-no-drag {
  -webkit-app-region: no-drag;
}
/* frameless window controls */
.frameless-titlebar-button {
  position: relative;
  display: block;
  width: 32px;
  height: 28px;
  border-radius: 7px;
  cursor: pointer;
  transition: background-color 0.15s ease;
}
.frameless-titlebar-button > div {
  position: absolute;
  display: inline-flex;
  top: 50%;
  left: 50%;
  transform: translateX(-50%) translateY(-50%);
}
.frameless-titlebar-menu {
  color: var(--sideBarColor);
  width: 28px;
  height: 28px;
  display: inline-flex;
  align-items: center;
  justify-content: center;
  border-radius: 7px;
  cursor: pointer;
  transition: background-color 0.15s ease, color 0.15s ease;
}
.frameless-titlebar-menu:hover {
  background: color-mix(in srgb, var(--editorColor) 7%, transparent);
  color: var(--editorColor80);
}
.frameless-titlebar-close:hover {
  background-color: rgb(228, 79, 79);
}
.frameless-titlebar-minimize:hover,
.frameless-titlebar-toggle:hover {
  background-color: color-mix(in srgb, var(--editorColor) 8%, transparent);
}
.frameless-titlebar-button svg {
  fill: var(--editorColor60);
}
.frameless-titlebar-close:hover svg {
  fill: #ffffff;
}

.text-center-vertical {
  display: inline-block;
  vertical-align: middle;
  line-height: normal;
}
</style>

<style>
.title-item {
  height: 28px;
  line-height: 28px;
  & .front {
    opacity: 0.7;
  }
  & .text {
    margin-left: 10px;
  }
}

.toc-mode-popover.el-popover {
  padding: 5px !important;
  border-radius: 10px !important;
  background: color-mix(in srgb, var(--floatBgColor) 80%, transparent) !important;
  backdrop-filter: blur(22px) saturate(1.5) !important;
  -webkit-backdrop-filter: blur(22px) saturate(1.5) !important;
  border: 1px solid var(--floatBorderColor) !important;
  box-shadow: 0 14px 36px rgba(0, 0, 0, 0.26) !important;
}

.toc-mode-menu {
  display: flex;
  flex-direction: column;
  gap: 2px;
}

.toc-mode-option {
  display: flex;
  align-items: center;
  gap: 8px;
  width: 100%;
  padding: 6px 10px;
  border: none;
  border-radius: 7px;
  background: transparent;
  color: color-mix(in srgb, var(--editorColor) 72%, transparent);
  font-size: 12px;
  line-height: 1.3;
  text-align: left;
  cursor: pointer;
  transition: background-color 0.13s ease, color 0.13s ease;
}

.toc-mode-option:hover {
  background: color-mix(in srgb, var(--editorColor) 6%, transparent);
  color: var(--editorColor80);
}

.toc-mode-option.is-selected {
  background: color-mix(in srgb, var(--themeColor) 13%, transparent);
  color: var(--themeColor);
  font-weight: 500;
}

.toc-mode-dot {
  width: 6px;
  height: 6px;
  border-radius: 50%;
  background: currentColor;
  opacity: 0.25;
  flex-shrink: 0;
}

.toc-mode-option.is-selected .toc-mode-dot {
  opacity: 1;
}

.sort-menu {
  display: flex;
  flex-direction: column;
  gap: 6px;
}

.sort-order-switch {
  display: grid;
  grid-template-columns: 1fr 1fr;
  gap: 4px;
}

.sort-order-pill {
  display: inline-flex;
  align-items: center;
  justify-content: center;
  gap: 4px;
  padding: 5px 8px;
  border: none;
  border-radius: 7px;
  background: color-mix(in srgb, var(--editorColor) 5%, transparent);
  color: color-mix(in srgb, var(--editorColor) 72%, transparent);
  font-size: 12px;
  line-height: 1.25;
  cursor: pointer;
  transition: background-color 0.13s ease, color 0.13s ease;
}

.sort-order-pill:hover {
  background: color-mix(in srgb, var(--editorColor) 9%, transparent);
  color: var(--editorColor80);
}

.sort-order-pill.is-selected {
  background: color-mix(in srgb, var(--themeColor) 14%, transparent);
  color: var(--themeColor);
  font-weight: 500;
}

.sort-menu-divider {
  height: 1px;
  margin: 0 4px;
  background: var(--floatBorderColor);
  opacity: 0.7;
}
</style>
