<template>
  <div
    class="github-desktop-shell"
    :class="{
      'is-osx': isOsx,
      'editor-opaque': !frostedGlass,
      'is-embedded-drawer': embeddedDrawer
    }"
  >
    <div v-if="isOsx && !embeddedDrawer" class="github-desktop-title-drag-region" />
    <div
      v-if="embeddedDrawer"
      class="github-desktop-drawer-resize-handle"
      @mousedown.prevent="startDrawerResize"
    />
    <div
      ref="surfaceRef"
      class="github-desktop-surface"
    />
  </div>
</template>

<script setup lang="ts">
import { nextTick, onBeforeUnmount, onMounted, ref, watch } from 'vue'
import { storeToRefs } from 'pinia'
import { ElMessage } from 'element-plus'
import { useI18n } from 'vue-i18n'
import { usePreferencesStore } from '@/store/preferences'
import { useProjectStore } from '@/store/project'
import { useLayoutStore } from '@/store/layout'
import { useHostOverlayStore } from '@/store/overlay'
import bus from '@/bus'
import { isOsx } from '@/util'
import {
  buildGitHubDesktopLocalePayload,
  buildGitHubDesktopThemePayload
} from '@/util/githubDesktopTheme'
import type {
  GitHubDesktopLocalePayload,
  GitHubDesktopShowOptions,
  GitHubDesktopThemePayload
} from '@shared/types/ipc'

const props = withDefaults(defineProps<{
  embeddedDrawer?: boolean
}>(), {
  embeddedDrawer: false
})

const { t } = useI18n()
const surfaceRef = ref<HTMLDivElement | null>(null)
const preferencesStore = usePreferencesStore()
const projectStore = useProjectStore()
const layoutStore = useLayoutStore()
const hostOverlayStore = useHostOverlayStore()
const { language, theme, zoom, frostedGlass } = storeToRefs(preferencesStore)
let boundsSyncAnimationFrame = 0
let surfaceResizeObserver: ResizeObserver | null = null
let isUnmounted = false
let activeDrawerResizeCleanup: (() => void) | null = null

const getCurrentWindowZoomFactor = (): number => {
  const currentZoom = window.electron.webFrame.getZoomFactor()
  if (typeof currentZoom === 'number' && currentZoom > 0) return currentZoom
  return typeof zoom.value === 'number' && zoom.value > 0 ? zoom.value : 1
}

const getPreferredWindowZoomFactor = (): number => {
  return typeof zoom.value === 'number' && zoom.value > 0 ? zoom.value : getCurrentWindowZoomFactor()
}

const getBounds = () => {
  const rect = surfaceRef.value?.getBoundingClientRect()
  if (!rect) return null
  const zoomFactor = getCurrentWindowZoomFactor()
  const inset = props.embeddedDrawer ? 1 : 0
  return {
    x: (rect.left + inset) * zoomFactor,
    y: (rect.top + inset) * zoomFactor,
    width: Math.max(1, rect.width - inset * 2) * zoomFactor,
    height: Math.max(1, rect.height - inset * 2) * zoomFactor
  }
}

const syncBounds = (options?: { borderRadius?: number; bringToFront?: boolean }): void => {
  if (isUnmounted) return
  const bounds = getBounds()
  if (!bounds) return
  window.electron.ipcRenderer.send('mt::github-desktop::set-bounds', bounds, options)
}

const syncBoundsDuringZoom = (duration = 220): void => {
  if (boundsSyncAnimationFrame) {
    window.cancelAnimationFrame(boundsSyncAnimationFrame)
  }

  const startedAt = window.performance.now()
  const step = (): void => {
    if (isUnmounted) {
      boundsSyncAnimationFrame = 0
      return
    }
    syncBounds()
    if (window.performance.now() - startedAt < duration) {
      boundsSyncAnimationFrame = window.requestAnimationFrame(step)
    } else {
      boundsSyncAnimationFrame = 0
    }
  }

  boundsSyncAnimationFrame = window.requestAnimationFrame(step)
}

