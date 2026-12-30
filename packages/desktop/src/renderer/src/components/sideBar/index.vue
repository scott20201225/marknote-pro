<template>
  <div
    v-if="mode === 'rail'"
    v-show="showSideBar"
    ref="sideBar"
    class="side-bar side-bar-rail-only"
    :class="{ 'is-osx': isOsx }"
  >
    <div class="left-column">
      <ul>
        <li
          v-for="(c, index) of sideBarIcons"
          :key="index"
          :data-sidebar-id="c.id"
          :class="{ active: c.id === rightColumn }"
          :aria-label="getIconTooltip(c)"
          @mouseenter="showSidebarTooltip($event, getIconTooltip(c), c.id)"
          @mouseleave="hideSidebarTooltip"
          @click="handleLeftIconClick(c.id)"
        >
          <component :is="c.icon" />
        </li>
      </ul>
      <ul class="bottom">
        <li
          v-for="(c, index) of sideBarBottomIcons"
          :key="index"
          :data-sidebar-id="c.id"
          :class="{ active: c.id === 'git' && showGitDrawer }"
          :aria-label="c.name()"
          @mouseenter="showSidebarTooltip($event, c.name(), c.id)"
          @mouseleave="hideSidebarTooltip"
          @click="handleLeftBottomClick(c.id)"
        >
          <component :is="c.icon" />
        </li>
      </ul>
    </div>
    <teleport to="body">
      <div
        v-show="tooltipVisible && !useNativeTooltip"
        class="sidebar-instant-tooltip"
        :style="{ top: `${tooltipTop}px`, left: `${tooltipLeft}px` }"
      >
        <span class="sidebar-instant-tooltip-arrow" />
        <span class="sidebar-instant-tooltip-text">{{ tooltipText }}</span>
      </div>
    </teleport>
  </div>

  <div
    v-else-if="mode === 'panel'"
    v-show="showSideBar && rightColumn"
    ref="sideBar"
    class="side-bar side-bar-panel-only"
    :class="{ 'is-osx': isOsx }"
    :style="{ width: `${panelWidth}px`, 'min-width': '265px' }"
  >
    <div class="right-column">
      <tree
        v-if="rightColumn === 'files'"
        :project-tree="projectTree"
        :opened-files="openedFiles"
        :tabs="tabs"
      />
      <side-bar-search v-else-if="rightColumn === 'search'" />
      <side-bar-lan-share v-else-if="rightColumn === 'lanShare'" />
      <side-bar-mark-share v-else-if="rightColumn === 'markShare'" />
    </div>
    <div
      ref="dragBar"
      class="drag-bar"
    />
  </div>

  <div
    v-else
    v-show="showSideBar"
    ref="sideBar"
    class="side-bar"
    :class="{ 'is-osx': isOsx }"
    :style="[!rightColumn ? { 'min-width': '45px' } : {}, { width: `${finalSideBarWidth}px` }]"
  >
    <div class="left-column">
      <ul>
        <li
          v-for="(c, index) of sideBarIcons"
          :key="index"
          :data-sidebar-id="c.id"
          :class="{ active: c.id === rightColumn }"
          :aria-label="getIconTooltip(c)"
          @mouseenter="showSidebarTooltip($event, getIconTooltip(c), c.id)"
          @mouseleave="hideSidebarTooltip"
          @click="handleLeftIconClick(c.id)"
        >
          <component :is="c.icon" />
        </li>
      </ul>
      <ul class="bottom">
        <li
          v-for="(c, index) of sideBarBottomIcons"
          :key="index"
          :data-sidebar-id="c.id"
          :class="{ active: c.id === 'git' && showGitDrawer }"
          :aria-label="c.name()"
          @mouseenter="showSidebarTooltip($event, c.name(), c.id)"
          @mouseleave="hideSidebarTooltip"
          @click="handleLeftBottomClick(c.id)"
        >
          <component :is="c.icon" />
        </li>
      </ul>
    </div>
    <teleport to="body">
      <div
        v-show="tooltipVisible && !useNativeTooltip"
        class="sidebar-instant-tooltip"
        :style="{ top: `${tooltipTop}px`, left: `${tooltipLeft}px` }"
      >
        <span class="sidebar-instant-tooltip-arrow" />
        <span class="sidebar-instant-tooltip-text">{{ tooltipText }}</span>
      </div>
    </teleport>
    <div
      v-show="rightColumn"
      class="right-column"
    >
      <tree
        v-show="rightColumn === 'files'"
        :project-tree="projectTree"
        :opened-files="openedFiles"
        :tabs="tabs"
      />
      <side-bar-search v-show="rightColumn === 'search'" />
      <side-bar-lan-share v-show="rightColumn === 'lanShare'" />
      <side-bar-mark-share v-show="rightColumn === 'markShare'" />
    </div>
    <div
      v-show="rightColumn"
      ref="dragBar"
      class="drag-bar"
    />
  </div>
