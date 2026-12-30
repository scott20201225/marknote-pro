<template>
  <git-desktop v-if="workbench === 'git'" />
  <div
    v-else
    class="editor-container"
    :class="{
      'drawio-open': currentFile?.isDrawing === true,
      'mindmap-open': currentFile?.isMindMap === true,
      'kdbx-open': currentFile?.isKdbx === true,
      'terminal-open': currentFile?.isTerminal === true,
      'code-file-open': currentFile?.isCodeFile === true,
      'pdf-open': currentFile?.isPdf === true,
      'editor-opaque': !frostedGlass
    }"
  >
    <title-bar
      :project="projectTree"
      :pathname="pathname"
      :filename="filename"
      :active="windowActive"
      :word-count="drawioFile || mindMapFile || pdfFile || currentFile?.isKdbx || currentFile?.isTerminal || currentFile?.isPdf ? null : wordCount"
      :platform="platform"
      :is-saved="isSaved"
    >
      <template #tabs>
        <div
          v-if="init"
          class="editor-tab-shell title-no-drag"
          :class="{ 'has-tab-scroll-controls': tabScrollState.show }"
        >
          <button
            v-if="tabScrollState.show"
            class="editor-tab-scroll-button editor-tab-scroll-button-left"
            type="button"
            :disabled="!tabScrollState.canLeft"
            @click="scrollEditorTabs('left')"
          >
            <el-icon :size="14">
              <ArrowLeft />
            </el-icon>
          </button>
          <tabs ref="tabsRef" @scroll-state-change="updateTabScrollState" />
          <button
            v-if="tabScrollState.show"
            class="editor-tab-scroll-button editor-tab-scroll-button-right"
            type="button"
            :disabled="!tabScrollState.canRight"
            @click="scrollEditorTabs('right')"
          >
            <el-icon :size="14">
              <ArrowRight />
            </el-icon>
          </button>
        </div>
      </template>
    </title-bar>

    <div v-if="!init" class="editor-placeholder" />
    <div v-else class="editor-body">
      <side-bar mode="rail" />

      <div class="editor-workspace-shell">
        <div class="editor-workspace-upper">
          <side-bar mode="panel" />

          <div class="editor-middle">
            <div class="editor-stage">
              <recent
                v-if="!hasCurrentFile && !currentFile?.isDrawing && !currentFile?.isMindMap && !currentFile?.isKdbx && !currentFile?.isTerminal && !currentFile?.isCodeFile && !currentFile?.isPdf"
              />
              <editor-with-tabs
                v-if="hasMarkdownFile"
                :markdown="markdown"
                :cursor="cursor"
                :muya-index-cursor="muyaIndexCursor"
                :source-code="sourceCode"
                :text-direction="textDirection"
                :platform="platform"
              />
              <normal-code
                v-if="currentFile?.isCodeFile === true"
                :key="currentFile.id"
                :file="currentFile"
              />
              <!-- Keep Drawio mounted so its BrowserViews survive tab switches, but
                   never let its absolute surface cover the Markdown editor. -->
              <drawio v-show="currentFile?.isDrawing === true" />
              <mind-map v-show="currentFile?.isMindMap === true" />
              <pdf-view v-show="currentFile?.isPdf === true" />
              <kdbx v-if="currentFile?.isKdbx === true" />
              <terminal-view v-show="currentFile?.isTerminal === true" :file="currentFile" />
            </div>
            <kdbx-create-dialog />
            <kdbx-share-import-modal />
            <command-palette />
            <export-setting-dialog />
            <move-node-dialog />
            <rename />
            <import-modal />
            <create-share-modal />
            <remote-share-modal />
            <qr-code-modal />
          </div>
        </div>

        <git-desktop
          v-if="showGitDrawer"
          embedded-drawer
          :style="{ height: `${gitDrawerHeight}px` }"
        />

        <status-bar
          :project="projectTree"
          :current-file="currentFile"
          :word-count="drawioFile || mindMapFile || pdfFile || currentFile?.isKdbx || currentFile?.isTerminal || currentFile?.isPdf ? null : wordCount"
        />
      </div>
    </div>
  </div>
  <switch-git-workspace-modal />
  <workspace-migration-modal />
  <about-dialog />
  <mark-share-device-picker-modal />
  <mark-share-drop-radar />
  <mark-share-incoming-modal />
  <mark-share-transfer-toast />
</template>

