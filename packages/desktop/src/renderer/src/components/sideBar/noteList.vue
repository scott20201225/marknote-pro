<template>
  <div class="note-list">
    <div
      class="note-list-header"
      :class="{ active: !!listTarget }"
      @click="selectListTarget"
      @contextmenu.prevent.stop="showListContextMenu"
    >
      <span class="note-list-title text-overflow">{{ listTitle }}</span>
      <button
        v-if="listTarget"
        class="note-action-button"
        type="button"
        :title="t('sideBar.tree.nodeActions')"
        @click.stop="showListActionMenu"
      >
        <el-icon :size="14">
          <MoreFilled />
        </el-icon>
      </button>
    </div>
    <div class="note-list-body" @contextmenu.prevent.stop="handleBodyContextMenu">
      <input
        v-if="showCreateInput"
        ref="createInput"
        v-model="createName"
        :placeholder="t('sideBar.tree.documentNamePlaceholder')"
        type="text"
        class="note-list-create-input"
        @keydown.enter.prevent="createDocumentFromKeyboard"
        @blur="createDocumentOnBlur"
      />
      <div v-if="showCreateInput && createCacheType === 'geogebra'" class="geogebra-create-options">
        <label>{{ t('sideBar.tree.geoGebraMode') }}</label>
        <select v-model="geoGebraMode">
          <option v-for="mode of geoGebraModes" :key="mode.value" :value="mode.value">
            {{ t(mode.labelKey) }}
          </option>
        </select>
      </div>
      <div v-if="showCreateInput && createCacheType === 'mindmap'" class="mindmap-create-options">
        <label>{{ t('sideBar.tree.mindMapStructure') }}</label>
        <select v-model="mindMapStructure">
          <option v-for="item of mindMapStructures" :key="item.value" :value="item.value">
            {{ t(item.labelKey) }}
          </option>
        </select>
      </div>
      <template v-if="visibleFiles.length">
        <div
          v-for="file of visibleFiles"
          :key="file.pathname"
          class="note-list-item"
          :class="{ current: currentFile?.pathname === file.pathname }"
          :title="file.pathname"
          draggable="true"
          @click="handleFileClick(file)"
          @contextmenu.prevent.stop="showFileContextMenu($event, file)"
          @dragstart="handleListFileDragStart($event, file)"
          @dragend="handleListFileDragEnd"
        >
          <div class="note-list-main">
            <file-icon :name="file.name" />
            <input
              v-if="renameCache === file.pathname"
              :ref="(el) => setRenameInputRef(file.pathname, el)"
              v-model="newName"
              type="text"
              class="rename"
              @click.stop="noop"
              @keydown.enter.prevent="renameFromKeyboard"
              @blur="renameOnBlur"
            />
            <span v-else class="note-list-name text-overflow">{{
              getNoteDisplayName(file, rootPath)
            }}</span>
          </div>
          <button
            class="note-action-button"
            type="button"
            :title="t('sideBar.tree.nodeActions')"
            @click.stop="showFileActionMenu($event, file)"
          >
            <el-icon :size="14">
              <MoreFilled />
            </el-icon>
          </button>
        </div>
      </template>
      <div v-else class="note-list-empty">
        {{ emptyText }}
      </div>
    </div>
  </div>
</template>

<script setup lang="ts">
import { computed, nextTick, onBeforeUnmount, onMounted, ref } from 'vue'
import { storeToRefs } from 'pinia'
import { useI18n } from 'vue-i18n'
import { getDrawioConfiguration } from '@/util/drawioConfiguration'
import { getMindMapConfiguration } from '@/util/mindmapConfiguration'
import { MoreFilled } from '@element-plus/icons-vue'
import { useEditorStore } from '@/store/editor'
import { useProjectStore } from '@/store/project'
import bus from '../../bus'
import { showContextMenu, showNoteListContextMenu } from '../../contextMenu/sideBar'
import FileIcon from './icon.vue'
import {
  findNoteFolderByPath,
  getNoteDisplayName,
  getNoteNodeKind,
  getVisibleNoteFiles
} from '../../util/noteWorkspace'
import type { TreeFileNode, TreeNode } from './types'
import type { GeoGebraMode, MindMapStructure } from '@shared/types/files'
import { GEO_GEBRA_MODES } from '../../util/geogebra'
import { MIND_MAP_STRUCTURES } from '../../util/mindmap'
import { getPdfConfiguration } from '../../util/pdfConfiguration'

const props = defineProps<{
  projectTree: TreeNode | null
}>()

const { t } = useI18n()
const projectStore = useProjectStore()
const editorStore = useEditorStore()

