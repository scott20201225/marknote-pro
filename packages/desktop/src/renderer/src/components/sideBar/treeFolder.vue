<template>
  <div class="side-bar-folder">
    <div
      ref="folderEl"
      class="folder-name"
      :style="{ 'padding-left': `${depth * 6 + 10}px` }"
      :class="[
        { active: activeItem?.pathname === folder.pathname || selectedNotePath === folder.pathname }
      ]"
      :title="folder.pathname"
      draggable="true"
      @click="folderNameClick"
      @dblclick="folderNameDoubleClick"
      @dragstart.stop="handleFolderDragStart"
      @dragend="handleFolderDragEnd"
    >
      <el-icon
        v-if="showCollapseArrow"
        class="icon-arrow"
        :class="{ fold: isCollapsed }"
        :size="12"
        @click.stop="toggleCollapsed"
      >
        <ArrowRight />
      </el-icon>
      <el-icon class="icon-node-type" :size="14">
        <component :is="folderTypeIcon" />
      </el-icon>
      <input
        v-if="renameCache === folder.pathname"
        ref="renameInput"
        v-model="newName"
        type="text"
        class="rename"
        @click.stop="noop"
        @keydown.enter.prevent="renameFromKeyboard"
        @blur="renameOnBlur"
      />
      <span v-else class="text-overflow">{{ displayName }}</span>
      <button
        v-if="showActionButton"
        class="folder-action-button"
        type="button"
        :title="t('sideBar.tree.nodeActions')"
        @click.stop="showFolderActionMenu"
      >
        <el-icon :size="14">
          <MoreFilled />
        </el-icon>
      </button>
    </div>
    <div v-if="!isCollapsed" class="folder-contents">
      <tree-folder
        v-for="childFolder of visibleFolders"
        :key="childFolder.id"
        :folder="childFolder"
        :depth="depth + 1"
        :note-navigation-mode="noteNavigationMode"
      />
      <input
        v-if="showTreeCreateInput"
        ref="input"
        v-model="createName"
        type="text"
        :placeholder="createPlaceholder"
        class="new-input"
        :style="{ 'margin-left': `${depth * 5 + 15}px` }"
        @keydown.enter.prevent="handleInputEnterFromKeyboard"
        @blur="handleInputBlur"
      />
      <div
        v-if="showTreeCreateInput && createCacheType === 'geogebra'"
        class="geogebra-create-options"
        :style="{ 'margin-left': `${depth * 5 + 15}px` }"
      >
        <label>{{ t('sideBar.tree.geoGebraMode') }}</label>
        <select v-model="geoGebraMode">
          <option v-for="mode of geoGebraModes" :key="mode.value" :value="mode.value">
            {{ t(mode.labelKey) }}
          </option>
        </select>
      </div>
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
      <File v-for="file of visibleFiles" :key="file.id" :file="file" :depth="depth + 1" />
    </div>
  </div>
</template>

<script setup lang="ts">
import { ref, onMounted, nextTick, computed } from 'vue'
import { storeToRefs } from 'pinia'
import { useProjectStore } from '@/store/project'
import { useMarkShareStore } from '@/store/markShare'
import { showContextMenu } from '../../contextMenu/sideBar'
import bus from '../../bus'
import File from './treeFile.vue'
import {
  ArrowRight,
  MoreFilled,
  Folder,
  FolderOpened,
  CollectionTag
} from '@element-plus/icons-vue'
import { useI18n } from 'vue-i18n'
import {
  getNoteNodeKind,
  getNoteDisplayName,
  getVisibleNoteFiles,
  getVisibleNoteFolders
} from '../../util/noteWorkspace'
import type { TreeFileNode, TreeFolderNode } from './types'
import type { GeoGebraMode, MindMapStructure } from '@shared/types/files'
import { GEO_GEBRA_MODES } from '../../util/geogebra'
import { MIND_MAP_STRUCTURES } from '../../util/mindmap'

const props = defineProps<{
  folder: TreeFolderNode
  depth: number
  noteNavigationMode?: 'tree' | 'tree-list'
}>()

const { t } = useI18n()
const projectStore = useProjectStore()
const markShareStore = useMarkShareStore()