</template>

<script setup lang="ts">
import { ref, computed, onMounted, onBeforeUnmount, nextTick, watch } from 'vue'
import { t } from '@/i18n'
import { useLayoutStore } from '@/store/layout'
import { useProjectStore } from '@/store/project'
import { useEditorStore } from '@/store/editor'
import { usePreferencesStore } from '@/store/preferences'

import { sideBarIcons, sideBarBottomIcons, type SideBarIconEntry } from './help'
import Tree from './tree.vue'
import { createDeadlineTimer } from '@/util/deadlineTimer'
import SideBarSearch from './search.vue'
import SideBarLanShare from './lanShare.vue'
import SideBarMarkShare from './markShare.vue'
import { storeToRefs } from 'pinia'
import bus from '@/bus'
import { isOsx } from '@/util'
import type { TabDescriptor } from './types'

const TREE_MODE_MIN_WIDTH = 310

const props = withDefaults(defineProps<{
  mode?: 'all' | 'rail' | 'panel'
}>(), {
  mode: 'all'
})

const layoutStore = useLayoutStore()
const projectStore = useProjectStore()
const editorStore = useEditorStore()
const preferencesStore = usePreferencesStore()

const sideBar = ref<HTMLDivElement | null>(null)
const dragBar = ref<HTMLDivElement | null>(null)

const openedFiles = ref<TabDescriptor[]>([])
const sideBarViewWidth = ref(310)
const noteListViewWidth = ref(300)

const { rightColumn, showSideBar, sideBarWidth, noteNavigationMode, noteListWidth, showGitDrawer } = storeToRefs(layoutStore)

const { projectTree } = storeToRefs(projectStore)
const { tabs } = storeToRefs(editorStore)

const minimumVisibleWidth = computed<number>(() => {
  return TREE_MODE_MIN_WIDTH
})

const finalSideBarWidth = computed<number>(() => {
  if (rightColumn.value === '') return 45
  const baseWidth = sideBarViewWidth.value < minimumVisibleWidth.value
    ? minimumVisibleWidth.value
    : sideBarViewWidth.value
  if (rightColumn.value === 'files' && noteNavigationMode.value === 'tree-list') {
    return baseWidth + noteListViewWidth.value + 8
  }
  return baseWidth
})

watch(
  () => sideBarWidth.value,
  width => {
    sideBarViewWidth.value = +width
  },
  { immediate: true }
)

watch(
  () => noteListWidth.value,
  width => {
    noteListViewWidth.value = +width
  },
  { immediate: true }
)

const panelWidth = computed<number>(() => {
  if (!showSideBar.value || !rightColumn.value) return 0
  return Math.max(265, finalSideBarWidth.value - 45)
})

onMounted(() => {
  nextTick(() => {
    const dragBarEl = dragBar.value
    if (!dragBarEl) return
    let startX = 0
    let currentSideBarWidth = +sideBarWidth.value
    let currentNoteListWidth = +noteListWidth.value
    let startWidth = currentSideBarWidth
    let resizingListWidth = false

    const mouseUpHandler = (): void => {
      document.removeEventListener('mousemove', mouseMoveHandler, false)
      document.removeEventListener('mouseup', mouseUpHandler, false)
      if (resizingListWidth) {
        layoutStore.SET_NOTE_LIST_WIDTH(currentNoteListWidth)
      } else {
        layoutStore.CHANGE_SIDE_BAR_WIDTH(
          currentSideBarWidth < minimumVisibleWidth.value
            ? minimumVisibleWidth.value
            : currentSideBarWidth
        )
      }
    }

    const mouseMoveHandler = (event: MouseEvent): void => {
      const offset = event.clientX - startX
      if (resizingListWidth) {
        currentNoteListWidth = Math.max(220, startWidth + offset)
        noteListViewWidth.value = currentNoteListWidth
      } else {
        currentSideBarWidth = startWidth + offset
        sideBarViewWidth.value = currentSideBarWidth
      }
    }

    const mouseDownHandler = (event: MouseEvent): void => {
      startX = event.clientX
      resizingListWidth = rightColumn.value === 'files' && noteNavigationMode.value === 'tree-list'
      if (resizingListWidth) {
        startWidth = +noteListWidth.value
        currentNoteListWidth = startWidth
        noteListViewWidth.value = startWidth
      } else {
        startWidth = +sideBarWidth.value
        currentSideBarWidth = startWidth
        sideBarViewWidth.value = startWidth
      }
      document.addEventListener('mousemove', mouseMoveHandler, false)
      document.addEventListener('mouseup', mouseUpHandler, false)
    }

    dragBarEl.addEventListener('mousedown', mouseDownHandler, false)
  })
})

