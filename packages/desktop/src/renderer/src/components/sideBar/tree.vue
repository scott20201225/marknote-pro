<template>
  <div class="tree-view">
    <div class="title">
      <!-- Placeholder -->
    </div>

    <!-- Project tree view -->
    <div v-if="projectTree" class="project-tree">
      <div
        class="tree-wrapper"
        :class="{ 'tree-wrapper-split': noteNavigationMode === 'tree-list' }"
        :style="treeWrapperStyle"
        @contextmenu.prevent.stop="handleTreeWrapperContextMenu"
      >
        <div class="tree-panel">
          <div
            class="title"
            :class="{ active: isRootSelected }"
            @click="selectRoot"
            @contextmenu.prevent.stop="handleRootContextMenu"
          >
            <span class="default-cursor text-overflow" @dblclick.stop="toggleRootFromDoubleClick">
              <input
                v-if="renameCache === projectTree.pathname"
                ref="renameInput"
                v-model="newName"
                type="text"
                class="rename root-rename-input"
                @click.stop
                @keydown.enter.prevent="renameRootFromKeyboard"
                @blur="renameRootOnBlur"
              />
              <template v-else>{{ projectDisplayName }}</template>
            </span>
            <span
              v-if="isWorkspaceScanning"
              class="workspace-scan-dot"
              aria-hidden="true"
            />
            <button
              type="button"
              class="note-navigation-toggle"
              :title="noteNavigationToggleTitle"
              @click.stop="toggleNoteNavigationMode"
            >
              <el-icon :size="14">
                <component :is="noteNavigationToggleIcon" />
              </el-icon>
            </button>
            <button
              class="tree-action-button"
              type="button"
              :title="t('sideBar.tree.workspaceActions')"
              @click.stop="showRootActionMenu"
            >
              <el-icon :size="14">
                <MoreFilled />
              </el-icon>
            </button>
          </div>
          <div class="tree-body">
          <folder
            v-for="folder of visibleRootFolders"
            :key="folder.id"
            :folder="folder"
            :depth="depth"
            :note-navigation-mode="noteNavigationMode"
          />
          <input
            v-show="showTreeCreateInput"
            ref="input"
            v-model="createName"
            :placeholder="createPlaceholder"
            type="text"
            class="new-input"
            :style="{ 'margin-left': `${depth * 5 + 15}px` }"
            @keydown.enter.prevent="handleInputEnterFromKeyboard"
            @blur="handleInputBlur"
          />
          <div
            v-if="showTreeCreateInput && createCacheType === 'mindmap'"
            class="mindmap-create-options"
            :style="{ 'margin-left': `${depth * 5 + 15}px` }"
          >
            <label>{{ t('sideBar.tree.mindMapStructure') }}</label>
            <select v-model="mindMapStructure">
              <option v-for="item of mindMapStructures" :key="item.value" :value="item.value">
                {{ t(item.labelKey) }}
              </option>
            </select>
          </div>
          <file v-for="file of visibleRootFiles" :key="file.id" :file="file" :depth="depth" />
          <div
            v-if="
              visibleRootFiles.length === 0 &&
              visibleRootFolders.length === 0 &&
              createCacheDirname !== projectTree.pathname
            "
            class="empty-project"
          >
            <span>{{ t('sideBar.tree.emptyWorkspace') }}</span>
            <div class="centered-group">
              <button class="button-primary" @click.stop="createGroup">
                {{ t('sideBar.tree.createGroup') }}
              </button>
            </div>
          </div>
          </div>
        </div>
        <div
          v-if="noteNavigationMode === 'tree-list'"
          class="tree-split-drag-bar"
          @mousedown.prevent="handleSplitDragStart"
        />
        <note-list
          v-if="noteNavigationMode === 'tree-list'"
          class="note-list-panel"
          :project-tree="projectTree"
        />
      </div>
    </div>
    <div v-else class="open-project">
      <div class="centered-group">
        <el-button text bg type="primary" @click="openFolder">
          {{ t('sideBar.tree.openWorkspace') }}
        </el-button>
      </div>
    </div>
  </div>
