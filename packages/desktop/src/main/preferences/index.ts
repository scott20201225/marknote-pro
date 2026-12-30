import fs from 'fs'
import path from 'path'
import Store, { type Schema } from 'electron-store'
import { app, BrowserWindow, ipcMain, nativeTheme } from 'electron'
import log from 'electron-log'
import { isOsx, isWindows } from '../config'
import { hasSameKeys } from '../utils'
import { onInternalChannel } from '../utils/internalIpc'
import { DEFAULT_LANGUAGE, getSupportedLanguages, isLanguageSupported } from 'common/i18n'
import { normalizeAppTheme } from 'common/theme'
import { TypedEmitter } from '@shared/types/typedEmitter'
import type { IUserPreferences } from '@shared/types/preferences'
import { configureLinkOpenWithPreferences } from '../utils/linkOpenWith'
import schema from './schema.json'

const PREFERENCES_FILE_NAME = 'preferences'

// The Preference class extends EventEmitter but does not currently emit any
// events itself — keep the event map empty until concrete events are added.
type PreferenceEvents = Record<string, unknown[]>

// Structural subset of EnvPaths/AppPaths — only `preferencesPath` is read here.
interface AppPaths {
  readonly preferencesPath: string
}

class Preference extends TypedEmitter<PreferenceEvents> {
  public readonly preferencesPath: string
  public readonly hasPreferencesFile: boolean
  public readonly store: Store<IUserPreferences>
  public readonly staticPath: string

  /**
   * @param paths The path instance.
   *
   * NOTE: This throws an exception when validation fails.
   */
  constructor(paths: AppPaths) {
    // TODO: Preferences should not loaded if global.MARKNOTEPRO_SAFE_MODE is set.
    super()

    const { preferencesPath } = paths
    this.preferencesPath = preferencesPath
    this.hasPreferencesFile = fs.existsSync(
      path.join(this.preferencesPath, `./${PREFERENCES_FILE_NAME}.json`)
    )
    this.store = new Store<IUserPreferences>({
      schema: schema as unknown as Schema<IUserPreferences>,
      name: PREFERENCES_FILE_NAME,
      migrations: {
        '0.18.6': (store) => {
          if (store.get('startUpAction') === 'lastState') {
            store.set('startUpAction', 'openLastFolder')
          }
        },
        '0.20.0-scott.13': (store) => {
          if (store.get('footnote') === false) {
            store.set('footnote', true)
          }
        }
      },
      beforeEachMigration: (_store, context) => {
        log.info(`Preferences migration: ${context.fromVersion} -> ${context.toVersion}`)
      }
    })

    this.staticPath = path.join(global.__static, 'preference.json')
    this.init()
    configureLinkOpenWithPreferences({
      get: () => this.getItem<Record<string, string>>('linkOpenWithByExtension') ?? {},
      set: value => this.setItem('linkOpenWithByExtension', value)
    })
  }

  init = (): void => {
    let defaultSettings: Record<string, unknown> | null = null
    try {
      defaultSettings = JSON.parse(fs.readFileSync(this.staticPath, { encoding: 'utf8' }) || '{}')

      // Set best theme on first application start.
      if (nativeTheme.shouldUseDarkColors) {
        defaultSettings!.theme = 'dark'
      }

      // Set system language on first application start
      if (!this.hasPreferencesFile) {
        defaultSettings!.language = DEFAULT_LANGUAGE
      }
    } catch (err) {
      log.error(err)
    }

    if (!defaultSettings) {
      throw new Error('Can not load static preference.json file')
    }

    // Force frostedGlass disabled across all platforms (including macOS) to prevent canvas ghosting.
    defaultSettings.frostedGlass = false
    defaultSettings.gitPanelMode = 'drawer'

    if (!this.hasPreferencesFile) {
      this.store.set(defaultSettings)
    } else {
      // Because `this.getAll()` will return a plainObject, so we can not use `hasOwnProperty` method
      // const plainObject = () => Object.create(null)
      const userSetting = this.getAll() as Record<string, unknown>
      let normalizedExistingValues = false
      const normalizedLanguage = this._normalizeLanguage(userSetting.language)
      const normalizedTheme = normalizeAppTheme(userSetting.theme)
      const normalizedLightTheme = normalizeAppTheme(userSetting.lightModeTheme, 'light')
      const normalizedDarkTheme = normalizeAppTheme(userSetting.darkModeTheme, 'dark')

      if (userSetting.startUpAction !== 'folder') {
        userSetting.startUpAction = 'folder'
        normalizedExistingValues = true
      }

      if (userSetting.language !== normalizedLanguage) {
        userSetting.language = normalizedLanguage
        normalizedExistingValues = true
      }
      if (userSetting.theme !== normalizedTheme) {
        userSetting.theme = normalizedTheme
        normalizedExistingValues = true
      }
      if (userSetting.lightModeTheme !== normalizedLightTheme) {
        userSetting.lightModeTheme = normalizedLightTheme
        normalizedExistingValues = true
      }
      if (userSetting.darkModeTheme !== normalizedDarkTheme) {
        userSetting.darkModeTheme = normalizedDarkTheme
        normalizedExistingValues = true
      }
      // Update outdated settings
      const requiresUpdate = !hasSameKeys(defaultSettings, userSetting)
      const userSettingKeys = Object.keys(userSetting)
      const defaultSettingKeys = Object.keys(defaultSettings)

      if (userSetting.frostedGlass !== false) {
        userSetting.frostedGlass = false
        normalizedExistingValues = true
      }
      const normalizedGitPanelMode = userSetting.gitPanelMode === 'fullscreen' ? 'fullscreen' : 'drawer'
      if (userSetting.gitPanelMode !== normalizedGitPanelMode) {
        userSetting.gitPanelMode = normalizedGitPanelMode
        normalizedExistingValues = true
      }

      if (Object.hasOwn(userSetting, 'editorFrostedGlass')) {
        delete userSetting.editorFrostedGlass
        this.store.delete('editorFrostedGlass')
      }

      // Heading numbering is now per-document state. Remove the legacy global
      // preference even when users upgrade from a build that kept it in schema.
      if (Object.hasOwn(userSetting, 'titleNumbering')) {
        delete userSetting.titleNumbering
        this.store.delete('titleNumbering')
      }

      if (requiresUpdate) {
        // TODO(fxha): For performance reasons, we should try to replace 'electron-store' because
        //   it does multiple blocking I/O calls when changing entries. There is no transaction or
        //   async I/O available. The core reason we changed to it was JSON scheme validation.

        // Remove outdated settings
        for (const key of userSettingKeys) {
          if (!defaultSettingKeys.includes(key)) {
            delete userSetting[key]
            this.store.delete(key)
          }
        }

        // Add new setting options
        let addedNewEntries = false
        for (const key in defaultSettings) {
          if (!userSettingKeys.includes(key)) {
            addedNewEntries = true
            userSetting[key] = defaultSettings[key]
          }
        }
        if (addedNewEntries || normalizedExistingValues) {
          this.store.set(userSetting)
        }
      } else if (normalizedExistingValues) {
        this.store.set(userSetting)
      }
    }

    this._listenForIpcMain()
  }

