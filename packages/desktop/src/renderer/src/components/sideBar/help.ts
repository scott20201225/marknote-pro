import { h } from 'vue'
import {
  Folder as FilesIcon,
  Search as SearchIcon,
  Setting as SettingIcon,
  Crop as CropIcon,
  DocumentCopy as DocumentCopyIcon,
  Share as ShareIcon,
  Switch as SwitchIcon,
  FolderAdd as FolderAddIcon
} from '@element-plus/icons-vue'
import { t } from '@/i18n'

export interface SideBarIconEntry {
  id: string
  name: () => string
  icon: unknown
}

export const sideBarIcons: SideBarIconEntry[] = [
  {
    id: 'files',
    name: () => t('sideBar.icons.files'),
    icon: FilesIcon
  },
  {
    id: 'search',
    name: () => t('sideBar.icons.search'),
    icon: SearchIcon
  },
  {
    id: 'switchGitWorkspace',
    name: () => t('sideBar.icons.switchGitWorkspace'),
    icon: SwitchIcon
  },
  {
    id: 'mergeWorkspace',
    name: () => t('sideBar.icons.mergeWorkspace'),
    icon: FolderAddIcon
  },
  {
    id: 'screenCapture',
    name: () => {
      const isMac = navigator.userAgent.includes('Mac') || navigator.platform.includes('Mac')
      const shortcut = isMac ? 'Control+Shift+1' : 'Ctrl+Shift+1'
      return `${t('sideBar.icons.screenCapture')} (${shortcut})`
    },
    icon: CropIcon
  },
  {
    id: 'clipboardHistory',
    name: () => {
      const isMac = navigator.userAgent.includes('Mac') || navigator.platform.includes('Mac')
      const shortcut = isMac ? 'Control+Shift+3' : 'Ctrl+Shift+3'
      return `${t('sideBar.icons.clipboardHistory')} (${shortcut})`
    },
    icon: DocumentCopyIcon
  },
  {
    id: 'fastNote',
    name: () => {
      const isMac = navigator.userAgent.includes('Mac') || navigator.platform.includes('Mac')
      const shortcut = isMac ? 'Control+Shift+2' : 'Ctrl+Shift+2'
      return `${t('sideBar.icons.fastNote')} (${shortcut})`
    },
    icon: {
      render: () =>
        h(
          'svg',
          {
            viewBox: '0 0 24 24',
            fill: 'none',
            stroke: 'currentColor',
            'stroke-width': '1.8',
            'stroke-linecap': 'round',
            'stroke-linejoin': 'round'
          },
          [
            h('path', { d: 'M13 2L4 14h7l-1 8 9-12h-7l1-8z' })
          ]
        )
    }
  },
  {
    id: 'lanShare',
    name: () => t('sideBar.icons.lanShare'),
    icon: ShareIcon
  },
  {
    id: 'markShare',
    name: () => t('sideBar.icons.markShare'),
    icon: {
      render: () =>
        h(
          'svg',
          {
            viewBox: '0 0 24 24',
            fill: 'none',
            stroke: 'currentColor',
            'stroke-width': '1.8',
            'stroke-linecap': 'round',
            'stroke-linejoin': 'round'
          },
          [
            h('path', { d: 'M12 20a8 8 0 1 0-8-8' }),
            h('path', { d: 'M12 16a4 4 0 1 0-4-4' }),
            h('circle', { cx: '12', cy: '12', r: '1.5', fill: 'currentColor' }),
            h('path', { d: 'M6 19l6-7 6 7' })
          ]
        )
    }
  }
]

export const sideBarBottomIcons: SideBarIconEntry[] = [
  {
    id: 'settings',
    name: () => t('sideBar.icons.settings'),
    icon: SettingIcon
  },
  {
    id: 'git',
    name: () => t('sideBar.icons.git'),
    icon: {
      render: () =>
        h(
          'svg',
          {
            viewBox: '0 0 24 24',
            fill: 'currentColor'
          },
          [
            h('path', {
              d: 'M12 2C6.477 2 2 6.484 2 12.017c0 4.425 2.865 8.18 6.839 9.504.5.092.682-.217.682-.483 0-.237-.008-.868-.013-1.703-2.782.605-3.369-1.343-3.369-1.343-.454-1.158-1.11-1.466-1.11-1.466-.908-.62.069-.608.069-.608 1.003.07 1.53 1.032 1.53 1.032.892 1.53 2.341 1.088 2.91.832.092-.647.35-1.088.636-1.338-2.22-.253-4.555-1.113-4.555-4.951 0-1.093.39-1.988 1.029-2.688-.103-.253-.446-1.272.098-2.65 0 0 .84-.27 2.75 1.026A9.564 9.564 0 0 1 12 6.844c.85.004 1.705.115 2.504.337 1.909-1.296 2.747-1.027 2.747-1.027.546 1.379.202 2.398.1 2.651.64.7 1.028 1.595 1.028 2.688 0 3.848-2.339 4.695-4.566 4.943.359.309.678.92.678 1.855 0 1.338-.012 2.419-.012 2.747 0 .268.18.58.688.482A10.019 10.019 0 0 0 22 12.017C22 6.484 17.522 2 12 2z'
            })
          ]
        )
    }
  }
]

