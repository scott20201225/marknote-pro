import { computed, defineComponent, h, ref, watch } from 'vue'
import { defineStore } from 'pinia'
import { ElButton, ElIcon, ElMessageBox } from 'element-plus'
import { showTopNotice } from '../util/topNotice'
import { Check, Close, Folder, Search } from '@element-plus/icons-vue'
import './sidebarTransferDialogs.css'
import {
  addFile,
  unlinkFile,
  addDirectory,
  unlinkDirectory,
  resortTree,
  updateFileMtime
} from './treeCtrl'
import { usePreferencesStore } from './preferences'
import bus from '../bus'
import { create, inspectPaste, pasteWithMerge, rename, type FileCreateType, type PasteType } from '../util/fileSystem'
import { PATH_SEPARATOR } from '../config'
import notice from '../services/notification'
import { getFileStateFromData } from './help'
import { useLayoutStore } from './layout'
import { useEditorStore } from './editor'
import { debouncedSendBufferedState } from './bufferedState'
import {
  NOTE_ATTACHMENTS_DIRECTORY,
  getNoteDisplayName,
  getNoteNodeKind,
  isValidNoteDirectoryPath,
  isValidNoteFilePath,
  toStoredNoteName,
  isCodeOrTextFileName,
  isCodeOrTextFilePath,
  stripCodeOrTextExtension,
  type NoteNodeKind
} from '../util/noteWorkspace'
import type { TreeFileNode, TreeNode } from '../components/sideBar/types'
import type { FileChangeDetail, PasteConflictItem, PasteConflictResolution } from '@shared/types/files'
import type { MindMapStructure } from '@shared/types/files'
import { getDrawioConfiguration } from '../util/drawioConfiguration'
import { getMindMapConfiguration } from '../util/mindmapConfiguration'
import { t } from '../i18n'
import {
  SIDEBAR_MOVE_TO_TRASH_KEYS,
  SIDEBAR_TRASH_DIR_CONFIRM_KEYS,
  SIDEBAR_TRASH_FILE_CONFIRM_KEYS,
  pickOsLocaleKey
} from '@shared/platformTerms'

type ProjectTree = TreeNode
type TreeChange = FileChangeDetail
type MoveTargetKind = Extract<NoteNodeKind, 'group' | 'area' | 'document'>

const getFolders = (node: ProjectTree | null | undefined): ProjectTree[] =>
  Array.isArray(node?.folders) ? (node.folders as ProjectTree[]) : []

const getFiles = (node: ProjectTree | null | undefined): TreeFileNode[] =>
  Array.isArray(node?.files) ? (node.files as TreeFileNode[]) : []

const ensureFolderArrays = (node: ProjectTree): void => {
  if (!Array.isArray(node.folders)) {
    node.folders = []
  }
  if (!Array.isArray(node.files)) {
    node.files = []
  }
}

const normalizeProjectRoot = (pathname: string | null | undefined): string => {
  return pathname ? window.path.normalize(pathname) : ''
}

type PasteConflictChoice = PasteConflictResolution | 'cancel'

const formatPasteError = (err: unknown): string => {
  const raw = err instanceof Error ? err.message : String(err)
  return raw.replace(/^Error invoking remote method '[^']+':\s*(?:Error:\s*)?/i, '').trim()
}

const joinProjectPath = (dir: string, name: string): string => {
  if (typeof window.path?.join === 'function') {
    return window.path.join(dir, name)
  }
  const sep = PATH_SEPARATOR || '/'
  return dir.endsWith(sep) || dir.endsWith('/') || dir.endsWith('\\')
    ? `${dir}${name}`
    : `${dir}${sep}${name}`
}

const showSidebarToast = (
  type: 'success' | 'info' | 'warning' | 'error',
  message: string
): void => {
  showTopNotice({
    type,
    message,
    duration: 3000
  })
}

const promptPasteConflictResolution = async ({
  conflicts,
  mergedFolder,
  allowOverwrite = true
}: {
  conflicts: PasteConflictItem[]
  mergedFolder: boolean
  allowOverwrite?: boolean
}): Promise<PasteConflictChoice> => {
  const previewLimit = 5
  const previewItems = conflicts.slice(0, previewLimit)
  const remainingCount = conflicts.length - previewItems.length
  const conflictCount = Math.max(1, conflicts.length)

  return new Promise<PasteConflictChoice>((resolve) => {
    let settled = false
    const settle = (choice: PasteConflictChoice) => {
      if (settled) return
      settled = true
      resolve(choice)
      ElMessageBox.close()
    }

    const introText = mergedFolder
      ? t('sideBar.paste.conflictMergedIntro', { count: conflicts.length })
      : allowOverwrite
        ? t('sideBar.paste.conflictSingleIntro', { name: conflicts[0]?.relativePath || '' })
        : t('sideBar.paste.conflictSameDirIntro', { name: conflicts[0]?.relativePath || '' })

    const strategyOptions: Array<{
      value: PasteConflictResolution
      label: string
      danger?: boolean
    }> = [
      { value: 'rename', label: t('sideBar.paste.actionRename') },
      { value: 'skip', label: t('sideBar.paste.actionSkip') },
      ...(allowOverwrite
        ? [{ value: 'overwrite' as const, label: t('sideBar.paste.actionOverwrite'), danger: true }]
        : [])
    ]

    const ConflictDialog = defineComponent({
      name: 'SidebarConflictDialog',
      setup() {
        const selectedStrategy = ref<PasteConflictResolution>('rename')

        const strategyTipText = computed(() => {
          if (selectedStrategy.value === 'skip') {
            return t('sideBar.paste.conflictTipSkip')
          }
          if (selectedStrategy.value === 'overwrite') {
            return t('sideBar.paste.conflictTipOverwrite', { count: conflictCount })
          }
          return t('sideBar.paste.conflictTipRename')
        })

        return () =>
          h('div', { class: 'mt-conflict-dialog' }, [
            h('p', { class: 'mt-conflict-intro' }, introText),
            conflicts.length > 0
              ? h(
                  'ul',
                  { class: 'mt-conflict-list' },
                  [
                    ...previewItems.map((item) =>
                      h('li', { key: item.relativePath }, item.relativePath)
                    ),
                    ...(remainingCount > 0
                      ? [
                          h(
                            'li',
                            { class: 'mt-conflict-more' },
                            t('sideBar.paste.conflictMoreItems', { count: remainingCount })
                          )
                        ]
                      : [])
                  ]
                )
              : null,
            h('div', { class: 'mt-conflict-strategy-row' }, [
              h(
                'span',
                { class: 'mt-conflict-strategy-label' },
                t('sideBar.paste.conflictStrategyLabel')
              ),
              h(
                'div',
                { role: 'radiogroup', class: 'mt-conflict-strategy-group' },
                strategyOptions.map((opt) =>
                  h(
                    'button',
                    {
                      key: opt.value,
                      type: 'button',
                      role: 'radio',
                      'aria-checked': selectedStrategy.value === opt.value,
                      'data-strategy': opt.value,
                      class: [
                        'mt-conflict-strategy-btn',
                        opt.danger ? 'is-danger' : '',
                        selectedStrategy.value === opt.value ? 'is-active' : ''
                      ]
                        .filter(Boolean)
                        .join(' '),
                      onClick: () => {
                        selectedStrategy.value = opt.value
                      }
                    },
                    opt.label
                  )
                )
              )
            ]),
            h(
              'div',
              { class: `mt-conflict-tip strategy-${selectedStrategy.value}` },
              strategyTipText.value
            ),
            h('div', { class: 'mt-conflict-footer' }, [
              h(
                ElButton,
                { size: 'small', text: true, onClick: () => settle('cancel') },
                () => t('common.cancel')
              ),
              h(
                ElButton,
                {
                  type: selectedStrategy.value === 'overwrite' ? 'danger' : 'primary',
                  size: 'small',
                  onClick: () => settle(selectedStrategy.value)
                },
                () => t('common.ok')
              )
            ])
          ])
      }
    })

    ElMessageBox({
      title: t('sideBar.paste.conflictTitle'),
      message: h(ConflictDialog),
      customClass: 'mt-transfer-message-box',
      showConfirmButton: false,
      showCancelButton: false,
      showClose: true,
      closeOnClickModal: false,
      callback: () => settle('cancel')
    }).catch(() => settle('cancel'))
  })
}