  getAll(): IUserPreferences {
    return this.store.store as IUserPreferences
  }

  getRendererPreferences(): IUserPreferences {
    const preferences = { ...this.getAll() }
    if (isWindows) {
      preferences.titleBarStyle = 'native'
    }
    preferences.frostedGlass = false
    return preferences
  }

  setItem(key: string, value: unknown): void {
    if (key === 'editorFrostedGlass') {
      key = 'frostedGlass'
    }
    if (key === 'frostedGlass') {
      value = false
    }
    if (key === 'language') {
      value = this._normalizeLanguage(value)
    } else if (key === 'theme') {
      value = normalizeAppTheme(value)
    } else if (key === 'lightModeTheme') {
      value = normalizeAppTheme(value, 'light')
    } else if (key === 'darkModeTheme') {
      value = normalizeAppTheme(value, 'dark')
    }

    this.store.set(key, value)
    ipcMain.emit('broadcast-preferences-changed', { [key]: value })
  }

  getItem<T = unknown>(key: string): T {
    return this.store.get(key) as T
  }

  /**
   * Change multiple setting entries.
   *
   * @param settings A settings object or subset object with key/value entries.
   */
  setItems(settings: Record<string, unknown> | null | undefined): void {
    if (!settings) {
      log.error('Cannot change settings without entires: object is undefined or null.')
      return
    }

    Object.keys(settings).forEach((key) => {
      this.setItem(key, settings[key])
    })
  }

  getPreferredEol(): 'lf' | 'crlf' {
    const endOfLine = this.getItem<string>('endOfLine')
    if (endOfLine === 'lf') {
      return 'lf'
    }
    return endOfLine === 'crlf' || isWindows ? 'crlf' : 'lf'
  }

  exportJSON(): void {
    // todo
  }

  importJSON(): void {
    // todo
  }

  _listenForIpcMain(): void {
    ipcMain.on('mt::ask-for-user-preference', (e) => {
      const win = BrowserWindow.fromWebContents(e.sender)
      if (win) {
        win.webContents.send('mt::user-preference', this.getRendererPreferences())
      }
    })
    ipcMain.on('mt::set-user-preference', (_e, settings: Record<string, unknown>) => {
      this.setItems(settings)
    })
    ipcMain.on('mt::cmd-toggle-autosave', () => {
      this.setItem('autoSave', !this.getItem('autoSave'))
    })

    onInternalChannel('set-user-preference', (settings: Record<string, unknown>) => {
      this.setItems(settings)
    })
  }

  /**
   * Gets the system language, or null if it's not in the supported list
   * @returns Supported system language code or null
   */
  _getSystemLanguage(): string | null {
    try {
      // Get the system language
      const systemLocale = app.getLocale()
      log.info(`System locale detected: ${systemLocale}`)

      // Get the list of supported languages
      const supportedLanguages = getSupportedLanguages()

      // Directly match the full language code (e.g. zh-CN)
      if (isLanguageSupported(systemLocale)) {
        log.info(`Using system language: ${systemLocale}`)
        return systemLocale
      }

      // Attempt to match the primary part of the language (e.g. zh)
      const primaryLanguage = systemLocale.split('-')[0]!
      const matchedLanguage = supportedLanguages.find((lang) => lang.startsWith(primaryLanguage))

      if (matchedLanguage) {
        log.info(`Using matched language: ${matchedLanguage} for system locale: ${systemLocale}`)
        return matchedLanguage
      }

      log.info(`System language ${systemLocale} not supported, will use default language`)
      return DEFAULT_LANGUAGE
    } catch (error) {
      log.error('Error detecting system language:', error)
      return DEFAULT_LANGUAGE
    }
  }

  _normalizeLanguage(language: unknown): string {
    return typeof language === 'string' && isLanguageSupported(language)
      ? language
      : DEFAULT_LANGUAGE
  }
}

export default Preference