<script setup lang="ts">
import { computed, watch, nextTick, onMounted, onBeforeUnmount, ref } from 'vue'
import { ArrowLeft, ArrowRight } from '@element-plus/icons-vue'
import { useMainStore } from '@/store'
import { storeToRefs } from 'pinia'
import { addStyles, addThemeStyle, addCustomStyle, type AddStylesOptions } from '@/util/theme'
import Recent from '@/components/recent/index.vue'
import EditorWithTabs from '@/components/editorWithTabs/index.vue'
import NormalCode from '@/components/editorWithTabs/normalCode.vue'
import Tabs from '@/components/editorWithTabs/tabs.vue'
import TitleBar from '@/components/titleBar/index.vue'
import StatusBar from '@/components/statusBar/index.vue'
import SideBar from '@/components/sideBar/index.vue'
import AboutDialog from '@/components/about/index.vue'
import CommandPalette from '@/components/commandPalette/index.vue'
import ExportSettingDialog from '@/components/exportSettings/index.vue'
import MoveNodeDialog from '@/components/moveNode/index.vue'
import Rename from '@/components/rename/index.vue'
import ImportModal from '@/components/import/index.vue'
import CreateShareModal from '@/components/lanShare/createShareModal.vue'
import RemoteShareModal from '@/components/lanShare/remoteShareModal.vue'
import QrCodeModal from '@/components/lanShare/qrCodeModal.vue'
import MarkShareDevicePickerModal from '@/components/markShare/MarkShareDevicePickerModal.vue'
import MarkShareDropRadar from '@/components/markShare/MarkShareDropRadar.vue'
import MarkShareIncomingModal from '@/components/markShare/MarkShareIncomingModal.vue'
import MarkShareTransferToast from '@/components/markShare/MarkShareTransferToast.vue'
import SwitchGitWorkspaceModal from '@/components/workspaceMigration/switchGitWorkspaceModal.vue'
import WorkspaceMigrationModal from '@/components/workspaceMigration/workspaceMigrationModal.vue'
import GitDesktop from '@/components/gitDesktop/index.vue'
import TerminalView from '@/components/terminal/index.vue'
import Drawio from '@/components/drawio/index.vue'
import MindMap from '@/components/mindmap/index.vue'
import PdfView from '@/components/pdf/index.vue'
import Kdbx from '@/components/kdbx/index.vue'
import KdbxCreateDialog from '@/components/kdbx/createDialog.vue'
import KdbxShareImportModal from '@/components/kdbx/KdbxShareImportModal.vue'
import bus from '@/bus'
import { DEFAULT_STYLE } from '@/config'
import { useLayoutStore } from '@/store/layout'
import { useListenForMainStore } from '@/store/listenForMain'
import { usePreferencesStore } from '@/store/preferences'
import { useEditorStore } from '@/store/editor'
import { useCommandCenterStore } from '@/store/commandCenter'
import { useProjectStore } from '@/store/project'
import { useAutoUpdatesStore } from '@/store/autoUpdates'
import { useNotificationStore } from '@/store/notification'
import { useHostOverlayStore, type NativeSurfaceKey } from '@/store/overlay'
import { useMarkShareStore } from '@/store/markShare'
import { getDrawioConfiguration } from '@/util/drawioConfiguration'
import { getMindMapConfiguration } from '@/util/mindmapConfiguration'
import { getPdfConfiguration } from '@/util/pdfConfiguration'
import { isNoteAreaName, findNoteFolderByPath, getNoteNodeKind } from '@/util/noteWorkspace'

const mainStore = useMainStore()
const editorStore = useEditorStore()
const preferencesStore = usePreferencesStore()
const layoutStore = useLayoutStore()
const projectStore = useProjectStore()
const listenForMainStore = useListenForMainStore()
const autoUpdateStore = useAutoUpdatesStore()
const commandCenterStore = useCommandCenterStore()
const notificationStore = useNotificationStore()
const hostOverlayStore = useHostOverlayStore()
const markShareStore = useMarkShareStore()

const timer = ref<ReturnType<typeof setTimeout> | null>(null)
const workspacePrompted = ref(false)
const tabsRef = ref<{ scrollTabs: (direction: 'left' | 'right') => void } | null>(null)
const tabScrollState = ref({
  show: false,
  canLeft: false,
  canRight: false
})
const workbench = ref<'note' | 'git'>('note')
const drawioFile = ref<{ filePath: string; title: string } | null>(null)
const mindMapFile = ref<{ filePath: string; title: string } | null>(null)
const pdfFile = ref<{ filePath: string; title: string } | null>(null)
const lastGestureScale = ref(1)

const { windowActive, platform, init } = storeToRefs(mainStore)
const { sourceCode, theme, customCss, textDirection, language, frostedGlass } = storeToRefs(preferencesStore)
const { projectTree, moveDialogVisible } = storeToRefs(projectStore)
const { currentFile } = storeToRefs(editorStore)
const { hasOverlay } = storeToRefs(hostOverlayStore)
const { showGitDrawer, gitDrawerHeight } = storeToRefs(layoutStore)

const pathname = computed(() => currentFile.value?.pathname)
const filename = computed(() => currentFile.value?.filename)
const isSaved = computed(() => currentFile.value?.isSaved)
// `markdown` is read by `<editor-with-tabs>` whose prop is `required: true`.
// In template space we render that subtree only when `hasCurrentFile` is set,
// but vue-tsc can't see through the v-if guard — coalesce to '' so the prop
// type is `string`. The `<editor-with-tabs>` mount is still gated.
const markdown = computed<string>(() => currentFile.value?.markdown ?? '')
const cursor = computed(() => currentFile.value?.cursor)
const wordCount = computed(() => currentFile.value?.wordCount)
// `muyaIndexCursor` is loosely typed as `unknown` on the editor store; the
// downstream prop expects `Object | undefined`. Cast at the boundary.
const muyaIndexCursor = computed<Record<string, unknown> | undefined>(
  () => currentFile.value?.muyaIndexCursor as Record<string, unknown> | undefined
)

const hasCurrentFile = computed<boolean>(() => {
  return (
    currentFile.value?.markdown !== undefined &&
    !currentFile.value?.isDrawing &&
    !currentFile.value?.isMindMap &&
    !currentFile.value?.isKdbx &&
    !currentFile.value?.isTerminal &&
    !currentFile.value?.isPdf
  )
})

const hasMarkdownFile = computed<boolean>(() => {
  return hasCurrentFile.value && !currentFile.value?.isCodeFile
})

const workspaceSelectionRequired = computed<boolean>(() => {
  return (
    init.value &&
    preferencesStore.preferenceLoaded &&
    !preferencesStore.defaultDirectoryToOpen &&
    !projectTree.value
  )
})

const updateTabScrollState = (state: { show: boolean; canLeft: boolean; canRight: boolean }) => {
  tabScrollState.value = state
}

const scrollEditorTabs = (direction: 'left' | 'right') => {
  tabsRef.value?.scrollTabs(direction)
}

const applyWindowZoomDelta = (direction: 'in' | 'out'): void => {
  window.electron.ipcRenderer.send('mt::window-zoom-delta', direction)
}

const hasZoomModifier = (event: KeyboardEvent | WheelEvent): boolean => {
  return platform.value === 'darwin' ? event.metaKey : event.ctrlKey
}

const handleWindowZoomWheel = (event: WheelEvent): void => {
  if (!hasZoomModifier(event) && !event.ctrlKey) return

  event.preventDefault()
  applyWindowZoomDelta(event.deltaY < 0 ? 'in' : 'out')
}

const handleWindowZoomGestureStart = (event: Event): void => {
  const gestureEvent = event as Event & { scale?: number }
  lastGestureScale.value = gestureEvent.scale ?? 1
}