const tooltipVisible = ref(false)
const tooltipText = ref('')
const tooltipTop = ref(0)
const tooltipLeft = ref(0)
const activeIconId = ref('')
const useNativeTooltip = computed(() => !rightColumn.value)

const syncNativeTooltipOverlay = (duration?: number): void => {
  if (!tooltipVisible.value || !useNativeTooltip.value || !tooltipText.value) {
    window.electron?.ipcRenderer?.send('mt::notice:tooltip', { visible: false })
    return
  }
  const zoomFactor = window.electron?.webFrame?.getZoomFactor?.() ?? 1
  window.electron?.ipcRenderer?.send('mt::notice:tooltip', {
    visible: true,
    text: tooltipText.value,
    x: Math.round(tooltipLeft.value * zoomFactor),
    y: Math.round(tooltipTop.value * zoomFactor),
    isDark: document.body.classList.contains('dark'),
    frostedOpaque: document.body.classList.contains('frosted-opaque'),
    duration
  })
}

const workbenchTooltipTimer = createDeadlineTimer(
  () => {
    if (activeIconId.value === 'git') {
      hideSidebarTooltip()
    }
  },
  {
    onDeactivate: () => {
      if (tooltipVisible.value) hideSidebarTooltip()
    }
  }
)

const handleTooltipVisibilityChange = (): void => {
  if (document.hidden && tooltipVisible.value) {
    hideSidebarTooltip()
  }
}

const getIconTooltip = (icon: SideBarIconEntry): string => {
  if (icon.id === 'files') {
    return rightColumn.value === 'files'
      ? t('sideBar.icons.collapseWorkspace')
      : t('sideBar.icons.expandWorkspace')
  }
  return icon.name()
}

watch(rightColumn, () => {
  if (tooltipVisible.value && activeIconId.value === 'files') {
    const filesIcon = sideBarIcons.find(item => item.id === 'files')
    if (filesIcon) {
      tooltipText.value = getIconTooltip(filesIcon)
    }
  }
  syncNativeTooltipOverlay()
})

const showSidebarTooltip = (event: MouseEvent, text: string, id = ''): void => {
  workbenchTooltipTimer.cancel()
  if (!text) {
    tooltipVisible.value = false
    syncNativeTooltipOverlay()
    return
  }
  const target = event.currentTarget as HTMLElement | null
  if (!target) return
  const rect = target.getBoundingClientRect()
  tooltipTop.value = Math.round(rect.top + rect.height / 2)
  tooltipLeft.value = Math.round(rect.right + 8)
  tooltipText.value = text
  activeIconId.value = id
  tooltipVisible.value = true
  syncNativeTooltipOverlay()
}

const hideSidebarTooltip = (): void => {
  workbenchTooltipTimer.cancel()
  tooltipVisible.value = false
  activeIconId.value = ''
  window.electron?.ipcRenderer?.send('mt::notice:tooltip', { visible: false })
}

const handleWorkbenchSwitch = (event: Event): void => {
  const detail = (event as CustomEvent).detail
  if (detail === 'note') {
    nextTick(() => {
      const gitBtn = sideBar.value?.querySelector<HTMLElement>('li[data-sidebar-id="git"]')
      if (gitBtn) {
        const rect = gitBtn.getBoundingClientRect()
        tooltipTop.value = Math.round(rect.top + rect.height / 2)
        tooltipLeft.value = Math.round(rect.right + 8)
        const gitIcon = sideBarBottomIcons.find(item => item.id === 'git')
        tooltipText.value = gitIcon ? gitIcon.name() : t('sideBar.icons.git')
        activeIconId.value = 'git'
        tooltipVisible.value = true
        syncNativeTooltipOverlay(2500)
        workbenchTooltipTimer.arm(2500)
      }
    })
  }
}

