import { getUniqueId } from '../util'
import { PATH_SEPARATOR } from '../config'

// Helper module (NOT a Pinia store): file-tree mutation helpers.

const naturalCompare = (a: string, b: string): number =>
  a.localeCompare(b, undefined, { numeric: true, sensitivity: 'base' })

interface TreeFolder {
  id?: string
  pathname: string
  name: string
  birthTime?: number | Date
  mtimeMs?: number
  isCollapsed?: boolean
  isDirectory: true
  isFile: false
  isMarkdown: false
  folders: TreeFolder[]
  files: TreeFile[]
}

interface TreeFile {
  id?: string
  pathname: string
  name: string
  birthTime?: number | Date
  mtimeMs?: number
  size?: number
  isDirectory: false
  isFile: true
  isMarkdown: boolean
  isDrawing?: boolean
  isGeoGebra?: boolean
  isMindMap?: boolean
  isKdbx?: boolean
}

type AddFileInput = Omit<TreeFile, 'id'>

const safeNumber = (v: number | undefined): number => (v !== undefined && isFinite(v) ? v : 0)

const toTimestamp = (v: number | Date | undefined, fallback?: number): number => {
  if (v instanceof Date) {
    const ms = v.getTime()
    if (isFinite(ms) && ms > 0) return ms
  } else if (v !== undefined) {
    const ms = Number(v)
    if (isFinite(ms) && ms > 0) return ms
  }
  return safeNumber(fallback)
}

const getFileExtension = (name: string): string => {
  const dotIndex = name.lastIndexOf('.')
  if (dotIndex <= 0 || dotIndex === name.length - 1) return ''
  return name.slice(dotIndex + 1).toLowerCase()
}

const isPathMatch = (a: string, b: string): boolean => {
  if (window.fileUtils.isSamePathSync(a, b)) return true
  if (window.electron.process.platform !== 'win32') return false
  return window.path.normalize(a).toLowerCase() === window.path.normalize(b).toLowerCase()
}

const makeFileComparator =
  (sortBy: string, sortOrder: string) =>
  (a: TreeFile, b: TreeFile): number => {
    let result: number
    if (sortBy === 'created') {
      result = toTimestamp(a.birthTime, a.mtimeMs) - toTimestamp(b.birthTime, b.mtimeMs)
    } else if (sortBy === 'modified') {
      result = safeNumber(a.mtimeMs) - safeNumber(b.mtimeMs)
    } else if (sortBy === 'type') {
      result = naturalCompare(getFileExtension(a.name), getFileExtension(b.name))
    } else if (sortBy === 'size') {
      result = safeNumber(a.size) - safeNumber(b.size)
    } else {
      result = naturalCompare(a.name, b.name)
    }
    const ordered = sortOrder === 'desc' ? -result : result
    if (ordered !== 0) return ordered
    // Stable tie-breaker: natural name, then full pathname
    const byName = naturalCompare(a.name, b.name)
    return byName !== 0 ? byName : a.pathname.localeCompare(b.pathname)
  }

const makeFolderComparator =
  (sortBy: string, sortOrder: string) =>
  (a: TreeFolder, b: TreeFolder): number => {
    let result: number
    let applyOrder = true
    if (sortBy === 'created') {
      result = toTimestamp(a.birthTime, a.mtimeMs) - toTimestamp(b.birthTime, b.mtimeMs)
    } else if (sortBy === 'modified') {
      result = safeNumber(a.mtimeMs) - safeNumber(b.mtimeMs)
    } else if (sortBy === 'type' || sortBy === 'size') {
      result = naturalCompare(a.name, b.name)
      applyOrder = false
    } else {
      result = naturalCompare(a.name, b.name)
    }
    const ordered = applyOrder && sortOrder === 'desc' ? -result : result
    if (ordered !== 0) return ordered
    const byName = naturalCompare(a.name, b.name)
    return byName !== 0 ? byName : a.pathname.localeCompare(b.pathname)
  }

/**
 * Return all sub-directories relative to the root directory.
 */
const getSubdirectoriesFromRoot = (rootPath: string, pathname: string): string[] => {
  if (!window.path.isAbsolute(pathname)) {
    throw new Error('Invalid path!')
  }
  const relativePath = window.path.relative(rootPath, pathname)
  return relativePath ? relativePath.split(PATH_SEPARATOR) : []
}

/**
 * Add a new file to the tree list.
 */
