import fs from 'fs'
import path from 'path'
import { describe, expect, it } from 'vitest'
import zhCn from '../../../static/locales/zh-CN.json'
import en from '../../../static/locales/en.json'
import { SUPPORTED_LANGUAGES } from '@shared/i18n'
import {
  COMMAND_FILE_PREFS_KEYS,
  IMAGE_SHOW_IN_FOLDER_KEYS,
  MARKSHARE_OPEN_FOLDER_KEYS,
  MARKSHARE_USAGE_TIP_KEYS,
  MENU_FILE_PREFS_KEYS,
  PREFERENCES_SEARCH_PLACEHOLDER_KEYS,
  PREFERENCES_TITLE_KEYS,
  SIDEBAR_MOVE_TO_TRASH_KEYS,
  SIDEBAR_SHOW_IN_FOLDER_KEYS,
  SIDEBAR_TRASH_DIR_CONFIRM_KEYS,
  SIDEBAR_TRASH_FALLBACK_MESSAGE_KEYS,
  SIDEBAR_TRASH_FALLBACK_TITLE_KEYS,
  SIDEBAR_TRASH_FILE_CONFIRM_KEYS,
  TABS_SHOW_IN_FOLDER_KEYS,
  normalizeMarkShareOsType,
  pickOsLocaleKey,
  resolveRuntimePlatform,
  type RuntimeOsFamily
} from '@shared/platformTerms'

function getNestedValue(obj: Record<string, unknown>, dotKey: string): string | undefined {
  let cursor: unknown = obj
  for (const seg of dotKey.split('.')) {
    if (!cursor || typeof cursor !== 'object' || !(seg in (cursor as Record<string, unknown>))) {
      return undefined
    }
    cursor = (cursor as Record<string, unknown>)[seg]
  }
  return typeof cursor === 'string' ? cursor : undefined
}

const ALL_KEY_MAPS = [
  SIDEBAR_MOVE_TO_TRASH_KEYS,
  SIDEBAR_TRASH_FILE_CONFIRM_KEYS,
  SIDEBAR_TRASH_DIR_CONFIRM_KEYS,
  SIDEBAR_TRASH_FALLBACK_TITLE_KEYS,
  SIDEBAR_TRASH_FALLBACK_MESSAGE_KEYS,
  SIDEBAR_SHOW_IN_FOLDER_KEYS,
  TABS_SHOW_IN_FOLDER_KEYS,
  IMAGE_SHOW_IN_FOLDER_KEYS,
  MARKSHARE_USAGE_TIP_KEYS,
  MARKSHARE_OPEN_FOLDER_KEYS,
  PREFERENCES_TITLE_KEYS,
  PREFERENCES_SEARCH_PLACEHOLDER_KEYS,
  MENU_FILE_PREFS_KEYS,
  COMMAND_FILE_PREFS_KEYS
]

