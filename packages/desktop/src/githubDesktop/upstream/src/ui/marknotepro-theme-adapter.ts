import * as ipcRenderer from '../lib/ipc-renderer'

const SUPPORTED_LANGUAGES = [
  'de',
  'en',
  'es',
  'fr',
  'it',
  'ja',
  'ko',
  'pt',
  'tr',
  'zh-CN',
  'zh-TW'
] as const

type SupportedLanguage = typeof SUPPORTED_LANGUAGES[number]

interface MarkNoteProActionTranslations {
  readonly note: string
  readonly setWorkspace: string
}

type ActionKey = keyof MarkNoteProActionTranslations

interface MarkNoteProThemePayload {
  readonly theme: string
  readonly isDark: boolean
  readonly frostedGlass?: boolean
  readonly embeddedDrawer?: boolean
  readonly colors: Record<string, string>
}

interface MarkNoteProLocalePayload {
  readonly language: string
  readonly actions?: MarkNoteProActionTranslations
  readonly internalText?: Record<string, string>
}

const STYLE_ID = 'marknotepro-github-desktop-theme'
const ACTIONS_ID = 'marknotepro-github-desktop-actions'
const MENU_OBSERVER_ID = 'marknotepro-menu-observer-installed'
const INTERNAL_I18N_OBSERVER_ID = 'marknotepro-internal-i18n-observer-installed'
const DEFAULT_THEME_PAYLOAD: MarkNoteProThemePayload = {
  theme: 'marknotepro-default',
  isDark: false,
  colors: {}
}

interface InternalTextNodeState {
  original: string
  lastTranslated: string
}

const internalTextNodes = new WeakMap<Text, InternalTextNodeState>()
const TRANSLATABLE_ATTRIBUTES = ['title', 'aria-label', 'placeholder'] as const

let currentLanguage: SupportedLanguage = 'zh-CN'
let currentActions: MarkNoteProActionTranslations = {
  note: 'Return to Workspace',
  setWorkspace: 'Set current repository as notes workspace'
}
let currentInternalText: Record<string, string> = {}

const ORIGINAL_ATTRIBUTE_PREFIX = 'data-marknotepro-original-'
const LAST_TRANSLATED_ATTRIBUTE_PREFIX = 'data-marknotepro-last-translated-'

const formatLocalizedRelativeTime = (
  value: number,
  unit: Intl.RelativeTimeFormatUnit
): string | null => {
  try {
    return new Intl.RelativeTimeFormat(currentLanguage, {
      numeric: 'auto'
    }).format(value, unit)
  } catch {
    return null
  }
}

const normalizeLanguage = (language: string | undefined): SupportedLanguage => {
  if (language && SUPPORTED_LANGUAGES.includes(language as SupportedLanguage)) {
    return language as SupportedLanguage
  }
  return 'en'
}

const t = (key: keyof MarkNoteProActionTranslations): string => currentActions[key]

const sanitize = (value: string | undefined, fallback: string): string => {
  const color = value?.trim()
  return color ? color.replace(/[{};]/g, '') : fallback
}

const getColor = (
  payload: MarkNoteProThemePayload,
  name: string,
  lightFallback: string,
  darkFallback: string = lightFallback
): string => sanitize(payload.colors[name], payload.isDark ? darkFallback : lightFallback)