export const addFile = (
  tree: TreeFolder,
  file: AddFileInput,
  sortBy: string = 'title',
  sortOrder: string = 'asc'
): void => {
  const { pathname, name } = file
  const dirname = window.path.dirname(pathname)
  const subDirectories = getSubdirectoriesFromRoot(tree.pathname, dirname)

  let currentPath = tree.pathname
  let currentFolder: TreeFolder = tree
  let currentSubFolders: TreeFolder[] = tree.folders
  const folderComparator = makeFolderComparator(sortBy, sortOrder)
  for (const directoryName of subDirectories) {
    const nextPath = window.path.join(currentPath, directoryName)
    let childFolder = currentSubFolders.find((f) => isPathMatch(f.pathname, nextPath))
    if (!childFolder) {
      childFolder = {
        id: getUniqueId(),
        pathname: nextPath,
        name: directoryName,
        isCollapsed: true,
        isDirectory: true,
        isFile: false,
        isMarkdown: false,
        folders: [],
        files: []
      }
      const idx = currentSubFolders.findIndex((f) => folderComparator(f, childFolder!) > 0)
      if (idx !== -1) {
        currentSubFolders.splice(idx, 0, childFolder)
      } else {
        currentSubFolders.push(childFolder)
      }
    }

    childFolder.pathname = nextPath
    childFolder.name = directoryName
    currentPath = nextPath
    currentFolder = childFolder
    currentSubFolders = childFolder.folders
  }

  // Add file to related directory.
  const existingFile = currentFolder.files.find((f) => isPathMatch(f.pathname, pathname))
  if (existingFile) {
    existingFile.name = name
    existingFile.pathname = pathname
    const prevBirthMs = toTimestamp(existingFile.birthTime)
    const nextBirthMs = toTimestamp(file.birthTime, file.mtimeMs)
    const nextMtimeMs = safeNumber(file.mtimeMs)
    const looksLikeAtomicReplace =
      prevBirthMs > 0 &&
      nextBirthMs > prevBirthMs &&
      nextMtimeMs > 0 &&
      Math.abs(nextBirthMs - nextMtimeMs) < 2000
    existingFile.birthTime = looksLikeAtomicReplace ? existingFile.birthTime : file.birthTime
    existingFile.mtimeMs = file.mtimeMs
    existingFile.size = file.size
    existingFile.isMarkdown = file.isMarkdown
    existingFile.isDrawing = file.isDrawing
    existingFile.isGeoGebra = file.isGeoGebra
    existingFile.isMindMap = file.isMindMap
    existingFile.isKdbx = file.isKdbx
  } else {
    // Remove file content from object.
    const fileCopy: TreeFile = {
      id: getUniqueId(),
      birthTime: file.birthTime,
      mtimeMs: file.mtimeMs,
      size: file.size,
      isDirectory: file.isDirectory,
      isFile: file.isFile,
      isMarkdown: file.isMarkdown,
      isDrawing: file.isDrawing,
      isGeoGebra: file.isGeoGebra,
      isMindMap: file.isMindMap,
      isKdbx: file.isKdbx,
      name: file.name,
      pathname: file.pathname
    }

    const comparator = makeFileComparator(sortBy, sortOrder)
    const idx = currentFolder.files.findIndex((f) => comparator(f, fileCopy) > 0)
    if (idx !== -1) {
      currentFolder.files.splice(idx, 0, fileCopy)
    } else {
      currentFolder.files.push(fileCopy)
    }
  }
}

/**
 * Add a new directory to the tree list.
 */
export const addDirectory = (
  tree: TreeFolder,
  dir: { pathname: string; birthTime?: number | Date; mtimeMs?: number },
  sortBy: string = 'title',
  sortOrder: string = 'asc'
): void => {
  const subDirectories = getSubdirectoriesFromRoot(tree.pathname, dir.pathname)
  const folderComparator = makeFolderComparator(sortBy, sortOrder)

  let currentPath = tree.pathname
  let currentSubFolders: TreeFolder[] = tree.folders
  for (let i = 0; i < subDirectories.length; i++) {
    const directoryName = subDirectories[i]
    const isTarget = i === subDirectories.length - 1
    const nextPath = window.path.join(currentPath, directoryName)
    let childFolder = currentSubFolders.find((f) => isPathMatch(f.pathname, nextPath))
    if (!childFolder) {
      childFolder = {
        id: getUniqueId(),
        pathname: nextPath,
        name: directoryName,
        ...(isTarget
          ? {
              birthTime: dir.birthTime,
              mtimeMs: dir.mtimeMs
            }
          : {}),
        isCollapsed: true,
        isDirectory: true,
        isFile: false,
        isMarkdown: false,
        folders: [],
        files: []
      }
      const idx = currentSubFolders.findIndex((f) => folderComparator(f, childFolder!) > 0)
      if (idx !== -1) {
        currentSubFolders.splice(idx, 0, childFolder)
      } else {
        currentSubFolders.push(childFolder)
      }
    } else if (isTarget) {
      if (dir.birthTime !== undefined) childFolder.birthTime = dir.birthTime
      if (dir.mtimeMs !== undefined) childFolder.mtimeMs = dir.mtimeMs
    }

    childFolder.pathname = nextPath
    childFolder.name = directoryName
    currentPath = nextPath
    currentSubFolders = childFolder.folders
  }
}