const showGitHubDesktop = async(
  overrideBounds?: { x: number; y: number; width: number; height: number },
  overrideBorderRadius?: number
): Promise<void> => {
  await nextTick()
  if (
    isUnmounted ||
    hostOverlayStore.hasOverlay ||
    hostOverlayStore.domSuppressedSurfaces.has('githubDesktop')
  ) {
    return
  }
  const bounds = overrideBounds ?? getBounds()
  if (!bounds) return
  const options: GitHubDesktopShowOptions = {
    bounds,
    borderRadius: overrideBorderRadius,
    zoomFactor: getPreferredWindowZoomFactor(),
    themePayload: readGitHubDesktopThemePayload(),
    localePayload: readGitHubDesktopLocalePayload()
  }
  await window.electron.ipcRenderer.invoke('mt::github-desktop::show', options)
}

const readGitHubDesktopThemePayload = (): GitHubDesktopThemePayload =>
  buildGitHubDesktopThemePayload({
    theme: theme.value,
    frostedGlass: frostedGlass.value === true,
    embeddedDrawer: props.embeddedDrawer
  })

const syncGitHubDesktopTheme = async(): Promise<void> => {
  await nextTick()
  window.requestAnimationFrame(() => {
    window.electron.ipcRenderer.send('mt::github-desktop::theme-update', readGitHubDesktopThemePayload())
  })
}

const readGitHubDesktopLocalePayload = (locale = language.value): GitHubDesktopLocalePayload =>
  buildGitHubDesktopLocalePayload(locale)

const syncGitHubDesktopLocale = async(locale = language.value): Promise<void> => {
  await nextTick()
  window.electron.ipcRenderer.send('mt::github-desktop::locale-update', readGitHubDesktopLocalePayload(locale))
}

const switchToNote = (): void => {
  if (props.embeddedDrawer) {
    layoutStore.TOGGLE_GIT_DRAWER(false)
    return
  }
  window.dispatchEvent(new CustomEvent('marknotepro:switch-workbench', { detail: 'note' }))
}

const syncWorkspaceRepoIfAvailable = (): void => {
  const workspacePath = projectStore.projectTree?.pathname
  if (workspacePath) {
    window.electron.ipcRenderer.send('mt::github-desktop::select-repository-by-path', workspacePath)
  }
}

const startDrawerResize = (event: MouseEvent): void => {
  if (!props.embeddedDrawer) return
  activeDrawerResizeCleanup?.()
  const startY = event.clientY
  const startHeight = layoutStore.gitDrawerHeight

  const onMove = (moveEvent: MouseEvent): void => {
    const delta = startY - moveEvent.clientY
    layoutStore.SET_GIT_DRAWER_HEIGHT(startHeight + delta, false)
  }

  const finishResize = (): void => {
    document.removeEventListener('mousemove', onMove)
    document.removeEventListener('mouseup', finishResize)
    window.removeEventListener('blur', finishResize)
    if (activeDrawerResizeCleanup === finishResize) {
      activeDrawerResizeCleanup = null
    }
    layoutStore.SET_GIT_DRAWER_HEIGHT(layoutStore.gitDrawerHeight, true)
  }

  activeDrawerResizeCleanup = finishResize
  document.addEventListener('mousemove', onMove)
  document.addEventListener('mouseup', finishResize)
  window.addEventListener('blur', finishResize)
}