describe('platformTerms', () => {
  it('resolves runtime platform across darwin, win32, linux, and ohos/openharmony/harmonyos', () => {
    expect(resolveRuntimePlatform('darwin')).toBe('darwin')
    expect(resolveRuntimePlatform('win32')).toBe('win32')
    expect(resolveRuntimePlatform('linux')).toBe('linux')
    expect(resolveRuntimePlatform('ohos')).toBe('harmonyos')
    expect(resolveRuntimePlatform('openharmony')).toBe('harmonyos')
    expect(resolveRuntimePlatform('harmonyos')).toBe('harmonyos')
  })

  it('normalizes MarkShare osType preserving harmonyos', () => {
    expect(normalizeMarkShareOsType('darwin')).toBe('darwin')
    expect(normalizeMarkShareOsType('win32')).toBe('win32')
    expect(normalizeMarkShareOsType('ohos')).toBe('harmonyos')
    expect(normalizeMarkShareOsType('openharmony')).toBe('harmonyos')
    expect(normalizeMarkShareOsType('harmonyos')).toBe('harmonyos')
    expect(normalizeMarkShareOsType('unknown')).toBe('linux')
  })

  it('picks OS-specific trash and file-manager terms without neutral fallbacks', () => {
    expect(getNestedValue(zhCn, pickOsLocaleKey(SIDEBAR_MOVE_TO_TRASH_KEYS, 'darwin'))).toBe('移动到废纸篓')
    expect(getNestedValue(zhCn, pickOsLocaleKey(SIDEBAR_MOVE_TO_TRASH_KEYS, 'win32'))).toBe('移动到回收站')
    expect(getNestedValue(zhCn, pickOsLocaleKey(SIDEBAR_MOVE_TO_TRASH_KEYS, 'linux'))).toBe('移动到回收站')
    expect(getNestedValue(zhCn, pickOsLocaleKey(SIDEBAR_MOVE_TO_TRASH_KEYS, 'ohos'))).toBe('移动到回收站')

    expect(getNestedValue(zhCn, pickOsLocaleKey(SIDEBAR_TRASH_FILE_CONFIRM_KEYS, 'darwin'))).toContain('废纸篓')
    expect(getNestedValue(zhCn, pickOsLocaleKey(SIDEBAR_TRASH_FILE_CONFIRM_KEYS, 'win32'))).toContain('回收站')
    expect(getNestedValue(zhCn, pickOsLocaleKey(SIDEBAR_TRASH_FILE_CONFIRM_KEYS, 'darwin'))).not.toContain('永久删除')

    expect(getNestedValue(zhCn, pickOsLocaleKey(SIDEBAR_SHOW_IN_FOLDER_KEYS, 'darwin'))).toBe('在访达中显示')
    expect(getNestedValue(zhCn, pickOsLocaleKey(SIDEBAR_SHOW_IN_FOLDER_KEYS, 'win32'))).toBe('在资源管理器中显示')
    expect(getNestedValue(zhCn, pickOsLocaleKey(SIDEBAR_SHOW_IN_FOLDER_KEYS, 'linux'))).toBe('在文件管理器中显示')
    expect(getNestedValue(zhCn, pickOsLocaleKey(SIDEBAR_SHOW_IN_FOLDER_KEYS, 'ohos'))).toBe('在文件管理中显示')

    expect(getNestedValue(zhCn, pickOsLocaleKey(PREFERENCES_TITLE_KEYS, 'darwin'))).toBe('偏好设置')
    expect(getNestedValue(zhCn, pickOsLocaleKey(PREFERENCES_TITLE_KEYS, 'win32'))).toBe('设置')
    expect(getNestedValue(zhCn, pickOsLocaleKey(PREFERENCES_TITLE_KEYS, 'ohos'))).toBe('设置')
  })

  it('has valid translations and minified parity across all 11 supported languages', () => {
    const localesDir = path.resolve(__dirname, '../../../static/locales')
    const platforms: RuntimeOsFamily[] = ['darwin', 'win32', 'linux', 'harmonyos']

    expect(getNestedValue(en, 'contextMenu.sideBar.moveToTrash')).toBe('Move to Trash')

    for (const lang of SUPPORTED_LANGUAGES) {
      const jsonPath = path.join(localesDir, `${lang}.json`)
      const minPath = path.join(localesDir, `${lang}.min.json`)
      const parsed = JSON.parse(fs.readFileSync(jsonPath, 'utf8')) as Record<string, unknown>
      const minParsed = fs.existsSync(minPath)
        ? (JSON.parse(fs.readFileSync(minPath, 'utf8')) as Record<string, unknown>)
        : null

      for (const map of ALL_KEY_MAPS) {
        for (const p of platforms) {
          const key = map[p]
          expect(getNestedValue(parsed, key), `${lang}.json missing ${key}`).toBeTruthy()
          if (minParsed) {
            expect(getNestedValue(minParsed, key), `${lang}.min.json missing ${key}`).toBeTruthy()
          }
        }
      }

      for (const extraKey of [
        'markShare.osHarmony',
        'markShare.osHarmonyShort',
        'kdbx.qrPasteHint',
        'kdbx.batchDropOrPasteImage',
        'contextMenu.sideBar.permanentDeleteConfirmBtn',
        'contextMenu.sideBar.trashFallbackCancelBtn'
      ]) {
        const val = getNestedValue(parsed, extraKey)
        expect(val, `${lang}.json missing ${extraKey}`).toBeTruthy()
        if (minParsed) {
          expect(getNestedValue(minParsed, extraKey), `${lang}.min.json missing ${extraKey}`).toBe(val)
        }
        if (extraKey.startsWith('kdbx.')) {
          expect(val, `${lang}.json ${extraKey} should use {shortcut}`).toContain('{shortcut}')
        }
      }
    }
  })
})
