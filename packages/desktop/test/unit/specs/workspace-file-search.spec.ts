import { beforeEach, describe, expect, it, vi } from 'vitest'
import path from 'path'

vi.mock('@/node/fileSearcher', () => ({
  default: class {
    search = vi.fn()
  }
}))

import QuickOpenCommand from '@/commands/quickOpen'

describe('QuickOpenCommand workspace filename search', () => {
  beforeEach(() => {
    Object.assign(window, {
      fileUtils: {
        isChildOfDirectory: (dir: string, child: string) => child.startsWith(`${dir}/`),
        hasMarkdownExtension: (p: string) => p.endsWith('.md'),
        MARKDOWN_INCLUSIONS: ['*.md']
      },
      path
    })
  })

  it('searches all workspace file types by filename and ranks prefix matches first', async () => {
    const cmd = new QuickOpenCommand({
      editor: { tabs: [] },
      project: {
        projectTree: {
          pathname: '/workspace',
          files: [
            { pathname: '/workspace/my-env.drawio', name: 'my-env.drawio' },
            { pathname: '/workspace/env.md', name: 'env.md' }
          ],
          folders: [
            {
              pathname: '/workspace/sub',
              files: [
                { pathname: '/workspace/sub/eee.env', name: 'eee.env' },
                { pathname: '/workspace/sub/math.ggb', name: 'math.ggb' },
                { pathname: '/workspace/sub/mind.smm', name: 'mind.smm' }
              ],
              folders: []
            }
          ]
        }
      }
    } as unknown as ConstructorParameters<typeof QuickOpenCommand>[0])

    await cmd.run()
    expect(cmd.subcommands.length).toBe(5)

    const envMatches = await cmd.search('env')
    expect(envMatches.map((item) => item.id)).toEqual([
      '/workspace/env.md',
      '/workspace/my-env.drawio',
      '/workspace/sub/eee.env'
    ])

    const ggbMatches = await cmd.search('math')
    expect(ggbMatches.map((item) => item.description)).toEqual(['sub/math.ggb'])
  })
})