const createProjectRoot = (pathname: string): ProjectTree | null => {
  const normalizedPathname = normalizeProjectRoot(pathname)
  if (!normalizedPathname) return null

  let name = window.path.basename(normalizedPathname)
  if (!name) {
    // Root directory such as "/" or "C:\"
    name = normalizedPathname
  }

  return {
    pathname: normalizedPathname,
    name,
    isDirectory: true,
    isFile: false,
    isMarkdown: false,
    folders: [],
    files: []
  }
}

const isSameOrDescendantPath = (pathname: string, basePath: string): boolean => {
  return (
    isProjectPathMatch(pathname, basePath) ||
    window.fileUtils.isChildOfDirectory(basePath, pathname) ||
    isWindowsChildPath(pathname, basePath)
  )
}

const replacePathPrefix = (pathname: string, src: string, dest: string): string => {
  if (!isSameOrDescendantPath(pathname, src)) return pathname
  if (window.fileUtils.isSamePathSync(pathname, src)) return dest
  const relativePath = window.path.relative(src, pathname)
  return window.path.join(dest, relativePath)
}

const getBasename = (pathname: string): string => {
  return window.path.basename(pathname) || pathname
}

const isDrawingPath = (pathname: string): boolean => /\.drawio$/i.test(pathname)
const isMindMapPath = (pathname: string): boolean => /\.smm$/i.test(pathname)
const isKdbxPath = (pathname: string): boolean => /\.kdbx$/i.test(pathname)
const isKdbxePath = (pathname: string): boolean => /\.kdbxe$/i.test(pathname)

const isProjectPathMatch = (a: string, b: string): boolean => {
  if (window.fileUtils.isSamePathSync(a, b)) return true
  if (window.electron.process.platform !== 'win32') return false
  return window.path.normalize(a).toLowerCase() === window.path.normalize(b).toLowerCase()
}

const isWindowsChildPath = (pathname: string, basePath: string): boolean => {
  if (window.electron.process.platform !== 'win32') return false
  const relativePath = window.path.relative(
    window.path.normalize(basePath).toLowerCase(),
    window.path.normalize(pathname).toLowerCase()
  )
  return !!relativePath && !relativePath.startsWith('..') && !window.path.isAbsolute(relativePath)
}

interface BufferedProjectState {
  rootDirectory: string
}

const createBufferedProjectState = (state: unknown): BufferedProjectState => {
  const s = (state || {}) as { rootDirectory?: string; projectTree?: { pathname?: string } }
  return {
    rootDirectory: normalizeProjectRoot(s.rootDirectory || s.projectTree?.pathname)
  }
}

interface OpenProjectOptions {
  scheduleBufferUpdate?: boolean
}

interface CreateCacheEntry {
  dirname: string
  type: 'file' | 'directory' | string
  mindMapStructure?: MindMapStructure
}

interface ClipboardEntry {
  type: 'copy' | 'cut' | string
  src: string
  dest?: string
  isDirectory?: boolean
}

interface PendingEvent {
  type: string
  change: TreeChange
}

interface CollapseOptions {
  includeSelf?: boolean
}

interface NoteLikeNameCandidate {
  pathname: string
  name: string
  isDirectory?: boolean
  isFile?: boolean
  isMarkdown?: boolean
}

const findFolderNodeByPath = (
  node: ProjectTree | null | undefined,
  pathname: string
): ProjectTree | null => {
  if (!node) return null
  if (isProjectPathMatch(node.pathname, pathname)) return node

  for (const child of getFolders(node)) {
    const match = findFolderNodeByPath(child as ProjectTree, pathname)
    if (match) return match
  }

  return null
}

const findFileNodeByPath = (
  node: ProjectTree | null | undefined,
  pathname: string
): TreeFileNode | null => {
  if (!node) return null

  const match = getFiles(node).find((child) => isProjectPathMatch(child.pathname, pathname))
  if (match) return match

  for (const child of getFolders(node)) {
    const childMatch = findFileNodeByPath(child as ProjectTree, pathname)
    if (childMatch) return childMatch
  }

  return null
}

const takeFolderNode = (
  node: ProjectTree | null | undefined,
  pathname: string
): ProjectTree | null => {
  if (!node) return null

  const folders = getFolders(node)
  const index = folders.findIndex((child) => isProjectPathMatch(child.pathname, pathname))
  if (index >= 0) {
    return folders.splice(index, 1)[0] as ProjectTree
  }

  for (const child of folders) {
    const match = takeFolderNode(child as ProjectTree, pathname)
    if (match) return match
  }

  return null
}

const takeFileNode = (
  node: ProjectTree | null | undefined,
  pathname: string
): TreeFileNode | null => {
  if (!node) return null

  const files = getFiles(node)
  const index = files.findIndex((child) => isProjectPathMatch(child.pathname, pathname))
  if (index >= 0) {
    return files.splice(index, 1)[0] as TreeFileNode
  }

  for (const child of getFolders(node)) {
    const match = takeFileNode(child as ProjectTree, pathname)
    if (match) return match
  }

  return null
}

const remapFolderNodePaths = (node: ProjectTree, src: string, dest: string): void => {
  ensureFolderArrays(node)
  const nextPath = replacePathPrefix(node.pathname, src, dest)
  if (!isProjectPathMatch(nextPath, node.pathname)) {
    node.pathname = nextPath
    node.name = getBasename(nextPath)
  }

  getFolders(node).forEach((child) => remapFolderNodePaths(child as ProjectTree, src, dest))
  getFiles(node).forEach((child) => {
    const nextFilePath = replacePathPrefix(child.pathname, src, dest)
    if (!isProjectPathMatch(nextFilePath, child.pathname)) {
      child.pathname = nextFilePath
      child.name = getBasename(nextFilePath)
    }
  })
}

const remapFileNodePath = (node: TreeFileNode, src: string, dest: string): void => {
  const nextPath = replacePathPrefix(node.pathname, src, dest)
  if (!isProjectPathMatch(nextPath, node.pathname)) {
    node.pathname = nextPath
    node.name = getBasename(nextPath)
  }
}