const handleGlobalMouseMove = (event: MouseEvent): void => {
  if (tooltipVisible.value && activeIconId.value === 'git') {
    const gitBtn = sideBar.value?.querySelector<HTMLElement>('li[data-sidebar-id="git"]')
    if (gitBtn) {
      const rect = gitBtn.getBoundingClientRect()
      if (
        event.clientX < rect.left ||
        event.clientX > rect.right ||
        event.clientY < rect.top ||
        event.clientY > rect.bottom
      ) {
        hideSidebarTooltip()
      }
    }
  }
}

onMounted(() => {
  window.addEventListener('marknotepro:switch-workbench', handleWorkbenchSwitch)
  window.addEventListener('mousemove', handleGlobalMouseMove)
  window.addEventListener('blur', hideSidebarTooltip)
  document.addEventListener('visibilitychange', handleTooltipVisibilityChange)
})

onBeforeUnmount(() => {
  workbenchTooltipTimer.dispose()
  window.electron?.ipcRenderer?.send('mt::notice:tooltip', { visible: false })
  window.removeEventListener('marknotepro:switch-workbench', handleWorkbenchSwitch)
  window.removeEventListener('mousemove', handleGlobalMouseMove)
  window.removeEventListener('blur', hideSidebarTooltip)
  document.removeEventListener('visibilitychange', handleTooltipVisibilityChange)
})

const handleLeftIconClick = (name: string): void => {
  hideSidebarTooltip()
  if (name === 'switchGitWorkspace') {
    bus.emit('WORKSPACE::open-switch-git-modal')
    return
  }
  if (name === 'mergeWorkspace') {
    bus.emit('WORKSPACE::open-merge-modal')
    return
  }
  if (name === 'screenCapture') {
    window.electron.ipcRenderer.send('mt::trigger-screen-capture')
    return
  }
  if (name === 'clipboardHistory') {
    window.electron.ipcRenderer.send('mt::trigger-clipboard-history')
    return
  }
  if (name === 'fastNote') {
    window.electron.ipcRenderer.send('mt::trigger-fast-note')
    return
  }

  if (rightColumn.value === name) {
    const widthToPersist = sideBarViewWidth.value
    layoutStore.SET_LAYOUT({ rightColumn: '' })
    layoutStore.CHANGE_SIDE_BAR_WIDTH(widthToPersist)
  } else {
    layoutStore.SET_LAYOUT({ rightColumn: name })
    sideBarViewWidth.value = +sideBarWidth.value
    noteListViewWidth.value = +noteListWidth.value
  }

  if (tooltipVisible.value && activeIconId.value === name) {
    const icon = sideBarIcons.find(item => item.id === name)
    if (icon) {
      tooltipText.value = getIconTooltip(icon)
    }
  } else {
    hideSidebarTooltip()
  }
}

const handleLeftBottomClick = (name: string): void => {
  hideSidebarTooltip()
  if (name === 'git') {
    if (preferencesStore.gitPanelMode === 'fullscreen') {
      window.dispatchEvent(new CustomEvent('marknotepro:switch-workbench', { detail: 'git' }))
    } else {
      layoutStore.TOGGLE_GIT_DRAWER()
    }
    return
  }
  if (name === 'settings') {
    projectStore.OPEN_SETTING_WINDOW()
  }
}
</script>

<style scoped>
.side-bar {
  display: flex;
  flex-shrink: 0;
  flex-grow: 0;
  width: 310px;
  height: 100%;
  min-width: 310px;
  position: relative;
  color: var(--sideBarColor);
  user-select: none;
  background: var(--editor-surround-bg, color-mix(in srgb, var(--sideBarBgColor) 74%, transparent)) !important;
  border-right: none !important;
}


.side-bar .left-column svg {
  color: var(--iconColor);
}

.left-column {
  height: 100%;
  width: 45px;
  display: flex;
  flex-direction: column;
  justify-content: space-between;
  padding: 2px 0 10px;
  box-sizing: border-box;
  border-right: none;
}

.side-bar .right-column {
  height: 100%;
  padding: 0 8px 8px 2px;
  box-sizing: border-box;
}

.side-bar :deep(.tree-view > .title),
.side-bar :deep(.title-spacer) {
  display: none;
}

.side-bar :deep(.side-bar-search .search-wrapper) {
  margin-top: 10px;
}

.left-column > ul {
  opacity: 1;
}