const toRgbaColor = (color: string, alpha: number): string => {
  const c = color.trim()
  const clamped = Math.max(0, Math.min(1, alpha))
  if (c.startsWith('#')) {
    const hex = c.slice(1)
    if (hex.length === 3 || hex.length === 4) {
      const r = parseInt(hex[0] + hex[0], 16)
      const g = parseInt(hex[1] + hex[1], 16)
      const b = parseInt(hex[2] + hex[2], 16)
      if (!Number.isNaN(r) && !Number.isNaN(g) && !Number.isNaN(b)) {
        return `rgba(${r}, ${g}, ${b}, ${clamped})`
      }
    } else if (hex.length === 6 || hex.length === 8) {
      const r = parseInt(hex.slice(0, 2), 16)
      const g = parseInt(hex.slice(2, 4), 16)
      const b = parseInt(hex.slice(4, 6), 16)
      if (!Number.isNaN(r) && !Number.isNaN(g) && !Number.isNaN(b)) {
        return `rgba(${r}, ${g}, ${b}, ${clamped})`
      }
    }
  }
  const rgbMatch = c.match(/rgba?\(\s*(\d+)\s*,\s*(\d+)\s*,\s*(\d+)/i)
  if (rgbMatch) {
    return `rgba(${rgbMatch[1]}, ${rgbMatch[2]}, ${rgbMatch[3]}, ${clamped})`
  }
  return `color-mix(in srgb, ${c} ${Math.round(clamped * 100)}%, transparent)`
}

const getAdapterCss = (payload: MarkNoteProThemePayload): string => {
  const isFrosted = payload.frostedGlass === true
  const isMac = typeof process !== 'undefined' && process.platform === 'darwin'
  const background = getColor(payload, 'editorBgColor', '#ffffff', '#24292e')
  const sideBarBackground = getColor(payload, 'sideBarBgColor', '#f2f2f2', '#232323')
  const panel = getColor(payload, 'itemBgColor', '#f6f8fa', '#2f363d')
  const toolbar = getColor(payload, 'editorBgColor', '#ffffff', '#24292e')
  const surroundBg = isFrosted ? toRgbaColor(sideBarBackground, 0.74) : sideBarBackground
  const surfaceBg = isFrosted ? toRgbaColor(background, 0.78) : background
  const hover = getColor(payload, 'floatHoverColor', '#f3f4f6', '#3a3f4b')
  const hoverTranslucent = isFrosted ? toRgbaColor(hover, 0.55) : hover
  const railHoverBg = payload.isDark ? 'rgba(255, 255, 255, 0.07)' : 'rgba(0, 0, 0, 0.06)'
  const border = getColor(payload, 'floatBorderColor', '#d0d7de', '#444c56')
  const hairlineBorder = payload.isDark ? 'rgba(255, 255, 255, 0.08)' : 'rgba(0, 0, 0, 0.08)'
  const cardBorder = isFrosted ? hairlineBorder : border
  const layerBg = isFrosted
    ? (payload.isDark ? 'rgba(255, 255, 255, 0.04)' : 'rgba(0, 0, 0, 0.03)')
    : panel
  const toolbarBg = isFrosted
    ? (payload.isDark ? 'rgba(255, 255, 255, 0.03)' : 'rgba(255, 255, 255, 0.14)')
    : toolbar
  const contrastBorder = getColor(payload, 'editorColor30', '#8c959f', '#6e7681')
  const text = getColor(payload, 'editorColor', '#24292f', '#c9d1d9')
  const textStrong = getColor(payload, 'editorColor80', '#1f2328', '#f0f3f6')
  const textSecondary = getColor(payload, 'editorColor60', '#57606a', '#8b949e')
  const textMuted = getColor(payload, 'editorColor40', '#6e7781', '#6e7681')
  const accent = getColor(payload, 'themeColor', '#0969da', '#58a6ff')
  const accentSoft = getColor(payload, 'themeColor20', 'rgba(9, 105, 218, 0.16)', 'rgba(88, 166, 255, 0.18)')
  const accentSofter = getColor(payload, 'themeColor10', 'rgba(9, 105, 218, 0.08)', 'rgba(88, 166, 255, 0.10)')
  const selection = getColor(payload, 'selectionColor', accentSoft, accentSoft)
  const selectedTranslucent = isFrosted ? toRgbaColor(selection, payload.isDark ? 0.26 : 0.20) : selection
  const selectedActiveTranslucent = isFrosted ? toRgbaColor(accent, payload.isDark ? 0.28 : 0.22) : accentSoft
  const input = getColor(payload, 'inputBgColor', '#ffffff', '#1f242b')
  const inputBg = isFrosted ? toRgbaColor(input, payload.isDark ? 0.45 : 0.68) : input
  const floatBgBase = getColor(payload, 'floatBgColor', '#ffffff', '#262b31')
  const floatPanelBg = isFrosted ? toRgbaColor(floatBgBase, 0.95) : floatBgBase
  const floatBackdropCss = isFrosted
    ? 'backdrop-filter: blur(22px) saturate(1.5) !important;\n  -webkit-backdrop-filter: blur(22px) saturate(1.5) !important;'
    : 'backdrop-filter: none !important;\n  -webkit-backdrop-filter: none !important;'
  const dialogBackdropCss = isFrosted
    ? 'backdrop-filter: blur(24px) saturate(1.5) !important;\n  -webkit-backdrop-filter: blur(24px) saturate(1.5) !important;'
    : 'backdrop-filter: none !important;\n  -webkit-backdrop-filter: none !important;'
  const deleteColor = getColor(payload, 'deleteColor', '#cf222e', '#ff7b72')

  return `
:root,
body,
body.theme-light,
body.theme-dark {
  --marknotepro-github-action-rail-width: 45px;
  --background-color: transparent;
  --box-background-color: transparent;
  --box-alt-background-color: transparent;
  --box-skeleton-background-color: transparent;
  --box-border-color: ${hairlineBorder};
  --box-border-contrast-color: ${contrastBorder};
  --box-border-accent-color: ${accent};
  --box-selected-background-color: ${selectedTranslucent};
  --box-selected-active-background-color: ${selectedActiveTranslucent};
  --box-selected-text-color: ${textStrong};
  --box-hover-background-color: ${hoverTranslucent};
  --box-hover-text-color: ${textStrong};
  --list-item-hover-background-color: ${hoverTranslucent};
  --text-color: ${text};
  --text-secondary-color: ${textSecondary};
  --text-secondary-color-muted: ${textMuted};
  --toolbar-background-color: transparent;
  --toolbar-border-color: ${hairlineBorder};
  --toolbar-text-color: ${text};
  --toolbar-text-secondary-color: ${textSecondary};
  --toolbar-button-color: ${text};
  --toolbar-button-background-color: transparent;
  --toolbar-button-border-color: ${hairlineBorder};
  --toolbar-button-secondary-color: ${textSecondary};
  --toolbar-button-hover-color: ${textStrong};
  --toolbar-button-hover-background-color: ${hoverTranslucent};
  --toolbar-button-hover-border-color: ${hairlineBorder};
  --toolbar-button-focus-background-color: ${hoverTranslucent};
  --toolbar-button-active-color: ${textStrong};
  --toolbar-button-active-background-color: ${layerBg};
  --toolbar-button-active-border-color: ${hairlineBorder};
  --toolbar-button-progress-color: ${accentSofter};
  --toolbar-button-focus-progress-color: ${accentSoft};
  --toolbar-button-hover-progress-color: ${accentSoft};
  --toolbar-dropdown-open-progress-color: ${accentSoft};
  --toolbar-badge-background-color: ${payload.isDark ? 'rgba(255, 255, 255, 0.14)' : 'rgba(0, 0, 0, 0.12)'};
  --toolbar-badge-active-background-color: ${accentSoft};
  --tab-bar-background-color: transparent;
  --tab-bar-active-background-color: transparent;
  --tab-bar-hover-background-color: ${hoverTranslucent};
  --app-menu-button-color: ${text};
  --app-menu-button-hover-color: ${textStrong};
  --app-menu-button-active-color: ${textStrong};
  --app-menu-pane-color: ${text};
  --app-menu-pane-secondary-color: ${textSecondary};
  --app-menu-pane-background-color: ${floatPanelBg};
  --app-menu-divider-color: ${border};
  --app-menu-button-hover-background-color: ${hover};
  --app-menu-button-active-background-color: ${accentSoft};
  --button-background: ${accent};
  --button-hover-background: ${accent};
  --button-text-color: ${getColor(payload, 'buttonPrimaryFontColor', '#ffffff', '#ffffff')};
  --button-focus-border-color: ${accentSoft};
  --secondary-button-background: ${layerBg};
  --secondary-button-hover-background: ${hoverTranslucent};
  --secondary-button-border-color: ${hairlineBorder};
  --secondary-button-hover-border-color: ${contrastBorder};
  --secondary-button-text-color: ${text};
  --link-button-color: ${accent};
  --link-button-hover-color: ${accent};
  --link-button-selected-hover-color: ${accent};
  --scroll-bar-thumb-background-color: ${payload.isDark ? 'rgba(255, 255, 255, 0.2)' : 'rgba(0, 0, 0, 0.2)'};
  --scroll-bar-thumb-background-color-active: ${payload.isDark ? 'rgba(255, 255, 255, 0.45)' : 'rgba(0, 0, 0, 0.45)'};
  --input-background-color: ${inputBg};
  --text-field-background-color: ${inputBg};
  --form-control-background-color: ${inputBg};
  --color-renamed: ${accent};
  --color-deleted: ${deleteColor};
  --diff-border-color: ${hairlineBorder};
  --diff-gutter-color: ${hairlineBorder};
  --diff-gutter-background-color: transparent;
  --diff-empty-row-background-color: transparent;
  --diff-empty-row-gutter-background-color: transparent;
  --diff-hunk-background-color: ${payload.isDark ? 'rgba(130, 152, 184, 0.10)' : 'rgba(9, 105, 218, 0.07)'};
  --diff-hunk-gutter-background-color: ${payload.isDark ? 'rgba(130, 152, 184, 0.14)' : 'rgba(9, 105, 218, 0.11)'};
  --diff-hunk-border-color: ${hairlineBorder};
  --diff-hunk-gutter-color: ${hairlineBorder};
  --diff-add-background-color: ${payload.isDark ? 'rgba(46, 160, 67, 0.15)' : 'rgba(46, 160, 67, 0.12)'};
  --diff-add-gutter-background-color: ${payload.isDark ? 'rgba(46, 160, 67, 0.24)' : 'rgba(46, 160, 67, 0.18)'};
  --diff-add-inner-background-color: ${payload.isDark ? 'rgba(46, 160, 67, 0.34)' : 'rgba(46, 160, 67, 0.28)'};
  --diff-add-border-color: ${payload.isDark ? 'rgba(46, 160, 67, 0.28)' : 'rgba(46, 160, 67, 0.24)'};
  --diff-add-gutter-color: ${payload.isDark ? 'rgba(46, 160, 67, 0.28)' : 'rgba(46, 160, 67, 0.24)'};
  --diff-delete-background-color: ${payload.isDark ? 'rgba(248, 81, 73, 0.15)' : 'rgba(207, 34, 46, 0.11)'};
  --diff-delete-gutter-background-color: ${payload.isDark ? 'rgba(248, 81, 73, 0.24)' : 'rgba(207, 34, 46, 0.17)'};
  --diff-delete-inner-background-color: ${payload.isDark ? 'rgba(248, 81, 73, 0.34)' : 'rgba(207, 34, 46, 0.26)'};
  --diff-delete-border-color: ${payload.isDark ? 'rgba(248, 81, 73, 0.28)' : 'rgba(207, 34, 46, 0.22)'};
  --diff-delete-gutter-color: ${payload.isDark ? 'rgba(248, 81, 73, 0.28)' : 'rgba(207, 34, 46, 0.22)'};
  --diff-hover-background-color: ${accentSoft};
  --diff-selected-background-color: ${selection};
  --diff-add-hover-background-color: ${payload.isDark ? 'rgba(46, 160, 67, 0.26)' : 'rgba(46, 160, 67, 0.22)'};
  --diff-delete-hover-background-color: ${payload.isDark ? 'rgba(248, 81, 73, 0.26)' : 'rgba(207, 34, 46, 0.20)'};
  --box-overflow-shadow-background: transparent;
  --box-overflow-shadow-background-two: none;
  --tooltip-background-color: ${floatPanelBg};
  --tooltip-color: ${textStrong};
  --tooltip-shadow-color: ${payload.isDark ? 'rgba(0, 0, 0, 0.36)' : 'rgba(27, 31, 36, 0.16)'};
  --toolbar-tooltip-background-color: ${floatPanelBg};
  --toolbar-tooltip-shadow-color: ${payload.isDark ? 'rgba(0, 0, 0, 0.36)' : 'rgba(27, 31, 36, 0.16)'};
}

html,
body,
#desktop-app-container,
#desktop-app-chrome {
  background: transparent !important;
  background-color: transparent !important;
}

body.marknotepro-theme-adapted {
  color: ${text};
}

body.marknotepro-theme-adapted #desktop-app-toolbar,
body.marknotepro-theme-adapted #desktop-app-toolbar .toolbar-dropdown:not(.open) > .toolbar-button > button:not(:hover):not(:focus-visible),
body.marknotepro-theme-adapted #desktop-app-toolbar .push-pull-button:not(.open) > button:not(:hover):not(:focus-visible),
body.marknotepro-theme-adapted #repository,
body.marknotepro-theme-adapted #repository-sidebar,
body.marknotepro-theme-adapted .sidebar,
body.marknotepro-theme-adapted .panel,
body.marknotepro-theme-adapted #repository .list:not(.popover-list),
body.marknotepro-theme-adapted #repository .ReactVirtualized__Grid,
body.marknotepro-theme-adapted #repository .ReactVirtualized__Grid__innerScrollContainer,
body.marknotepro-theme-adapted #repository .file-list,
body.marknotepro-theme-adapted #repository .commit-details,
body.marknotepro-theme-adapted #repository .commit-details .fill-window,
body.marknotepro-theme-adapted #repository .commit-details .file-list-header,
body.marknotepro-theme-adapted #repository #expandable-commit-summary,
body.marknotepro-theme-adapted #repository #expandable-commit-summary .commit-summary-header,
body.marknotepro-theme-adapted #repository #expandable-commit-summary .commit-summary-meta,
body.marknotepro-theme-adapted #repository #expandable-commit-summary .ecs-description-text,
body.marknotepro-theme-adapted #repository #compare-view,
body.marknotepro-theme-adapted #repository #compare-view .compare-form,
body.marknotepro-theme-adapted #repository #compare-view .merge-status,
body.marknotepro-theme-adapted #repository .changes-list-container .list-item:not(.selected):not(:hover),
body.marknotepro-theme-adapted #repository .file-list .list-item:not(.selected):not(:hover),
body.marknotepro-theme-adapted #commit-list,
body.marknotepro-theme-adapted #commit-list .commit:not(.selected):not(.highlighted):not(:hover),
body.marknotepro-theme-adapted #history,
body.marknotepro-theme-adapted .changes-list-container,
body.marknotepro-theme-adapted .changes-list-container .header,
body.marknotepro-theme-adapted #commit-summary-and-description,
body.marknotepro-theme-adapted #commit-summary-and-description .commit-message,
body.marknotepro-theme-adapted .diff-container,
body.marknotepro-theme-adapted .diff-container .header,
body.marknotepro-theme-adapted .diff,
body.marknotepro-theme-adapted .diff-code-mirror,
body.marknotepro-theme-adapted .diff-code-mirror .CodeMirror,
body.marknotepro-theme-adapted .diff-code-mirror .CodeMirror-gutters,
body.marknotepro-theme-adapted .diff-code-mirror .CodeMirror-gutter,
body.marknotepro-theme-adapted .diff-code-mirror .CodeMirror-lines .diff-line-gutter:not(.diff-add):not(.diff-delete):not(.diff-hunk),
body.marknotepro-theme-adapted .diff-code-mirror .CodeMirror-linebackground.diff-context,
body.marknotepro-theme-adapted .side-by-side-diff,
body.marknotepro-theme-adapted .side-by-side-diff .diff-gutter:not(.diff-add):not(.diff-delete):not(.diff-hunk),
body.marknotepro-theme-adapted .side-by-side-diff .content:not(.diff-add):not(.diff-delete):not(.diff-hunk),
body.marknotepro-theme-adapted .image-diff-container,
body.marknotepro-theme-adapted .welcome,
body.marknotepro-theme-adapted .blank-slate,
body.marknotepro-theme-adapted #no-changes,
body.marknotepro-theme-adapted #no-repositories,
body.marknotepro-theme-adapted .onboarding-tutorial,
body.marknotepro-theme-adapted .ci-check-run-list,
body.marknotepro-theme-adapted .tab-bar,
body.marknotepro-theme-adapted #repository-sidebar .tab-bar.tabs,
body.marknotepro-theme-adapted #repository-sidebar .tab-bar.tabs .tab-bar-item:not(.selected):not(:hover) {
  background: transparent !important;
  background-color: transparent !important;
}

body.marknotepro-theme-adapted .commit-indicators .tag-name {
  box-shadow: none !important;
}

body.marknotepro-theme-adapted:not(.marknotepro-embedded-drawer)::before {
  content: "";
  position: fixed;
  top: ${isMac ? '0px' : '8px'};
  right: 8px;
  bottom: 8px;
  left: calc(var(--marknotepro-github-action-rail-width) + 1px);
  border-radius: 12px;
  background: transparent;
  box-shadow: 0 0 0 100vmax ${surroundBg};
  pointer-events: none;
  z-index: 1;
}

body.marknotepro-theme-adapted #desktop-app-contents {
  position: fixed !important;
  z-index: 2;
  top: ${isMac ? '0px' : '8px'};
  right: 8px;
  bottom: 8px;
  left: calc(var(--marknotepro-github-action-rail-width) + 1px);
  width: auto !important;
  height: auto !important;
  margin-left: 0 !important;
  border-radius: 12px;
  border: 1px solid ${cardBorder};
  box-shadow: none;
  background: ${surfaceBg} !important;
  overflow: hidden;
}

body.marknotepro-theme-adapted #desktop-app-contents:has(.popover-component, .popover, dialog[open], .popup, .autocompletion, .pull-request-quick-view) {
  z-index: 25 !important;
}

body.marknotepro-theme-adapted:has(#app-menu-bar .toolbar-dropdown.open) #app-menu-bar {
  z-index: 35 !important;
}

body.marknotepro-theme-adapted #repository {
  border-top: none !important;
}

body.marknotepro-theme-adapted #repository-sidebar {
  border-right: 1px solid ${hairlineBorder} !important;
}

body.marknotepro-theme-adapted #desktop-app-title-bar,
body.marknotepro-theme-adapted #desktop-app-title-bar.light-title-bar,
body.marknotepro-theme-adapted #desktop-app-toolbar {
  background: transparent !important;
  background-color: transparent !important;
  border-color: ${hairlineBorder} !important;
}

body.marknotepro-theme-adapted #desktop-app-title-bar {
  border-bottom: 1px solid ${hairlineBorder} !important;
}

body.marknotepro-theme-adapted #desktop-app-toolbar {
  position: relative;
  z-index: 12;
  border-bottom: 1px solid ${hairlineBorder} !important;
}

body.marknotepro-theme-adapted #desktop-app-toolbar .toolbar-button > button {
  background-color: transparent;
  border-right-color: ${hairlineBorder} !important;
}

body.marknotepro-theme-adapted #desktop-app-toolbar .toolbar-dropdown.open > .toolbar-button > button,
body.marknotepro-theme-adapted #desktop-app-toolbar .toolbar-button > button:focus-visible,
body.marknotepro-theme-adapted #desktop-app-toolbar .toolbar-button > button:not(:disabled):hover,
body.marknotepro-theme-adapted #desktop-app-toolbar .push-pull-button > button:not(:disabled):hover {
  background: ${hoverTranslucent} !important;
  background-color: ${hoverTranslucent} !important;
}

body.marknotepro-theme-adapted .tab-bar {
  border-bottom: 1px solid ${hairlineBorder} !important;
}

body.marknotepro-theme-adapted #repository-sidebar .tab-bar.tabs {
  padding: 4px 6px;
  gap: 4px;
  background: transparent !important;
}

body.marknotepro-theme-adapted #repository-sidebar .tab-bar.tabs .tab-bar-item {
  border: none !important;
  border-radius: 8px !important;
  box-shadow: none !important;
  color: ${textSecondary};
  transition: background-color 0.14s ease, color 0.14s ease, box-shadow 0.14s ease;
}

body.marknotepro-theme-adapted #repository-sidebar .tab-bar.tabs .tab-bar-item:not(.selected):hover {
  color: ${textStrong};
  background: ${hoverTranslucent} !important;
}

body.marknotepro-theme-adapted #repository-sidebar .tab-bar.tabs .tab-bar-item.selected {
  color: ${textStrong} !important;
  background: ${hoverTranslucent} !important;
  background-color: ${hoverTranslucent} !important;
  box-shadow: inset 0 0 0 1px ${hairlineBorder} !important;
}

body.marknotepro-theme-adapted .commit-details .file-list-header,
body.marknotepro-theme-adapted .commit-details .fill-window,
body.marknotepro-theme-adapted .diff-container .header,
body.marknotepro-theme-adapted .changes-list-container .header,
body.marknotepro-theme-adapted #repository #expandable-commit-summary,
body.marknotepro-theme-adapted #repository #compare-view .compare-form {
  border-color: ${hairlineBorder} !important;
}

body.marknotepro-theme-adapted #commit-summary-and-description {
  border-top: 1px solid ${hairlineBorder} !important;
}

body.marknotepro-theme-adapted input[type="text"],
body.marknotepro-theme-adapted input[type="search"],
body.marknotepro-theme-adapted input[type="password"],
body.marknotepro-theme-adapted textarea,
body.marknotepro-theme-adapted select,
body.marknotepro-theme-adapted .fancy-text-box-component {
  border-radius: 8px !important;
}

body.marknotepro-theme-adapted .button-component,
body.marknotepro-theme-adapted .secondary-button,
body.marknotepro-theme-adapted .stashed-changes-button,
body.marknotepro-theme-adapted .dropdown-select-button {
  border-radius: 8px !important;
}

body.marknotepro-theme-adapted .changes-list-container .list-item,
body.marknotepro-theme-adapted #commit-list .list-item,
body.marknotepro-theme-adapted .filter-list .list-item {
  border-radius: 6px;
}

body.marknotepro-theme-adapted dialog,
body.marknotepro-theme-adapted .popover,
body.marknotepro-theme-adapted .popover-component,
body.marknotepro-theme-adapted .popup,
body.marknotepro-theme-adapted .autocompletion,
body.marknotepro-theme-adapted .pull-request-quick-view {
  z-index: 40 !important;
  --background-color: ${floatPanelBg};
  --box-background-color: ${floatPanelBg};
  border-radius: 12px !important;
  border-color: ${border} !important;
  background: ${floatPanelBg} !important;
  background-color: ${floatPanelBg} !important;
  ${dialogBackdropCss}
  box-shadow: 0 18px 48px ${payload.isDark ? 'rgba(0, 0, 0, 0.36)' : 'rgba(27, 31, 36, 0.16)'} !important;
}

body.marknotepro-theme-adapted .popover,
body.marknotepro-theme-adapted .popover-component {
  overflow: visible;
  border-radius: 10px !important;
  border: 1px solid ${border} !important;
}

body.marknotepro-theme-adapted .popover {
  padding: 5px;
}

body.marknotepro-theme-adapted #desktop-app-contents #foldout-container .foldout {
  --background-color: ${floatPanelBg};
  --box-background-color: ${floatPanelBg};
  border-bottom-left-radius: 12px;
  border-bottom-right-radius: 12px;
  border: 1px solid ${border};
  border-top: none;
  background: ${floatPanelBg} !important;
  background-color: ${floatPanelBg} !important;
  ${floatBackdropCss}
  box-shadow: 0 12px 32px ${payload.isDark ? 'rgba(0, 0, 0, 0.36)' : 'rgba(27, 31, 36, 0.16)'};
  overflow: hidden;
}

body.marknotepro-theme-adapted .list.popover-list {
  background: transparent !important;
}

body.marknotepro-theme-adapted select {
  background-color: ${input} !important;
  color: ${textStrong} !important;
  border-color: ${hairlineBorder} !important;
}

body.marknotepro-theme-adapted select option,
body.marknotepro-theme-adapted select optgroup {
  background-color: ${floatBgBase} !important;
  color: ${textStrong} !important;
}

body.marknotepro-theme-adapted .tooltip,
body.marknotepro-theme-adapted .tooltip-host > .tooltip {
  z-index: 60 !important;
  border-radius: 8px !important;
  border: 1px solid ${payload.isDark ? 'rgba(255, 255, 255, 0.14)' : 'rgba(0, 0, 0, 0.12)'} !important;
  background: ${floatPanelBg} !important;
  background-color: ${floatPanelBg} !important;
  color: ${textStrong} !important;
  ${floatBackdropCss}
  box-shadow: ${payload.isDark ? '0 8px 24px rgba(0, 0, 0, 0.36), 0 1px 3px rgba(0, 0, 0, 0.2)' : '0 8px 24px rgba(0, 0, 0, 0.14), 0 1px 3px rgba(0, 0, 0, 0.08)'} !important;
}

body.marknotepro-theme-adapted .tooltip::before,
body.marknotepro-theme-adapted .tooltip-host > .tooltip::before {
  display: none !important;
}

body.marknotepro-theme-adapted.marknotepro-embedded-drawer .tooltip,
body.marknotepro-theme-adapted.marknotepro-embedded-drawer .tooltip-host > .tooltip {
  padding: 4px 8px !important;
  font-size: 11px !important;
}

body.marknotepro-theme-adapted #configure-git-user .commit-list-example {
  background: ${layerBg} !important;
  background-color: ${layerBg} !important;
  border: 1px solid ${hairlineBorder} !important;
  border-radius: 10px !important;
  overflow: hidden;
}

body.marknotepro-theme-adapted #configure-git-user .commit-list-example .header {
  background: ${hoverTranslucent} !important;
  background-color: ${hoverTranslucent} !important;
  border-bottom: 1px solid ${hairlineBorder} !important;
  color: ${textStrong} !important;
}

body.marknotepro-theme-adapted #configure-git-user .commit-list-example .commit,
body.marknotepro-theme-adapted #configure-git-user .commit-list-example #commit-list .commit {
  background: transparent !important;
  color: ${text} !important;
}

body.marknotepro-theme-adapted:not(.marknotepro-embedded-drawer) #welcome {
  position: fixed !important;
  z-index: 2;
  top: ${isMac ? '0px' : '8px'};
  right: 8px;
  bottom: 8px;
  left: calc(var(--marktextpro-github-action-rail-width) + 1px);
  width: auto !important;
  height: auto !important;
  border-radius: 12px;
  border: 1px solid ${cardBorder};
  background: ${surfaceBg} !important;
  overflow: hidden;
}

body.marknotepro-theme-adapted.marknotepro-embedded-drawer #welcome {
  position: fixed !important;
  z-index: 2;
  top: 0;
  right: 0;
  bottom: 0;
  left: var(--marktextpro-github-action-rail-width);
  width: auto !important;
  height: auto !important;
  border-radius: 0;
  border: none;
  border-left: 1px solid ${hairlineBorder};
  background: transparent !important;
  overflow: hidden;
}

body.marknotepro-theme-adapted #welcome .welcome-left {
  height: 100% !important;
  min-height: 0 !important;
  background: transparent !important;
  color: ${text} !important;
  overflow-y: auto !important;
}

body.marknotepro-theme-adapted #welcome .welcome-content > :not(.welcome-graphic-top):not(.welcome-graphic-bottom) {
  position: relative;
  z-index: 1;
}

body.marknotepro-theme-adapted #welcome .welcome-graphic-top,
body.marknotepro-theme-adapted #welcome .welcome-graphic-bottom {
  z-index: 0 !important;
  opacity: ${payload.isDark ? '0.24' : '0.85'};
  pointer-events: none;
}

body.marknotepro-theme-adapted #welcome .welcome-right {
  background: ${layerBg} !important;
  background-color: ${layerBg} !important;
  border-left: 1px solid ${hairlineBorder};
}

body.marknotepro-theme-adapted #welcome .welcome-title {
  color: ${textStrong} !important;
}

body.marknotepro-theme-adapted #welcome .welcome-text,
body.marknotepro-theme-adapted #welcome .start-footer {
  color: ${textSecondary} !important;
}

body.marknotepro-theme-adapted.marknotepro-embedded-drawer #welcome .welcome-left {
  align-items: flex-start !important;
  padding: 18px 24px !important;
  width: 68% !important;
}

body.marknotepro-theme-adapted.marknotepro-embedded-drawer #welcome .welcome-right {
  width: 32% !important;
  padding: 16px 0 0 16px !important;
}

body.marknotepro-theme-adapted.marknotepro-embedded-drawer #welcome #start {
  min-height: auto !important;
}

body.marknotepro-theme-adapted.marknotepro-embedded-drawer #welcome #start .start-content {
  margin-top: 8px !important;
}

body.marknotepro-theme-adapted.marknotepro-embedded-drawer #welcome .welcome-title {
  font-size: 20px !important;
  margin-bottom: 8px !important;
}

body.marknotepro-theme-adapted.marknotepro-embedded-drawer #welcome #configure-git-user .form-component {
  margin: 12px 0 !important;
}

body.marknotepro-theme-adapted.marknotepro-embedded-drawer #welcome #configure-git-user .form-component .sign-in-form-inputs {
  min-height: auto !important;
}

body.marknotepro-theme-adapted .panel,
body.marknotepro-theme-adapted .toolbar {
  border-color: ${hairlineBorder};
}

body.marknotepro-theme-adapted ::selection {
  background: ${accentSofter};
}

body.marknotepro-theme-adapted #app-menu-bar {
  position: fixed;
  z-index: 16;
  left: 5px;
  top: ${isMac ? '8px' : '12px'};
  bottom: auto;
  width: 34px;
  height: auto;
  display: flex;
  flex-direction: column;
  gap: 4px;
  align-items: center;
  overflow: visible;
  -webkit-app-region: no-drag;
}

body.marknotepro-theme-adapted #app-menu-bar .toolbar-dropdown,
body.marknotepro-theme-adapted #app-menu-bar .toolbar-button {
  width: 34px;
  height: 34px;
  min-width: 34px;
  min-height: 34px;
}

body.marknotepro-theme-adapted #app-menu-bar .toolbar-button {
  position: relative;
  z-index: calc(var(--foldout-z-index) + 2);
}

body.marknotepro-theme-adapted #app-menu-bar .toolbar-button > button {
  width: 34px;
  height: 34px;
  min-width: 34px;
  min-height: 34px;
  justify-content: center;
  padding: 0 !important;
  border: 0;
  border-radius: 9px;
  color: ${textSecondary};
  background: transparent;
  transition: background-color 0.15s ease, color 0.15s ease;
}

body.marknotepro-theme-adapted #app-menu-bar .toolbar-button > button > :not(.marknotepro-menu-button-icon) {
  display: none !important;
}

body.marknotepro-theme-adapted #app-menu-bar .toolbar-button > button:hover,
body.marknotepro-theme-adapted #app-menu-bar .toolbar-button > button:focus,
body.marknotepro-theme-adapted #app-menu-bar .toolbar-dropdown.open > .toolbar-button > button {
  color: ${accent};
  background: ${railHoverBg};
}

body.marknotepro-theme-adapted #app-menu-bar .toolbar-button .menu-item {
  width: 34px;
  height: 34px;
  min-width: 34px;
  justify-content: center;
  padding: 0;
}

body.marknotepro-theme-adapted #app-menu-bar .toolbar-button .menu-item .label,
body.marknotepro-theme-adapted #app-menu-bar .toolbar-button .menu-item .access-key {
  display: none !important;
}

body.marknotepro-theme-adapted .marknotepro-menu-button-icon {
  width: 19px;
  height: 19px;
  display: inline-flex;
  color: currentColor;
  pointer-events: none;
}

body.marknotepro-theme-adapted .marknotepro-menu-button-icon svg {
  width: 19px;
  height: 19px;
  display: block;
  stroke: currentColor;
}

body.marknotepro-theme-adapted #app-menu-bar #foldout-container .foldout {
  position: fixed !important;
  inset: 0 !important;
  width: 100vw !important;
  height: 100vh !important;
  margin-left: 0 !important;
  pointer-events: none;
}

body.marknotepro-theme-adapted #app-menu-bar #foldout-container {
  position: fixed !important;
  inset: 0 !important;
  width: 100vw !important;
  height: 100vh !important;
  z-index: var(--foldout-z-index) !important;
}

body.marknotepro-theme-adapted #app-menu-bar #foldout-container .overlay {
  height: 100vh !important;
  background: transparent !important;
}

body.marknotepro-theme-adapted #app-menu-bar #foldout-container .foldout .menu-pane {
  --background-color: ${floatPanelBg};
  --box-background-color: ${floatPanelBg};
  pointer-events: auto;
  border: 1px solid ${border};
  border-radius: 10px;
  background: ${floatPanelBg} !important;
  background-color: ${floatPanelBg} !important;
  ${floatBackdropCss}
  box-shadow: 0 12px 32px ${payload.isDark ? 'rgba(0, 0, 0, 0.36)' : 'rgba(27, 31, 36, 0.16)'};
}

body.marknotepro-theme-adapted #app-menu-bar #app-menu-foldout {
  position: fixed;
  left: var(--marknotepro-github-menu-foldout-left, calc(var(--marknotepro-github-action-rail-width) + 8px));
  top: var(--marknotepro-github-menu-foldout-top, 72px);
  max-height: var(--marknotepro-github-menu-foldout-max-height, calc(100vh - 92px));
}

body.marknotepro-theme-adapted #app-menu-bar .menu-pane {
  padding: 5px !important;
  min-width: 238px;
}

body.marknotepro-theme-adapted #app-menu-bar .menu-pane .menu-item {
  height: 28px;
  min-height: 28px;
  font-size: 13px;
  border-radius: 6px;
}

body.marknotepro-theme-adapted #app-menu-bar .menu-pane .menu-item .label {
  margin-left: 14px;
  margin-right: 14px;
}

body.marknotepro-theme-adapted #app-menu-bar .menu-pane .menu-item .accelerator {
  display: none !important;
}

body.marknotepro-theme-adapted #app-menu-bar .menu-pane hr {
  margin: 4px 0;
  height: 0;
  border: 0;
  border-bottom: 1px solid ${border};
}

body.marknotepro-theme-adapted #app-menu-bar,
body.marknotepro-theme-adapted #app-menu-bar .toolbar-dropdown,
body.marknotepro-theme-adapted #app-menu-bar .toolbar-button,
body.marknotepro-theme-adapted #app-menu-bar .toolbar-button > button,
body.marknotepro-theme-adapted #app-menu-bar .toolbar-button > button *,
body.marknotepro-theme-adapted .marknotepro-desktop-actions,
body.marknotepro-theme-adapted .marknotepro-desktop-action,
body.marknotepro-theme-adapted .marknotepro-desktop-action * {
  cursor: pointer !important;
  -webkit-app-region: no-drag !important;
}

body.marknotepro-theme-adapted #app-menu-bar .toolbar-button > button svg,
body.marknotepro-theme-adapted #app-menu-bar .toolbar-button > button svg *,
body.marknotepro-theme-adapted .marknotepro-menu-button-icon,
body.marknotepro-theme-adapted .marknotepro-menu-button-icon *,
body.marknotepro-theme-adapted .marknotepro-desktop-action svg,
body.marknotepro-theme-adapted .marknotepro-desktop-action svg * {
  pointer-events: none !important;
  cursor: pointer !important;
}

.marknotepro-desktop-actions {
  position: fixed;
  left: 5px;
  bottom: 10px;
  width: 34px;
  z-index: 16;
  display: flex;
  flex-direction: column;
  align-items: center;
  gap: 4px;
  pointer-events: auto;
}

.marknotepro-desktop-actions::before {
  content: "";
  display: block;
  width: 22px;
  height: 1px;
  margin: 0 auto 3px auto;
  background: ${hairlineBorder};
  opacity: 0.75;
}

.marknotepro-desktop-action {
  width: 34px;
  height: 34px;
  display: inline-flex;
  align-items: center;
  justify-content: center;
  padding: 0;
  border: 1px solid transparent;
  border-radius: 9px;
  color: ${textSecondary};
  background: transparent;
  cursor: pointer !important;
  -webkit-app-region: no-drag !important;
  transition: background-color 0.15s ease, color 0.15s ease, border-color 0.15s ease, box-shadow 0.15s ease;
}

.marknotepro-desktop-action:hover {
  color: ${accent};
  background: ${railHoverBg};
  border-color: transparent;
}

.marknotepro-desktop-action[data-locale-key="note"] {
  color: ${accent};
  background: ${accentSofter};
  border-color: ${accentSoft};
  position: relative;
}

.marknotepro-desktop-action[data-locale-key="note"]:hover {
  color: #ffffff !important;
  background: ${accent} !important;
  border-color: ${accent} !important;
  box-shadow: 0 2px 8px ${accentSoft};
}

.marknotepro-desktop-action:disabled,
.marknotepro-desktop-action:disabled * {
  cursor: wait !important;
  opacity: 0.55;
}

.marknotepro-desktop-action svg {
  width: 19px;
  height: 19px;
  stroke: currentColor;
}

.marknotepro-global-tooltip {
  position: fixed;
  z-index: 999999;
  display: inline-flex;
  align-items: center;
  pointer-events: none !important;
  padding: 5px 9px;
  font-family: -apple-system, BlinkMacSystemFont, "Segoe UI", "PingFang SC", "Hiragino Sans GB", "Microsoft YaHei", sans-serif;
  font-size: 12px;
  line-height: 1.25;
  font-weight: ${payload.isDark ? '500' : '450'};
  color: ${payload.isDark ? '#f0f3f6' : '#4b5563'};
  background: ${isFrosted ? (payload.isDark ? 'rgba(30, 35, 42, 0.84)' : 'rgba(255, 255, 255, 0.84)') : (payload.isDark ? '#1e232a' : '#ffffff')};
  backdrop-filter: ${isFrosted ? 'blur(18px) saturate(1.4)' : 'none'};
  -webkit-backdrop-filter: ${isFrosted ? 'blur(18px) saturate(1.4)' : 'none'};
  border: 1px solid ${payload.isDark ? 'rgba(255, 255, 255, 0.15)' : 'rgba(0, 0, 0, 0.12)'};
  border-radius: 8px;
  box-shadow: ${payload.isDark ? '0 8px 24px rgba(0, 0, 0, 0.36), 0 1px 3px rgba(0, 0, 0, 0.2)' : '0 8px 24px rgba(0, 0, 0, 0.14), 0 1px 3px rgba(0, 0, 0, 0.08)'};
  white-space: nowrap;
  opacity: 0;
  visibility: hidden;
  transform: translate(-3px, -50%);
  transform-origin: left center;
  transition: opacity 0.08s ease, transform 0.08s ease, visibility 0.08s ease;
  -webkit-app-region: no-drag;
}

.marknotepro-global-tooltip.is-visible {
  opacity: 1;
  visibility: visible;
  transform: translate(0, -50%);
}

.marknotepro-global-tooltip-arrow {
  position: absolute;
  left: -4px;
  top: 50%;
  width: 7px;
  height: 7px;
  background: ${isFrosted ? (payload.isDark ? 'rgba(30, 35, 42, 0.84)' : 'rgba(255, 255, 255, 0.84)') : (payload.isDark ? '#1e232a' : '#ffffff')};
  border-left: 1px solid ${payload.isDark ? 'rgba(255, 255, 255, 0.15)' : 'rgba(0, 0, 0, 0.12)'};
  border-bottom: 1px solid ${payload.isDark ? 'rgba(255, 255, 255, 0.15)' : 'rgba(0, 0, 0, 0.12)'};
  transform: translateY(-50%) rotate(45deg);
  border-bottom-left-radius: 1px;
}

.marknotepro-global-tooltip-text {
  position: relative;
  z-index: 1;
}

body.marknotepro-theme-adapted.marknotepro-embedded-drawer {
  --marknotepro-github-action-rail-width: 38px;
  --toolbar-height: 36px;
  --tab-bar-height: 26px;
}

body.marknotepro-theme-adapted.marknotepro-embedded-drawer #desktop-app-contents {
  background: transparent !important;
  background-color: transparent !important;
}

body.marknotepro-theme-adapted.marknotepro-embedded-drawer #repository {
  height: 0 !important;
  flex: 1 1 0 !important;
  min-height: 0 !important;
}

body.marknotepro-theme-adapted.marknotepro-embedded-drawer #repository-sidebar {
  height: 100% !important;
  min-height: 0 !important;
}

body.marknotepro-theme-adapted.marknotepro-embedded-drawer #repository-sidebar .panel {
  height: 0 !important;
  flex: 1 1 0 !important;
  min-height: 0 !important;
}

body.marknotepro-theme-adapted.marknotepro-embedded-drawer .welcome,
body.marknotepro-theme-adapted.marknotepro-embedded-drawer #no-repositories {
  overflow-y: auto !important;
  padding: 16px 24px !important;
  align-items: flex-start !important;
}

body.marknotepro-theme-adapted.marknotepro-embedded-drawer #app-menu-bar {
  left: 6px;
  top: 6px;
  width: 26px;
  gap: 2px;
}

body.marknotepro-theme-adapted.marknotepro-embedded-drawer #app-menu-bar .toolbar-dropdown,
body.marknotepro-theme-adapted.marknotepro-embedded-drawer #app-menu-bar .toolbar-button,
body.marknotepro-theme-adapted.marknotepro-embedded-drawer #app-menu-bar .toolbar-button > button,
body.marknotepro-theme-adapted.marknotepro-embedded-drawer #app-menu-bar .toolbar-button .menu-item {
  width: 26px;
  height: 26px;
  min-width: 26px;
  min-height: 26px;
  border-radius: 7px;
}

body.marknotepro-theme-adapted.marknotepro-embedded-drawer .marknotepro-menu-button-icon,
body.marknotepro-theme-adapted.marknotepro-embedded-drawer .marknotepro-menu-button-icon svg {
  width: 15px;
  height: 15px;
}

body.marknotepro-theme-adapted.marknotepro-embedded-drawer .marknotepro-desktop-actions {
  left: 6px;
  bottom: 8px;
  width: 26px;
  align-items: center;
  gap: 2px;
}

body.marknotepro-theme-adapted.marknotepro-embedded-drawer .marknotepro-desktop-actions::before {
  width: 18px;
  margin-bottom: 2px;
}

body.marknotepro-theme-adapted.marknotepro-embedded-drawer .marknotepro-desktop-action {
  width: 26px;
  height: 26px;
  border-radius: 7px;
}

body.marknotepro-theme-adapted.marknotepro-embedded-drawer .marknotepro-desktop-action svg {
  width: 15px;
  height: 15px;
}

body.marknotepro-theme-adapted.marknotepro-embedded-drawer .marknotepro-desktop-action[data-locale-key="note"] {
  display: none !important;
}

body.marknotepro-theme-adapted.marknotepro-embedded-drawer #desktop-app-contents {
  top: 0;
  right: 0;
  bottom: 0;
  left: var(--marknotepro-github-action-rail-width);
  border-radius: 0;
  border: none;
  border-left: 1px solid ${hairlineBorder};
  box-shadow: none;
}

body.marknotepro-theme-adapted.marknotepro-embedded-drawer #desktop-app-toolbar .toolbar-button > button {
  padding: 0 8px !important;
}

body.marknotepro-theme-adapted.marknotepro-embedded-drawer #desktop-app-toolbar .toolbar-button .description {
  font-size: 10px;
  line-height: 1.2;
}

body.marknotepro-theme-adapted.marknotepro-embedded-drawer #desktop-app-toolbar .toolbar-button .title {
  font-size: 12px;
  line-height: 1.25;
}

body.marknotepro-theme-adapted.marknotepro-embedded-drawer #repository-sidebar .tab-bar.tabs {
  padding: 2px 4px;
}

body.marknotepro-theme-adapted.marknotepro-embedded-drawer #repository-sidebar .tab-bar.tabs .tab-bar-item {
  font-size: 11px;
  height: 22px;
}

body.marknotepro-theme-adapted.marknotepro-embedded-drawer .commit-message-component {
  padding: 5px 6px 6px !important;
}

body.marknotepro-theme-adapted.marknotepro-embedded-drawer .commit-message-component .summary .summary-field {
  margin-bottom: 4px !important;
}

body.marknotepro-theme-adapted.marknotepro-embedded-drawer .commit-message-component .summary .summary-field input {
  height: 26px !important;
  min-height: 26px !important;
  font-size: 12px;
}

body.marknotepro-theme-adapted.marknotepro-embedded-drawer .commit-message-component .description-field textarea,
body.marknotepro-theme-adapted.marknotepro-embedded-drawer #commit-summary-and-description textarea {
  min-height: 34px !important;
  height: 38px !important;
  max-height: 54px !important;
  font-size: 12px;
  line-height: 1.35;
}

body.marknotepro-theme-adapted.marknotepro-embedded-drawer .commit-message-component .commit-button {
  height: 26px !important;
  min-height: 26px !important;
  margin-top: 4px !important;
  font-size: 12px;
}

body.marknotepro-theme-adapted.marknotepro-embedded-drawer #app-menu-bar .menu-pane {
  overflow-y: auto !important;
  min-width: 210px;
}

body.marknotepro-theme-adapted.marknotepro-embedded-drawer #app-menu-bar .menu-pane .menu-item {
  height: 24px;
  min-height: 24px;
  font-size: 12px;
}

body.marknotepro-theme-adapted.marknotepro-embedded-drawer #desktop-app-contents #foldout-container .foldout {
  max-height: calc(100vh - var(--toolbar-height) - 10px) !important;
  overflow-y: auto !important;
}

body.marknotepro-theme-adapted.marknotepro-embedded-drawer dialog {
  max-height: calc(100vh - 16px) !important;
  overflow-y: auto !important;
}

@media (max-height: 300px) {
  body.marknotepro-theme-adapted.marknotepro-embedded-drawer #app-menu-bar .toolbar-dropdown,
  body.marknotepro-theme-adapted.marknotepro-embedded-drawer #app-menu-bar .toolbar-button,
  body.marknotepro-theme-adapted.marknotepro-embedded-drawer #app-menu-bar .toolbar-button > button,
  body.marknotepro-theme-adapted.marknotepro-embedded-drawer #app-menu-bar .toolbar-button .menu-item,
  body.marknotepro-theme-adapted.marknotepro-embedded-drawer .marknotepro-desktop-action {
    width: 22px;
    height: 22px;
    min-width: 22px;
    min-height: 22px;
  }

  body.marknotepro-theme-adapted.marknotepro-embedded-drawer .marknotepro-menu-button-icon,
  body.marknotepro-theme-adapted.marknotepro-embedded-drawer .marknotepro-menu-button-icon svg,
  body.marknotepro-theme-adapted.marknotepro-embedded-drawer .marknotepro-desktop-action svg {
    width: 13px;
    height: 13px;
  }
}
`.trim()
}

const expandModeIcon = `
<svg viewBox="0 0 24 24" fill="none" stroke-width="1.85" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true">
  <path d="M15 4h5v5" />
  <path d="M20 4l-6 6" />
  <path d="M9 20H4v-5" />
  <path d="M4 20l6-6" />
</svg>
`

const dockBottomModeIcon = `
<svg viewBox="0 0 24 24" fill="none" stroke-width="1.85" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true">
  <path d="M14 5v5h5" />
  <path d="M20 4l-6 6" />
  <path d="M10 19v-5H5" />
  <path d="M4 20l6-6" />
</svg>
`

const noteIcon = `
<svg viewBox="0 0 24 24" fill="none" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true">
  <path d="M8 12H2.5m0 0 3-3m-3 3 3 3" />
  <path d="M8 4.75A2 2 0 0 1 9.75 3h9.5A1.75 1.75 0 0 1 21 4.75v14.5A1.75 1.75 0 0 1 19.25 21H9.75A1.75 1.75 0 0 1 8 19.25" />
  <path d="M12 8h5" stroke-width="1.8" />
  <path d="M12 12h3.5" stroke-width="1.8" />
</svg>
`

const workspaceIcon = `
<svg viewBox="0 0 24 24" fill="none" stroke-width="1.9" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true">
  <path d="M3 7.75A2.75 2.75 0 0 1 5.75 5H9l2 2h7.25A2.75 2.75 0 0 1 21 9.75v6.5A2.75 2.75 0 0 1 18.25 19H5.75A2.75 2.75 0 0 1 3 16.25z" />
  <path d="m9 13 2 2 4-4" />
</svg>
`

const menuButtonIcons: Record<string, string> = {
  app: `<svg viewBox="0 0 24 24" fill="none" stroke-width="1.9" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M12 2.75 20.25 7.5v9L12 21.25 3.75 16.5v-9z"/><path d="M12 12.25v9"/><path d="m3.95 7.75 8.05 4.5 8.05-4.5"/></svg>`,
  file: `<svg viewBox="0 0 24 24" fill="none" stroke-width="1.9" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M4.5 6.75A2.75 2.75 0 0 1 7.25 4h3l2 2h4.5a2.75 2.75 0 0 1 2.75 2.75v8A2.75 2.75 0 0 1 16.75 19H7.25a2.75 2.75 0 0 1-2.75-2.75z"/></svg>`,
  edit: `<svg viewBox="0 0 24 24" fill="none" stroke-width="1.9" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="m5 19 3.75-1 9.5-9.5a2.12 2.12 0 0 0-3-3L5.75 15z"/><path d="m14 6 4 4"/></svg>`,
  view: `<svg viewBox="0 0 24 24" fill="none" stroke-width="1.9" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M2.75 12s3.5-6 9.25-6 9.25 6 9.25 6-3.5 6-9.25 6-9.25-6-9.25-6z"/><circle cx="12" cy="12" r="2.5"/></svg>`,
  repository: `<svg viewBox="0 0 24 24" fill="none" stroke-width="1.9" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M4.5 7.5A2.5 2.5 0 0 1 7 5h10a2.5 2.5 0 0 1 2.5 2.5v9A2.5 2.5 0 0 1 17 19H7a2.5 2.5 0 0 1-2.5-2.5z"/><path d="M8 9h8"/><path d="M8 13h5"/></svg>`,
  branch: `<svg viewBox="0 0 24 24" fill="none" stroke-width="1.9" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><circle cx="6" cy="6" r="2.25"/><circle cx="18" cy="12" r="2.25"/><circle cx="6" cy="18" r="2.25"/><path d="M6 8.25v7.5"/><path d="M8.15 7 15.9 11"/></svg>`,
  window: `<svg viewBox="0 0 24 24" fill="none" stroke-width="1.9" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><rect x="4" y="5" width="16" height="14" rx="2.5"/><path d="M4 9h16"/></svg>`,
  help: `<svg viewBox="0 0 24 24" fill="none" stroke-width="1.9" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><circle cx="12" cy="12" r="9"/><path d="M9.75 9.25a2.4 2.4 0 0 1 4.65.8c0 1.85-2.4 2.2-2.4 3.95"/><path d="M12 17.2h.01"/></svg>`
}

const getMenuButtonKey = (button: HTMLButtonElement): string => {
  const className =
    button.closest<HTMLElement>('.app-menu-root-item')?.className ?? ''
  const normalizedClassName = String(className).toLocaleLowerCase()

  if (normalizedClassName.includes('github-desktop')) return 'app'

  for (const key of ['file', 'edit', 'view', 'repository', 'branch', 'window', 'help']) {
    if (normalizedClassName.includes(key)) {
      return key
    }
  }

  return 'app'
}

const updateAppMenuFoldoutPosition = (menuBar: HTMLElement): void => {
  const openButton = menuBar.querySelector<HTMLButtonElement>(
    '.toolbar-dropdown.open > .toolbar-button > button'
  )
  if (!openButton) return

  const rect = openButton.getBoundingClientRect()
  const left = Math.round(rect.right + 8)
  const isCompactHeight = window.innerHeight <= 480
  const top = isCompactHeight
    ? Math.max(4, Math.min(Math.round(rect.top - 2), Math.max(4, window.innerHeight - 220)))
    : Math.max(8, Math.round(rect.top - 2))
  const maxHeight = Math.max(110, Math.round(window.innerHeight - top - (isCompactHeight ? 6 : 12)))
  const style = document.documentElement.style
  const values: Record<string, string> = {
    '--marknotepro-github-menu-foldout-left': `${left}px`,
    '--marknotepro-github-menu-foldout-top': `${top}px`,
    '--marknotepro-github-menu-foldout-max-height': `${maxHeight}px`
  }

  for (const [property, value] of Object.entries(values)) {
    if (style.getPropertyValue(property) !== value) {
      style.setProperty(property, value)
    }
  }
}

let appMenuHoverOpenTimer: number | null = null
let appMenuHoverCloseTimer: number | null = null
let appMenuHoverOpened = false
let appMenuLastHoverOpenAt = 0
let appMenuLastHoverButton: HTMLButtonElement | null = null
let activeHoveredMenuButton: HTMLButtonElement | null = null

const clearAppMenuHoverTimers = (): void => {
  if (appMenuHoverOpenTimer !== null) {
    window.clearTimeout(appMenuHoverOpenTimer)
    appMenuHoverOpenTimer = null
  }
  if (appMenuHoverCloseTimer !== null) {
    window.clearTimeout(appMenuHoverCloseTimer)
    appMenuHoverCloseTimer = null
  }
}

const closeHoverOpenedAppMenu = (): void => {
  if (!appMenuHoverOpened) return
  appMenuHoverOpened = false
  appMenuLastHoverButton = null
  const overlay = document.querySelector<HTMLElement>('#app-menu-bar #foldout-container .overlay')
  if (overlay) {
    overlay.click()
  }
}

const scheduleAppMenuHoverClose = (): void => {
  if (appMenuHoverCloseTimer !== null) {
    window.clearTimeout(appMenuHoverCloseTimer)
  }
  if (!appMenuHoverOpened) return
  appMenuHoverCloseTimer = window.setTimeout(() => {
    appMenuHoverCloseTimer = null
    closeHoverOpenedAppMenu()
  }, 260)
}

const syncAppMenuButtons = (): void => {
  const menuBar = document.getElementById('app-menu-bar')
  if (!menuBar) return

  if (!menuBar.querySelector('.toolbar-dropdown.open')) {
    appMenuHoverOpened = false
    appMenuLastHoverButton = null
  }
  updateAppMenuFoldoutPosition(menuBar)

  menuBar.querySelectorAll<HTMLButtonElement>('.toolbar-button > button').forEach(button => {
    delete button.dataset.actionTooltip
    button.removeAttribute('title')
    button.style.cursor = 'pointer'

    let icon = button.querySelector<HTMLSpanElement>('.marknotepro-menu-button-icon')
    if (!icon) {
      icon = document.createElement('span')
      icon.className = 'marknotepro-menu-button-icon'
      button.appendChild(icon)
    }
    const iconKey = getMenuButtonKey(button)
    if (icon.dataset.iconKey !== iconKey) {
      icon.dataset.iconKey = iconKey
      icon.innerHTML = menuButtonIcons[iconKey] ?? menuButtonIcons.app
    }
  })
}

const ensureAppMenuButtonObserver = (): void => {
  if (document.documentElement.getAttribute(MENU_OBSERVER_ID)) {
    syncAppMenuButtons()
    return
  }

  document.documentElement.setAttribute(MENU_OBSERVER_ID, 'true')
  const observer = new MutationObserver(() => syncAppMenuButtons())
  observer.observe(document.body, {
    attributes: true,
    attributeFilter: ['class', 'aria-expanded'],
    childList: true,
    subtree: true
  })

  document.addEventListener(
    'mouseover',
    event => {
      const target = event.target as HTMLElement | null
      const menuBtn = target?.closest<HTMLButtonElement>('#app-menu-bar .toolbar-button > button')
      if (menuBtn) {
        activeHoveredMenuButton = menuBtn
        if (appMenuHoverCloseTimer !== null) {
          window.clearTimeout(appMenuHoverCloseTimer)
          appMenuHoverCloseTimer = null
        }
        const menuBar = document.getElementById('app-menu-bar')
        if (menuBar?.querySelector('.toolbar-dropdown.open')) {
          if (appMenuHoverOpenTimer !== null) {
            window.clearTimeout(appMenuHoverOpenTimer)
            appMenuHoverOpenTimer = null
          }
          if (appMenuHoverOpened) {
            appMenuLastHoverOpenAt = Date.now()
            appMenuLastHoverButton = menuBtn
          }
          // Fallback: if React onMouseEnter didn't switch (e.g. unfocused view), force-switch.
          if (!menuBtn.closest('.toolbar-dropdown.open')) {
            appMenuHoverOpenTimer = window.setTimeout(() => {
              appMenuHoverOpenTimer = null
              if (
                menuBtn.isConnected &&
                activeHoveredMenuButton === menuBtn &&
                document.querySelector('#app-menu-bar .toolbar-dropdown.open') &&
                !menuBtn.closest('.toolbar-dropdown.open')
              ) {
                if (appMenuHoverOpened) {
                  appMenuLastHoverOpenAt = Date.now()
                  appMenuLastHoverButton = menuBtn
                }
                menuBtn.click()
              }
            }, 16)
          }
          return
        }
        if (appMenuHoverOpenTimer !== null) {
          window.clearTimeout(appMenuHoverOpenTimer)
        }
        appMenuHoverOpenTimer = window.setTimeout(() => {
          appMenuHoverOpenTimer = null
          const bar = document.getElementById('app-menu-bar')
          if (!bar || bar.querySelector('.toolbar-dropdown.open')) return
          if (!menuBtn.isConnected || activeHoveredMenuButton !== menuBtn) return
          appMenuHoverOpened = true
          appMenuLastHoverOpenAt = Date.now()
          appMenuLastHoverButton = menuBtn
          menuBtn.click()
        }, 85)
        return
      }

      activeHoveredMenuButton = null

      if (target?.closest('#app-menu-bar .menu-pane, #app-menu-bar #app-menu-foldout')) {
        if (appMenuHoverOpenTimer !== null) {
          window.clearTimeout(appMenuHoverOpenTimer)
          appMenuHoverOpenTimer = null
        }
        if (appMenuHoverCloseTimer !== null) {
          window.clearTimeout(appMenuHoverCloseTimer)
          appMenuHoverCloseTimer = null
        }
        return
      }

      if (appMenuHoverOpenTimer !== null) {
        window.clearTimeout(appMenuHoverOpenTimer)
        appMenuHoverOpenTimer = null
      }
      if (appMenuHoverOpened) {
        scheduleAppMenuHoverClose()
      }
    },
    true
  )

  document.addEventListener(
    'click',
    event => {
      if (!event.isTrusted) return
      const target = event.target as HTMLElement | null
      const menuBtn = target?.closest<HTMLButtonElement>('#app-menu-bar .toolbar-button > button')
      clearAppMenuHoverTimers()
      if (menuBtn) {
        if (
          appMenuHoverOpened &&
          Date.now() - appMenuLastHoverOpenAt < 450 &&
          menuBtn === appMenuLastHoverButton
        ) {
          event.stopPropagation()
          event.preventDefault()
          appMenuHoverOpened = false
          appMenuLastHoverButton = null
          return
        }
        appMenuHoverOpened = false
        appMenuLastHoverButton = null
        return
      }
      appMenuHoverOpened = false
      appMenuLastHoverButton = null
    },
    true
  )

  document.addEventListener('mouseleave', () => {
    activeHoveredMenuButton = null
    if (appMenuHoverOpenTimer !== null) {
      window.clearTimeout(appMenuHoverOpenTimer)
      appMenuHoverOpenTimer = null
    }
    if (appMenuHoverOpened) {
      scheduleAppMenuHoverClose()
    }
  })

  window.addEventListener('blur', () => {
    activeHoveredMenuButton = null
    clearAppMenuHoverTimers()
    closeHoverOpenedAppMenu()
  })

  window.addEventListener('resize', syncAppMenuButtons)
  window.addEventListener('scroll', syncAppMenuButtons, true)
  syncAppMenuButtons()
}

const shouldSkipInternalI18n = (element: Element | null): boolean => {
  if (!element) return true
  return !!element.closest([
    'script',
    'style',
    'textarea',
    'input',
    'pre',
    'code',
    '[contenteditable="true"]',
    '.CodeMirror',
    '.diff',
    '.diff-line-code',
    '.blob-code',
    '.cm-editor',
    '#marknotepro-toast-host'
  ].join(','))
}

const shouldSkipInternalAttributeI18n = (element: Element | null): boolean => {
  if (!element) return true
  return !!element.closest([
    'script',
    'style',
    'pre',
    'code',
    '[contenteditable="true"]',
    '.CodeMirror',
    '.diff',
    '.diff-line-code',
    '.blob-code',
    '.cm-editor',
    '#app-menu-bar',
    '#marknotepro-github-desktop-actions',
    '#marknotepro-global-tooltip',
    '#marknotepro-toast-host'
  ].join(','))
}

const translateDynamicText = (value: string): string | null => {
  if (currentLanguage === 'en') return value
  const dictionary = currentInternalText

  if (value === 'Last fetched') {
    return dictionary['Last fetched'] ?? value
  }

  let match = value.match(/^(.+)\s+menu or$/)
  if (match) {
    const suffix = dictionary['menu or'] ?? 'menu or'
    return `${match[1]} ${suffix}`
  }

  if (value === 'just now') {
    return dictionary['just now'] ?? value
  }

  match = value.match(/^(\d+)\s+(second|minute|hour|day|month|year)s?\s+ago$/)
  if (match) {
    return (
      formatLocalizedRelativeTime(
        -Number(match[1]),
        match[2] as Intl.RelativeTimeFormatUnit
      ) ?? value
    )
  }

  match = value.match(/^in\s+(\d+)\s+(second|minute|hour|day|month|year)s?$/)
  if (match) {
    return (
      formatLocalizedRelativeTime(
        Number(match[1]),
        match[2] as Intl.RelativeTimeFormatUnit
      ) ?? value
    )
  }

  const relativeAliases: Record<string, readonly [number, Intl.RelativeTimeFormatUnit]> = {
    yesterday: [-1, 'day'],
    tomorrow: [1, 'day'],
    'last month': [-1, 'month'],
    'next month': [1, 'month'],
    'last year': [-1, 'year'],
    'next year': [1, 'year']
  }
  const relativeAlias = relativeAliases[value]
  if (relativeAlias) {
    return formatLocalizedRelativeTime(relativeAlias[0], relativeAlias[1]) ?? value
  }

  match = value.match(/^(\d+)\s+changed files?$/)
  if (match) {
    return `${match[1]} ${dictionary[Number(match[1]) === 1 ? 'changed file' : 'changed files'] ?? 'changed files'}`
  }

  match = value.match(/^(\d+)\s+added lines?$/)
  if (match) {
    return `${match[1]} ${dictionary['added lines'] ?? 'added lines'}`
  }

  match = value.match(/^(\d+)\s+removed lines?$/)
  if (match) {
    return `${match[1]} ${dictionary['removed lines'] ?? 'removed lines'}`
  }

  match = value.match(
    /^(Included in commit|Excluded from commit|New files|Modified files|Deleted files) \((\d+)\)$/
  )
  if (match) {
    const translatedLabel = dictionary[match[1]] ?? match[1]
    return `${translatedLabel} (${match[2]})`
  }

  match = value.match(/^Last fetched (.+) ago$/)
  if (match) {
    const tail = match[1]
    switch (currentLanguage) {
      case 'zh-CN':
        return `上次获取于 ${tail} 前`
      case 'zh-TW':
        return `上次擷取於 ${tail} 前`
      case 'ja':
        return `最終フェッチ: ${tail}前`
      case 'ko':
        return `마지막 가져오기: ${tail} 전`
      case 'de':
        return `Zuletzt vor ${tail} abgerufen`
      case 'es':
        return `Última obtención hace ${tail}`
      case 'fr':
        return `Dernière récupération il y a ${tail}`
      case 'it':
        return `Ultimo fetch ${tail} fa`
      case 'pt':
        return `Última busca há ${tail}`
      case 'tr':
        return `Son getirme ${tail} önce`
      default:
        return null
    }
  }

  match = value.match(/^View the files of your repository in (.+)$/)
  if (match) {
    switch (currentLanguage) {
      case 'zh-CN':
        return `在 ${match[1]} 中查看仓库文件`
      case 'zh-TW':
        return `在 ${match[1]} 中檢視存放庫檔案`
      case 'ja':
        return `${match[1]} でリポジトリのファイルを表示`
      case 'ko':
        return `${match[1]}에서 저장소 파일 보기`
      case 'de':
        return `Die Dateien Ihres Repositorys in ${match[1]} anzeigen`
      case 'es':
        return `Ver los archivos de tu repositorio en ${match[1]}`
      case 'fr':
        return `Afficher les fichiers de votre dépôt dans ${match[1]}`
      case 'it':
        return `Visualizza i file del repository in ${match[1]}`
      case 'pt':
        return `Ver os arquivos do seu repositório no ${match[1]}`
      case 'tr':
        return `Deponuzdaki dosyalari ${match[1]} içinde görüntüleyin`
      default:
        return null
    }
  }

  match = value.match(/^Commit to (.+)$/)
  if (match) {
    return `${dictionary['Commit to'] ?? 'Commit to'} ${match[1]}`
  }

  match = value.match(/^Clone (.+)$/)
  if (match) {
    switch (currentLanguage) {
      case 'zh-CN':
        return `克隆 ${match[1]}`
      case 'zh-TW':
        return `複製 ${match[1]}`
      case 'ja':
        return `${match[1]} をクローン`
      case 'ko':
        return `${match[1]} 클론`
      case 'de':
        return `${match[1]} klonen`
      case 'es':
        return `Clonar ${match[1]}`
      case 'fr':
        return `Cloner ${match[1]}`
      case 'it':
        return `Clona ${match[1]}`
      case 'pt':
        return `Clonar ${match[1]}`
      case 'tr':
        return `${match[1]} deposunu klonla`
      default:
        return null
    }
  }

  match = value.match(/^Rename (.+)$/)
  if (match) {
    switch (currentLanguage) {
      case 'zh-CN':
        return `重命名 ${match[1]}`
      case 'zh-TW':
        return `重新命名 ${match[1]}`
      case 'ja':
        return `${match[1]} の名前を変更`
      case 'ko':
        return `${match[1]} 이름 변경`
      case 'de':
        return `${match[1]} umbenennen`
      case 'es':
        return `Renombrar ${match[1]}`
      case 'fr':
        return `Renommer ${match[1]}`
      case 'it':
        return `Rinomina ${match[1]}`
      case 'pt':
        return `Renomear ${match[1]}`
      case 'tr':
        return `${match[1]} öğesini yeniden adlandır`
      default:
        return null
    }
  }

  match = value.match(/^Choose a branch to merge into (.+)$/)
  if (match) {
    const prefix =
      dictionary['Choose a branch to merge into'] ??
      'Choose a branch to merge into'
    switch (currentLanguage) {
      case 'ja':
        return `${match[1]} にマージするブランチを選択`
      case 'ko':
        return `${match[1]}에 병합할 브랜치 선택`
      default:
        return `${prefix} ${match[1]}`
    }
  }

  match = value.match(
    /^The compared branch \((.+)\) is up to date with your branch$/
  )
  if (match) {
    switch (currentLanguage) {
      case 'zh-CN':
        return `比较的分支（${match[1]}）与当前分支已保持最新`
      case 'zh-TW':
        return `比較的分支（${match[1]}）與目前分支已保持最新`
      case 'ja':
        return `比較対象のブランチ（${match[1]}）は現在のブランチと同じ状態です`
      case 'ko':
        return `비교 중인 브랜치(${match[1]})는 현재 브랜치와 동일한 최신 상태입니다`
      case 'de':
        return `Der verglichene Branch (${match[1]}) ist mit Ihrem Branch auf dem neuesten Stand`
      case 'es':
        return `La rama comparada (${match[1]}) esta actualizada con tu rama`
      case 'fr':
        return `La branche comparee (${match[1]}) est a jour avec votre branche`
      case 'it':
        return `Il branch confrontato (${match[1]}) e aggiornato con il tuo branch`
      case 'pt':
        return `A branch comparada (${match[1]}) esta atualizada com a sua branch`
      case 'tr':
        return `Karsilastirilan dal (${match[1]}) mevcut dalinizla guncel durumda`
      default:
        return null
    }
  }

  match = value.match(
    /^Your branch is up to date with the compared branch \((.+)\)$/
  )
  if (match) {
    switch (currentLanguage) {
      case 'zh-CN':
        return `当前分支与比较的分支（${match[1]}）已保持最新`
      case 'zh-TW':
        return `目前分支與比較的分支（${match[1]}）已保持最新`
      case 'ja':
        return `現在のブランチは比較対象のブランチ（${match[1]}）と同じ状態です`
      case 'ko':
        return `현재 브랜치는 비교 중인 브랜치(${match[1]})와 동일한 최신 상태입니다`
      case 'de':
        return `Ihr Branch ist mit dem verglichenen Branch (${match[1]}) auf dem neuesten Stand`
      case 'es':
        return `Tu rama esta actualizada con la rama comparada (${match[1]})`
      case 'fr':
        return `Votre branche est a jour avec la branche comparee (${match[1]})`
      case 'it':
        return `Il tuo branch e aggiornato con il branch confrontato (${match[1]})`
      case 'pt':
        return `Sua branch esta atualizada com a branch comparada (${match[1]})`
      case 'tr':
        return `Mevcut daliniz, karsilastirilan dal (${match[1]}) ile guncel durumda`
      default:
        return null
    }
  }

  match = value.match(/^Are you sure you want to discard all (\d+) changed files\?$/)
  if (match) {
    switch (currentLanguage) {
      case 'zh-CN':
        return `确定要丢弃全部 ${match[1]} 个已更改文件吗？`
      case 'zh-TW':
        return `確定要捨棄全部 ${match[1]} 個已變更檔案嗎？`
      case 'ja':
        return `${match[1]} 個の変更済みファイルをすべて破棄しますか？`
      case 'ko':
        return `변경된 파일 ${match[1]}개를 모두 삭제하시겠습니까?`
      case 'de':
        return `Möchten Sie wirklich alle ${match[1]} geänderten Dateien verwerfen?`
      case 'es':
        return `¿Seguro que quieres descartar los ${match[1]} archivos modificados?`
      case 'fr':
        return `Voulez-vous vraiment abandonner les ${match[1]} fichiers modifiés ?`
      case 'it':
        return `Vuoi davvero eliminare tutti i ${match[1]} file modificati?`
      case 'pt':
        return `Tem certeza de que deseja descartar todos os ${match[1]} arquivos alterados?`
      case 'tr':
        return `${match[1]} değiştirilmiş dosyanın tümünü silmek istediğinizden emin misiniz?`
      default:
        return null
    }
  }

  const formatCommitVerb = (verbRaw: string): string => {
    const map: Record<string, Record<string, string>> = {
      Commit: {
        'zh-CN': '提交',
        'zh-TW': '提交',
        ja: 'コミット',
        ko: '커밋',
        de: 'Commit',
        es: 'Confirmar',
        fr: 'Valider',
        it: 'Commit',
        pt: 'Confirmar',
        tr: 'İşle'
      },
      Amend: {
        'zh-CN': '修改提交',
        'zh-TW': '修改提交',
        ja: '修正コミット',
        ko: '커밋 수정',
        de: 'Ergänzen',
        es: 'Enmendar',
        fr: 'Corriger',
        it: 'Correggi',
        pt: 'Emendar',
        tr: 'Düzelt'
      },
      Committing: {
        'zh-CN': '正在提交',
        'zh-TW': '正在提交',
        ja: 'コミット中',
        ko: '커밋 중',
        de: 'Wird committet',
        es: 'Confirmando',
        fr: 'Validation',
        it: 'Commit in corso',
        pt: 'Confirmando',
        tr: 'İşleniyor'
      },
      Amending: {
        'zh-CN': '正在修改提交',
        'zh-TW': '正在修改提交',
        ja: '修正中',
        ko: '수정 중',
        de: 'Wird ergänzt',
        es: 'Enmendando',
        fr: 'Correction',
        it: 'Correzione',
        pt: 'Emendando',
        tr: 'Düzeltiliyor'
      }
    }
    return map[verbRaw]?.[currentLanguage] ?? dictionary[verbRaw] ?? verbRaw
  }

  const formatCommitTargetPrefix = (
    verbRaw: string,
    countStr?: string
  ): string => {
    const verb = formatCommitVerb(verbRaw)
    const count = countStr ? Number(countStr) : 0
    const hasCount = Boolean(countStr)
    switch (currentLanguage) {
      case 'zh-CN':
        return `${verb}${hasCount ? ` ${count} 个文件` : ''}到`
      case 'zh-TW':
        return `${verb}${hasCount ? ` ${count} 個檔案` : ''}到`
      case 'ja':
        return `${verb}${hasCount ? `（${count} 件）` : ''} →`
      case 'ko':
        return `${verb}${hasCount ? ` (${count}개 파일)` : ''} →`
      case 'de':
        return `${verb}${hasCount ? ` (${count} ${count === 1 ? 'Datei' : 'Dateien'})` : ''} auf`
      case 'es':
        return `${verb}${hasCount ? ` ${count} ${count === 1 ? 'archivo' : 'archivos'}` : ''} en`
      case 'fr':
        return `${verb}${hasCount ? ` ${count} ${count === 1 ? 'fichier' : 'fichiers'}` : ''} sur`
      case 'it':
        return `${verb}${hasCount ? ` ${count} file` : ''} su`
      case 'pt':
        return `${verb}${hasCount ? ` ${count} ${count === 1 ? 'arquivo' : 'arquivos'}` : ''} para`
      case 'tr':
        return `${verb}${hasCount ? ` (${count} dosya)` : ''} →`
      default:
        return `${verbRaw}${hasCount ? ` ${count} ${count === 1 ? 'file' : 'files'}` : ''} to`
    }
  }

  match = value.match(/^(Commit|Amend|Committing|Amending)(?:\s+(\d+)\s+files?)?\s+to$/)
  if (match) {
    return formatCommitTargetPrefix(match[1], match[2])
  }

  match = value.match(/^(Commit|Amend|Committing|Amending)(?:\s+(\d+)\s+files?)?\s+to\s+(.+)$/)
  if (match) {
    return `${formatCommitTargetPrefix(match[1], match[2])} ${match[3]}`
  }

  match = value.match(/^(Create|Delete|Update)\s+(.+)$/)
  if (match) {
    const file = match[2]
    if (match[1] === 'Create') {
      switch (currentLanguage) {
        case 'zh-CN':
          return `创建 ${file}`
        case 'zh-TW':
          return `建立 ${file}`
        case 'ja':
          return `${file} を作成`
        case 'ko':
          return `${file} 생성`
        case 'de':
          return `${file} erstellen`
        case 'es':
          return `Crear ${file}`
        case 'fr':
          return `Créer ${file}`
        case 'it':
          return `Crea ${file}`
        case 'pt':
          return `Criar ${file}`
        case 'tr':
          return `${file} oluştur`
      }
    } else if (match[1] === 'Delete') {
      switch (currentLanguage) {
        case 'zh-CN':
          return `删除 ${file}`
        case 'zh-TW':
          return `刪除 ${file}`
        case 'ja':
          return `${file} を削除`
        case 'ko':
          return `${file} 삭제`
        case 'de':
          return `${file} löschen`
        case 'es':
          return `Eliminar ${file}`
        case 'fr':
          return `Supprimer ${file}`
        case 'it':
          return `Elimina ${file}`
        case 'pt':
          return `Excluir ${file}`
        case 'tr':
          return `${file} sil`
      }
    } else if (match[1] === 'Update') {
      switch (currentLanguage) {
        case 'zh-CN':
          return `更新 ${file}`
        case 'zh-TW':
          return `更新 ${file}`
        case 'ja':
          return `${file} を更新`
        case 'ko':
          return `${file} 업데이트`
        case 'de':
          return `${file} aktualisieren`
        case 'es':
          return `Actualizar ${file}`
        case 'fr':
          return `Mettre à jour ${file}`
        case 'it':
          return `Aggiorna ${file}`
        case 'pt':
          return `Atualizar ${file}`
        case 'tr':
          return `${file} güncelle`
      }
    }
  }

  match = value.match(/^A branch named (.+) already exists\.$/)
  if (match) {
    switch (currentLanguage) {
      case 'zh-CN':
        return `名为 ${match[1]} 的分支已存在。`
      case 'zh-TW':
        return `名稱為 ${match[1]} 的分支已存在。`
      case 'ja':
        return `${match[1]} という名前のブランチは既に存在します。`
      case 'ko':
        return `${match[1]} 이름의 브랜치가 이미 존재합니다.`
      case 'de':
        return `Ein Branch mit dem Namen ${match[1]} existiert bereits.`
      case 'es':
        return `Ya existe una rama llamada ${match[1]}.`
      case 'fr':
        return `Une branche nommée ${match[1]} existe déjà.`
      case 'it':
        return `Esiste già un branch chiamato ${match[1]}.`
      case 'pt':
        return `Já existe uma branch chamada ${match[1]}.`
      case 'tr':
        return `${match[1]} adında bir dal zaten var.`
      default:
        return null
    }
  }

  match = value.match(/^Discard (\d+) Selected Changes$/)
  if (match) {
    switch (currentLanguage) {
      case 'zh-CN':
        return `放弃所选的 ${match[1]} 处变更`
      case 'zh-TW':
        return `捨棄所選的 ${match[1]} 項變更`
      case 'ja':
        return `選択した ${match[1]} 件の変更を破棄`
      case 'ko':
        return `선택한 변경 ${match[1]}개 버리기`
      case 'de':
        return `${match[1]} ausgewählte Änderungen verwerfen`
      case 'es':
        return `Descartar ${match[1]} cambios seleccionados`
      case 'fr':
        return `Abandonner ${match[1]} changements sélectionnés`
      case 'it':
        return `Scarta ${match[1]} modifiche selezionate`
      case 'pt':
        return `Descartar ${match[1]} alterações selecionadas`
      case 'tr':
        return `Seçili ${match[1]} değişikliği at`
      default:
        return null
    }
  }

  match = value.match(/^Discard (\d+) selected changes$/)
  if (match) {
    switch (currentLanguage) {
      case 'zh-CN':
        return `放弃所选的 ${match[1]} 处变更`
      case 'zh-TW':
        return `捨棄所選的 ${match[1]} 項變更`
      case 'ja':
        return `選択した ${match[1]} 件の変更を破棄`
      case 'ko':
        return `선택한 변경 ${match[1]}개 버리기`
      case 'de':
        return `${match[1]} ausgewählte Änderungen verwerfen`
      case 'es':
        return `Descartar ${match[1]} cambios seleccionados`
      case 'fr':
        return `Abandonner ${match[1]} changements sélectionnés`
      case 'it':
        return `Scarta ${match[1]} modifiche selezionate`
      case 'pt':
        return `Descartar ${match[1]} alterações selecionadas`
      case 'tr':
        return `Seçili ${match[1]} değişikliği at`
      default:
        return null
    }
  }

  match = value.match(/^Ignore (\d+) Selected Files \(Add to \.gitignore\)$/)
  if (match) {
    switch (currentLanguage) {
      case 'zh-CN':
        return `忽略所选的 ${match[1]} 个文件（添加到 .gitignore）`
      case 'zh-TW':
        return `忽略所選的 ${match[1]} 個檔案（加入 .gitignore）`
      case 'ja':
        return `選択した ${match[1]} 個のファイルを無視（.gitignore に追加）`
      case 'ko':
        return `선택한 파일 ${match[1]}개 무시 (.gitignore에 추가)`
      case 'de':
        return `${match[1]} ausgewählte Dateien ignorieren (.gitignore hinzufügen)`
      case 'es':
        return `Ignorar ${match[1]} archivos seleccionados (añadir a .gitignore)`
      case 'fr':
        return `Ignorer ${match[1]} fichiers sélectionnés (ajouter à .gitignore)`
      case 'it':
        return `Ignora ${match[1]} file selezionati (aggiungi a .gitignore)`
      case 'pt':
        return `Ignorar ${match[1]} arquivos selecionados (adicionar ao .gitignore)`
      case 'tr':
        return `Seçili ${match[1]} dosyayı yoksay (.gitignore'a ekle)`
      default:
        return null
    }
  }

  match = value.match(/^Ignore (\d+) selected files \(add to \.gitignore\)$/)
  if (match) {
    switch (currentLanguage) {
      case 'zh-CN':
        return `忽略所选的 ${match[1]} 个文件（添加到 .gitignore）`
      case 'zh-TW':
        return `忽略所選的 ${match[1]} 個檔案（加入 .gitignore）`
      case 'ja':
        return `選択した ${match[1]} 個のファイルを無視（.gitignore に追加）`
      case 'ko':
        return `선택한 파일 ${match[1]}개 무시 (.gitignore에 추가)`
      case 'de':
        return `${match[1]} ausgewählte Dateien ignorieren (.gitignore hinzufügen)`
      case 'es':
        return `Ignorar ${match[1]} archivos seleccionados (añadir a .gitignore)`
      case 'fr':
        return `Ignorer ${match[1]} fichiers sélectionnés (ajouter à .gitignore)`
      case 'it':
        return `Ignora ${match[1]} file selezionati (aggiungi a .gitignore)`
      case 'pt':
        return `Ignorar ${match[1]} arquivos selecionados (adicionar ao .gitignore)`
      case 'tr':
        return `Seçili ${match[1]} dosyayı yoksay (.gitignore'a ekle)`
      default:
        return null
    }
  }

  match = value.match(/^Ignore All (.+) Files \(Add to \.gitignore\)$/)
  if (match) {
    switch (currentLanguage) {
      case 'zh-CN':
        return `忽略所有 ${match[1]} 文件（添加到 .gitignore）`
      case 'zh-TW':
        return `忽略所有 ${match[1]} 檔案（加入 .gitignore）`
      case 'ja':
        return `すべての ${match[1]} ファイルを無視（.gitignore に追加）`
      case 'ko':
        return `모든 ${match[1]} 파일 무시 (.gitignore에 추가)`
      case 'de':
        return `Alle ${match[1]}-Dateien ignorieren (.gitignore hinzufügen)`
      case 'es':
        return `Ignorar todos los archivos ${match[1]} (añadir a .gitignore)`
      case 'fr':
        return `Ignorer tous les fichiers ${match[1]} (ajouter à .gitignore)`
      case 'it':
        return `Ignora tutti i file ${match[1]} (aggiungi a .gitignore)`
      case 'pt':
        return `Ignorar todos os arquivos ${match[1]} (adicionar ao .gitignore)`
      case 'tr':
        return `Tüm ${match[1]} dosyalarını yoksay (.gitignore'a ekle)`
      default:
        return null
    }
  }

  match = value.match(/^Ignore all (.+) files \(add to \.gitignore\)$/)
  if (match) {
    switch (currentLanguage) {
      case 'zh-CN':
        return `忽略所有 ${match[1]} 文件（添加到 .gitignore）`
      case 'zh-TW':
        return `忽略所有 ${match[1]} 檔案（加入 .gitignore）`
      case 'ja':
        return `すべての ${match[1]} ファイルを無視（.gitignore に追加）`
      case 'ko':
        return `모든 ${match[1]} 파일 무시 (.gitignore에 추가)`
      case 'de':
        return `Alle ${match[1]}-Dateien ignorieren (.gitignore hinzufügen)`
      case 'es':
        return `Ignorar todos los archivos ${match[1]} (añadir a .gitignore)`
      case 'fr':
        return `Ignorer tous les fichiers ${match[1]} (ajouter à .gitignore)`
      case 'it':
        return `Ignora tutti i file ${match[1]} (aggiungi a .gitignore)`
      case 'pt':
        return `Ignorar todos os arquivos ${match[1]} (adicionar ao .gitignore)`
      case 'tr':
        return `Tüm ${match[1]} dosyalarını yoksay (.gitignore'a ekle)`
      default:
        return null
    }
  }

  return null
}

const translateInternalValue = (value: string): string => {
  const normalized = value.replace(/\s+/g, ' ').trim()
  if (!normalized) return value
  if (currentLanguage === 'en') return value

  const dictionary = currentInternalText
  const translated = dictionary[normalized] ?? translateDynamicText(normalized)
  if (!translated || translated === normalized) return value

  const leading = value.match(/^\s*/)?.[0] ?? ''
  const trailing = value.match(/\s*$/)?.[0] ?? ''
  return `${leading}${translated}${trailing}`
}

const translateTextNode = (node: Text): void => {
  const parent = node.parentElement
  if (shouldSkipInternalI18n(parent)) return

  const current = node.nodeValue ?? ''
  let state = internalTextNodes.get(node)
  if (!state) {
    state = {
      original: current,
      lastTranslated: current
    }
    internalTextNodes.set(node, state)
  } else if (current !== state.original && current !== state.lastTranslated) {
    state.original = current
    state.lastTranslated = current
  }

  const translated = translateInternalValue(state.original)
  state.lastTranslated = translated
  if (node.nodeValue !== translated) {
    node.nodeValue = translated
  }
}

const translateElementAttributes = (element: Element): void => {
  if (shouldSkipInternalAttributeI18n(element)) return

  for (const attribute of TRANSLATABLE_ATTRIBUTES) {
    const originalAttribute = `${ORIGINAL_ATTRIBUTE_PREFIX}${attribute}`
    const lastTranslatedAttribute = `${LAST_TRANSLATED_ATTRIBUTE_PREFIX}${attribute}`
    const current = element.getAttribute(attribute)
    if (!current) continue

    if (!element.hasAttribute(originalAttribute)) {
      element.setAttribute(originalAttribute, current)
    }
    if (!element.hasAttribute(lastTranslatedAttribute)) {
      element.setAttribute(lastTranslatedAttribute, current)
    }

    let original = element.getAttribute(originalAttribute)
    if (!original) continue
    const lastTranslated = element.getAttribute(lastTranslatedAttribute) ?? current
    if (current !== original && current !== lastTranslated) {
      original = current
      element.setAttribute(originalAttribute, original)
      element.setAttribute(lastTranslatedAttribute, current)
    }

    const translated = translateInternalValue(original)
    element.setAttribute(lastTranslatedAttribute, translated)
    if (current !== translated) {
      element.setAttribute(attribute, translated)
    }
  }
}

const translateInternalTree = (root: ParentNode): void => {
  const walker = document.createTreeWalker(root, NodeFilter.SHOW_TEXT)
  const textNodes: Text[] = []
  while (walker.nextNode()) {
    textNodes.push(walker.currentNode as Text)
  }
  textNodes.forEach(translateTextNode)

  if (root instanceof Element) {
    translateElementAttributes(root)
  }
  root.querySelectorAll?.('*').forEach(translateElementAttributes)
}

const applyInternalI18n = (): void => {
  translateInternalTree(document.body)
}

const ensureInternalI18nObserver = (): void => {
  if (document.documentElement.getAttribute(INTERNAL_I18N_OBSERVER_ID)) {
    return
  }

  document.documentElement.setAttribute(INTERNAL_I18N_OBSERVER_ID, 'true')
  const observer = new MutationObserver(records => {
    for (const record of records) {
      if (record.type === 'characterData' && record.target instanceof Text) {
        translateTextNode(record.target)
      }
      for (const node of Array.from(record.addedNodes)) {
        if (node instanceof Text) {
          translateTextNode(node)
        } else if (node instanceof Element) {
          translateInternalTree(node)
        }
      }
    }
  })
  observer.observe(document.body, {
    childList: true,
    subtree: true,
    characterData: true
  })
  applyInternalI18n()
}

const TOOLTIP_ID = 'marknotepro-global-tooltip'
let globalTooltipEl: HTMLDivElement | null = null
let globalTooltipTextEl: HTMLSpanElement | null = null
let activeTooltipTarget: HTMLElement | null = null

const getOrCreateTooltip = (): HTMLDivElement => {
  if (!globalTooltipEl) {
    globalTooltipEl = document.getElementById(TOOLTIP_ID) as HTMLDivElement | null
  }
  if (!globalTooltipEl) {
    globalTooltipEl = document.createElement('div')
    globalTooltipEl.id = TOOLTIP_ID
    globalTooltipEl.className = 'marknotepro-global-tooltip'
    globalTooltipEl.innerHTML = `
      <span class="marknotepro-global-tooltip-arrow"></span>
      <span class="marknotepro-global-tooltip-text"></span>
    `
    document.body.appendChild(globalTooltipEl)
  }
  globalTooltipTextEl = globalTooltipEl.querySelector('.marknotepro-global-tooltip-text')
  return globalTooltipEl
}

const hideGlobalTooltip = (): void => {
  activeTooltipTarget = null
  if (globalTooltipEl) {
    globalTooltipEl.classList.remove('is-visible')
  }
}

const showGlobalTooltip = (target: HTMLElement, text: string): void => {
  if (!text) {
    hideGlobalTooltip()
    return
  }
  const tooltip = getOrCreateTooltip()
  if (globalTooltipTextEl) {
    globalTooltipTextEl.textContent = text
  }
  activeTooltipTarget = target

  const rect = target.getBoundingClientRect()
  if (rect.width === 0 || rect.height === 0) return

  const top = Math.round(rect.top + rect.height / 2)
  const left = Math.round(rect.right + 9)

  tooltip.style.top = `${top}px`
  tooltip.style.left = `${left}px`
  tooltip.classList.add('is-visible')
}

const triggerReturnWorkspaceTooltipOnActivation = (): void => {
  const noteBtn = document.querySelector<HTMLButtonElement>(
    '.marknotepro-desktop-action[data-locale-key="note"]'
  )
  if (!noteBtn) return

  const tooltipText = getActionTooltipText('note', t('note'))
  showGlobalTooltip(noteBtn, tooltipText)
}

const ensureInstantTooltipObserver = (): void => {
  if (document.documentElement.getAttribute('data-marknotepro-tooltip-installed')) return
  document.documentElement.setAttribute('data-marknotepro-tooltip-installed', 'true')

  // 移上去立刻显示
  document.addEventListener('mouseover', (event) => {
    const rawTarget = event.target as HTMLElement | null
    if (rawTarget?.closest('#app-menu-bar')) {
      const button = rawTarget.closest('button, .toolbar-button')
      if (button) {
        button.removeAttribute('title')
        if (button instanceof HTMLElement) {
          delete button.dataset.actionTooltip
        }
      }
      return
    }

    const target = rawTarget?.closest<HTMLElement>(
      '.marknotepro-desktop-action, [data-action-tooltip]'
    )
    if (!target) return

    if (target.hasAttribute('title')) {
      const rawTitle = target.getAttribute('title') || ''
      if (rawTitle && !target.dataset.actionTooltip) {
        target.dataset.actionTooltip = rawTitle
      }
      target.removeAttribute('title')
    }

    const tooltipText = target.dataset.actionTooltip
    if (tooltipText) {
      showGlobalTooltip(target, tooltipText)
    }
  }, true)

  // 鼠标移动时检测：如果处于激活提示状态且鼠标已移出目标区域，则隐藏
  document.addEventListener('mousemove', (event) => {
    if (activeTooltipTarget && activeTooltipTarget.dataset.localeKey === 'note') {
      const rect = activeTooltipTarget.getBoundingClientRect()
      if (
        event.clientX < rect.left ||
        event.clientX > rect.right ||
        event.clientY < rect.top ||
        event.clientY > rect.bottom
      ) {
        hideGlobalTooltip()
      }
    }
  }, { passive: true })

  // 鼠标离开才消失
  document.addEventListener('mouseout', (event) => {
    const related = (event as MouseEvent).relatedTarget as HTMLElement | null
    const currentTarget = (event.target as HTMLElement | null)?.closest<HTMLElement>(
      '.marknotepro-desktop-action, [data-action-tooltip]'
    )
    if (currentTarget && (!related || !currentTarget.contains(related))) {
      if (activeTooltipTarget === currentTarget) {
        hideGlobalTooltip()
      }
    }
  }, true)

  document.addEventListener('click', () => {
    hideGlobalTooltip()
  }, true)

  window.addEventListener('blur', () => {
    hideGlobalTooltip()
  })

  window.addEventListener('focus', () => {
    window.setTimeout(() => {
      triggerReturnWorkspaceTooltipOnActivation()
    }, 60)
  })

  window.addEventListener('resize', () => {
    hideGlobalTooltip()
  })
}

const ensureKeyboardShortcutObserver = (): void => {
  if (document.documentElement.getAttribute('data-marknotepro-shortcuts-installed')) return
  document.documentElement.setAttribute('data-marknotepro-shortcuts-installed', 'true')

  window.addEventListener('keydown', (event) => {
    if (event.key === 'Escape' || event.code === 'Escape') {
      const hasOpenFlyout = !!document.querySelector(
        '.toolbar-dropdown.open, #foldout-container .foldout .menu-pane, .dialog-container, .modal-backdrop'
      )
      if (!hasOpenFlyout) {
        event.preventDefault()
        ipcRenderer.send('mt::github-desktop::switch-to-note')
      }
    }
  }, true)
}

const getActionTooltipText = (key: ActionKey, text: string): string => {
  if (key === 'note') {
    return `${text} (Esc)`
  }
  return text
}

const createActionButton = (
  key: ActionKey,
  title: string,
  icon: string,
  onClick: (button: HTMLButtonElement) => void | Promise<void>
): HTMLButtonElement => {
  const button = document.createElement('button')
  button.type = 'button'
  button.className = 'marknotepro-desktop-action'
  button.dataset.localeKey = String(key)
  const tooltipText = getActionTooltipText(key, title)
  button.dataset.actionTooltip = tooltipText
  button.setAttribute('aria-label', tooltipText)
  button.removeAttribute('title')
  button.style.cursor = 'pointer'
  button.innerHTML = icon
  button.addEventListener('click', () => {
    void onClick(button)
  })
  return button
}

const TOGGLE_MODE_TOOLTIPS: Record<
  SupportedLanguage,
  { fullscreen: string; drawer: string }
> = {
  'zh-CN': {
    fullscreen: '切换为独立全屏模式',
    drawer: '切换为工作区底栏模式'
  },
  'zh-TW': {
    fullscreen: '切換為獨立全螢幕模式',
    drawer: '切換為工作區底欄模式'
  },
  en: {
    fullscreen: 'Switch to Standalone Fullscreen Mode',
    drawer: 'Switch to Bottom Panel Mode'
  },
  ja: {
    fullscreen: 'スタンドアロン全画面モードに切り替え',
    drawer: 'ボトムパネルモードに切り替え'
  },
  ko: {
    fullscreen: '독립 전체 화면 모드로 전환',
    drawer: '하단 패널 모드로 전환'
  },
  de: {
    fullscreen: 'Zum eigenständigen Vollbildmodus wechseln',
    drawer: 'Zum unteren Panelmodus wechseln'
  },
  fr: {
    fullscreen: 'Passer en mode plein écran autonome',
    drawer: 'Passer en mode panneau inférieur'
  },
  es: {
    fullscreen: 'Cambiar al modo de pantalla completa independiente',
    drawer: 'Cambiar al modo de panel inferior'
  },
  it: {
    fullscreen: 'Passa alla modalità a schermo intero autonoma',
    drawer: 'Passa alla modalità pannello inferiore'
  },
  pt: {
    fullscreen: 'Alternar para o modo de tela cheia independente',
    drawer: 'Alternar para o modo de painel inferior'
  },
  tr: {
    fullscreen: 'Bağımsız Tam Ekran Moduna geç',
    drawer: 'Alt Panel Moduna geç'
  }
}

const getToggleModeTooltipText = (embeddedDrawer: boolean): string => {
  const entry = TOGGLE_MODE_TOOLTIPS[currentLanguage] ?? TOGGLE_MODE_TOOLTIPS.en
  return embeddedDrawer ? entry.fullscreen : entry.drawer
}

const syncToggleModeActionButton = (): void => {
  const btn = document.querySelector<HTMLButtonElement>(`#${ACTIONS_ID} [data-locale-key="togglePanelMode"]`)
  if (!btn) return
  const embedded = document.body.classList.contains('marknotepro-embedded-drawer')
  const tip = getToggleModeTooltipText(embedded)
  btn.innerHTML = embedded ? expandModeIcon : dockBottomModeIcon
  btn.dataset.actionTooltip = tip
  btn.setAttribute('aria-label', tip)
  btn.removeAttribute('title')
}

const updateActionButtonLocales = (): void => {
  const container = document.getElementById(ACTIONS_ID)
  if (!container) return

  syncToggleModeActionButton()

  container.querySelectorAll<HTMLButtonElement>('.marknotepro-desktop-action').forEach(button => {
    const rawKey = button.dataset.localeKey
    if (!rawKey || rawKey === 'togglePanelMode') return
    const key = rawKey as ActionKey

    const tooltipText = getActionTooltipText(key, t(key))
    button.dataset.actionTooltip = tooltipText
    button.setAttribute('aria-label', tooltipText)
    button.removeAttribute('title')
    button.style.cursor = 'pointer'
  })
}

const ensureMarkNoteProActions = (): void => {
  if (document.getElementById(ACTIONS_ID)) {
    updateActionButtonLocales()
    return
  }

  const container = document.createElement('div')
  container.id = ACTIONS_ID
  container.className = 'marknotepro-desktop-actions'

  const toggleBtn = document.createElement('button')
  toggleBtn.type = 'button'
  toggleBtn.className = 'marknotepro-desktop-action'
  toggleBtn.dataset.localeKey = 'togglePanelMode'
  toggleBtn.style.cursor = 'pointer'
  toggleBtn.addEventListener('click', () => {
    ipcRenderer.send('mt::github-desktop::toggle-panel-mode')
  })
  container.appendChild(toggleBtn)

  container.appendChild(createActionButton('setWorkspace', t('setWorkspace'), workspaceIcon, async button => {
    button.disabled = true
    try {
      await ipcRenderer.invoke('mt::github-desktop::choose-workspace-from-current-repository')
    } finally {
      button.disabled = false
    }
  }))

  container.appendChild(createActionButton('note', t('note'), noteIcon, () => {
    ipcRenderer.send('mt::github-desktop::switch-to-note')
  }))

  document.body.appendChild(container)
  syncToggleModeActionButton()
}

let lastAppliedAdapterCss = ''
let themeReplayTimers: number[] = []
let localeReplayTimers: number[] = []
let viewActivatedTooltipTimers: number[] = []
let adapterInstalled = false

const clearTimerList = (timers: number[]): void => {
  while (timers.length > 0) {
    const id = timers.pop()
    if (id !== undefined) {
      window.clearTimeout(id)
    }
  }
}

const applyMarkNoteProTheme = (payload: MarkNoteProThemePayload): void => {
  document.body.classList.toggle('marknotepro-embedded-drawer', payload.embeddedDrawer === true)
  ensureMarkNoteProActions()
  ensureAppMenuButtonObserver()
  ensureInternalI18nObserver()
  ensureInstantTooltipObserver()
  ensureKeyboardShortcutObserver()
  document.body.classList.add('marknotepro-theme-adapted')
  document.body.classList.toggle('marknotepro-theme-dark', payload.isDark)
  document.body.classList.toggle('marknotepro-theme-light', !payload.isDark)
  document.body.classList.toggle('theme-dark', payload.isDark)
  document.body.classList.toggle('theme-light', !payload.isDark)
  document.documentElement.style.colorScheme = payload.isDark ? 'dark' : 'light'
  document.documentElement.dataset.marknoteproTheme = payload.theme

  let style = document.getElementById(STYLE_ID) as HTMLStyleElement | null
  if (!style) {
    style = document.createElement('style')
    style.id = STYLE_ID
    document.head.appendChild(style)
  }
  const nextCss = getAdapterCss(payload)
  if (lastAppliedAdapterCss !== nextCss) {
    lastAppliedAdapterCss = nextCss
    style.textContent = nextCss
  }
}

const applyMarkNoteProLocale = (payload: MarkNoteProLocalePayload): void => {
  currentLanguage = normalizeLanguage(payload.language)
  currentActions = {
    ...currentActions,
    ...(payload.actions ?? {})
  }
  currentInternalText = payload.internalText ?? {}
  document.documentElement.dataset.marknoteproLanguage = currentLanguage
  updateActionButtonLocales()
  syncAppMenuButtons()
  applyInternalI18n()
  clearTimerList(localeReplayTimers)
  localeReplayTimers.push(
    window.setTimeout(applyInternalI18n, 100),
    window.setTimeout(applyInternalI18n, 350)
  )
  window.requestAnimationFrame(() => {
    window.requestAnimationFrame(() => applyInternalI18n())
  })
}

const showHostToast = (payload: { type?: string; message?: string }): void => {
  const message = payload?.message?.trim()
  if (!message) return
  ;(ipcRenderer as unknown as { send: (channel: string, data: unknown) => void }).send(
    'mt::notice:show',
    {
      type: payload.type || 'info',
      message
    }
  )
}

export const installMarkNoteProThemeAdapter = (): void => {
  if (adapterInstalled) return
  adapterInstalled = true

  applyMarkNoteProTheme({
    ...DEFAULT_THEME_PAYLOAD,
    isDark: window.matchMedia?.('(prefers-color-scheme: dark)').matches ?? false
  })

  ipcRenderer.on('marknotepro-theme-updated', (_event, payload: MarkNoteProThemePayload) => {
    applyMarkNoteProTheme(payload)
    clearTimerList(themeReplayTimers)
    themeReplayTimers.push(
      window.setTimeout(() => applyMarkNoteProTheme(payload), 100),
      window.setTimeout(() => applyMarkNoteProTheme(payload), 500)
    )
  })

  ipcRenderer.on('marknotepro-locale-updated', (_event, payload: MarkNoteProLocalePayload) => {
    applyMarkNoteProLocale(payload)
  })

  ipcRenderer.on('marknotepro-toast', (_event, payload: { type?: string; message?: string }) => {
    showHostToast(payload)
  })

  ipcRenderer.on('marknotepro-view-activated', () => {
    triggerReturnWorkspaceTooltipOnActivation()
    clearTimerList(viewActivatedTooltipTimers)
    viewActivatedTooltipTimers.push(
      window.setTimeout(triggerReturnWorkspaceTooltipOnActivation, 80),
      window.setTimeout(triggerReturnWorkspaceTooltipOnActivation, 200)
    )
  })
}