const placeRenamedNodeInTree = (
  tree: ProjectTree,
  src: string,
  dest: string,
  kind: NoteNodeKind
): boolean => {
  if (isProjectPathMatch(tree.pathname, src)) {
    remapFolderNodePaths(tree, src, dest)
    return true
  }

  const parentPath = window.path.dirname(dest)
  const parentNode = findFolderNodeByPath(tree, parentPath)
  if (!parentNode) return false
  ensureFolderArrays(parentNode)

  if (kind === 'document') {
    const renamedFile = takeFileNode(tree, src) ?? findFileNodeByPath(tree, dest)
    if (!renamedFile) return false

    remapFileNodePath(renamedFile, src, dest)
    const existingIndex = parentNode.files.findIndex(
      (file) => file !== renamedFile && isProjectPathMatch(file.pathname, renamedFile.pathname)
    )
    if (existingIndex >= 0) {
      parentNode.files.splice(existingIndex, 1)
    }
    if (!parentNode.files.includes(renamedFile)) {
      parentNode.files.push(renamedFile)
    }
    return true
  }

  const renamedFolder = takeFolderNode(tree, src) ?? findFolderNodeByPath(tree, dest)
  if (!renamedFolder) return false

  remapFolderNodePaths(renamedFolder, src, dest)
  const existingIndex = parentNode.folders.findIndex(
    (folder) =>
      folder !== renamedFolder && isProjectPathMatch(folder.pathname, renamedFolder.pathname)
  )
  if (existingIndex >= 0) {
    parentNode.folders.splice(existingIndex, 1)
  }
  if (!parentNode.folders.includes(renamedFolder)) {
    parentNode.folders.push(renamedFolder)
  }
  return true
}

const normalizeComparableNoteName = (
  item: NoteLikeNameCandidate,
  rootPath: string | null
): string => {
  return getNoteDisplayName(item, rootPath).trim().toLocaleLowerCase()
}

const getCodeOrTextFileRenameDestination = (src: string, newName: string): string => {
  const trimmed = newName.trim()
  if (!trimmed) return ''
  if (isCodeOrTextFileName(trimmed) || window.fileUtils.hasMarkdownExtension(trimmed)) {
    return trimmed
  }
  const srcBase = getBasename(src)
  if (srcBase.toLowerCase() === '.env') {
    return trimmed.startsWith('.') ? trimmed : `.${trimmed}`
  }
  const match = srcBase.match(/\.([a-z0-9_-]+)$/i)
  if (match) {
    return `${trimmed}.${match[1]}`
  }
  return trimmed
}

const createComparableNoteCandidate = (
  rawName: string,
  kind: Extract<NoteNodeKind, 'group' | 'area' | 'document'>
): NoteLikeNameCandidate | null => {
  const storedName = toStoredNoteName(rawName, kind)
  if (!storedName) return null

  if (kind === 'document') {
    return {
      pathname: storedName,
      name: storedName,
      isDirectory: false,
      isFile: true,
      isMarkdown: !isCodeOrTextFileName(storedName)
    }
  }

  return {
    pathname: storedName,
    name: storedName,
    isDirectory: true,
    isFile: false,
    isMarkdown: false
  }
}

const hasNoteDisplayNameConflict = (
  parent: ProjectTree | null | undefined,
  candidate: NoteLikeNameCandidate,
  rootPath: string | null,
  excludePath?: string | null
): boolean => {
  if (!parent) return false

  const candidateName = normalizeComparableNoteName(candidate, rootPath)
  if (!candidateName) return false

  const matches = (node: NoteLikeNameCandidate): boolean => {
    if (excludePath && isProjectPathMatch(node.pathname, excludePath)) {
      return false
    }
    return normalizeComparableNoteName(node, rootPath) === candidateName
  }

  return (
    getFolders(parent).some((folder) => matches(folder)) ||
    getFiles(parent).some(
      (file) => (file.isMarkdown || isCodeOrTextFileName(file.name)) && matches(file)
    )
  )
}