const handleFolderDragStart = (event: DragEvent): void => {
  if (!props.folder?.pathname || !event.dataTransfer) return
  event.dataTransfer.effectAllowed = 'copy'
  event.dataTransfer.setData(
    'application/x-markshare-paths',
    JSON.stringify([props.folder.pathname])
  )
  markShareStore.showDragRadar([props.folder.pathname], false)
}

const handleFolderDragEnd = (): void => {
  markShareStore.scheduleHideDragRadar(150)
}

const createName = ref('')
const newName = ref('')

const folderEl = ref<HTMLDivElement | null>(null)
const renameInput = ref<HTMLInputElement | null>(null)
const input = ref<HTMLInputElement | null>(null)
let skipNextBlur = false

const isCollapsed = computed<boolean>({
  get: () => !!props.folder.isCollapsed,
  set: (value) => {
    props.folder.isCollapsed = value
  }
})

const { renameCache } = storeToRefs(projectStore)
const { createCache } = storeToRefs(projectStore)
const { activeItem } = storeToRefs(projectStore)
const { clipboard } = storeToRefs(projectStore)
const { selectedNotePath } = storeToRefs(projectStore)
const rootPath = computed<string | null>(() => projectStore.projectTree?.pathname ?? null)
const folderKind = computed(() => getNoteNodeKind(props.folder, rootPath.value))
const displayName = computed<string>(() => getNoteDisplayName(props.folder, rootPath.value))
const visibleFolders = computed<TreeFolderNode[]>(() => {
  return getVisibleNoteFolders(props.folder, rootPath.value) as TreeFolderNode[]
})
const visibleFiles = computed<TreeFileNode[]>(() => {
  const files = getVisibleNoteFiles(props.folder, rootPath.value) as TreeFileNode[]
  // Tree/list mode reserves the tree for folders only. Both Markdown and
  // Draw.io files are shown once, in the list panel.
  return props.noteNavigationMode === 'tree-list' ? [] : files
})
const createPlaceholder = computed<string>(() => {
  switch ((createCache.value as { type?: string }).type) {
    case 'group':
      return t('sideBar.tree.groupNamePlaceholder')
    case 'area':
      return t('sideBar.tree.areaNamePlaceholder')
    case 'document':
    case 'file':
      return t('sideBar.tree.documentNamePlaceholder')
    case 'drawing':
      return t('sideBar.tree.documentNamePlaceholder')
    default:
      return t('sideBar.tree.documentNamePlaceholder')
  }
})
const createCacheDirname = computed<string | undefined>(() => {
  return (createCache.value as { dirname?: string }).dirname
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
const isCreatingNoteInListMode = computed<boolean>(() => {
  return (
    props.noteNavigationMode === 'tree-list' &&
    (createCacheType.value === 'document' ||
      createCacheType.value === 'file' ||
      createCacheType.value === 'drawing' ||
      createCacheType.value === 'geogebra' ||
      createCacheType.value === 'mindmap' ||
      createCacheType.value === 'kdbx')
  )
})
const showTreeCreateInput = computed<boolean>(() => {
  return createCacheDirname.value === props.folder.pathname && !isCreatingNoteInListMode.value
})
const showActionButton = computed<boolean>(
  () => folderKind.value === 'group' || folderKind.value === 'area'
)
const showCollapseArrow = computed<boolean>(() => {
  if (folderKind.value !== 'area') return true
  return props.noteNavigationMode !== 'tree-list'
})
const folderTypeIcon = computed(() => {
  if (folderKind.value === 'group') {
    return isCollapsed.value ? Folder : FolderOpened
  }
  return CollectionTag
})

const handleInputFocus = (): void => {
  // Only the folder that is the create target reacts. Expand it FIRST so the
  // create input renders even when the folder was collapsed, then focus it on
  // the next tick — previously the expand sat behind `if (input.value)`, which
  // is null while collapsed, so New File on a collapsed folder did nothing
  // (#3439).
  if (!showTreeCreateInput.value) return
  isCollapsed.value = false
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

const toggleCollapsed = (): void => {
  isCollapsed.value = !isCollapsed.value
}

const folderNameClick = (): void => {
  projectStore.CHANGE_ACTIVE_ITEM(props.folder)
  projectStore.SELECT_NOTE_PATH(props.folder.pathname)
}

const folderNameDoubleClick = (event: MouseEvent): void => {
  const target = event.target as HTMLElement | null
  if (target?.closest('.icon-arrow, input, button')) return
  toggleCollapsed()
}

const showFolderActionMenu = (event: MouseEvent): void => {
  projectStore.SELECT_NOTE_PATH(props.folder.pathname)
  projectStore.CHANGE_ACTIVE_ITEM(props.folder)
  const target = event.currentTarget as HTMLElement | null
  const rect = target?.getBoundingClientRect()
  showContextMenu(
    {
      clientX: rect ? rect.left + rect.width / 2 : event.clientX,
      clientY: rect ? rect.bottom : event.clientY
    },
    props.folder,
    rootPath.value,
    !!clipboard.value
  )
}

const noop = (): void => {}

const focusRenameInput = (): void => {
  nextTick(() => {
    if (renameInput.value) {
      renameInput.value.focus()
      newName.value = displayName.value
    }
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

onMounted(() => {
  if (folderEl.value) {
    folderEl.value.addEventListener('contextmenu', (event) => {
      event.preventDefault()
      projectStore.SELECT_NOTE_PATH(props.folder.pathname)
      projectStore.CHANGE_ACTIVE_ITEM(props.folder)
      showContextMenu(event, props.folder, rootPath.value, !!clipboard.value)
    })
  }
  bus.on('SIDEBAR::show-new-input', handleInputFocus)
  bus.on('SIDEBAR::show-rename-input', focusRenameInput)
})
</script>

<style scoped>
.side-bar-folder {
  & > .folder-name {
    cursor: default;
    user-select: none;
    display: flex;
    align-items: center;
    height: 30px;
    margin: 1px 6px;
    padding-right: 6px;
    border-radius: 7px;
    gap: 6px;
    color: var(--tree-text-color, var(--sideBarTitleColor));
    transition: background-color 0.14s ease, color 0.14s ease;
    & > .icon-arrow {
      flex-shrink: 0;
      color: var(--tree-icon-color, var(--sideBarIconColor));
      margin-right: 3px;
      transition: transform 0.2s ease-out;
      transform: rotate(90deg);
    }
    & > .icon-node-type {
      flex-shrink: 0;
      color: var(--tree-icon-color, var(--sideBarIconColor));
      opacity: 0.85;
    }
    & > .icon-arrow.fold {
      transform: rotate(0);
    }
    &:hover {
      background: color-mix(in srgb, var(--editorColor) 5.5%, transparent);
    }
  }
}

.side-bar-folder > .folder-name.active {
  background: color-mix(in srgb, var(--themeColor) 13%, transparent);
  color: var(--themeColor);
  font-weight: 500;
}

.side-bar-folder > .folder-name.active > span,
.side-bar-folder > .folder-name.active > .icon-node-type,
.side-bar-folder > .folder-name.active > .icon-arrow {
  color: var(--themeColor);
}

.folder-name > span,
.folder-name > input.rename {
  flex: 1;
  min-width: 0;
  color: var(--tree-text-color, var(--sideBarTitleColor));
}

.folder-action-button {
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

.folder-name:hover .folder-action-button,
.folder-name.active .folder-action-button,
.folder-action-button:focus-visible {
  opacity: 1;
}

.folder-action-button:hover {
  background: color-mix(in srgb, var(--editorColor) 8%, transparent);
  color: var(--tree-text-color, var(--sideBarTitleColor));
}
.new-input,
input.rename {
  outline: none;
  height: 22px;
  margin: 5px 0;
  padding: 0 6px;
  color: var(--tree-text-color, var(--sideBarTitleColor));
  border: 1px solid var(--floatBorderColor);
  background: var(--floatBorderColor);
  width: 70%;
  border-radius: 3px;
}

.geogebra-create-options,
.mindmap-create-options {
  display: flex;
  align-items: center;
  gap: 6px;
  margin-top: 4px;
  margin-bottom: 4px;
  font-size: 12px;
  color: var(--tree-text-color, var(--sideBarTitleColor));
}

.geogebra-create-options select,
.mindmap-create-options select {
  min-width: 130px;
  color: inherit;
  background: var(--editorBgColor);
  border: 1px solid var(--floatBorderColor);
}
</style>