const handleWindowZoomGestureChange = (event: Event): void => {
  const gestureEvent = event as Event & { scale?: number }
  const scale = gestureEvent.scale ?? 1
  const diff = scale - lastGestureScale.value
  if (Math.abs(diff) < 0.03) return

  event.preventDefault()
  applyWindowZoomDelta(diff > 0 ? 'in' : 'out')
  lastGestureScale.value = scale
}

const applyGitPanelState = (
  nextMode: 'fullscreen' | 'drawer',
  nextVisible: boolean,
  updateModePreference = false
): void => {
  if (updateModePreference) {
    preferencesStore.SET_SINGLE_PREFERENCE({ type: 'gitPanelMode', value: nextMode })
  }
  if (!nextVisible) {
    layoutStore.TOGGLE_GIT_DRAWER(false)
    workbench.value = 'note'
    return
  }
  if (nextMode === 'fullscreen') {
    layoutStore.TOGGLE_GIT_DRAWER(false)
    workbench.value = 'git'
    drawioFile.value = null
    mindMapFile.value = null
    pdfFile.value = null
    window.electron.ipcRenderer.send('mt::drawio::hide')
    window.electron.ipcRenderer.send('mt::mindmap::hide')
    window.electron.ipcRenderer.send('mt::pdf::hide')
  } else {
    workbench.value = 'note'
    layoutStore.TOGGLE_GIT_DRAWER(true)
  }
}

const handleWorkbenchSwitch = (event: Event): void => {
  const target = (event as CustomEvent).detail
  const mode: 'fullscreen' | 'drawer' =
    preferencesStore.gitPanelMode === 'fullscreen' ? 'fullscreen' : 'drawer'
  if (target === 'git') {
    applyGitPanelState(mode, true)
    return
  }
  if (target === 'note' || target === 'editor') {
    applyGitPanelState(mode, false)
  }
}

watch(
  () => preferencesStore.gitPanelMode,
  (mode) => {
    if (mode === 'fullscreen' && showGitDrawer.value) {
      layoutStore.TOGGLE_GIT_DRAWER(false)
      workbench.value = 'git'
      drawioFile.value = null
      mindMapFile.value = null
      pdfFile.value = null
      window.electron.ipcRenderer.send('mt::drawio::hide')
      window.electron.ipcRenderer.send('mt::mindmap::hide')
      window.electron.ipcRenderer.send('mt::pdf::hide')
    } else if (mode === 'drawer' && workbench.value === 'git') {
      workbench.value = 'note'
      layoutStore.TOGGLE_GIT_DRAWER(true)
    }
  }
)

const openDrawio = (_event: unknown, payload: { filePath: string; title: string }): void => {
  editorStore.OPEN_DRAWIO_TAB(payload)
  drawioFile.value = payload
}

const openMindMap = (_event: unknown, payload: { filePath: string; title: string }): void => {
  mindMapFile.value = payload
  editorStore.OPEN_MINDMAP_TAB(payload)
  if (payload?.filePath) {
    projectStore.SELECT_NOTE_PATH(window.path.dirname(payload.filePath))
  }
}

const openKdbx = (_event: unknown, payload: { filePath: string; title: string }): void => {
  editorStore.OPEN_KDBX_TAB(payload)
  if (payload.filePath) projectStore.SELECT_NOTE_PATH(window.path.dirname(payload.filePath))
}

const closeDrawio = (_event: unknown, payload?: { filePath?: string }): void => {
  if (payload?.filePath && payload.filePath !== currentFile.value?.pathname) return
  drawioFile.value = null
  if (currentFile.value?.isDrawing) {
    editorStore.FORCE_CLOSE_TAB(currentFile.value)
  }
}

const closeMindMap = (_event: unknown, payload?: { filePath?: string }): void => {
  if (payload?.filePath && payload.filePath !== currentFile.value?.pathname) return
  mindMapFile.value = null
  if (currentFile.value?.isMindMap) {
    editorStore.FORCE_CLOSE_TAB(currentFile.value)
  }
}

const openPdf = (_event: unknown, payload: { filePath: string; title: string }): void => {
  editorStore.OPEN_PDF_TAB(payload)
  pdfFile.value = payload
  if (payload.filePath) projectStore.SELECT_NOTE_PATH(window.path.dirname(payload.filePath))
}

const closePdf = (_event: unknown, payload?: { filePath?: string }): void => {
  if (payload?.filePath && payload.filePath !== currentFile.value?.pathname) return
  pdfFile.value = null
  if (currentFile.value?.isPdf) {
    editorStore.FORCE_CLOSE_TAB(currentFile.value)
  }
}

// Watchers
watch(theme, (value, oldValue) => {
  if (value !== oldValue) {
    addThemeStyle(value)
  }
})

watch(customCss, (value, oldValue) => {
  if (value !== oldValue) {
    addCustomStyle({
      customCss: value
    })
  }
})

watch(
  [language, theme, frostedGlass, () => preferencesStore.preferenceLoaded],
  ([value, _theme, _frosted, preferenceLoaded]) => {
    if (!preferenceLoaded || !value) return
    nextTick(() => {
      void window.electron.ipcRenderer.invoke('mt::drawio::configure', getDrawioConfiguration())
      void window.electron.ipcRenderer.invoke('mt::mindmap::configure', getMindMapConfiguration())
      void window.electron.ipcRenderer.invoke('mt::pdf::configure', getPdfConfiguration())
    })
  }
)