export const useProjectStore = defineStore('project', () => {
  // Heterogeneous UI state: assigned file nodes, folder nodes, and the empty
  // "no selection" object/null across sidebar components; a single non-`any`
  // union breaks both the assignments and the field reads, so it stays a hatch.
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  const activeItem = ref<any>({})
  const createCache = ref<CreateCacheEntry | Record<string, never>>({})
  const newFileNameCache = ref<string>('')
  const renameCache = ref<string | null>(null)
  const clipboard = ref<ClipboardEntry | null>(null)
  const projectTree = ref<ProjectTree | null>(null)
  const pendingTreeEvents = ref<PendingEvent[]>([])
  const isWorkspaceScanning = ref<boolean>(false)
  const revealRequest = ref<{ pathname: string; nonce: number } | null>(null)
  let revealNonce = 0
  const selectedNotePath = ref<string | null>(null)
  const moveDialogVisible = ref(false)
  const moveDialogSourcePath = ref<string | null>(null)
  const moveDialogSourceKind = ref<MoveTargetKind | null>(null)

  const preferencesStore = usePreferencesStore()

  const syncPathReferencesAfterMove = (src: string, dest: string): void => {
    const editorStore = useEditorStore()

    if (activeItem.value?.pathname) {
      activeItem.value.pathname = replacePathPrefix(activeItem.value.pathname, src, dest)
      activeItem.value.name = getBasename(activeItem.value.pathname)
    }

    if (selectedNotePath.value) {
      selectedNotePath.value = replacePathPrefix(selectedNotePath.value, src, dest)
    }

    const createCacheValue = createCache.value as CreateCacheEntry
    if (createCacheValue.dirname) {
      createCache.value = {
        ...createCacheValue,
        dirname: replacePathPrefix(createCacheValue.dirname, src, dest)
      }
    }

    if (clipboard.value) {
      clipboard.value = {
        ...clipboard.value,
        src: replacePathPrefix(clipboard.value.src, src, dest),
        dest: clipboard.value.dest ? replacePathPrefix(clipboard.value.dest, src, dest) : undefined
      }
    }

    editorStore.RENAME_IF_NEEDED({ src, dest })
    window.electron.ipcRenderer.send('mt::sidebar-path-renamed', { src, dest })
    debouncedSendBufferedState()
  }

  const isPathAffectedByDelete = (
    pathname: string,
    deletedPath: string,
    isDirectory: boolean
  ): boolean => {
    return isDirectory
      ? isSameOrDescendantPath(pathname, deletedPath)
      : window.fileUtils.isSamePathSync(pathname, deletedPath)
  }

  const removeDeletedPathFromTree = (pathname: string, isDirectory: boolean): boolean => {
    if (!projectTree.value) return false
    return isDirectory
      ? !!takeFolderNode(projectTree.value, pathname)
      : !!takeFileNode(projectTree.value, pathname)
  }

  const hasDeletedPathInTree = (pathname: string, isDirectory: boolean): boolean => {
    if (!projectTree.value) return false
    return isDirectory
      ? !!findFolderNodeByPath(projectTree.value, pathname)
      : !!findFileNodeByPath(projectTree.value, pathname)
  }

  const syncPathReferencesAfterDelete = (pathname: string, isDirectory: boolean): void => {
    const rootPath = projectTree.value?.pathname ?? null

    if (
      activeItem.value?.pathname &&
      isPathAffectedByDelete(activeItem.value.pathname, pathname, isDirectory)
    ) {
      activeItem.value = projectTree.value ?? {}
    }

    if (
      selectedNotePath.value &&
      isPathAffectedByDelete(selectedNotePath.value, pathname, isDirectory)
    ) {
      selectedNotePath.value = rootPath
    }

    const createCacheValue = createCache.value as CreateCacheEntry
    if (
      createCacheValue.dirname &&
      isPathAffectedByDelete(createCacheValue.dirname, pathname, isDirectory)
    ) {
      createCache.value = {}
    }

    if (
      clipboard.value &&
      ((clipboard.value.src &&
        isPathAffectedByDelete(clipboard.value.src, pathname, isDirectory)) ||
        (clipboard.value.dest &&
          isPathAffectedByDelete(clipboard.value.dest, pathname, isDirectory)))
    ) {
      clipboard.value = null
    }

    debouncedSendBufferedState()
  }

  const duplicateActiveDocument = async (): Promise<void> => {
    const rootPath = projectTree.value?.pathname ?? null
    const kind = getNoteNodeKind(activeItem.value, rootPath)
    if (kind !== 'document') return

    const src = String(activeItem.value?.pathname || '')
    if (!src) return

    const dirname = window.path.dirname(src)
    const parsed = window.path.parse(src)
    let index = 1
    let dest = ''

    while (!dest) {
      const candidate = window.path.join(dirname, `${parsed.name}(${index})${parsed.ext}`)
      if (!(await window.fileUtils.pathExists(candidate))) {
        dest = candidate
      } else {
        index += 1
      }
    }

    await window.fileUtils.copy(src, dest)

    const stat = await window.fileUtils.stat(dest)
    addFile(
      projectTree.value!,
      {
        pathname: dest,
        name: getBasename(dest),
        birthTime:
          stat.birthtimeMs && stat.birthtimeMs > 0
            ? stat.birthtimeMs
            : (stat.mtimeMs ?? Date.now()),
        mtimeMs: stat.mtimeMs ?? Date.now(),
        size: stat.size ?? 0,
        isDirectory: false,
        isFile: true,
        isMarkdown: !isDrawingPath(dest) && !isMindMapPath(dest) && !isKdbxPath(dest),
        isDrawing: isDrawingPath(dest),
        isMindMap: isMindMapPath(dest),
        isKdbx: isKdbxPath(dest)
      },
      String(preferencesStore.fileSortBy),
      String(preferencesStore.fileSortOrder)
    )
  }

  const getMoveSource = (): { kind: MoveTargetKind; pathname: string } | null => {
    const rootPath = projectTree.value?.pathname ?? null
    const kind = getNoteNodeKind(activeItem.value, rootPath)
    if (kind !== 'group' && kind !== 'area' && kind !== 'document') return null

    const pathname = String(activeItem.value?.pathname || '')
    if (!pathname) return null

    return { kind, pathname }
  }

  const openMoveDialog = (): void => {
    const source = getMoveSource()
    if (!source) return

    moveDialogSourceKind.value = source.kind
    moveDialogSourcePath.value = source.pathname
    moveDialogVisible.value = true
  }

  const closeMoveDialog = (): void => {
    moveDialogVisible.value = false
    moveDialogSourcePath.value = null
    moveDialogSourceKind.value = null
  }

  const moveActiveItemTo = async (targetPath: string): Promise<void> => {
    try {
      if (!moveDialogSourcePath.value || !moveDialogSourceKind.value || !projectTree.value) return

      const kind = moveDialogSourceKind.value
      const src = moveDialogSourcePath.value
      const rootPath = projectTree.value.pathname
      const normalizedTarget = normalizeProjectRoot(targetPath)
      if (!normalizedTarget) return

      const sourceNode =
        kind === 'document'
          ? findFileNodeByPath(projectTree.value, src)
          : findFolderNodeByPath(projectTree.value, src)
      if (!sourceNode) {
        notice.notify({
          title: 'Move Forbidden',
          type: 'warning',
          message: 'The selected item no longer exists.'
        })
        return
      }

      const targetKind = getNoteNodeKind(
        findFolderNodeByPath(projectTree.value, normalizedTarget),
        projectTree.value.pathname
      )
      const targetFolder = findFolderNodeByPath(projectTree.value, normalizedTarget)
      const isValidTarget =
        kind === 'document'
          ? targetKind === 'area'
          : kind === 'group'
            ? targetKind === 'root' || targetKind === 'group'
            : targetKind === 'group'

      if (!isValidTarget) {
        notice.notify({
          title: 'Move Forbidden',
          type: 'warning',
          message: 'The selected target is not valid for this item.'
        })
        return
      }

      if (!targetFolder) return

      if ((kind === 'group' || kind === 'area') && isSameOrDescendantPath(normalizedTarget, src)) {
        notice.notify({
          title: 'Move Forbidden',
          type: 'warning',
          message:
            kind === 'group'
              ? 'A group cannot be moved into itself or one of its descendants.'
              : 'An area cannot be moved into itself or one of its descendants.'
        })
        return
      }

      if (hasNoteDisplayNameConflict(targetFolder, sourceNode, projectTree.value.pathname, src)) {
        notice.notify({
          title: 'Move Forbidden',
          type: 'warning',
          message: `A note item named "${getNoteDisplayName(sourceNode, projectTree.value.pathname)}" already exists in the target location.`
        })
        return
      }

      const dest = window.path.join(normalizedTarget, window.path.basename(src))
      if (window.fileUtils.isSamePathSync(src, dest)) {
        closeMoveDialog()
        return
      }

      if (await window.fileUtils.pathExists(dest)) {
        notice.notify({
          title: 'Move Forbidden',
          type: 'warning',
          message: `A node named "${window.path.basename(dest)}" already exists in the target location.`
        })
        return
      }

      await window.fileUtils.move(src, dest)

      if (window.electron.process.platform === 'win32') {
        syncPathReferencesAfterMove(src, dest)
        closeMoveDialog()
        window.electron.ipcRenderer.send('mt::reload-workspace', rootPath)
        return
      }

      if (kind === 'document') {
        const movedFile = takeFileNode(projectTree.value, src)
        if (!movedFile) {
          closeMoveDialog()
          window.electron.ipcRenderer.send('mt::reload-workspace', rootPath)
          return
        }
        remapFileNodePath(movedFile, src, dest)
        ensureFolderArrays(targetFolder)
        targetFolder.files.push(movedFile)
      } else {
        const movedFolder = takeFolderNode(projectTree.value, src)
        if (!movedFolder) {
          closeMoveDialog()
          window.electron.ipcRenderer.send('mt::reload-workspace', rootPath)
          return
        }
        remapFolderNodePaths(movedFolder, src, dest)
        ensureFolderArrays(targetFolder)
        targetFolder.folders.push(movedFolder)
      }

      resortTree(
        projectTree.value,
        String(preferencesStore.fileSortBy),
        String(preferencesStore.fileSortOrder)
      )

      if (preferencesStore.defaultDirectoryToOpen) {
        const nextDefaultDirectory = replacePathPrefix(
          preferencesStore.defaultDirectoryToOpen,
          src,
          dest
        )
        if (
          !window.fileUtils.isSamePathSync(
            nextDefaultDirectory,
            preferencesStore.defaultDirectoryToOpen
          )
        ) {
          preferencesStore.SET_SINGLE_PREFERENCE({
            type: 'defaultDirectoryToOpen',
            value: nextDefaultDirectory
          })
        }
      }

      if (preferencesStore.lastOpenedFolder) {
        const nextLastOpenedFolder = replacePathPrefix(preferencesStore.lastOpenedFolder, src, dest)
        if (
          !window.fileUtils.isSamePathSync(nextLastOpenedFolder, preferencesStore.lastOpenedFolder)
        ) {
          preferencesStore.SET_SINGLE_PREFERENCE({
            type: 'lastOpenedFolder',
            value: nextLastOpenedFolder
          })
        }
      }

      syncPathReferencesAfterMove(src, dest)
      closeMoveDialog()
    } catch (err) {
      notice.notify({
        title: 'Error while moving',
        type: 'error',
        message: err instanceof Error ? err.message : String(err)
      })
    }
  }

  watch(
    [() => preferencesStore.fileSortBy, () => preferencesStore.fileSortOrder],
    ([sortBy, sortOrder]) => {
      if (projectTree.value) {
        resortTree(projectTree.value, String(sortBy), String(sortOrder))
      }
    }
  )

  const expandedReloadPaths = new Set<string>()

  const collectExpandedFolderPaths = (node: ProjectTree | null | undefined, out: Set<string>): void => {
    if (!node) return
    if (!node.isCollapsed && node.pathname) {
      out.add(normalizeProjectRoot(node.pathname))
    }
    getFolders(node).forEach((child) => collectExpandedFolderPaths(child as ProjectTree, out))
  }

  function OPEN_PROJECT(
    pathname: string,
    { scheduleBufferUpdate = true }: OpenProjectOptions = {}
  ): void {
    const layoutStore = useLayoutStore()
    const tree = createProjectRoot(pathname)
    if (!tree) return

    const isReloadSameWorkspace =
      !!projectTree.value?.pathname && isProjectPathMatch(projectTree.value.pathname, tree.pathname)
    const prevSelectedPath = isReloadSameWorkspace ? selectedNotePath.value : null

    expandedReloadPaths.clear()
    if (isReloadSameWorkspace) {
      collectExpandedFolderPaths(projectTree.value, expandedReloadPaths)
    }

    projectTree.value = tree
    if (!isReloadSameWorkspace) {
      isWorkspaceScanning.value = false
    }
    selectedNotePath.value = prevSelectedPath || tree.pathname
    void window.fileUtils.ensureDir(window.path.join(tree.pathname, NOTE_ATTACHMENTS_DIRECTORY))

    const layout = {
      rightColumn: 'files'
    }
    layoutStore.SET_LAYOUT(layout, { scheduleBufferUpdate })
    layoutStore.DISPATCH_LAYOUT_MENU_ITEMS()

    // Process pending events that arrived before projectTree was initialized.
    for (const event of pendingTreeEvents.value) {
      _processTreeEvent(event.type, event.change)
    }
    pendingTreeEvents.value = []

    if (scheduleBufferUpdate) {
      debouncedSendBufferedState()
    }
  }

  function CREATE_BUFFERED_STATE(): BufferedProjectState {
    return createBufferedProjectState({
      projectTree: projectTree.value
    })
  }

  function RESTORE_BUFFERED_STATE(state: unknown): void {
    const { rootDirectory } = createBufferedProjectState(state)
    if (rootDirectory) {
      if (projectTree.value?.pathname === rootDirectory) return
      OPEN_PROJECT(rootDirectory, { scheduleBufferUpdate: false })
    } else {
      projectTree.value = null
      pendingTreeEvents.value = []
      selectedNotePath.value = null
    }
  }

  function LISTEN_FOR_LOAD_PROJECT(): void {
    window.electron.ipcRenderer.on('mt::open-directory', (_e, pathname) => {
      OPEN_PROJECT(String(pathname))
    })
  }

  function LISTEN_FOR_UPDATE_PROJECT(): void {
    window.electron.ipcRenderer.on('mt::workspace-scan-state', (_e, payload) => {
      const { rootPath, scanning } = (payload as { rootPath?: string; scanning?: boolean }) ?? {}
      if (!rootPath || !projectTree.value) {
        isWorkspaceScanning.value = Boolean(scanning)
        return
      }
      if (isProjectPathMatch(rootPath, projectTree.value.pathname)) {
        isWorkspaceScanning.value = Boolean(scanning)
      }
    })
    window.electron.ipcRenderer.on('mt::update-object-tree', (_e, payload) => {
      const { type, change } = (payload as { type: string; change: TreeChange }) ?? {}
      if (!projectTree.value) {
        pendingTreeEvents.value.push({ type, change })
        return
      }
      _processTreeEvent(type, change)
    })
    window.electron.ipcRenderer.on('mt::fast-note-created', (_e, payload) => {
      const { filePath, targetDir, workspaceRoot, birthTime, mtimeMs } =
        (payload as {
          filePath?: string
          targetDir?: string
          workspaceRoot?: string
          birthTime?: number
          mtimeMs?: number
        }) ?? {}
      if (!projectTree.value || !filePath || !targetDir || !workspaceRoot) return
      const rootPath = projectTree.value.pathname
      if (!isProjectPathMatch(rootPath, workspaceRoot)) return
      if (!isValidNoteDirectoryPath(targetDir, rootPath) || !isValidNoteFilePath(filePath, rootPath)) return

      const sortBy = String(preferencesStore.fileSortBy)
      const sortOrder = String(preferencesStore.fileSortOrder)
      addDirectory(
        projectTree.value,
        { pathname: targetDir, birthTime, mtimeMs },
        sortBy,
        sortOrder
      )
      const filename = window.path.basename(filePath)
      addFile(
        projectTree.value,
        {
          pathname: filePath,
          name: filename,
          birthTime,
          mtimeMs,
          size: 0,
          isDirectory: false,
          isFile: true,
          isMarkdown: true
        },
        sortBy,
        sortOrder
      )

      let cursor = targetDir
      while (cursor && !isProjectPathMatch(cursor, rootPath)) {
        const folder = findFolderNodeByPath(projectTree.value, cursor)
        if (folder) {
          folder.isCollapsed = false
        }
        const parent = window.path.dirname(cursor)
        if (!parent || isProjectPathMatch(parent, cursor)) break
        cursor = parent
      }

      selectedNotePath.value = targetDir
    })
  }

  function _processTreeEvent(type: string, change: TreeChange): void {
    const editorStore = useEditorStore()
    const fallbackSelectedNotePath = projectTree.value?.pathname ?? null
    const rootPath = projectTree.value?.pathname ?? null
    switch (type) {
      case 'add': {
        const { pathname, data, isMarkdown } = change
        if (!isValidNoteFilePath(pathname, rootPath)) return
        addFile(
          projectTree.value!,
          change as Parameters<typeof addFile>[1],
          String(preferencesStore.fileSortBy),
          String(preferencesStore.fileSortOrder)
        )
        if (
          (isMarkdown || isCodeOrTextFileName(pathname)) &&
          newFileNameCache.value &&
          pathname === newFileNameCache.value
        ) {
          const fileState = getFileStateFromData(data as Record<string, unknown>)
          editorStore.UPDATE_CURRENT_FILE(fileState)
          newFileNameCache.value = ''
        }
        break
      }
      case 'unlink':
        if (!isValidNoteFilePath(change.pathname, rootPath)) return
        unlinkFile(projectTree.value!, change)
        editorStore.SET_SAVE_STATUS_WHEN_REMOVE(change)
        if (
          selectedNotePath.value &&
          change?.pathname &&
          window.fileUtils.isSamePathSync(selectedNotePath.value, change.pathname)
        ) {
          selectedNotePath.value = fallbackSelectedNotePath
        }
        break
      case 'addDir':
        if (!isValidNoteDirectoryPath(change.pathname, rootPath)) return
        addDirectory(
          projectTree.value!,
          change as Parameters<typeof addDirectory>[1],
          String(preferencesStore.fileSortBy),
          String(preferencesStore.fileSortOrder)
        )
        if (change.pathname && expandedReloadPaths.has(normalizeProjectRoot(change.pathname))) {
          const addedFolder = findFolderNodeByPath(projectTree.value, change.pathname)
          if (addedFolder) {
            addedFolder.isCollapsed = false
          }
          expandedReloadPaths.delete(normalizeProjectRoot(change.pathname))
        }
        break
      case 'unlinkDir':
        if (!isValidNoteDirectoryPath(change.pathname, rootPath)) return
        unlinkDirectory(projectTree.value!, change)
        if (change?.pathname) {
          editorStore.CLOSE_TABS_BY_PATH(change.pathname, { includeDescendants: true })
          syncPathReferencesAfterDelete(change.pathname, true)
        }
        if (
          selectedNotePath.value &&
          change?.pathname &&
          isSameOrDescendantPath(selectedNotePath.value, change.pathname)
        ) {
          selectedNotePath.value = fallbackSelectedNotePath
        }
        break
      case 'change':
        if (!isValidNoteFilePath(change.pathname, rootPath)) return
        if (change?.mtimeMs !== undefined) {
          updateFileMtime(
            projectTree.value!,
            change as Parameters<typeof updateFileMtime>[1],
            String(preferencesStore.fileSortBy),
            String(preferencesStore.fileSortOrder)
          )
        }
        break
      default:
        if (window.electron?.process?.env?.NODE_ENV === 'development') {
          console.log(`Unknown directory watch type: "${type}"`)
        }
        break
    }
  }

  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  function CHANGE_ACTIVE_ITEM(item: any): void {
    activeItem.value = item
  }

  function SELECT_NOTE_PATH(pathname: string | null): void {
    if (!projectTree.value) {
      selectedNotePath.value = null
      return
    }

    if (!pathname) {
      selectedNotePath.value = projectTree.value.pathname
      return
    }

    if (!isSameOrDescendantPath(pathname, projectTree.value.pathname)) {
      selectedNotePath.value = projectTree.value.pathname
      return
    }

    selectedNotePath.value = pathname
  }

  function REVEAL_FILE_IN_TREE(filePath: string | null | undefined): boolean {
    if (!projectTree.value || !filePath) return false
    const normalizedFile = normalizeProjectRoot(filePath)
    const rootPath = normalizeProjectRoot(projectTree.value.pathname)
    if (!isSameOrDescendantPath(normalizedFile, rootPath)) return false

    let foundNode: ProjectTree | ProjectTree['files'][number] | null = null
    const expandAncestors = (node: ProjectTree): boolean => {
      const matchedFile = node.files.find((file) => isProjectPathMatch(file.pathname, normalizedFile))
      if (matchedFile) {
        if (node.isCollapsed) node.isCollapsed = false
        foundNode = matchedFile
        return true
      }
      for (const folder of node.folders) {
        const child = folder as ProjectTree
        if (isProjectPathMatch(child.pathname, normalizedFile)) {
          if (node.isCollapsed) node.isCollapsed = false
          foundNode = child
          return true
        }
        if (expandAncestors(child)) {
          if (node.isCollapsed) node.isCollapsed = false
          return true
        }
      }
      return false
    }

    expandAncestors(projectTree.value)
    const parentDir = window.path?.dirname ? window.path.dirname(normalizedFile) : ''
    if (parentDir && isSameOrDescendantPath(parentDir, rootPath)) {
      selectedNotePath.value = parentDir
    }
    if (foundNode) {
      activeItem.value = foundNode
    }
    revealRequest.value = { pathname: normalizedFile, nonce: ++revealNonce }
    return true
  }

  function CHANGE_CLIPBOARD(data: ClipboardEntry | null): void {
    clipboard.value = data
  }

  function SET_FOLDER_COLLAPSED_RECURSIVELY(
    node: ProjectTree | null | undefined,
    collapsed: boolean,
    { includeSelf = true }: CollapseOptions = {}
  ): void {
    if (!node) return

    if (includeSelf) {
      node.isCollapsed = collapsed
    }

    node.folders.forEach((child) => {
      child.isCollapsed = collapsed
      SET_FOLDER_COLLAPSED_RECURSIVELY(child, collapsed, { includeSelf: false })
    })
  }

  function ASK_FOR_OPEN_PROJECT(): void {
    const defaultPath =
      preferencesStore.defaultDirectoryToOpen ||
      preferencesStore.lastOpenedFolder ||
      projectTree.value?.pathname ||
      ''
    window.electron.ipcRenderer.send('mt::ask-for-open-project-in-sidebar', { defaultPath })
  }

  function LISTEN_FOR_SIDEBAR_CONTEXT_MENU(): void {
    const editorStore = useEditorStore()

    bus.on('SIDEBAR::show-in-folder', () => {
      const { pathname } = activeItem.value
      window.electron.shell.showItemInFolder(pathname)
    })
    bus.on('SIDEBAR::share-lan', () => {
      const item = activeItem.value
      if (item && item.pathname) {
        bus.emit('LAN_SHARE::open-create-modal', {
          pathname: item.pathname,
          isDirectory: !!item.isDirectory,
          title: item.name
        })
      }
    })
    bus.on('SIDEBAR::mark-share', () => {
      const item = activeItem.value
      if (item && item.pathname) {
        void import('./markShare').then(({ useMarkShareStore }) => {
          const markShareStore = useMarkShareStore()
          void markShareStore.init()
          markShareStore.openDevicePicker([item.pathname], item.name)
        })
      }
    })
    bus.on('SIDEBAR::copy-path', () => {
      const pathname = activeItem.value?.pathname
      if (pathname) {
        window.electron.clipboard.writeText(pathname)
      }
    })
    bus.on('SIDEBAR::new', (payload: unknown) => {
      const request =
        typeof payload === 'object' && payload !== null
          ? (payload as { type?: unknown; mindMapStructure?: unknown })
          : { type: payload }
      const type = String(request.type ?? '')
      const { pathname, isDirectory } = activeItem.value
      const dirname = isDirectory ? pathname : window.path.dirname(pathname)
      createCache.value = {
        dirname,
        type,
        ...(type === 'mindmap'
          ? { mindMapStructure: (request.mindMapStructure ?? 'logicalStructure') as MindMapStructure }
          : {})
      }
      bus.emit('SIDEBAR::show-new-input')
    })
    bus.on('SIDEBAR::remove', async () => {
      const item = activeItem.value
      if (!item?.pathname) return

      const isDirectory = !!item.isDirectory
      try {
        await ElMessageBox.confirm(
          t(
            pickOsLocaleKey(
              isDirectory ? SIDEBAR_TRASH_DIR_CONFIRM_KEYS : SIDEBAR_TRASH_FILE_CONFIRM_KEYS
            ),
            { name: item.name }
          ),
          t(pickOsLocaleKey(SIDEBAR_MOVE_TO_TRASH_KEYS)),
          {
            confirmButtonText: t('common.ok'),
            cancelButtonText: t('common.cancel'),
            confirmButtonClass: 'el-button--danger',
            type: 'warning'
          }
        )
      } catch {
        return
      }

      try {
        const deleted = await window.electron.ipcRenderer.invoke('mt::fs-trash-item', item.pathname)
        if (deleted === false) return
        editorStore.CLOSE_TABS_BY_PATH(item.pathname, { includeDescendants: isDirectory })
        removeDeletedPathFromTree(item.pathname, isDirectory)
        syncPathReferencesAfterDelete(item.pathname, isDirectory)
        if (hasDeletedPathInTree(item.pathname, isDirectory) && projectTree.value?.pathname) {
          window.electron.ipcRenderer.send('mt::reload-workspace', projectTree.value.pathname)
        }
      } catch (err) {
        notice.notify({
          title: 'Error while deleting',
          type: 'error',
          message: err instanceof Error ? err.message : String(err)
        })
      }
    })
    bus.on('SIDEBAR::copy-cut', (type: unknown) => {
      const rootPath = projectTree.value?.pathname ?? null
      const kind = getNoteNodeKind(activeItem.value, rootPath)

      if (kind === 'document' && String(type) === 'copy') {
        void duplicateActiveDocument().catch((err) => {
          notice.notify({
            title: 'Error while copying',
            type: 'error',
            message: err instanceof Error ? err.message : String(err)
          })
        })
        return
      }

      const { pathname: src } = activeItem.value
      clipboard.value = { type: String(type), src, isDirectory: !!activeItem.value?.isDirectory }
    })
    bus.on('SIDEBAR::paste', () => {
      const rootPath = projectTree.value?.pathname ?? null
      const kind = getNoteNodeKind(activeItem.value, rootPath)
      if (kind === 'root' || kind === 'group' || kind === 'area' || kind === 'document') {
        return
      }

      const cb = clipboard.value
      const { pathname, isDirectory } = activeItem.value
      const dirname = isDirectory ? pathname : window.path.dirname(pathname)
      if (!cb?.src || !dirname) return

      const src = cb.src
      const pasteType: PasteType = cb.type === 'cut' ? 'cut' : 'copy'
      const itemName = window.path.basename(src) || src
      const dest = joinProjectPath(dirname, itemName)
      const isMoveAction = pasteType === 'cut'

      if (isMoveAction && isProjectPathMatch(src, dest)) {
        showSidebarToast('warning', t('sideBar.paste.samePath'))
        return
      }

      if (isSameOrDescendantPath(dirname, src)) {
        showSidebarToast('warning', t('sideBar.paste.intoDescendant'))
        return
      }

      void (async () => {
        try {
          let resolution: PasteConflictResolution | undefined
          const inspection = await inspectPaste({ src, dest })

          if (inspection) {
            if (!inspection.srcExists) {
              showSidebarToast('error', t('sideBar.paste.sourceNotFound', { name: itemName }))
              return
            }

            if (inspection.conflicts.length > 0) {
              if (pasteType === 'copy' && inspection.samePath) {
                resolution = 'rename'
              } else {
                const choice = await promptPasteConflictResolution({
                  conflicts: inspection.conflicts,
                  mergedFolder:
                    inspection.srcIsDirectory &&
                    inspection.destIsDirectory &&
                    !inspection.samePath,
                  allowOverwrite: !inspection.samePath
                })
                if (choice === 'cancel') return
                resolution = choice
              }
            }
          } else if (window.fileUtils?.pathExists) {
            const srcExists = await window.fileUtils.pathExists(src)
            if (!srcExists) {
              showSidebarToast('error', t('sideBar.paste.sourceNotFound', { name: itemName }))
              return
            }

            const destExists = await window.fileUtils.pathExists(dest)
            if (destExists) {
              const fallbackIsDir = Boolean(cb.isDirectory)
              const choice = await promptPasteConflictResolution({
                conflicts: [
                  {
                    relativePath: itemName,
                    srcPath: src,
                    destPath: dest,
                    srcType: fallbackIsDir ? 'directory' : 'file',
                    destType: fallbackIsDir ? 'directory' : 'file'
                  }
                ],
                mergedFolder: false,
                allowOverwrite: !isProjectPathMatch(src, dest)
              })
              if (choice === 'cancel') return
              resolution = choice
            }
          }

          const result = await pasteWithMerge({ type: pasteType, src, dest, resolution })
          const transferredCount = result.movedItems.length + result.copiedItems.length
          if (result.skippedCount > 0 && transferredCount === 0) {
            clipboard.value = null
            showSidebarToast('info', t('sideBar.paste.skippedAll', { name: itemName }))
            return
          }

          if (isMoveAction) {
            for (const item of result.movedItems) {
              syncPathReferencesAfterMove(item.src, item.dest)
            }
          }

          clipboard.value = null
          if (projectTree.value?.pathname) {
            window.electron.ipcRenderer.send('mt::reload-workspace', projectTree.value.pathname)
          }

          const successKey = result.merged
            ? result.skippedCount > 0
              ? 'sideBar.paste.mergeWithSkippedSuccess'
              : 'sideBar.paste.mergeSuccess'
            : isMoveAction
              ? 'sideBar.paste.moveSuccess'
              : 'sideBar.paste.copySuccess'
          showSidebarToast(
            'success',
            t(successKey, { name: itemName, skipped: result.skippedCount })
          )
        } catch (err) {
          showSidebarToast('error', formatPasteError(err))
        }
      })()
    })
    bus.on('SIDEBAR::move-to', () => {
      openMoveDialog()
    })
    bus.on('SIDEBAR::rename', () => {
      const { pathname } = activeItem.value
      renameCache.value = pathname
      bus.emit('SIDEBAR::show-rename-input')
    })
    bus.on('SIDEBAR::expand-all', () => {
      const rootPath = projectTree.value?.pathname ?? null
      const kind = getNoteNodeKind(activeItem.value, rootPath)
      if (kind !== 'root' && kind !== 'group' && kind !== 'area') return
      SET_FOLDER_COLLAPSED_RECURSIVELY(activeItem.value as ProjectTree, false)
      debouncedSendBufferedState()
    })
    bus.on('SIDEBAR::collapse-all', () => {
      const rootPath = projectTree.value?.pathname ?? null
      const kind = getNoteNodeKind(activeItem.value, rootPath)
      if (kind !== 'root' && kind !== 'group' && kind !== 'area') return
      SET_FOLDER_COLLAPSED_RECURSIVELY(activeItem.value as ProjectTree, true, {
        includeSelf: kind !== 'root'
      })
      debouncedSendBufferedState()
    })
    bus.on('SIDEBAR::reload-workspace', () => {
      const pathname = projectTree.value?.pathname
      if (!pathname) return
      editorStore.CLOSE_ALL_TABS()
      window.electron.ipcRenderer.send('mt::reload-workspace', pathname)
    })
  }

  async function CREATE_FILE_DIRECTORY(name: string): Promise<void> {
    const cache = createCache.value as CreateCacheEntry
    const { dirname, type } = cache
    const mindMapStructure = cache.mindMapStructure ?? 'logicalStructure'
    const inputName = name.trim()
    if (!inputName) {
      createCache.value = {}
      return
    }
    const rootPath = projectTree.value?.pathname ?? null
    const parentNode = findFolderNodeByPath(projectTree.value, dirname)
    let fileType: FileCreateType = 'directory'
    let storedName = inputName

    if (type === 'group') {
      storedName = toStoredNoteName(name, 'group')
    } else if (type === 'area') {
      storedName = toStoredNoteName(name, 'area')
    } else if (type === 'document') {
      storedName = toStoredNoteName(name, 'document')
      fileType = 'file'
    } else if (type === 'file') {
      fileType = 'file'
      storedName = name.trim()
      if (!window.fileUtils.hasMarkdownExtension(storedName) && !isCodeOrTextFileName(storedName)) {
        storedName += '.md'
      }
    } else if (type === 'drawing') {
      fileType = 'file'
      storedName = name.trim()
      if (!storedName.toLowerCase().endsWith('.drawio')) {
        storedName += '.drawio'
      }
    } else if (type === 'mindmap') {
      fileType = 'file'
      storedName = name.trim()
      if (!storedName.toLowerCase().endsWith('.smm')) {
        storedName += '.smm'
      }
    } else if (type === 'kdbx') {
      fileType = 'file'
      storedName = name.trim()
      if (!storedName.toLowerCase().endsWith('.kdbx')) {
        storedName += '.kdbx'
      }
    } else {
      fileType = 'directory'
    }

    if (type === 'group' || type === 'area' || type === 'document') {
      const candidate = createComparableNoteCandidate(name, type)
      if (candidate && hasNoteDisplayNameConflict(parentNode, candidate, rootPath)) {
        createCache.value = {}
        notice.notify({
          title: 'Error in Side Bar',
          type: 'error',
          message: `A note item named "${getNoteDisplayName(candidate, rootPath)}" already exists in this location.`
        })
        return
      }
    }

    const fullName = window.path.join(dirname, storedName)

    // Creating over an existing path would silently overwrite it (outputFile
    // truncates). Refuse instead of destroying the existing file (#1946).
    if (await window.fileUtils.pathExists(fullName)) {
      createCache.value = {}
      notice.notify({
        title: 'Error in Side Bar',
        type: 'error',
        message: `A ${type} named "${storedName}" already exists in this folder.`
      })
      return
    }

    if (type === 'kdbx') {
      bus.emit('KDBX::create-request', { filePath: fullName })
      return
    }

    const createOperation = create(fullName, fileType)

    createOperation
      .then(() => {
        createCache.value = {}
        if (fileType === 'file' && type !== 'drawing' && type !== 'mindmap') {
          newFileNameCache.value = fullName
        }
        if (type === 'drawing') {
          return window.electron.ipcRenderer.invoke(
            'mt::drawio::open',
            fullName,
            getDrawioConfiguration()
          )
        }
        if (type === 'mindmap') {
          return window.electron.ipcRenderer.invoke(
            'mt::mindmap::open',
            fullName,
            getMindMapConfiguration(),
            mindMapStructure
          )
        }
      })
      .catch((err) => {
        notice.notify({
          title: 'Error in Side Bar',
          type: 'error',
          message: err instanceof Error ? err.message : String(err)
        })
      })
  }

  function RENAME_IN_SIDEBAR(name: string): void {
    const src = renameCache.value
    if (!src) return
    const dirname = window.path.dirname(src)
    const rootPath = projectTree.value?.pathname ?? null
    const parentNode = findFolderNodeByPath(projectTree.value, dirname)
    const kind = getNoteNodeKind(activeItem.value, rootPath)
    let storedName = name.trim()
    if (kind === 'group' || kind === 'area' || kind === 'document') {
      const isCodeText = isCodeOrTextFilePath(src)
      const candidate: NoteLikeNameCandidate | null = isCodeText
        ? {
            pathname: getCodeOrTextFileRenameDestination(src, name),
            name: getCodeOrTextFileRenameDestination(src, name),
            isDirectory: false,
            isFile: true,
            isMarkdown: false
          }
        : createComparableNoteCandidate(name, kind)
      if (candidate && hasNoteDisplayNameConflict(parentNode, candidate, rootPath, src)) {
        notice.notify({
          title: 'Rename Forbidden',
          type: 'warning',
          message: `A note item named "${getNoteDisplayName(candidate, rootPath)}" already exists in this location.`
        })
        return
      }
      storedName = isDrawingPath(src)
        ? `${name.trim().replace(/\.drawio$/i, '')}.drawio`
          : isMindMapPath(src)
            ? `${name.trim().replace(/\.smm$/i, '')}.smm`
            : isKdbxPath(src)
              ? `${name.trim().replace(/\.kdbx$/i, '')}.kdbx`
              : isKdbxePath(src)
                ? `${name.trim().replace(/\.kdbxe$/i, '')}.kdbxe`
                : isCodeText
                ? getCodeOrTextFileRenameDestination(src, name)
                : toStoredNoteName(name, kind)
    }
    if (!storedName) {
      renameCache.value = null
      return
    }
    const dest = window.path.join(dirname, storedName)
    if (isProjectPathMatch(src, dest)) {
      renameCache.value = null
      return
    }
    const isRootRename = !!projectTree.value && isProjectPathMatch(src, projectTree.value.pathname)
    rename(src, dest)
      .then(() => {
        if (projectTree.value) {
          const placed = placeRenamedNodeInTree(
            projectTree.value,
            src,
            dest,
            activeItem.value?.isFile ? 'document' : kind
          )
          if (!placed) {
            remapFolderNodePaths(projectTree.value, src, dest)
          }
          resortTree(
            projectTree.value,
            String(preferencesStore.fileSortBy),
            String(preferencesStore.fileSortOrder)
          )
        }

        if (preferencesStore.defaultDirectoryToOpen) {
          const nextDefaultDirectory = replacePathPrefix(
            preferencesStore.defaultDirectoryToOpen,
            src,
            dest
          )
          if (
            !window.fileUtils.isSamePathSync(
              nextDefaultDirectory,
              preferencesStore.defaultDirectoryToOpen
            )
          ) {
            preferencesStore.SET_SINGLE_PREFERENCE({
              type: 'defaultDirectoryToOpen',
              value: nextDefaultDirectory
            })
          }
        }

        if (preferencesStore.lastOpenedFolder) {
          const nextLastOpenedFolder = replacePathPrefix(preferencesStore.lastOpenedFolder, src, dest)
          if (
            !window.fileUtils.isSamePathSync(nextLastOpenedFolder, preferencesStore.lastOpenedFolder)
          ) {
            preferencesStore.SET_SINGLE_PREFERENCE({
              type: 'lastOpenedFolder',
              value: nextLastOpenedFolder
            })
          }
        }

        renameCache.value = null
        syncPathReferencesAfterMove(src, dest)
        if (isRootRename) {
          window.electron.ipcRenderer.send('mt::github-desktop::workspace-path-renamed', {
            src,
            dest
          })
        }
      })
      .catch((err) => {
        renameCache.value = null
        notice.notify({
          title: 'Error while renaming',
          type: 'error',
          message: err instanceof Error ? err.message : String(err)
        })
      })
  }

  function OPEN_SETTING_WINDOW(): void {
    window.electron.ipcRenderer.send('mt::open-setting-window')
  }

  return {
    activeItem,
    createCache,
    newFileNameCache,
    renameCache,
    clipboard,
    projectTree,
    selectedNotePath,
    moveDialogVisible,
    moveDialogSourcePath,
    moveDialogSourceKind,
    pendingTreeEvents,
    isWorkspaceScanning,
    revealRequest,
    OPEN_PROJECT,
    CREATE_BUFFERED_STATE,
    RESTORE_BUFFERED_STATE,
    LISTEN_FOR_LOAD_PROJECT,
    LISTEN_FOR_UPDATE_PROJECT,
    CHANGE_ACTIVE_ITEM,
    SELECT_NOTE_PATH,
    REVEAL_FILE_IN_TREE,
    CHANGE_CLIPBOARD,
    ASK_FOR_OPEN_PROJECT,
    LISTEN_FOR_SIDEBAR_CONTEXT_MENU,
    CREATE_FILE_DIRECTORY,
    RENAME_IN_SIDEBAR,
    MOVE_ACTIVE_ITEM_TO: moveActiveItemTo,
    CLOSE_MOVE_DIALOG: closeMoveDialog,
    OPEN_SETTING_WINDOW
  }
})
