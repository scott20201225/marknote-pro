import type { GitHubDesktopLocalePayload, GitHubDesktopThemePayload } from '@shared/types/ipc'

export const GITHUB_DESKTOP_THEME_VARIABLES = [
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

export const buildGitHubDesktopThemePayload = ({
  theme,
  frostedGlass,
  embeddedDrawer
}: {
  theme: string
  frostedGlass: boolean
  embeddedDrawer: boolean
}): GitHubDesktopThemePayload => {
  const style = window.getComputedStyle(document.documentElement)
  const colors: Record<string, string> = {}
  for (const name of GITHUB_DESKTOP_THEME_VARIABLES) {
    const value = style.getPropertyValue(`--${name}`).trim()
    if (value) {
      colors[name] = value
    }
  }

  return {
    theme,
    isDark: document.body.classList.contains('dark'),
    frostedGlass,
    embeddedDrawer,
    colors
  }
}

export const buildGitHubDesktopLocalePayload = (language: string): GitHubDesktopLocalePayload => ({
  language
})