watch([currentFile, () => preferencesStore.preferenceLoaded, workbench], ([file, preferenceLoaded, currentWorkbench]) => {
  window.electron.ipcRenderer.send('mt::drawio-menu-mode', !!file?.isDrawing)
  window.electron.ipcRenderer.send('mt::mindmap-menu-mode', !!file?.isMindMap)
  window.electron.ipcRenderer.send('mt::pdf-menu-mode', !!file?.isPdf)
  window.electron.ipcRenderer.send('mt::kdbx-menu-mode', !!file?.isKdbx)
  window.electron.ipcRenderer.send('mt::terminal-menu-mode', currentWorkbench === 'note' && !!file?.isTerminal)
  if (file?.isDrawing) {
    mindMapFile.value = null
    window.electron.ipcRenderer.send('mt::mindmap::hide')
    pdfFile.value = null
    window.electron.ipcRenderer.send('mt::pdf::hide')
    // A restored drawing tab can become current before persisted preferences
    // finish loading. Wait for them so the first frame URL is never built from
    // the default language/theme.
    if (!preferenceLoaded) return
    if (drawioFile.value?.filePath !== file.pathname) {
      void window.electron.ipcRenderer.invoke(
        'mt::drawio::open',
        file.pathname,
        getDrawioConfiguration()
      )
    }
    return
  }

  if (file?.isMindMap) {
    drawioFile.value = null
    window.electron.ipcRenderer.send('mt::drawio::hide')
    pdfFile.value = null
    window.electron.ipcRenderer.send('mt::pdf::hide')
    if (!preferenceLoaded) return
    if (mindMapFile.value?.filePath !== file.pathname) {
      void window.electron.ipcRenderer.invoke(
        'mt::mindmap::open',
        file.pathname,
        getMindMapConfiguration()
      )
    }
    return
  }

  if (file?.isPdf) {
    drawioFile.value = null
    window.electron.ipcRenderer.send('mt::drawio::hide')
    mindMapFile.value = null
    window.electron.ipcRenderer.send('mt::mindmap::hide')
    if (!preferenceLoaded) return
    void window.electron.ipcRenderer.invoke('mt::pdf::configure', getPdfConfiguration())
    if (pdfFile.value?.filePath !== file.pathname) {
      void window.electron.ipcRenderer.invoke(
        'mt::pdf::open',
        file.pathname,
        getPdfConfiguration()
      )
    }
    return
  }

  if (file?.isKdbx) {
    drawioFile.value = null
    mindMapFile.value = null
    pdfFile.value = null
    window.electron.ipcRenderer.send('mt::drawio::hide')
    window.electron.ipcRenderer.send('mt::mindmap::hide')
    window.electron.ipcRenderer.send('mt::pdf::hide')
    void window.electron.ipcRenderer.invoke('mt::kdbx::open', file.pathname)
    return
  }

  // Native Draw.io/MindMap/PDF BrowserViews are independent of v-show. Always
  // hide all overlays when the active tab becomes Markdown or empty.
  drawioFile.value = null
  window.electron.ipcRenderer.send('mt::drawio::hide')
  mindMapFile.value = null
  window.electron.ipcRenderer.send('mt::mindmap::hide')
  pdfFile.value = null
  window.electron.ipcRenderer.send('mt::pdf::hide')
})

watch(
  moveDialogVisible,
  (visible) => {
    if (visible) hostOverlayStore.showOverlay('move-node-dialog')
    else hostOverlayStore.hideOverlay('move-node-dialog')
  },
  { immediate: true }
)

// Native BrowserViews always sit above the renderer's DOM. Temporarily freeze
// them with a screenshot whenever a host modal OR an overlapping top-level popup
// (ElMessage toast, notification, popover, dropdown, tooltip) sits above them,
// then restore each affected view immediately once the popup closes.
interface NativeSurfaceSpec {
  key: NativeSurfaceKey
  selector: string
  captureChannel: 'mt::github-desktop::capture-snapshot' | 'mt::mindmap::capture-snapshot' | 'mt::drawio::capture-snapshot' | 'mt::pdf::capture-snapshot'
  hideChannel: 'mt::github-desktop::hide' | 'mt::mindmap::hide' | 'mt::drawio::hide' | 'mt::pdf::hide'
}

const ALL_NATIVE_SURFACE_SPECS: NativeSurfaceSpec[] = [
  {
    key: 'githubDesktop',
    selector: '.github-desktop-surface',
    captureChannel: 'mt::github-desktop::capture-snapshot',
    hideChannel: 'mt::github-desktop::hide'
  },
  {
    key: 'mindmap',
    selector: '.mindmap-surface',
    captureChannel: 'mt::mindmap::capture-snapshot',
    hideChannel: 'mt::mindmap::hide'
  },
  {
    key: 'drawio',
    selector: '.drawio-surface',
    captureChannel: 'mt::drawio::capture-snapshot',
    hideChannel: 'mt::drawio::hide'
  },
  {
    key: 'pdf',
    selector: '.pdf-surface',
    captureChannel: 'mt::pdf::capture-snapshot',
    hideChannel: 'mt::pdf::hide'
  }
]

const getActiveNativeSurfaceSpecs = (): NativeSurfaceSpec[] => {
  const specs: NativeSurfaceSpec[] = []
  if (workbench.value === 'git' || showGitDrawer.value) {
    specs.push(ALL_NATIVE_SURFACE_SPECS[0])
  }
  if (workbench.value === 'note') {
    if (currentFile.value?.isMindMap) specs.push(ALL_NATIVE_SURFACE_SPECS[1])
    else if (currentFile.value?.isDrawing) specs.push(ALL_NATIVE_SURFACE_SPECS[2])
    else if (currentFile.value?.isPdf) specs.push(ALL_NATIVE_SURFACE_SPECS[3])
  }
  return specs
}

let isSyncingNativeSurfaces = false
let syncNativeSurfacesQueued = false
const suppressedNativeSurfaces = new Set<NativeSurfaceKey>()

