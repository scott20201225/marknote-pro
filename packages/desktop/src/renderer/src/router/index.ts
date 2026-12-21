import type { RouteRecordRaw } from 'vue-router'
// .vue extensions are explicit so TS resolves them through the *.vue module
// shim in src/types/renderer.d.ts. Vite handles extension-less imports at
// runtime, but vue-tsc needs the suffix.
import App from '@/pages/app.vue'

// Lazy-load secondary windows and setting panels so opening the main editor window
// does not parse/compile Preference, Capture, Pin or Settings components up front.
const Preference = () => import('@/pages/preference.vue')
const ClipboardModal = () => import('@/pages/clipboardModal.vue')
const ScreenCapture = () => import('@/pages/screenCapture.vue')
const PinWindow = () => import('@/pages/pinWindow.vue')
const PinToolbar = () => import('@/pages/pinToolbar.vue')
const General = () => import('@/prefComponents/general/index.vue')
const Editor = () => import('@/prefComponents/editor/index.vue')
const Markdown = () => import('@/prefComponents/markdown/index.vue')
const SpellChecker = () => import('@/prefComponents/spellchecker/index.vue')
const Theme = () => import('@/prefComponents/theme/index.vue')
const Image = () => import('@/prefComponents/image/index.vue')
const Keybindings = () => import('@/prefComponents/keybindings/index.vue')
const Terminal = () => import('@/prefComponents/terminal/index.vue')

const parseSettingsPage = (type: string | null | undefined): string => {
  let pageUrl = '/preference'
  if (type && /\/spelling$/.test(type)) {
    pageUrl += '/spelling'
  }
  return pageUrl
}

const parseInitialRoute = (type: string | null | undefined): string => {
  if (type === 'editor') return '/editor'
  if (type === 'clipboard') return '/clipboard'
  if (type === 'capture') return '/capture'
  if (type === 'pin') return '/pin'
  if (type === 'pin-toolbar') return '/pin-toolbar'
  return parseSettingsPage(type)
}

const routes = (type: string | null | undefined): RouteRecordRaw[] => [
  {
    path: '/',
    redirect: parseInitialRoute(type)
  },
  {
    path: '/editor',
    component: App
  },
  {
    path: '/clipboard',
    component: ClipboardModal
  },
  {
    path: '/capture',
    component: ScreenCapture
  },
  {
    path: '/pin',
    component: PinWindow
  },
  {
    path: '/pin-toolbar',
    component: PinToolbar
  },
  {
    path: '/preference',
    component: Preference,
    children: [
      {
        path: '',
        component: General
      },
      {
        path: 'general',
        component: General,
        name: 'general'
      },
      {
        path: 'editor',
        component: Editor,
        name: 'editor'
      },
      {
        path: 'markdown',
        component: Markdown,
        name: 'markdown'
      },
      {
        path: 'spelling',
        component: SpellChecker,
        name: 'spelling'
      },
      {
        path: 'theme',
        component: Theme,
        name: 'theme'
      },
      {
        path: 'image',
        component: Image,
        name: 'image'
      },
      {
        path: 'keybindings',
        component: Keybindings,
        name: 'keybindings'
      },
      {
        path: 'terminal',
        component: Terminal,
        name: 'terminal'
      }
    ]
  }
]

export default routes
