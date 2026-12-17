import { beforeEach, describe, expect, it } from 'vitest'
import path from 'path'
import { addDirectory, addFile, resortTree, updateFileMtime } from '@/store/treeCtrl'
import type { TreeNode } from '@/components/sideBar/types'

const createTree = (): TreeNode => ({
  pathname: '/workspace',
  name: 'workspace',
  isDirectory: true as const,
  isFile: false as const,
  isMarkdown: false as const,
  folders: [],
  files: [
    {
      pathname: '/workspace/beta.md',
      name: 'beta.md',
      birthTime: 2000,
      mtimeMs: 5000,
      size: 300,
      isDirectory: false as const,
      isFile: true as const,
      isMarkdown: true
    },
    {
      pathname: '/workspace/alpha.kdbx',
      name: 'alpha.kdbx',
      birthTime: 3000,
      mtimeMs: 1000,
      size: 1200,
      isDirectory: false as const,
      isFile: true as const,
      isMarkdown: false,
      isKdbx: true
    },
    {
      pathname: '/workspace/gamma.drawio',
      name: 'gamma.drawio',
      birthTime: 1000,
      mtimeMs: 4000,
      size: 50,
      isDirectory: false as const,
      isFile: true as const,
      isMarkdown: false,
      isDrawing: true
    }
  ]
})

describe('treeCtrl 5-dimension sorting', () => {
  beforeEach(() => {
    Object.assign(window, {
      path,
      electron: { process: { platform: 'darwin' } },
      fileUtils: {
        isSamePathSync: (a: string, b: string) => path.normalize(a) === path.normalize(b)
      }
    })
  })

  it('sorts files by name (title) asc and desc', () => {
    const tree = createTree()
    resortTree(tree, 'title', 'asc')
    expect(tree.files.map((f) => f.name)).toEqual(['alpha.kdbx', 'beta.md', 'gamma.drawio'])

    resortTree(tree, 'title', 'desc')
    expect(tree.files.map((f) => f.name)).toEqual(['gamma.drawio', 'beta.md', 'alpha.kdbx'])
  })

  it('sorts files by creation time asc and desc', () => {
    const tree = createTree()
    resortTree(tree, 'created', 'asc')
    expect(tree.files.map((f) => f.name)).toEqual(['gamma.drawio', 'beta.md', 'alpha.kdbx'])

    resortTree(tree, 'created', 'desc')
    expect(tree.files.map((f) => f.name)).toEqual(['alpha.kdbx', 'beta.md', 'gamma.drawio'])
  })

  it('sorts files by modification time asc and desc', () => {
    const tree = createTree()
    resortTree(tree, 'modified', 'asc')
    expect(tree.files.map((f) => f.name)).toEqual(['alpha.kdbx', 'gamma.drawio', 'beta.md'])

    resortTree(tree, 'modified', 'desc')
    expect(tree.files.map((f) => f.name)).toEqual(['beta.md', 'gamma.drawio', 'alpha.kdbx'])
  })

  it('sorts files by file type asc and desc', () => {
    const tree = createTree()
    resortTree(tree, 'type', 'asc')
    expect(tree.files.map((f) => f.name)).toEqual(['gamma.drawio', 'alpha.kdbx', 'beta.md'])

    resortTree(tree, 'type', 'desc')
    expect(tree.files.map((f) => f.name)).toEqual(['beta.md', 'alpha.kdbx', 'gamma.drawio'])
  })

  it('sorts files by size asc and desc and updates live on change', () => {
    const tree = createTree()
    resortTree(tree, 'size', 'asc')
    expect(tree.files.map((f) => f.name)).toEqual(['gamma.drawio', 'beta.md', 'alpha.kdbx'])

    resortTree(tree, 'size', 'desc')
    expect(tree.files.map((f) => f.name)).toEqual(['alpha.kdbx', 'beta.md', 'gamma.drawio'])

    updateFileMtime(tree, { pathname: '/workspace/gamma.drawio', mtimeMs: 9000, size: 5000 }, 'size', 'desc')
    expect(tree.files.map((f) => f.name)).toEqual(['gamma.drawio', 'alpha.kdbx', 'beta.md'])
  })

  it('inserts new files and folders in active sort order', () => {
    const tree = createTree()
    addDirectory(tree, { pathname: '/workspace/b-folder', birthTime: 200, mtimeMs: 300 }, 'title', 'desc')
    addDirectory(tree, { pathname: '/workspace/a-folder', birthTime: 100, mtimeMs: 400 }, 'title', 'desc')
    expect(tree.folders.map((f) => f.name)).toEqual(['b-folder', 'a-folder'])

    resortTree(tree, 'size', 'asc')
    addFile(
      tree,
      {
        pathname: '/workspace/tiny.md',
        name: 'tiny.md',
        birthTime: 4000,
        mtimeMs: 4000,
        size: 10,
        isDirectory: false,
        isFile: true,
        isMarkdown: true
      },
      'size',
      'asc'
    )
    expect(tree.files[0].name).toBe('tiny.md')
  })
})