</template>

<script setup lang="ts">
import { ref, computed, onMounted, onBeforeUnmount, nextTick, watch } from 'vue'
import { storeToRefs } from 'pinia'
import { useProjectStore } from '@/store/project'
import { usePreferencesStore } from '@/store/preferences'
import { useLayoutStore } from '@/store/layout'
import { useEditorStore } from '@/store/editor'
import Folder from './treeFolder.vue'
import File from './treeFile.vue'
import NoteList from './noteList.vue'
import bus from '../../bus'
import { showContextMenu } from '../../contextMenu/sideBar'
import { useI18n } from 'vue-i18n'
import { MoreFilled, DArrowLeft, DArrowRight } from '@element-plus/icons-vue'
import {
  getNoteDisplayName,
  getVisibleNoteFiles,
  getVisibleNoteFolders
} from '../../util/noteWorkspace'
import type { TreeFileNode, TreeFolderNode, TreeNode, TabDescriptor } from './types'
import type { MindMapStructure } from '@shared/types/files'
import { MIND_MAP_STRUCTURES } from '../../util/mindmap'

const { t } = useI18n()

const props = defineProps<{
  // The project store seeds `projectTree` as `null` until a folder is
  // opened; the template renders the "open project" empty-state behind
  // `v-if="projectTree"`. Type the prop nullable to match runtime + the
  // template guard.
  projectTree: TreeNode | null
  tabs?: TabDescriptor[]
}>()

const depth = 0
const TREE_PANEL_MIN_WIDTH = 180
const TREE_SPLIT_MIN_WIDTH = TREE_PANEL_MIN_WIDTH + 45
const createName = ref('')
const input = ref<HTMLInputElement | null>(null)
const renameInput = ref<HTMLInputElement | null>(null)
let skipNextBlur = false
const newName = ref('')

const projectStore = useProjectStore()
const preferencesStore = usePreferencesStore()
const layoutStore = useLayoutStore()
const editorStore = useEditorStore()

// Computed properties
const { createCache, renameCache, clipboard, isWorkspaceScanning, revealRequest } = storeToRefs(projectStore)
const { selectedNotePath } = storeToRefs(projectStore)
const { noteNavigationMode, sideBarWidth, noteListWidth } = storeToRefs(layoutStore)
const { currentFile } = storeToRefs(editorStore)

// The createCache state is `{ dirname, type }` while an input is shown, and
// `{}` otherwise. Expose a typed accessor for the template so we don't have
// to thread `as any` through every comparison.
const createCacheDirname = computed<string | undefined>(() => {
  const cache = createCache.value as { dirname?: string }
  return cache.dirname
})

const createCacheType = computed<string | undefined>(() => {
  const cache = createCache.value as { type?: string }
  return cache.type
})
const mindMapStructures = MIND_MAP_STRUCTURES
const mindMapStructure = computed<MindMapStructure>({
  get: () =>
    (createCache.value as { mindMapStructure?: MindMapStructure }).mindMapStructure ??
    'logicalStructure',
  set: (value) => {
    const cache = createCache.value as { dirname?: string; type?: string }
    if (!cache.dirname || !cache.type) return
    projectStore.createCache = { dirname: cache.dirname, type: cache.type, mindMapStructure: value }
  }
})

const isCreatingNoteInListMode = computed<boolean>(() => {
  return (
    noteNavigationMode.value === 'tree-list' &&
    (createCacheType.value === 'document' ||
      createCacheType.value === 'file' ||
      createCacheType.value === 'drawing' ||
      createCacheType.value === 'mindmap' ||
      createCacheType.value === 'kdbx')
  )
})

const showTreeCreateInput = computed<boolean>(() => {
  return createCacheDirname.value === props.projectTree?.pathname && !isCreatingNoteInListMode.value
})