.left-column ul {
  list-style: none;
  display: flex;
  flex-direction: column;
  align-items: center;
  gap: 4px;
  margin: 0;
  padding: 0;
}

.left-column ul > li {
  width: 34px;
  height: 34px;
  margin: 0;
  padding: 0;
  border-radius: 9px;
  display: flex;
  justify-content: center;
  align-items: center;
  cursor: pointer !important;
  position: relative;
  transition: background-color 0.15s ease, color 0.15s ease;
}

.left-column ul > li:hover {
  background: color-mix(in srgb, var(--editorColor) 6%, transparent);
}

.left-column ul > li.active {
  background: color-mix(in srgb, var(--themeColor) 14%, transparent);
}

.left-column ul > li * {
  cursor: pointer !important;
  pointer-events: none !important;
}

.left-column ul > li > svg {
  width: 17px;
  height: 17px;
  color: var(--sideBarIconColor);
  opacity: 1;
  transition: color 0.15s ease, transform 0.15s ease;
}

.left-column ul > li:hover > svg {
  color: var(--sideBarTitleColor);
}

.left-column ul > li.active > svg {
  color: var(--themeColor);
}

.side-bar:hover .left-column ul li svg {
  opacity: 1;
}

.right-column {
  flex: 1;
  width: 100%;
  overflow: hidden;
}

.side-bar-rail-only {
  width: 45px !important;
  min-width: 45px !important;
}

.side-bar-panel-only .right-column {
  width: 100%;
  padding: 0 8px 0 4px;
}

.drag-bar {
  position: absolute;
  top: 0;
  right: 0;
  bottom: 0;
  height: 100%;
  width: 3px;
  cursor: col-resize;
}

.drag-bar:hover {
  border-right: 2px solid color-mix(in srgb, var(--themeColor) 55%, transparent);
}

.sidebar-instant-tooltip {
  position: fixed;
  z-index: 999999;
  display: inline-flex;
  align-items: center;
  pointer-events: none !important;
  padding: 5px 9px;
  font-family: -apple-system, BlinkMacSystemFont, "Segoe UI", "PingFang SC", "Hiragino Sans GB", "Microsoft YaHei", sans-serif;
  font-size: 12px;
  line-height: 1.25;
  font-weight: 450;
  color: #4b5563;
  background: rgba(255, 255, 255, 0.84);
  backdrop-filter: blur(18px) saturate(1.4);
  -webkit-backdrop-filter: blur(18px) saturate(1.4);
  border: 1px solid rgba(0, 0, 0, 0.12);
  border-radius: 8px;
  box-shadow: 0 8px 24px rgba(0, 0, 0, 0.14), 0 1px 3px rgba(0, 0, 0, 0.08);
  white-space: nowrap;
  transform: translateY(-50%);
  user-select: none;
  -webkit-app-region: no-drag;
}

body.dark .sidebar-instant-tooltip {
  font-weight: 500;
  color: #f0f3f6;
  background: rgba(30, 35, 42, 0.84);
  border: 1px solid rgba(255, 255, 255, 0.15);
  box-shadow: 0 8px 24px rgba(0, 0, 0, 0.36), 0 1px 3px rgba(0, 0, 0, 0.2);
}

.sidebar-instant-tooltip-arrow {
  position: absolute;
  left: -4px;
  top: 50%;
  width: 7px;
  height: 7px;
  background: rgba(255, 255, 255, 0.84);
  border-left: 1px solid rgba(0, 0, 0, 0.12);
  border-bottom: 1px solid rgba(0, 0, 0, 0.12);
  transform: translateY(-50%) rotate(45deg);
  border-bottom-left-radius: 1px;
}

body.dark .sidebar-instant-tooltip-arrow {
  background: rgba(30, 35, 42, 0.84);
  border-left: 1px solid rgba(255, 255, 255, 0.15);
  border-bottom: 1px solid rgba(255, 255, 255, 0.15);
}

body.frosted-opaque .sidebar-instant-tooltip,
body.frosted-opaque .sidebar-instant-tooltip-arrow {
  background: #ffffff;
  backdrop-filter: none;
  -webkit-backdrop-filter: none;
}

body.dark.frosted-opaque .sidebar-instant-tooltip,
body.dark.frosted-opaque .sidebar-instant-tooltip-arrow {
  background: #1e232a;
}

.sidebar-instant-tooltip-text {
  position: relative;
  z-index: 1;
}
</style>

<style>
body.frosted-opaque .side-bar {
  background: var(--sideBarBgColor) !important;
}
</style>