const { currentFile, tabs } = storeToRefs(editorStore)
const { clipboard, createCache, renameCache, selectedNotePath } = storeToRefs(projectStore)
const createInput = ref<HTMLInputElement | null>(null)
const createName = ref('')
const newName = ref('')
const renameInputs = new Map<string, HTMLInputElement>()
let skipNextBlur = false

const rootPath = computed<string | null>(() => props.projectTree?.pathname ?? null)
const selectedFolder = computed(() => {
  return findNoteFolderByPath(props.projectTree, selectedNotePath.value)
})
const selectedKind = computed(() => getNoteNodeKind(selectedFolder.value, rootPath.value))
const listTarget = computed<TreeNode | null>(() => {
  return (selectedFolder.value as TreeNode | null) ?? props.projectTree
})
const visibleFiles = computed<TreeFileNode[]>(() => {
  return getVisibleNoteFiles(selectedFolder.value, rootPath.value) as TreeFileNode[]
})
const showCreateInput = computed<boolean>(() => {
  if (!listTarget.value) return false
  const cache = createCache.value as { dirname?: string; type?: string }
  const canCreateInList =
    selectedKind.value === 'area' ||
    selectedKind.value === 'document' ||
    ((selectedKind.value === 'root' || selectedKind.value === 'group') &&
      (cache.type === 'drawing' || cache.type === 'geogebra' || cache.type === 'mindmap' || cache.type === 'kdbx'))
  if (!canCreateInList) return false
  if (
    cache.type !== 'document' &&
    cache.type !== 'file' &&
    cache.type !== 'drawing' &&
    cache.type !== 'geogebra' &&
    cache.type !== 'mindmap' &&
    cache.type !== 'kdbx'
  )
    return false
  return cache.dirname === listTarget.value.pathname
})
const createCacheType = computed<string | undefined>(() => {
  return (createCache.value as { type?: string }).type
})
const geoGebraModes = GEO_GEBRA_MODES
const geoGebraMode = computed<GeoGebraMode>({
  get: () => (createCache.value as { geoGebraMode?: GeoGebraMode }).geoGebraMode ?? 'graphing',
  set: (value) => {
    const cache = createCache.value as { dirname?: string; type?: string }
    if (!cache.dirname || !cache.type) return
    projectStore.createCache = { dirname: cache.dirname, type: cache.type, geoGebraMode: value }
  }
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
const listTitle = computed(() => {
  if (selectedKind.value === 'area' || selectedKind.value === 'document') {
    return getNoteDisplayName(selectedFolder.value, rootPath.value)
  }
  if (selectedKind.value === 'group') {
    return t('sideBar.tree.notesListTitle')
  }
  return t('sideBar.tree.notesListTitle')
})
const emptyText = computed(() => {
  if (selectedKind.value === 'root' || selectedKind.value === 'group') {
    return t('sideBar.tree.selectAreaToViewNotes')
  }
  return t('sideBar.tree.noNotesInArea')
})

const noop = (): void => {}

const setRenameInputRef = (pathname: string, el: unknown): void => {
  if (el instanceof HTMLInputElement) {
    renameInputs.set(pathname, el)
  } else {
    renameInputs.delete(pathname)
  }
}

const focusCreateInput = (): void => {
  if (!showCreateInput.value) return
  nextTick(() => {
    if (!createInput.value) return
    createName.value = ''
    createInput.value.focus()
  })
}

const focusRenameInput = (): void => {
  const pathname = renameCache.value
  if (!pathname) return

  nextTick(() => {
    const input = renameInputs.get(pathname)
    const file = visibleFiles.value.find((item) =>
      window.fileUtils.isSamePathSync(item.pathname, pathname)
    )
    if (!input || !file) return

    newName.value = getNoteDisplayName(file, rootPath.value)
    input.focus()
    input.select()
  })
}

const rename = (): void => {
  if (newName.value) {
    projectStore.RENAME_IN_SIDEBAR(newName.value)
  }
}

const renameFromKeyboard = (): void => {
  skipNextBlur = true
  rename()
  window.setTimeout(() => {
    skipNextBlur = false
  }, 0)
}

const renameOnBlur = (): void => {
  if (!skipNextBlur) rename()
}

const createDocument = (): void => {
  if (createName.value) {
    projectStore.CREATE_FILE_DIRECTORY(createName.value)
  }
}

const createDocumentFromKeyboard = (): void => {
  skipNextBlur = true
  createDocument()
  window.setTimeout(() => {
    skipNextBlur = false
  }, 0)
}

const createDocumentOnBlur = (): void => {
  if (!skipNextBlur) createDocument()
}

const selectListTarget = (): void => {
  if (!listTarget.value) return
  projectStore.SELECT_NOTE_PATH(listTarget.value.pathname)
  projectStore.CHANGE_ACTIVE_ITEM(listTarget.value)
}

const handleFileClick = (file: TreeFileNode): void => {
  const { pathname } = file
  projectStore.SELECT_NOTE_PATH(window.path.dirname(pathname))
  projectStore.CHANGE_ACTIVE_ITEM(file)
  if (file.isDrawing || /\.drawio$/i.test(pathname)) {
    void window.electron.ipcRenderer.invoke('mt::drawio::open', pathname, getDrawioConfiguration())
    return
  }
  if (file.isGeoGebra || /\.ggb$/i.test(pathname)) {
    void window.electron.ipcRenderer.invoke('mt::geogebra::open', pathname)
    return
  }
  if (file.isMindMap || /\.smm$/i.test(pathname)) {
    void window.electron.ipcRenderer.invoke('mt::mindmap::open', pathname, getMindMapConfiguration())
    return
  }
  if (file.isKdbx || /\.kdbx$/i.test(pathname)) {
    void window.electron.ipcRenderer.invoke('mt::kdbx::open', pathname)
    return
  }
  if (file.isPdf || /\.pdf$/i.test(pathname)) {
    void window.electron.ipcRenderer.invoke('mt::pdf::open', pathname, getPdfConfiguration())
    return
  }
  const openedTab = tabs.value.find((tab) =>
    window.fileUtils.isSamePathSync(tab.pathname, pathname)
  )
  if (openedTab) {
    if (currentFile.value?.pathname === openedTab.pathname) return
    editorStore.UPDATE_CURRENT_FILE(openedTab)
  } else {
    window.electron.ipcRenderer.send('mt::open-file', pathname, {})
  }
}

const showFileContextMenu = (event: MouseEvent, file: TreeFileNode): void => {
  projectStore.SELECT_NOTE_PATH(window.path.dirname(file.pathname))
  projectStore.CHANGE_ACTIVE_ITEM(file)
  showContextMenu(event, file, rootPath.value, !!clipboard.value)
}

const handleListFileDragStart = (event: DragEvent, file: TreeFileNode): void => {
  if (!file?.pathname || !event.dataTransfer) return
  event.dataTransfer.effectAllowed = 'copy'
  event.dataTransfer.setData('application/x-markshare-paths', JSON.stringify([file.pathname]))
  void import('@/store/markShare').then(({ useMarkShareStore }) => {
    useMarkShareStore().showDragRadar([file.pathname], false)
  })
}

const handleListFileDragEnd = (): void => {
  void import('@/store/markShare').then(({ useMarkShareStore }) => {
    useMarkShareStore().scheduleHideDragRadar(150)
  })
}

const showFileActionMenu = (event: MouseEvent, file: TreeFileNode): void => {
  projectStore.SELECT_NOTE_PATH(window.path.dirname(file.pathname))
  projectStore.CHANGE_ACTIVE_ITEM(file)
  showContextMenu(event, file, rootPath.value, !!clipboard.value)
}

const showListContextMenu = (event: MouseEvent): void => {
  if (!listTarget.value) return
  selectListTarget()
  showNoteListContextMenu(event, listTarget.value, rootPath.value, !!clipboard.value)
}

const showListActionMenu = (event: MouseEvent): void => {
  if (!listTarget.value) return
  selectListTarget()
  showNoteListContextMenu(event, listTarget.value, rootPath.value, !!clipboard.value)
}

const handleBodyContextMenu = (event: MouseEvent): void => {
  const target = event.target as HTMLElement | null
  if (target?.closest('.note-list-item')) return
  showListContextMenu(event)
}

onMounted(() => {
  bus.on('SIDEBAR::show-new-input', focusCreateInput)
  bus.on('SIDEBAR::show-rename-input', focusRenameInput)
})

onBeforeUnmount(() => {
  bus.off('SIDEBAR::show-new-input', focusCreateInput)
  bus.off('SIDEBAR::show-rename-input', focusRenameInput)
})
</script>

<style scoped>
.note-list {
  min-width: 0;
  min-height: 0;
  height: 100%;
  overflow: hidden;
  display: flex;
  flex-direction: column;
  border-left: 1px solid color-mix(in srgb, var(--editorColor) 7%, transparent);
  background: transparent;
  color: var(--tree-text-color, var(--sideBarTitleColor));
}

.note-list-header {
  display: flex;
  align-items: center;
  gap: 8px;
  min-height: 34px;
  padding: 0 8px 0 12px;
  border-bottom: 1px solid color-mix(in srgb, var(--editorColor) 6%, transparent);
  transition: background-color 0.14s ease;
}

.note-list-header.active,
.note-list-header:hover {
  background: color-mix(in srgb, var(--editorColor) 4%, transparent);
}

.note-list-title {
  flex: 1;
  min-width: 0;
  font-size: 12px;
  font-weight: 600;
  letter-spacing: 0.01em;
  color: var(--tree-text-color, var(--sideBarTitleColor));
}

.note-list-body {
  flex: 1;
  min-height: 0;
  padding: 4px 0;
  overflow-y: auto;
  overflow-x: hidden;
}

.note-list-body::-webkit-scrollbar:vertical {
  width: 8px;
}

.note-list-create-input {
  display: block;
  width: calc(100% - 24px);
  margin: 8px 12px 4px;
  height: 22px;
  outline: none;
  padding: 0 8px;
  color: var(--tree-text-color, var(--sideBarTitleColor));
  border: 1px solid var(--floatBorderColor);
  background: var(--inputBgColor);
  border-radius: 3px;
}

.geogebra-create-options,
.mindmap-create-options {
  display: flex;
  align-items: center;
  gap: 6px;
  margin: 0 12px 8px;
  font-size: 12px;
  color: var(--tree-text-color, var(--sideBarTitleColor));
}

.geogebra-create-options select,
.mindmap-create-options select {
  min-width: 130px;
  flex: 1;
  color: inherit;
  background: var(--editorBgColor);
  border: 1px solid var(--floatBorderColor);
}

.note-list-item {
  position: relative;
  display: flex;
  align-items: center;
  min-height: 32px;
  margin: 1px 6px;
  padding: 0 8px 0 11px;
  border-radius: 7px;
  cursor: default;
  color: var(--tree-text-color, var(--sideBarTitleColor));
  transition: background-color 0.14s ease, color 0.14s ease;
}

.note-list-item:hover {
  background: color-mix(in srgb, var(--editorColor) 5.5%, transparent);
}

.note-list-item.current {
  background: color-mix(in srgb, var(--themeColor) 13%, transparent);
  color: var(--themeColor);
  font-weight: 500;
}

.note-list-item.current::before {
  content: '';
  position: absolute;
  left: 3px;
  top: 50%;
  transform: translateY(-50%);
  width: 3px;
  height: 14px;
  border-radius: 999px;
  background: var(--themeColor);
}

.note-list-item.current .note-list-name {
  color: var(--themeColor);
}

.note-list-main {
  flex: 1;
  min-width: 0;
  display: flex;
  align-items: center;
  gap: 6px;
}

.note-list-main > input.rename {
  flex: 1;
  min-width: 0;
  height: 22px;
  box-sizing: border-box;
  padding: 0 8px;
  outline: none;
  border: 1px solid var(--floatBorderColor);
  border-radius: 3px;
  color: var(--tree-text-color, var(--sideBarTitleColor)) !important;
  background-color: var(--inputBgColor) !important;
  -webkit-text-fill-color: var(--tree-text-color, var(--sideBarTitleColor));
  caret-color: var(--themeColor);
  font: inherit;
}

.note-list-main > input.rename::selection {
  color: var(--tree-text-color, var(--sideBarTitleColor));
  background-color: var(--themeColor);
}

.note-list-name {
  flex: 1;
  min-width: 0;
  color: var(--tree-text-color, var(--sideBarTitleColor));
}

.note-action-button {
  display: inline-flex;
  align-items: center;
  justify-content: center;
  flex-shrink: 0;
  width: 20px;
  height: 20px;
  padding: 0;
  border: none;
  border-radius: 6px;
  background: transparent;
  color: var(--tree-icon-color, var(--sideBarIconColor));
  cursor: pointer;
  opacity: 0;
  transition: opacity 0.14s ease, background-color 0.14s ease, color 0.14s ease;
}

.note-list-header:hover .note-action-button,
.note-list-item:hover .note-action-button,
.note-list-item.current .note-action-button,
.note-action-button:focus-visible {
  opacity: 1;
}

.note-action-button:hover {
  background: color-mix(in srgb, var(--editorColor) 8%, transparent);
  color: var(--tree-text-color, var(--sideBarTitleColor));
}

.note-list-empty {
  display: flex;
  align-items: center;
  justify-content: center;
  min-height: 120px;
  padding: 0 16px;
  text-align: center;
  color: var(--editorColor50);
  font-size: 12px;
}
</style>