const createPlaceholder = computed<string>(() => {
  switch (createCacheType.value) {
    case 'group':
      return t('sideBar.tree.groupNamePlaceholder')
    case 'area':
      return t('sideBar.tree.areaNamePlaceholder')
    case 'document':
    case 'file':
      return t('sideBar.tree.documentNamePlaceholder')
    default:
      return t('sideBar.tree.documentNamePlaceholder')
  }
})

const rootPath = computed<string | null>(() => props.projectTree?.pathname ?? null)
const isRootSelected = computed<boolean>(() => {
  if (!rootPath.value || !selectedNotePath.value) return false
  return window.fileUtils.isSamePathSync(rootPath.value, selectedNotePath.value)
})
const projectDisplayName = computed<string>(() => {
  return getNoteDisplayName(props.projectTree, rootPath.value)
})
const visibleRootFolders = computed<TreeFolderNode[]>(() => {
  return getVisibleNoteFolders(props.projectTree, rootPath.value) as TreeFolderNode[]
})
const visibleRootFiles = computed<TreeFileNode[]>(() => {
  const files = getVisibleNoteFiles(props.projectTree, rootPath.value) as TreeFileNode[]
  // Tree/list mode reserves the tree for folders only. Both Markdown and
  // Draw.io files are shown once, in the list panel.
  return noteNavigationMode.value === 'tree-list' ? [] : files
})
const noteNavigationToggleIcon = computed(() => {
  return noteNavigationMode.value === 'tree-list' ? DArrowLeft : DArrowRight
})
const noteNavigationToggleTitle = computed(() => {
  return noteNavigationMode.value === 'tree-list'
    ? t('sideBar.tree.noteNavigationCollapse')
    : t('sideBar.tree.noteNavigationExpand')
})
const treeWrapperStyle = computed<Record<string, string> | undefined>(() => {
  if (noteNavigationMode.value !== 'tree-list') return undefined
  const treePanelWidth = Math.max(TREE_PANEL_MIN_WIDTH, Number(sideBarWidth.value) - 45)
  return {
    '--tree-panel-width': `${treePanelWidth}px`,
    '--note-list-width': `${noteListWidth.value}px`
  }
})

// Methods
const openFolder = (): void => {
  projectStore.ASK_FOR_OPEN_PROJECT()
}

const createGroup = (): void => {
  projectStore.CHANGE_ACTIVE_ITEM(props.projectTree)
  bus.emit('SIDEBAR::new', 'group')
}

const selectRoot = (): void => {
  if (!props.projectTree) return
  projectStore.CHANGE_ACTIVE_ITEM(props.projectTree)
  projectStore.SELECT_NOTE_PATH(props.projectTree.pathname)
}

const toggleNoteNavigationMode = (): void => {
  if (noteNavigationMode.value === 'tree-list') {
    layoutStore.SET_NOTE_NAVIGATION_MODE('tree')
    return
  }

  layoutStore.SET_NOTE_NAVIGATION_MODE('tree-list')
}

const toggleRootFromDoubleClick = (event: MouseEvent): void => {
  const target = event.target as HTMLElement | null
  if (target?.closest('input')) return
  toggleDirectories()
}

const toggleDirectories = (): void => {
  const folders = visibleRootFolders.value
  if (!folders.length) return
  const shouldCollapse = folders.some((folder) => !folder.isCollapsed)
  for (const folder of folders) folder.isCollapsed = shouldCollapse
}

const handleSplitDragStart = (event: MouseEvent): void => {
  let startX = event.clientX
  let startWidth = sideBarWidth.value

  const mouseUpHandler = (): void => {
    document.removeEventListener('mousemove', mouseMoveHandler, false)
    document.removeEventListener('mouseup', mouseUpHandler, false)
  }

  const mouseMoveHandler = (moveEvent: MouseEvent): void => {
    const offset = moveEvent.clientX - startX
    const nextWidth = Math.max(TREE_SPLIT_MIN_WIDTH, startWidth + offset)
    layoutStore.SET_SIDE_BAR_WIDTH(nextWidth)
  }

  document.addEventListener('mousemove', mouseMoveHandler, false)
  document.addEventListener('mouseup', mouseUpHandler, false)
}