const applyNativeSurfaceSuppressionOnce = async (): Promise<void> => {
  const activeSpecs = getActiveNativeSurfaceSpecs()
  const desired = new Set<NativeSurfaceKey>()

  if (hasOverlay.value) {
    for (const spec of activeSpecs) {
      desired.add(spec.key)
    }
  } else {
    for (const spec of activeSpecs) {
      if (hostOverlayStore.domSuppressedSurfaces.has(spec.key)) {
        desired.add(spec.key)
      }
    }
  }

  const toSuppress = activeSpecs.filter(
    (spec) => desired.has(spec.key) && !suppressedNativeSurfaces.has(spec.key)
  )
  const toResume = ALL_NATIVE_SURFACE_SPECS.filter(
    (spec) => suppressedNativeSurfaces.has(spec.key) && !desired.has(spec.key)
  )

  if (toResume.length > 0) {
    for (const spec of toResume) {
      suppressedNativeSurfaces.delete(spec.key)
    }
    const resumedKeys = toResume.map((spec) => spec.key)
    nextTick(() => {
      window.dispatchEvent(new CustomEvent('marknotepro:resume-native-editor', { detail: { surfaces: resumedKeys } }))
      window.dispatchEvent(new CustomEvent('marktextpro:resume-native-editor', { detail: { surfaces: resumedKeys } }))
      window.requestAnimationFrame(() => {
        for (const spec of toResume) {
          const surface = document.querySelector<HTMLElement>(spec.selector)
          if (surface) surface.style.backgroundImage = ''
        }
      })
    })
  }

  if (toSuppress.length > 0) {
    const snapshots = await Promise.all(
      toSuppress.map(async (spec) => ({
        spec,
        snapshot: await window.electron.ipcRenderer.invoke(spec.captureChannel).catch(() => null)
      }))
    )

    const stillDesired = new Set<NativeSurfaceKey>()
    for (const spec of getActiveNativeSurfaceSpecs()) {
      if (hasOverlay.value || hostOverlayStore.domSuppressedSurfaces.has(spec.key)) {
        stillDesired.add(spec.key)
      }
    }

    for (const item of snapshots) {
      if (!stillDesired.has(item.spec.key)) continue
      suppressedNativeSurfaces.add(item.spec.key)
      if (item.snapshot) {
        const surface = document.querySelector<HTMLElement>(item.spec.selector)
        if (surface) {
          surface.style.backgroundImage = `url(${item.snapshot})`
          surface.style.backgroundPosition = 'top left'
          surface.style.backgroundSize = '100% 100%'
          surface.style.backgroundRepeat = 'no-repeat'
        }
      }
      window.electron.ipcRenderer.send(item.spec.hideChannel)
    }
  }
}

const syncNativeSurfaceSuppression = async (): Promise<void> => {
  if (isSyncingNativeSurfaces) {
    syncNativeSurfacesQueued = true
    return
  }
  isSyncingNativeSurfaces = true
  try {
    do {
      syncNativeSurfacesQueued = false
      await applyNativeSurfaceSuppressionOnce()
    } while (syncNativeSurfacesQueued)
  } finally {
    isSyncingNativeSurfaces = false
  }
}

const activeNativeSurfaceKey = computed(() => {
  const mode = workbench.value === 'git' ? 'git-full' : showGitDrawer.value ? 'git-drawer' : workbench.value
  const keys = getActiveNativeSurfaceSpecs().map((spec) => spec.key).join(',')
  return `${mode}|${keys}`
})

watch(
  [hasOverlay, () => hostOverlayStore.domSuppressedSurfaces, activeNativeSurfaceKey],
  () => {
    void syncNativeSurfaceSuppression()
  },
  { deep: true, flush: 'post' }
)

watch(
  workspaceSelectionRequired,
  (required) => {
    if (!required) {
      workspacePrompted.value = false
      return
    }

    if (workspacePrompted.value) return
    workspacePrompted.value = true
    nextTick(() => {
      projectStore.ASK_FOR_OPEN_PROJECT()
    })
  },
  { immediate: true }
)

