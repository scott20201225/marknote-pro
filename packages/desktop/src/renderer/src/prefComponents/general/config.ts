import { APP_LANGUAGE_OPTIONS } from '@shared/i18n'
import { t } from '../../i18n'
import type { PrefSelectOption } from '../common/types'

export const getTitleBarStyleOptions = (): PrefSelectOption<string>[] => [
  {
    label: t('preferences.general.window.titleBarStyle.custom'),
    value: 'custom'
  },
  {
    label: t('preferences.general.window.titleBarStyle.native'),
    value: 'native'
  }
]

export const zoomOptions: PrefSelectOption<number>[] = [
  {
    label: '50.0%',
    value: 0.5
  },
  {
    label: '62.5%',
    value: 0.625
  },
  {
    label: '75.0%',
    value: 0.75
  },
  {
    label: '87.5%',
    value: 0.875
  },
  {
    label: '100.0%',
    value: 1.0
  },
  {
    label: '112.5%',
    value: 1.125
  },
  {
    label: '125.0%',
    value: 1.25
  },
  {
    label: '137.5%',
    value: 1.375
  },
  {
    label: '150.0%',
    value: 1.5
  },
  {
    label: '162.5%',
    value: 1.625
  },
  {
    label: '175.0%',
    value: 1.75
  },
  {
    label: '187.5%',
    value: 1.875
  },
  {
    label: '200.0%',
    value: 2.0
  }
]

export const getFileSortByOptions = (): PrefSelectOption<string>[] => [
  {
    label: t('preferences.general.sidebar.fileSortBy.filename'),
    value: 'title'
  },
  {
    label: t('preferences.general.sidebar.fileSortBy.creationTime'),
    value: 'created'
  },
  {
    label: t('preferences.general.sidebar.fileSortBy.modificationTime'),
    value: 'modified'
  },
  {
    label: t('preferences.general.sidebar.fileSortBy.fileType'),
    value: 'type'
  },
  {
    label: t('preferences.general.sidebar.fileSortBy.fileSize'),
    value: 'size'
  }
]

export const getFileSortOrderOptions = (sortBy: string = 'title'): PrefSelectOption<string>[] => {
  if (sortBy === 'title' || sortBy === 'type') {
    return [
      { label: t('preferences.general.sidebar.fileSortOrder.aToZ'), value: 'asc' },
      { label: t('preferences.general.sidebar.fileSortOrder.zToA'), value: 'desc' }
    ]
  }
  if (sortBy === 'size') {
    return [
      { label: t('preferences.general.sidebar.fileSortOrder.smallestFirst'), value: 'asc' },
      { label: t('preferences.general.sidebar.fileSortOrder.largestFirst'), value: 'desc' }
    ]
  }
  return [
    { label: t('preferences.general.sidebar.fileSortOrder.oldestFirst'), value: 'asc' },
    { label: t('preferences.general.sidebar.fileSortOrder.newestFirst'), value: 'desc' }
  ]
}

export const getGitPanelModeOptions = (): PrefSelectOption<string>[] => [
  {
    label: t('preferences.general.sidebar.gitPanelMode.drawer'),
    value: 'drawer'
  },
  {
    label: t('preferences.general.sidebar.gitPanelMode.fullscreen'),
    value: 'fullscreen'
  }
]

export const getLanguageOptions = (): PrefSelectOption<string>[] =>
  APP_LANGUAGE_OPTIONS.map((option) => ({
    label: option.label,
    value: option.value
  }))