const handleRootContextMenu = (event: MouseEvent): void => {
  if (props.projectTree) {
    projectStore.SELECT_NOTE_PATH(props.projectTree.pathname)
  }
  projectStore.CHANGE_ACTIVE_ITEM(props.projectTree)
  showContextMenu(event, props.projectTree, rootPath.value, !!clipboard.value)
}

const showRootActionMenu = (event: MouseEvent): void => {
  if (!props.projectTree) return
  projectStore.SELECT_NOTE_PATH(props.projectTree.pathname)
  projectStore.CHANGE_ACTIVE_ITEM(props.projectTree)
  const target = event.currentTarget as HTMLElement | null
  const rect = target?.getBoundingClientRect()
  showContextMenu(
    {
      clientX: rect ? rect.left + rect.width / 2 : event.clientX,
      clientY: rect ? rect.bottom : event.clientY
    },
    props.projectTree,
    rootPath.value,
    !!clipboard.value
  )
}

const handleTreeWrapperContextMenu = (event: MouseEvent): void => {
  const target = event.target as HTMLElement | null

  // Let folder/file nodes keep their own context-menu behavior; only treat
  // clicks on the root wrapper/empty area as "root".
  if (target?.closest('.side-bar-folder, .side-bar-file')) {
    return
  }

  handleRootContextMenu(event)
}

// From createFileOrDirectoryMixins
const handleInputFocus = (): void => {
  if (isCreatingNoteInListMode.value) return
  nextTick(() => {
    if (input.value) {
      input.value.focus()
      createName.value = ''
    }
  })
}

const handleInputEnter = (): void => {
  projectStore.CREATE_FILE_DIRECTORY(createName.value)
}

const handleInputEnterFromKeyboard = (): void => {
  skipNextBlur = true
  handleInputEnter()
  window.setTimeout(() => {
    skipNextBlur = false
  }, 0)
}

const handleInputBlur = (): void => {
  if (!skipNextBlur) handleInputEnter()
}

const focusRootRenameInput = (): void => {
  if (!props.projectTree || renameCache.value !== props.projectTree.pathname) return
  nextTick(() => {
    if (renameInput.value) {
      renameInput.value.focus()
      newName.value = projectDisplayName.value
    }
  })
}

const renameRoot = (): void => {
  if (newName.value) {
    projectStore.RENAME_IN_SIDEBAR(newName.value)
  }
}

const renameRootFromKeyboard = (): void => {
  skipNextBlur = true
  renameRoot()
  window.setTimeout(() => {
    skipNextBlur = false
  }, 0)
}

const renameRootOnBlur = (): void => {
  if (!skipNextBlur) renameRoot()
}

let locatePulseTimer: ReturnType<typeof setTimeout> | null = null
const activeLocatedEls: HTMLElement[] = []

const isSamePath = (a: string, b: string): boolean => {
  return window.fileUtils?.isSamePathSync
    ? window.fileUtils.isSamePathSync(a, b)
    : a === b
}

const clearLocatePulse = (): void => {
  if (locatePulseTimer !== null) {
    clearTimeout(locatePulseTimer)
    locatePulseTimer = null
  }
  while (activeLocatedEls.length) {
    const el = activeLocatedEls.pop()
    el?.classList.remove('is-located')
  }
}

const findDataPathEl = (selector: string, targetPath: string): HTMLElement | null => {
  const candidates = document.querySelectorAll<HTMLElement>(selector)
  for (const el of candidates) {
    const p = el.dataset.pathname
    if (p && isSamePath(p, targetPath)) {
      return el
    }
  }
  return null
}