/**
 * Update a file's mtimeMs/size and re-insert it at the correct sorted position.
 * Called when a file-change event arrives so modified-time/size sort stays live.
 */
export const updateFileMtime = (
  tree: TreeFolder,
  file: { pathname: string; mtimeMs: number; size?: number },
  sortBy: string,
  sortOrder: string
): void => {
  const dirname = window.path.dirname(file.pathname)
  const subDirectories = getSubdirectoriesFromRoot(tree.pathname, dirname)

  let currentFolder: TreeFolder = tree
  let currentSubFolders: TreeFolder[] = tree.folders
  for (const directoryName of subDirectories) {
    const nextPath = window.path.join(currentFolder.pathname, directoryName)
    const childFolder = currentSubFolders.find((f) => isPathMatch(f.pathname, nextPath))
    if (!childFolder) return
    currentFolder = childFolder
    currentSubFolders = childFolder.folders
  }

  const index = currentFolder.files.findIndex((f) => isPathMatch(f.pathname, file.pathname))
  if (index === -1) return

  const entry = currentFolder.files[index]
  entry.mtimeMs = file.mtimeMs
  if (file.size !== undefined) {
    entry.size = file.size
  }

  // Re-insert only if sorting by modified time or size — avoids unnecessary churn otherwise.
  if (sortBy === 'modified' || sortBy === 'size') {
    currentFolder.files.splice(index, 1)
    const comparator = makeFileComparator(sortBy, sortOrder)
    const idx = currentFolder.files.findIndex((f) => comparator(f, entry) > 0)
    if (idx !== -1) {
      currentFolder.files.splice(idx, 0, entry)
    } else {
      currentFolder.files.push(entry)
    }
  }
}

/**
 * Re-sort an already-populated tree in place when the sort preference changes.
 */
export const resortTree = (tree: TreeFolder, sortBy: string, sortOrder: string): void => {
  tree.files.sort(makeFileComparator(sortBy, sortOrder))
  tree.folders.sort(makeFolderComparator(sortBy, sortOrder))
  for (const folder of tree.folders) {
    resortTree(folder, sortBy, sortOrder)
  }
}

/**
 * Remove the given file from the tree list.
 */
export const unlinkFile = (tree: TreeFolder, file: { pathname: string }): void => {
  const { pathname } = file
  const dirname = window.path.dirname(pathname)
  const subDirectories = getSubdirectoriesFromRoot(tree.pathname, dirname)

  let currentFolder: TreeFolder = tree
  let currentSubFolders: TreeFolder[] = tree.folders
  for (const directoryName of subDirectories) {
    const nextPath = window.path.join(currentFolder.pathname, directoryName)
    const childFolder = currentSubFolders.find((f) => isPathMatch(f.pathname, nextPath))
    if (!childFolder) return
    currentFolder = childFolder
    currentSubFolders = childFolder.folders
  }

  const index = currentFolder.files.findIndex((f) => isPathMatch(f.pathname, pathname))
  if (index !== -1) {
    currentFolder.files.splice(index, 1)
  }
}

/**
 * Remove the given directory from the tree list.
 */
export const unlinkDirectory = (tree: TreeFolder, dir: { pathname: string }): void => {
  const { pathname } = dir
  const subDirectories = getSubdirectoriesFromRoot(tree.pathname, pathname)

  subDirectories.pop()
  let currentFolder: TreeFolder[] = tree.folders
  let currentPath = tree.pathname
  for (const directoryName of subDirectories) {
    const nextPath = window.path.join(currentPath, directoryName)
    const childFolder = currentFolder.find((f) => isPathMatch(f.pathname, nextPath))
    if (!childFolder) return
    currentPath = nextPath
    currentFolder = childFolder.folders
  }

  const index = currentFolder.findIndex((f) => isPathMatch(f.pathname, pathname))
  if (index !== -1) {
    currentFolder.splice(index, 1)
  }
}
