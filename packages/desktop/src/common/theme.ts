export const railscastsThemes: readonly string[] = Object.freeze([
  'dark',
  'material-dark',
  // New gogh dark themes
  'dracula',
  'nord',
  'catppuccin-mocha',
  'gruvbox-dark',
  'tokyo-night',
  'tokyo-night-storm',
  'solarized-dark',
  'ayu-dark',
  'ayu-mirage',
  'everforest-dark',
  'rose-pine',
  'rose-pine-moon',
  'monokai-pro',
  'synthwave-84',
  'horizon-dark',
  'palenight',
  'oxocarbon-dark',
  'kanagawa',
  'nightfox',
  'cyberdream'
])

export const oneDarkThemes: readonly string[] = Object.freeze(['one-dark'])

export const isDarkThemeId = (theme: unknown): theme is string => {
  return (
    typeof theme === 'string' && (railscastsThemes.includes(theme) || oneDarkThemes.includes(theme))
  )
}

export const normalizeAppTheme = (
  theme: unknown,
  fallback = 'light'
): string => {
  if (typeof theme === 'string' && theme.trim()) {
    return theme
  }

  return fallback
}

// Each built-in theme's editor background colour, kept in sync with the
// `--editorBgColor` of the matching renderer theme (renderer/src/assets/themes/
// *.theme.css; the default light theme lives in styles/index.css and is handled
// by the white fallback below). The main process paints a freshly-created window
// with this colour before the renderer loads, so a dark theme no longer flashes
// white on launch (#3957).
const themeBackgroundColors: ReadonlyMap<string, string> = new Map([
  ['ayu-dark', '#0a0e14'],
  ['ayu-light', '#fafafa'],
  ['ayu-mirage', '#1f2430'],
  ['catppuccin-latte', '#eff1f5'],
  ['catppuccin-mocha', '#1e1e2e'],
  ['cyberdream', '#16181a'],
  ['dark', '#282828'],
  ['dracula', '#282a36'],
  ['everforest-dark', '#2d353b'],
  ['everforest-light', '#fdf6e3'],
  ['graphite', '#f7f7f7'],
  ['gruvbox-dark', '#282828'],
  ['gruvbox-light', '#fbf1c7'],
  ['horizon-dark', '#1c1e26'],
  ['kanagawa', '#1f1f28'],
  ['material-dark', '#34393f'],
  ['monokai-pro', '#2d2a2e'],
  ['nightfox', '#192330'],
  ['nord', '#2e3440'],
  ['one-dark', '#282c34'],
  ['oxocarbon-dark', '#161616'],
  ['palenight', '#292d3e'],
  ['rose-pine', '#191724'],
  ['rose-pine-dawn', '#faf4ed'],
  ['rose-pine-moon', '#232136'],
  ['solarized-dark', '#002b36'],
  ['solarized-light', '#fdf6e3'],
  ['synthwave-84', '#262335'],
  ['tokyo-night', '#1a1b26'],
  ['tokyo-night-light', '#d5d6db'],
  ['tokyo-night-storm', '#24283b'],
  ['ulysses', '#f3f3f3']
])

const DARK_FALLBACK_BACKGROUND = '#282828'
const LIGHT_FALLBACK_BACKGROUND = '#ffffff'

/**
 * Background colour to paint a freshly-created window before the renderer
 * loads, so the window matches the active theme instead of flashing white
 * (#3957). Falls back by dark/light classification for any theme without an
 * explicit colour (e.g. the default light theme or a future/custom theme).
 */
export const getThemeBackgroundColor = (theme: string | undefined): string => {
  const exact = typeof theme === 'string' ? themeBackgroundColors.get(theme) : undefined
  if (exact) return exact
  return isDarkThemeId(theme) ? DARK_FALLBACK_BACKGROUND : LIGHT_FALLBACK_BACKGROUND
}

/**
 * Normalize a CSS `#rgb`, `#rrggbb`, `#rrggbbaa`, or `rgb(...)`/`rgba(...)`
 * color into an opaque `#rrggbb` string suitable for `WebContentsView.setBackgroundColor`.
 */
export const toOpaqueHexColor = (color: unknown, fallback = LIGHT_FALLBACK_BACKGROUND): string => {
  if (typeof color !== 'string') return fallback
  const trimmed = color.trim()
  const hexMatch = /^#([0-9a-f]{3}|[0-9a-f]{6}|[0-9a-f]{8})$/i.exec(trimmed)
  if (hexMatch) {
    const raw = hexMatch[1]
    if (raw.length === 3) {
      return `#${raw[0]}${raw[0]}${raw[1]}${raw[1]}${raw[2]}${raw[2]}`.toLowerCase()
    }
    return `#${raw.slice(0, 6)}`.toLowerCase()
  }
  const rgbMatch = /^rgba?\(\s*(\d+(?:\.\d+)?)\s*,\s*(\d+(?:\.\d+)?)\s*,\s*(\d+(?:\.\d+)?)/i.exec(trimmed)
  if (rgbMatch) {
    const toByte = (v: string) => Math.max(0, Math.min(255, Math.round(Number(v)))).toString(16).padStart(2, '0')
    return `#${toByte(rgbMatch[1]!)}${toByte(rgbMatch[2]!)}${toByte(rgbMatch[3]!)}`
  }
  return fallback
}

/**
 * Resolve the native `WebContentsView` backing color. Only macOS frosted-glass
 * mode needs a transparent `#00000000` surface; opaque modes must use a solid
 * color so Chromium's compositor clears every frame cleanly without trailing.
 */
export const resolveEmbeddedViewBackgroundColor = (options: {
  frostedGlass?: boolean
  backgroundColor?: unknown
  theme?: string
  isDark?: boolean
}): string => {
  if (process.platform === 'darwin' && options.frostedGlass === true) {
    return '#00000000'
  }
  const fallback =
    typeof options.theme === 'string' && options.theme
      ? getThemeBackgroundColor(options.theme)
      : options.isDark
        ? DARK_FALLBACK_BACKGROUND
        : LIGHT_FALLBACK_BACKGROUND
  return toOpaqueHexColor(options.backgroundColor, fallback)
}

export interface DiagramThemeOptions {
  mermaidTheme: 'dark' | 'default'
  vegaTheme: 'dark' | 'latimes'
}

/**
 * Resolve Muya's diagram renderer themes from the active application theme ID.
 */
export const getDiagramThemes = (theme: unknown): DiagramThemeOptions => {
  return isDarkThemeId(theme)
    ? { mermaidTheme: 'dark', vegaTheme: 'dark' }
    : { mermaidTheme: 'default', vegaTheme: 'latimes' }
}