const performReveal = async (req: { pathname: string; nonce: number }): Promise<void> => {
  const parentDir = window.path?.dirname ? window.path.dirname(req.pathname) : ''
  let folderEl: HTMLElement | null = null
  let itemEl: HTMLElement | null = null

  for (let attempt = 0; attempt < 8; attempt++) {
    await nextTick()
    if (revealRequest.value?.nonce !== req.nonce) return
    if (noteNavigationMode.value === 'tree-list') {
      if (parentDir) {
        folderEl = findDataPathEl('.tree-body .folder-name[data-pathname]', parentDir)
      }
      itemEl = findDataPathEl('.note-list-body .note-list-item[data-pathname]', req.pathname)
      if (itemEl && (!parentDir || isSamePath(parentDir, rootPath.value || '') || folderEl)) {
        break
      }
    } else {
      itemEl = findDataPathEl('.tree-body .side-bar-file[data-pathname]', req.pathname)
      if (itemEl) break
    }
  }

  const toPulse: HTMLElement[] = []
  if (folderEl) {
    folderEl.scrollIntoView({ block: 'center', inline: 'nearest', behavior: 'smooth' })
    toPulse.push(folderEl)
  }
  if (itemEl) {
    itemEl.scrollIntoView({ block: 'center', inline: 'nearest', behavior: 'smooth' })
    toPulse.push(itemEl)
  }
  if (toPulse.length) {
    clearLocatePulse()
    for (const el of toPulse) {
      void el.offsetWidth
      el.classList.add('is-located')
      activeLocatedEls.push(el)
    }
    locatePulseTimer = setTimeout(() => {
      clearLocatePulse()
    }, 1250)
  }

  if (revealRequest.value?.nonce === req.nonce) {
    projectStore.revealRequest = null
  }
}

watch(
  revealRequest,
  (req) => {
    if (req) {
      void performReveal(req)
    }
  },
  { immediate: true }
)

onBeforeUnmount(() => {
  clearLocatePulse()
})

onMounted(() => {
  bus.on('SIDEBAR::show-new-input', handleInputFocus)
  bus.on('SIDEBAR::show-rename-input', focusRootRenameInput)

  // Hide rename / create inputs on outside clicks. Buttons that open these
  // inputs must use @click.stop so their click never reaches this listener.
  document.addEventListener('click', (event) => {
    const target = event.target as HTMLElement | null
    if (target && target.tagName !== 'INPUT') {
      projectStore.CHANGE_ACTIVE_ITEM({})
      projectStore.createCache = {}
      projectStore.renameCache = null
    }
  })

  document.addEventListener('contextmenu', (event) => {
    const target = event.target as HTMLElement | null
    if (target && target.tagName !== 'INPUT') {
      projectStore.createCache = {}
      projectStore.renameCache = null
    }
  })

  document.addEventListener('keydown', (event) => {
    if (event.key === 'Escape') {
      projectStore.createCache = {}
      projectStore.renameCache = null
    }
  })
})

watch(
  () => currentFile.value?.pathname,
  (pathname) => {
    if (!pathname || !props.projectTree) return
    if (window.fileUtils.isChildOfDirectory(props.projectTree.pathname, pathname)) {
      projectStore.SELECT_NOTE_PATH(window.path.dirname(pathname))
    }
  },
  { immediate: true }
)
</script>

<style scoped>
.list-item {
  display: inline-block;
  margin-right: 10px;
}

.mindmap-create-options {
  display: flex;
  align-items: center;
  gap: 6px;
  margin-top: 4px;
  margin-bottom: 4px;
  font-size: 12px;
  color: var(--itemFontColor);
}

.mindmap-create-options select {
  min-width: 130px;
  color: inherit;
  background: var(--editorBgColor);
  border: 1px solid var(--borderColor);
}

