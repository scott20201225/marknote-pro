import { describe, expect, it, vi } from 'vitest'

vi.mock('electron', () => ({
  Menu: class {},
  MenuItem: class {},
  app: { getPath: () => '' }
}))

vi.mock('main_renderer/i18n', () => ({
  t: (k: string) => k
}))

import { getInsertAfter, getInsertBefore } from 'main_renderer/contextMenu/editor/menuItems'
import { getCopyMenuAvailability } from 'main_renderer/contextMenu/editor/state'

describe('editor context menu insert paragraph payloads', () => {
  it('sends right-click coordinates when invoked from the context menu', () => {
    const beforeItem = getInsertBefore({ x: 145, y: 312 })
    const afterItem = getInsertAfter({ x: 145, y: 312 })
    const send = vi.fn()
    const fakeWin = { webContents: { send } } as never

    beforeItem.click?.(undefined as never, fakeWin, undefined as never)
    afterItem.click?.(undefined as never, fakeWin, undefined as never)

    expect(send).toHaveBeenNthCalledWith(1, 'mt::cm-insert-paragraph', {
      location: 'before',
      fromContextMenu: true,
      x: 145,
      y: 312
    })
    expect(send).toHaveBeenNthCalledWith(2, 'mt::cm-insert-paragraph', {
      location: 'after',
      fromContextMenu: true,
      x: 145,
      y: 312
    })
  })

  it('keeps plain string payloads when no context point is passed', () => {
    const beforeItem = getInsertBefore()
    const send = vi.fn()
    beforeItem.click?.(undefined as never, { webContents: { send } } as never, undefined as never)

    expect(send).toHaveBeenCalledWith('mt::cm-insert-paragraph', 'before')
  })

  it('preserves table rectangle copy availability with isInEditor flag set', () => {
    const availability = getCopyMenuAvailability(
      { selectionText: '', editFlags: { canCut: false, canCopy: false } },
      { hasTableSelection: true, isInEditor: true }
    )
    expect(availability.canCopy).toBe(true)
    expect(availability.canCut).toBe(true)
  })
})