const commitWorkspaceSwitch = async(
  normalizedWorkspacePath: string,
  options: { switchToNote: boolean; showMessage: boolean }
): Promise<void> => {
  await window.fileUtils.ensureDir(normalizedWorkspacePath)
  preferencesStore.SET_SINGLE_PREFERENCE({
    type: 'defaultDirectoryToOpen',
    value: normalizedWorkspacePath
  })
  window.electron.ipcRenderer.send('mt::reload-workspace', normalizedWorkspacePath)
  if (options.switchToNote) {
    window.dispatchEvent(new CustomEvent('marknotepro:switch-workbench', { detail: 'note' }))
  }
  if (options.showMessage) {
    const msg = t('workspaceMigration.workspaceSwitched')
    if (options.switchToNote) {
      ElMessage.success(msg)
    } else {
      window.electron.ipcRenderer.send('mt::github-desktop::toast', { type: 'success', message: msg })
    }
  }
}

const setWorkspacePath = async(
  workspacePath: string,
  options: { switchToNote: boolean; showMessage: boolean }
): Promise<void> => {
  const previousWorkspacePath =
    preferencesStore.defaultDirectoryToOpen || projectStore.projectTree?.pathname || ''
  const normalizedWorkspacePath = window.path.normalize(workspacePath)

  if (previousWorkspacePath) {
    const normPrev = window.path.normalize(previousWorkspacePath)
    if (normPrev !== normalizedWorkspacePath) {
      try {
        const [prevInfo, targetInfo] = await Promise.all([
          window.electron.ipcRenderer.invoke('mt::workspace-migration:inspect', normPrev),
          window.electron.ipcRenderer.invoke(
            'mt::workspace-migration:inspect',
            normalizedWorkspacePath
          )
        ])
        if (prevInfo?.exists && !prevInfo.hasGit && prevInfo.fileCount > 0 && targetInfo?.hasGit) {
          bus.emit('WORKSPACE::open-migration-prompt', {
            sourceDir: normPrev,
            targetDir: normalizedWorkspacePath,
            fromGitDesktopSilent: true,
            pendingSwitch: {
              targetWorkbench: options.switchToNote ? 'note' : undefined,
              showMessage: true
            }
          })
          return
        }
      } catch {
        // ignore inspect error
      }
    }
  }

  await commitWorkspaceSwitch(normalizedWorkspacePath, options)
}

const applyWorkspacePath = async(_event: unknown, workspacePath: string): Promise<void> => {
  await setWorkspacePath(workspacePath, { switchToNote: true, showMessage: true })
}

const applyWorkspacePathSilently = async(_event: unknown, workspacePath: string): Promise<void> => {
  await setWorkspacePath(workspacePath, { switchToNote: false, showMessage: false })
}

const resumeAfterHostOverlay = (event?: Event): void => {
  const surfaces = (event as CustomEvent<{ surfaces?: string[] }> | undefined)?.detail?.surfaces
  if (Array.isArray(surfaces) && !surfaces.includes('githubDesktop')) return
  void showGitHubDesktop().then(() => {
    if (isUnmounted) return
    if (surfaceRef.value) surfaceRef.value.style.backgroundImage = ''
  })
}

const handleWindowResize = (): void => {
  syncBounds()
}

const ipcCleanups: Array<() => void> = []

onMounted(() => {
  showGitHubDesktop().then(() => {
    if (isUnmounted) return
    void syncGitHubDesktopTheme()
    void syncGitHubDesktopLocale(language.value)
    syncWorkspaceRepoIfAvailable()
  })
  ipcCleanups.push(
    window.electron.ipcRenderer.on('mt::github-desktop::switch-to-note', switchToNote),
    window.electron.ipcRenderer.on('mt::github-desktop::workspace-selected', applyWorkspacePath),
    window.electron.ipcRenderer.on(
      'mt::github-desktop::workspace-selected-silent',
      applyWorkspacePathSilently
    )
  )
  window.addEventListener('resize', handleWindowResize)
  if (typeof ResizeObserver !== 'undefined' && surfaceRef.value) {
    surfaceResizeObserver = new ResizeObserver(() => {
      syncBounds()
    })
    surfaceResizeObserver.observe(surfaceRef.value)
  }
  window.addEventListener('marknotepro:resume-native-editor', resumeAfterHostOverlay)
  window.addEventListener('marktextpro:resume-native-editor', resumeAfterHostOverlay)
  bus.on('language-changed', handleLanguageChanged)
})