.list-enter-active,
.list-leave-active {
  transition: all 0.2s;
}
.list-enter, .list-leave-to
  /* .list-leave-active for below version 2.1.8 */ {
  opacity: 0;
  transform: translateX(-50px);
}
:global(body) {
  --tree-text-color: color-mix(in srgb, var(--editorBgColor) 8%, #000000 92%);
  --tree-icon-color: color-mix(in srgb, var(--editorBgColor) 25%, #000000 75%);
}
:global(body.dark) {
  --tree-text-color: color-mix(in srgb, var(--editorBgColor) 5%, #ffffff 95%);
  --tree-icon-color: color-mix(in srgb, var(--editorBgColor) 20%, #ffffff 80%);
}
.tree-view {
  font-size: 14px;
  color: var(--tree-text-color);
  display: flex;
  flex-direction: column;
  height: 100%;
}
.tree-view > .title {
  height: 35px;
  line-height: 35px;
  padding: 0 15px;
  display: flex;
  flex-shrink: 0;
  flex-direction: row-reverse;
}

.tree-panel > .title {
  height: 34px;
  line-height: 34px;
  padding: 0 8px 0 12px;
  font-size: 12px;
  font-weight: 600;
  letter-spacing: 0.01em;
  color: var(--tree-text-color);
  display: flex;
  flex-shrink: 0;
  align-items: center;
  gap: 6px;
  border-bottom: none;
  background: transparent;
}

.tree-panel > .title > span {
  flex: 1;
  min-width: 0;
  color: var(--tree-text-color);
}

.note-navigation-toggle {
  display: inline-flex;
  align-items: center;
  justify-content: center;
  flex-shrink: 0;
  width: 24px;
  height: 24px;
  padding: 0;
  border: none;
  border-radius: 6px;
  background: transparent;
  color: var(--tree-icon-color);
  cursor: pointer;
  opacity: 0;
  transition: opacity 0.14s ease, background-color 0.14s ease, color 0.14s ease;
}

.note-navigation-toggle:hover {
  background: color-mix(in srgb, var(--editorColor) 7%, transparent);
  color: var(--tree-text-color);
}

.root-rename-input {
  width: 100%;
  min-width: 0;
  height: 22px;
  outline: none;
  padding: 0 8px;
  color: var(--tree-text-color);
  border: 1px solid var(--floatBorderColor);
  background: var(--floatBorderColor);
  border-radius: 3px;
}
.default-cursor {
  cursor: pointer;
}

.project-tree {
  display: flex;
  flex-direction: column;
  overflow: auto;
  flex: 1;
}

.tree-panel > .title:hover {
  background: color-mix(in srgb, var(--editorColor) 4%, transparent);
}

.tree-panel > .title > span {
  flex: 1;
  user-select: none;
}

.tree-action-button {
  display: inline-flex;
  align-items: center;
  justify-content: center;
  flex-shrink: 0;
  width: 24px;
  height: 24px;
  padding: 0;
  border: none;
  border-radius: 6px;
  background: transparent;
  color: var(--tree-icon-color);
  cursor: pointer;
  opacity: 0;
  transition: opacity 0.14s ease, background-color 0.14s ease, color 0.14s ease;
}

.tree-panel:hover .note-navigation-toggle,
.tree-panel:hover .tree-action-button,
.note-navigation-toggle:focus-visible,
.tree-action-button:focus-visible {
  opacity: 1;
}

.tree-action-button:hover {
  background: color-mix(in srgb, var(--editorColor) 7%, transparent);
  color: var(--tree-text-color);
}

.tree-panel > .title > a {
  pointer-events: auto;
  cursor: pointer;
  margin-left: 8px;
  color: var(--tree-icon-color);
  opacity: 0;
}

.tree-panel > .title > a:hover {
  color: var(--highlightThemeColor);
}

.tree-panel > .title > a.active {
  color: var(--highlightThemeColor);
}

.project-tree > .tree-wrapper {
  overflow: auto;
  flex: 1;
}

.project-tree > .tree-wrapper.tree-wrapper-split {
  display: grid;
  grid-template-columns:
    minmax(160px, var(--tree-panel-width, 235px))
    8px
    minmax(0, 1fr);
  grid-template-rows: minmax(0, 1fr);
  height: 100%;
  overflow: hidden;
}

.tree-panel {
  display: flex;
  flex-direction: column;
  min-width: 0;
  min-height: 0;
  height: 100%;
  overflow: hidden;
  border-radius: 12px;
  border: 1px solid color-mix(in srgb, var(--editorColor) 10%, transparent);
  background: color-mix(in srgb, var(--editorBgColor) 28%, transparent);
  box-sizing: border-box;
}

.tree-body {
  flex: 1;
  min-height: 0;
  overflow-y: auto;
  overflow-x: hidden;
  padding: 4px 0;
}

.tree-split-drag-bar {
  width: 8px;
  cursor: col-resize;
  background: transparent;
  transition: background 0.15s ease;
}

.tree-split-drag-bar:hover {
  background: color-mix(in srgb, var(--themeColor) 40%, transparent);
}

.note-list-panel {
  min-width: 0;
  min-height: 0;
  height: 100%;
  overflow: hidden;
  border-radius: 12px;
  border: 1px solid color-mix(in srgb, var(--editorColor) 10%, transparent);
  background: color-mix(in srgb, var(--editorBgColor) 28%, transparent);
  box-sizing: border-box;
}

.project-tree > .tree-wrapper::-webkit-scrollbar:vertical,
.tree-body::-webkit-scrollbar:vertical,
.note-list-panel .note-list-body::-webkit-scrollbar:vertical {
  width: 8px;
}
.project-tree div.title:hover > a {
  opacity: 1;
}
.open-project {
  flex: 1;
  display: flex;
  flex-direction: column;
  justify-content: space-around;
  align-items: center;
  padding-bottom: 100px;
  border-radius: 12px;
  border: 1px solid color-mix(in srgb, var(--editorColor) 10%, transparent);
  background: color-mix(in srgb, var(--editorBgColor) 28%, transparent);
  box-sizing: border-box;
}

.open-project .centered-group {
  display: flex;
  flex-direction: column;
  align-items: center;
}

.open-project .el-button {
  margin-top: 20px;
}
.open-project .el-button.is-text.is-has-bg,
.empty-project .el-button.is-text.is-has-bg {
  background-color: var(--buttonPrimaryBgColor);
  color: var(--buttonPrimaryFontColor);
  border-color: transparent;
}
.open-project .el-button.is-text.is-has-bg:hover,
.open-project .el-button.is-text.is-has-bg:focus,
.empty-project .el-button.is-text.is-has-bg:hover,
.empty-project .el-button.is-text.is-has-bg:focus {
  background-color: var(--buttonPrimaryBgColorHover);
  color: var(--buttonPrimaryFontColorHover);
}
.new-input {
  outline: none;
  height: 22px;
  margin: 5px 0;
  padding: 0 6px;
  color: var(--tree-text-color);
  border: 1px solid var(--floatBorderColor);
  background: var(--inputBgColor);
  width: calc(100% - 45px);
  border-radius: 3px;
}
.tree-wrapper {
  position: relative;
}
.empty-project {
  font-size: 14px;
  display: flex;
  flex-direction: column;
  padding-top: 40px;
  align-items: center;
  color: var(--tree-text-color);
  & button {
    margin-top: 10px;
  }
}

.empty-project > a {
  color: var(--highlightThemeColor);
  text-align: center;
  margin-top: 15px;
  text-decoration: none;
}
.bold {
  font-weight: 600;
}
.workspace-scan-dot {
  width: 6px;
  height: 6px;
  flex-shrink: 0;
  margin-left: 6px;
  border-radius: 50%;
  background: var(--highlightThemeColor, #3b82f6);
  animation: workspace-scan-pulse 1s ease-in-out infinite;
}
@keyframes workspace-scan-pulse {
  0%, 100% { opacity: 0.3; transform: scale(0.85); }
  50% { opacity: 1; transform: scale(1.15); }
}
</style>