const setupDragDropHandler = (): void => {
  const isNativeOrNonImportView = (): boolean => {
    return (
      workbench.value === 'git' ||
      !!currentFile.value?.isDrawing ||
      !!currentFile.value?.isMindMap ||
      !!currentFile.value?.isPdf ||
      !!currentFile.value?.isKdbx ||
      !!currentFile.value?.isTerminal
    )
  }

  const isSidebarTextEditing = (e: DragEvent): boolean => {
    if (projectStore.renameCache) return true
    const target = e.target as HTMLElement | null
    const active = document.activeElement as HTMLElement | null
    return !!(
      target?.closest('input.rename, input.new-input') ||
      active?.closest('input.rename, input.new-input')
    )
  }

  const onDragEnter = (e: DragEvent): void => {
    if (!e.dataTransfer || !e.dataTransfer.types.length) return
    const types = Array.from(e.dataTransfer.types)
    if (types.includes('application/x-markshare-paths')) {
      if (isSidebarTextEditing(e)) return
      e.preventDefault()
      markShareStore.showDragRadar(markShareStore.dragRadarPaths, false)
      return
    }
    if (types.includes('Files')) {
      markShareStore.showDragRadar(markShareStore.dragRadarPaths, true)
    }
  }

  const onDragOver = (e: DragEvent): void => {
    if (!e.dataTransfer || !e.dataTransfer.types.length) return

    if (e.dataTransfer.types.indexOf('application/x-markshare-paths') >= 0) {
      if (isSidebarTextEditing(e)) return
      e.preventDefault()
      e.dataTransfer.dropEffect = 'copy'
      markShareStore.showDragRadar(markShareStore.dragRadarPaths, false)
      return
    }

    if (e.dataTransfer.types.indexOf('Files') >= 0) {
      markShareStore.showDragRadar(markShareStore.dragRadarPaths, true)

      const targetEl = e.target as HTMLElement | null
      const inMarkShareRadar = !!targetEl?.closest('.ms-radar-float')
      const inKdbxDropZone = !!targetEl?.closest('.kdbx-qr-dropzone, .kdbx-batch-dropzone')

      if (inMarkShareRadar) {
        e.preventDefault()
        e.dataTransfer.dropEffect = 'copy'
        return
      }

      if (inKdbxDropZone) {
        return
      }

      if (isNativeOrNonImportView()) {
        // Keep drag active across Draw.io / MindMap / PDF / KDBX / Terminal / GitHub
        // without opening the Markdown import modal.
        e.preventDefault()
        e.dataTransfer.dropEffect = 'copy'
        return
      }

      if (
        e.dataTransfer.items.length === 1 &&
        e.dataTransfer.items[0]!.type.indexOf('image') > -1
      ) {
        // Let Muya editor insert dropped single images cleanly
      } else {
        e.preventDefault()
        if (timer.value) {
          clearTimeout(timer.value)
        }
        timer.value = setTimeout(() => {
          bus.emit('importDialog', false)
        }, 300)
        bus.emit('importDialog', true)
      }
      e.dataTransfer.dropEffect = 'copy'
    } else if (e.dataTransfer.types.indexOf('text/uri-list') >= 0) {
      // A web-link / web-image drag (e.g. an <img> dragged from a browser).
    } else {
      e.stopPropagation()
      e.dataTransfer.dropEffect = 'none'
    }
  }

  const onDragLeave = (e: DragEvent): void => {
    if (e.relatedTarget === null) {
      markShareStore.scheduleHideDragRadar(150)
    }
  }

  const onDragFinish = (): void => {
    markShareStore.scheduleHideDragRadar(120)
  }

  window.addEventListener('dragenter', onDragEnter, true)
  window.addEventListener('dragover', onDragOver, true)
  window.addEventListener('dragleave', onDragLeave, true)
  window.addEventListener('drop', onDragFinish, true)
  window.addEventListener('dragend', onDragFinish, true)
}
onMounted(() => {
  window.addEventListener('marknotepro:switch-workbench', handleWorkbenchSwitch)
  window.electron.ipcRenderer.on('mt::drawio::opened', openDrawio)
  window.electron.ipcRenderer.on('mt::drawio::closed', closeDrawio)
  window.electron.ipcRenderer.on('mt::mindmap::opened', openMindMap)
  window.electron.ipcRenderer.on('mt::mindmap::closed', closeMindMap)
  window.electron.ipcRenderer.on('mt::kdbx::opened', openKdbx)
  window.electron.ipcRenderer.on('mt::pdf::opened', openPdf)
  window.electron.ipcRenderer.on('mt::pdf::closed', closePdf)
  const unsubscribeFastNote = window.electron.ipcRenderer.on('mt::fast-note-created', () => {
    if (workbench.value !== 'note') {
      handleWorkbenchSwitch(new CustomEvent('marknotepro:switch-workbench', { detail: 'note' }))
    }
    setTimeout(() => {
      bus.emit('editor-focus')
    }, 80)
  })
  cleanups.push(unsubscribeFastNote)

  const unsubscribeToggleGitMode = window.electron.ipcRenderer.on('mt::github-desktop::toggle-panel-mode', () => {
    const nextMode: 'fullscreen' | 'drawer' =
      preferencesStore.gitPanelMode === 'fullscreen' ? 'drawer' : 'fullscreen'
    applyGitPanelState(nextMode, true, true)
  })
  cleanups.push(unsubscribeToggleGitMode)
  window.electron.ipcRenderer.on('mt::drawio::autosave-changed', (_event, enabled) => {
    window.electron.ipcRenderer.send('mt::drawio-autosave-changed', enabled)
  })
  window.electron.ipcRenderer.send('mt::drawio-menu-mode', !!currentFile.value?.isDrawing)
  window.electron.ipcRenderer.send('mt::mindmap-menu-mode', !!currentFile.value?.isMindMap)
  window.electron.ipcRenderer.send('mt::pdf-menu-mode', !!currentFile.value?.isPdf)
  window.electron.ipcRenderer.send('mt::kdbx-menu-mode', !!currentFile.value?.isKdbx)
  window.electron.ipcRenderer.send('mt::terminal-menu-mode', workbench.value === 'note' && !!currentFile.value?.isTerminal)
  window.addEventListener('wheel', handleWindowZoomWheel, { capture: true, passive: false })
  window.addEventListener('gesturestart', handleWindowZoomGestureStart)
  window.addEventListener('gesturechange', handleWindowZoomGestureChange)

  if (window.marknotepro?.initialState) {
    preferencesStore.SET_USER_PREFERENCE(window.marknotepro.initialState)
  }

  ;(window as unknown as { getTargetPartitionDir?: () => string | null }).getTargetPartitionDir = () => {
    const rootPath = projectStore.projectTree?.pathname
      ? window.path.normalize(projectStore.projectTree.pathname)
      : null
    if (!rootPath) return null

    const isAreaPath = (targetPath: string | null | undefined): boolean => {
      if (!targetPath) return false
      const normalized = window.path.normalize(targetPath)
      if (normalized === rootPath) return false
      const isChild =
        typeof window.fileUtils?.isChildOfDirectory === 'function'
          ? window.fileUtils.isChildOfDirectory(rootPath, normalized)
          : normalized.startsWith(rootPath) && normalized !== rootPath
      if (!isChild) return false

      const folder = findNoteFolderByPath(projectStore.projectTree, normalized)
      if (folder) {
        return getNoteNodeKind(folder, rootPath) === 'area'
      }
      return isNoteAreaName(window.path.basename(normalized))
    }

    // 1. 优先检查侧边栏当前激活项（用户点击的目录或文件）
    const activeItem = projectStore.activeItem
    if (activeItem?.pathname) {
      const activePath = window.path.normalize(activeItem.pathname)
      if (activeItem.isDirectory) {
        if (isAreaPath(activePath)) return activePath
        // 用户明确点击了非分区目录（如根目录、分区组、附件等），视为未选定分区
        return null
      } else {
        const parentDir = window.path.dirname(activePath)
        if (isAreaPath(parentDir)) return parentDir
        return null
      }
    }

    // 2. 检查当前选中的笔记/分区路径
    const selectedPath = projectStore.selectedNotePath
    if (selectedPath) {
      const normalizedSelected = window.path.normalize(selectedPath)
      if (isAreaPath(normalizedSelected)) return normalizedSelected
      const parentDir = window.path.dirname(normalizedSelected)
      if (isAreaPath(parentDir)) return parentDir
      return null
    }

    // 3. 回退检查当前打开的思维导图/文档所在目录是否属于分区
    if (currentFile.value?.pathname) {
      const parentDir = window.path.dirname(window.path.normalize(currentFile.value.pathname))
      if (isAreaPath(parentDir)) return parentDir
    }

    return null
  }

  // Register critical window/editor IPC listeners first so the renderer can't
  // miss bootstrap/close events while slower async init work is still pending.
  mainStore.LISTEN_WIN_STATUS()
  layoutStore.LISTEN_FOR_LAYOUT()
  listenForMainStore.LISTEN_FOR_EDIT()
  preferencesStore.LISTEN_FOR_VIEW()
  listenForMainStore.LISTEN_FOR_SHOW_DIALOG()
  listenForMainStore.LISTEN_FOR_PARAGRAPH_INLINE_STYLE()
  projectStore.LISTEN_FOR_UPDATE_PROJECT()
  projectStore.LISTEN_FOR_LOAD_PROJECT()
  projectStore.LISTEN_FOR_SIDEBAR_CONTEXT_MENU()
  autoUpdateStore.LISTEN_FOR_UPDATE()
  preferencesStore.ASK_FOR_USER_PREFERENCE()
  preferencesStore.LISTEN_TOGGLE_VIEW()
  editorStore.LISTEN_SCREEN_SHOT()
  editorStore.LISTEN_FOR_CLOSE()
  editorStore.LISTEN_FOR_DRAWIO_STATE()
  editorStore.LISTEN_FOR_MINDMAP_STATE()
  editorStore.LISTEN_FOR_KDBX_STATE()
  editorStore.LISTEN_FOR_PDF_STATE()
  editorStore.LISTEN_FOR_SAVE_AS()
  editorStore.LISTEN_FOR_MOVE_TO()
  editorStore.LISTEN_FOR_SAVE()
  editorStore.LISTEN_FOR_SET_PATHNAME()
  editorStore.LISTEN_FOR_BOOTSTRAP_WINDOW()
  editorStore.LISTEN_FOR_SAVE_CLOSE()
  editorStore.LISTEN_FOR_RENAME()
  editorStore.LISTEN_FOR_SET_LINE_ENDING()
  editorStore.LISTEN_FOR_SET_ENCODING()
  editorStore.LISTEN_FOR_SET_FINAL_NEWLINE()
  editorStore.LISTEN_FOR_NEW_TAB()
  editorStore.LISTEN_FOR_CLOSE_TAB()
  editorStore.LISTEN_FOR_TAB_CYCLE()
  editorStore.LISTEN_FOR_SWITCH_TABS()
  editorStore.LISTEN_FOR_PRINT_SERVICE_CLEARUP()
  editorStore.LISTEN_FOR_EXPORT_SUCCESS()
  editorStore.LISTEN_FOR_FILE_CHANGE()
  editorStore.LISTEN_WINDOW_ZOOM()
  editorStore.LISTEN_FOR_RELOAD_IMAGES()
  editorStore.LISTEN_FOR_CONTEXT_MENU()
  editorStore.LISTEN_FOR_STATE_REPLACE()

  // module: notification
  notificationStore.listenForNotification()

  void markShareStore.init()
  setupDragDropHandler()

  void commandCenterStore.LISTEN_COMMAND_CENTER_BUS().catch((error) => {
    console.error('Failed to initialize command center', error)
  })

  nextTick(() => {
    // `initialState` from bootstrap carries nullable URL params (string|null);
    // `addStyles` requires non-null `theme` / `codeFontFamily` strings.
    // Coalesce against DEFAULT_STYLE for every nullable field.
    const init = window.marknotepro?.initialState
    const style: AddStylesOptions = {
      theme: init?.theme ?? DEFAULT_STYLE.theme,
      codeFontFamily: init?.codeFontFamily ?? DEFAULT_STYLE.codeFontFamily,
      codeFontSize: init?.codeFontSize ?? DEFAULT_STYLE.codeFontSize,
      hideScrollbar: init?.hideScrollbar ?? DEFAULT_STYLE.hideScrollbar
    }
    addStyles(style)
  })

  const isElementVisibleForOverlay = (el: HTMLElement): boolean => {
    if (el.style.display === 'none' || el.classList.contains('is-hidden')) return false
    const style = window.getComputedStyle(el)
    return style.display !== 'none' && style.visibility !== 'hidden'
  }

  const rectsOverlap = (
    a: { left: number; top: number; right: number; bottom: number },
    b: DOMRect
  ): boolean => {
    return a.left < b.right && a.right > b.left && a.top < b.bottom && a.bottom > b.top
  }

  const checkDomOverlays = (): void => {
    const hasVisibleModalOverlay = Array.from(
      document.querySelectorAll<HTMLElement>('.el-overlay, .el-dialog, .el-message-box, dialog[open]')
    ).some((el) => isElementVisibleForOverlay(el))

    if (hasVisibleModalOverlay) {
      hostOverlayStore.showOverlay('dom-safety-overlay')
    } else {
      hostOverlayStore.hideOverlay('dom-safety-overlay')
    }

    const activeSpecs = getActiveNativeSurfaceSpecs()
    if (!activeSpecs.length || hasVisibleModalOverlay) {
      hostOverlayStore.setDomSuppressedSurfaces(new Set())
      return
    }

    const surfaceRects = activeSpecs
      .map((spec) => ({
        key: spec.key,
        rect: document.querySelector<HTMLElement>(spec.selector)?.getBoundingClientRect()
      }))
      .filter((entry): entry is { key: NativeSurfaceKey; rect: DOMRect } =>
        !!entry.rect && entry.rect.width > 0 && entry.rect.height > 0
      )

    if (!surfaceRects.length) {
      hostOverlayStore.setDomSuppressedSurfaces(new Set())
      return
    }

    const nextSuppressed = new Set<NativeSurfaceKey>()
    const floatingPopups = document.querySelectorAll<HTMLElement>(
      '.el-popper:not([aria-hidden="true"]):not([role="tooltip"]), .context-menu'
    )

    for (const popup of floatingPopups) {
      if (!isElementVisibleForOverlay(popup)) continue
      const r = popup.getBoundingClientRect()
      if (r.width <= 0 || r.height <= 0) continue

      const paddedRect = {
        left: r.left - 4,
        right: r.right + 4,
        top: r.top - 4,
        bottom: r.bottom + 4
      }

      for (const entry of surfaceRects) {
        if (rectsOverlap(paddedRect, entry.rect)) {
          nextSuppressed.add(entry.key)
        }
      }
    }

    hostOverlayStore.setDomSuppressedSurfaces(nextSuppressed)
  }

  let domOverlayRaf = 0
  const scheduleCheckDomOverlays = (): void => {
    if (domOverlayRaf) return
    domOverlayRaf = window.requestAnimationFrame(() => {
      domOverlayRaf = 0
      checkDomOverlays()
    })
  }

  const domOverlayObserver = new MutationObserver(scheduleCheckDomOverlays)
  domOverlayObserver.observe(document.body, {
    childList: true,
    subtree: true,
    attributes: true,
    attributeFilter: ['style', 'class', 'aria-hidden']
  })

  cleanups.push(() => {
    if (domOverlayRaf) window.cancelAnimationFrame(domOverlayRaf)
    domOverlayObserver.disconnect()
  })
})