watch(() => projectStore.projectTree?.pathname, () => {
  syncWorkspaceRepoIfAvailable()
})

watch([theme, frostedGlass], () => {
  syncGitHubDesktopTheme()
})

watch(zoom, () => {
  void nextTick(() => {
    syncBoundsDuringZoom()
  })
})

watch(language, (locale) => {
  syncGitHubDesktopLocale(locale)
})

const handleLanguageChanged = (locale?: unknown): void => {
  if (typeof locale === 'string') {
    syncGitHubDesktopLocale(locale)
  } else {
    syncGitHubDesktopLocale()
  }
}

onBeforeUnmount(() => {
  isUnmounted = true
  activeDrawerResizeCleanup?.()
  if (surfaceResizeObserver) {
    surfaceResizeObserver.disconnect()
    surfaceResizeObserver = null
  }
  if (surfaceRef.value) surfaceRef.value.style.backgroundImage = ''
  if (boundsSyncAnimationFrame) {
    window.cancelAnimationFrame(boundsSyncAnimationFrame)
    boundsSyncAnimationFrame = 0
  }
  window.removeEventListener('resize', handleWindowResize)
  window.removeEventListener('marknotepro:resume-native-editor', resumeAfterHostOverlay)
  window.removeEventListener('marktextpro:resume-native-editor', resumeAfterHostOverlay)
  bus.off('language-changed', handleLanguageChanged)
  while (ipcCleanups.length > 0) {
    ipcCleanups.pop()?.()
  }
  window.electron.ipcRenderer.send('mt::github-desktop::hide')
})
</script>

<style scoped>
.github-desktop-shell {
  position: fixed;
  inset: 0;
  min-width: 0;
  min-height: 0;
  overflow: hidden;
  background: transparent;
  --editor-surround-bg: color-mix(in srgb, var(--sideBarBgColor) 74%, transparent);
  --editor-card-bg: color-mix(in srgb, var(--editorBgColor) 78%, transparent);
}

.github-desktop-shell.is-embedded-drawer {
  position: relative;
  inset: auto;
  width: 100%;
  flex-shrink: 0;
  background: transparent;
}

.github-desktop-drawer-resize-handle {
  position: absolute;
  top: 0;
  left: 0;
  right: 0;
  height: 6px;
  cursor: ns-resize;
  z-index: 5;
}

.github-desktop-drawer-resize-handle:hover {
  background: color-mix(in srgb, var(--themeColor) 40%, transparent);
}

.github-desktop-shell.editor-opaque {
  --editor-surround-bg: var(--sideBarBgColor);
  --editor-card-bg: var(--editorBgColor);
}

.github-desktop-surface {
  position: absolute;
  inset: 0;
  min-width: 0;
  min-height: 0;
}

.github-desktop-shell.is-osx:not(.is-embedded-drawer) .github-desktop-surface {
  top: var(--titleBarHeight);
}

.github-desktop-shell.is-embedded-drawer .github-desktop-surface {
  top: 8px;
  left: 4px;
  right: 8px;
  bottom: 0;
  box-sizing: border-box;
  border-radius: 12px;
  border: 1px solid color-mix(in srgb, var(--editorColor) 8%, transparent);
  box-shadow: 0 0 0 40px var(--editor-surround-bg);
  overflow: hidden;
  background: var(--editor-card-bg);
}

.github-desktop-title-drag-region {
  position: fixed;
  top: 0;
  right: 0;
  left: 0;
  height: var(--titleBarHeight);
  z-index: 2;
  background: var(--editor-surround-bg, color-mix(in srgb, var(--sideBarBgColor) 74%, transparent));
  user-select: none;
  -webkit-app-region: drag;
  app-region: drag;
}
</style>
