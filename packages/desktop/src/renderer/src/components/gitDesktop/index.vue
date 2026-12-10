<template>
  <div class="github-desktop-shell" :class="{ 'is-osx': isOsx, 'editor-opaque': !frostedGlass }">
    <div v-if="isOsx" class="github-desktop-title-drag-region" />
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
import bus from '@/bus'
import { isOsx } from '@/util'
import type {
  GitHubDesktopLocalePayload,
  GitHubDesktopShowOptions,
  GitHubDesktopThemePayload
} from '@shared/types/ipc'

const { t } = useI18n()
const surfaceRef = ref<HTMLDivElement | null>(null)
const preferencesStore = usePreferencesStore()
const projectStore = useProjectStore()
const { language, theme, zoom, frostedGlass } = storeToRefs(preferencesStore)
let boundsSyncAnimationFrame = 0
let surfaceResizeObserver: ResizeObserver | null = null

const GITHUB_DESKTOP_THEME_VARIABLES = [
  'themeColor',
  'themeColor10',
  'themeColor20',
  'themeColor30',
  'themeColor40',
  'themeColor50',
  'selectionColor',
  'editorColor',
  'editorColor80',
  'editorColor60',
  'editorColor50',
  'editorColor40',
  'editorColor30',
  'editorColor10',
  'editorBgColor',
  'sideBarBgColor',
  'sideBarItemHoverBgColor',
  'itemBgColor',
  'floatBgColor',
  'floatHoverColor',
  'floatBorderColor',
  'inputBgColor',
  'tableBorderColor',
  'iconColor',
  'deleteColor',
  'buttonPrimaryFontColor'
] as const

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
  return {
    x: rect.left * zoomFactor,
    y: rect.top * zoomFactor,
    width: rect.width * zoomFactor,
    height: rect.height * zoomFactor
  }
}

const syncBounds = (): void => {
  const bounds = getBounds()
  if (!bounds) return
  window.electron.ipcRenderer.send('mt::github-desktop::set-bounds', bounds)
}

const syncBoundsDuringZoom = (duration = 220): void => {
  if (boundsSyncAnimationFrame) {
    window.cancelAnimationFrame(boundsSyncAnimationFrame)
  }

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

const showGitHubDesktop = async(): Promise<void> => {
  await nextTick()
  const bounds = getBounds()
  if (!bounds) return
  const options: GitHubDesktopShowOptions = {
    bounds,
    zoomFactor: getPreferredWindowZoomFactor(),
    themePayload: readGitHubDesktopThemePayload(),
    localePayload: readGitHubDesktopLocalePayload()
  }
  await window.electron.ipcRenderer.invoke('mt::github-desktop::show', options)
}

const readGitHubDesktopThemePayload = (): GitHubDesktopThemePayload => {
  const style = window.getComputedStyle(document.documentElement)
  const colors: Record<string, string> = {}
  for (const name of GITHUB_DESKTOP_THEME_VARIABLES) {
    const value = style.getPropertyValue(`--${name}`).trim()
    if (value) {
      colors[name] = value
    }
  }

  return {
    theme: theme.value,
    isDark: document.body.classList.contains('dark'),
    frostedGlass: frostedGlass.value !== false,
    colors
  }
}

const syncGitHubDesktopTheme = async(): Promise<void> => {
  await nextTick()
  window.requestAnimationFrame(() => {
    window.electron.ipcRenderer.send('mt::github-desktop::theme-update', readGitHubDesktopThemePayload())
  })
}

const readGitHubDesktopLocalePayload = (locale = language.value): GitHubDesktopLocalePayload => ({
  language: locale
})

const syncGitHubDesktopLocale = async(locale = language.value): Promise<void> => {
  await nextTick()
  window.electron.ipcRenderer.send('mt::github-desktop::locale-update', readGitHubDesktopLocalePayload(locale))
}

const switchToNote = (): void => {
  window.dispatchEvent(new CustomEvent('marknotepro:switch-workbench', { detail: 'note' }))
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

const resumeAfterHostOverlay = (): void => {
  void showGitHubDesktop().then(() => {
    if (surfaceRef.value) surfaceRef.value.style.backgroundImage = ''
  })
}

onMounted(() => {
  showGitHubDesktop()
    .then(async() => {
      await syncGitHubDesktopTheme()
      await syncGitHubDesktopLocale(language.value)
    })
    .catch(() => {})
  window.electron.ipcRenderer.on('mt::github-desktop::switch-to-note', switchToNote)
  window.electron.ipcRenderer.on('mt::github-desktop::workspace-selected', applyWorkspacePath)
  window.electron.ipcRenderer.on('mt::github-desktop::workspace-selected-silent', applyWorkspacePathSilently)
  window.addEventListener('resize', syncBounds)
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
  if (surfaceResizeObserver) {
    surfaceResizeObserver.disconnect()
    surfaceResizeObserver = null
  }
  if (surfaceRef.value) surfaceRef.value.style.backgroundImage = ''
  if (boundsSyncAnimationFrame) {
    window.cancelAnimationFrame(boundsSyncAnimationFrame)
    boundsSyncAnimationFrame = 0
  }
  window.removeEventListener('resize', syncBounds)
  window.removeEventListener('marknotepro:resume-native-editor', resumeAfterHostOverlay)
  window.removeEventListener('marktextpro:resume-native-editor', resumeAfterHostOverlay)
  bus.off('language-changed', handleLanguageChanged)
  window.electron.ipcRenderer.removeAllListeners('mt::github-desktop::switch-to-note')
  window.electron.ipcRenderer.removeAllListeners('mt::github-desktop::workspace-selected')
  window.electron.ipcRenderer.removeAllListeners('mt::github-desktop::workspace-selected-silent')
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

.github-desktop-shell.is-osx .github-desktop-surface {
  top: var(--titleBarHeight);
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