const cleanups: Array<() => void> = []

onBeforeUnmount(() => {
  cleanups.forEach((fn) => fn())
  window.removeEventListener('marknotepro:switch-workbench', handleWorkbenchSwitch)
  window.electron.ipcRenderer.removeAllListeners('mt::drawio::opened')
  window.electron.ipcRenderer.removeAllListeners('mt::drawio::closed')
  window.electron.ipcRenderer.removeAllListeners('mt::mindmap::opened')
  window.electron.ipcRenderer.removeAllListeners('mt::kdbx::opened')
  window.electron.ipcRenderer.removeAllListeners('mt::pdf::opened')
  window.electron.ipcRenderer.removeAllListeners('mt::pdf::closed')
  window.electron.ipcRenderer.removeAllListeners('mt::fast-note-created')
  window.electron.ipcRenderer.removeAllListeners('mt::mindmap::closed')
  window.electron.ipcRenderer.removeAllListeners('mt::drawio::autosave-changed')
  window.electron.ipcRenderer.removeAllListeners('mt::drawio::state')
  window.electron.ipcRenderer.removeAllListeners('mt::mindmap::state')
  window.electron.ipcRenderer.removeAllListeners('mt::kdbx::state')
  window.electron.ipcRenderer.removeAllListeners('mt::pdf::state')
  window.removeEventListener('wheel', handleWindowZoomWheel, true)
  window.removeEventListener('gesturestart', handleWindowZoomGestureStart)
  window.removeEventListener('gesturechange', handleWindowZoomGestureChange)
  ;(window as unknown as { getTargetPartitionDir?: () => string | null }).getTargetPartitionDir = undefined
})
</script>

<style scoped>
.editor-placeholder,
.editor-container {
  display: flex;
  flex-direction: column;
  position: absolute;
  width: 100vw;
  height: 100vh;
  top: 0;
  left: 0;
  right: 0;
  bottom: 0;
}
.editor-body {
  display: flex;
  flex-direction: row;
  flex: 1;
  min-height: 0;
  width: 100%;
  overflow: hidden;
}
.editor-workspace-shell {
  display: flex;
  flex-direction: column;
  flex: 1;
  min-width: 0;
  height: 100%;
  overflow: hidden;
}
.editor-workspace-upper {
  display: flex;
  flex-direction: row;
  flex: 1;
  min-height: 0;
  width: 100%;
  overflow: hidden;
}
.editor-container {
  --editor-surround-bg: color-mix(in srgb, var(--sideBarBgColor) 74%, transparent);
  --editor-card-bg: color-mix(in srgb, var(--editorBgColor) 78%, transparent);
}
.editor-container.editor-opaque {
  --editor-surround-bg: var(--sideBarBgColor);
  --editor-card-bg: var(--editorBgColor);
}
.editor-container .hide {
  z-index: -1;
  opacity: 0;
  position: absolute;
  left: -10000px;
}
.editor-placeholder {
  flex: 1;
  width: 100%;
  background: var(--editor-surround-bg, color-mix(in srgb, var(--sideBarBgColor) 74%, transparent));
}
.editor-middle {
  display: flex;
  flex-direction: column;
  flex: 1;
  min-width: 0;
  max-width: 100%;
  height: 100%;
  position: relative;
  overflow: hidden;
  background: transparent;
  & > .editor {
    flex: 1;
  }
}

.editor-stage {
  position: relative;
  flex: 1;
  min-height: 0;
  display: flex;
  flex-direction: column;
  overflow: hidden;
}

.editor-tab-shell {
  display: grid;
  grid-template-columns: 0 minmax(0, 1fr) 0;
  align-items: center;
  flex: 1 1 auto;
  width: 100%;
  max-width: 100%;
  min-width: 0;
  height: var(--tabBarHeight, 40px);
  padding: 0;
  box-sizing: border-box;
  user-select: none;
  overflow: hidden;
  background: transparent;
  box-shadow: none;
}

.editor-tab-shell.has-tab-scroll-controls {
  grid-template-columns: 28px minmax(0, 1fr) 28px;
  gap: 2px;
}

.editor-tab-shell :deep(.editor-tabs) {
  grid-column: 2;
  width: 100%;
  min-width: 0;
  max-width: 100%;
  box-shadow: none;
}

.editor-tab-scroll-button {
  -webkit-app-region: no-drag;
  width: 24px;
  height: 24px;
  margin: 0 auto;
  padding: 0;
  border: none;
  border-radius: 7px;
  background: transparent;
  color: var(--editorColor60);
  display: flex;
  align-items: center;
  justify-content: center;
  cursor: pointer;
  z-index: 2;
  transition: background-color 0.14s ease, color 0.14s ease;
}

.editor-tab-scroll-button-left {
  grid-column: 1;
}

.editor-tab-scroll-button-right {
  grid-column: 3;
}

.editor-tab-scroll-button:hover:not(:disabled) {
  color: var(--editorColor80);
  background: color-mix(in srgb, var(--editorColor) 7%, transparent);
}

.editor-tab-scroll-button:disabled {
  color: var(--editorColor30);
  opacity: 0.45;
  cursor: default;
}
</style>
