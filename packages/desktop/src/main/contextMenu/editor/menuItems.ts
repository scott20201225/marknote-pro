// NOTE: This are mutable fields that may change at runtime.

import { type BrowserWindow, type MenuItemConstructorOptions } from 'electron'
import { t } from '../../i18n'

const LIST_INDENT_ACCELERATOR = process.platform === 'darwin' ? 'Command+]' : 'Ctrl+]'
const LIST_OUTDENT_ACCELERATOR = process.platform === 'darwin' ? 'Command+[' : 'Ctrl+['
const HYPERLINK_ACCELERATOR = process.platform === 'darwin' ? 'Command+L' : 'Ctrl+L'

// Use function form to avoid calling the translation function during module load
export const getCUT = (): MenuItemConstructorOptions => ({
  label: t('contextMenu.cut'),
  id: 'cutMenuItem',
  role: 'cut'
})

export const getCOPY = (): MenuItemConstructorOptions => ({
  label: t('contextMenu.copy'),
  id: 'copyMenuItem',
  role: 'copy'
})

export const getPASTE = (): MenuItemConstructorOptions => ({
  label: t('contextMenu.paste'),
  id: 'pasteMenuItem',
  role: 'paste'
})

export const getCopyAsRich = (): MenuItemConstructorOptions => ({
  label: t('contextMenu.copyAsRich'),
  id: 'copyAsRichMenuItem',
  click(_menuItem, targetWindow) {
    if (targetWindow) {
      ;(targetWindow as BrowserWindow).webContents.send('mt::cm-copy-as-rich')
    }
  }
})

export const getCopyAsHtml = (): MenuItemConstructorOptions => ({
  label: t('contextMenu.copyAsHtml'),
  id: 'copyAsHtmlMenuItem',
  click(_menuItem, targetWindow) {
    if (targetWindow) {
      ;(targetWindow as BrowserWindow).webContents.send('mt::cm-copy-as-html')
    }
  }
})

export const getCopyAsExcel = (): MenuItemConstructorOptions => ({
  label: t('contextMenu.copyAsExcel'),
  id: 'copyAsExcelMenuItem',
  click(_menuItem, targetWindow) {
    if (targetWindow) {
      ;(targetWindow as BrowserWindow).webContents.send('mt::cm-copy-as-excel')
    }
  }
})

export const getTableBatchEdit = (): MenuItemConstructorOptions => ({
  label: t('contextMenu.tableBatchEdit'),
  id: 'tableBatchEditMenuItem',
  click(_menuItem, targetWindow) {
    if (targetWindow) {
      ;(targetWindow as BrowserWindow).webContents.send('mt::cm-table-batch-edit')
    }
  }
})

export const getPasteAsPlainText = (): MenuItemConstructorOptions => ({
  label: t('contextMenu.pasteAsPlainText'),
  id: 'pasteAsPlainTextMenuItem',
  click(_menuItem, targetWindow) {
    if (targetWindow) {
      ;(targetWindow as BrowserWindow).webContents.send('mt::cm-paste-as-plain-text')
    }
  }
})

export interface InsertParagraphContextPoint {
  x: number
  y: number
}

const sendInsertParagraph = (
  targetWindow: BrowserWindow | undefined,
  location: 'before' | 'after',
  contextPoint?: InsertParagraphContextPoint
): void => {
  if (!targetWindow) return
  const payload = contextPoint
    ? { location, fromContextMenu: true, x: contextPoint.x, y: contextPoint.y }
    : location
  targetWindow.webContents.send('mt::cm-insert-paragraph', payload)
}

export const getInsertBefore = (
  contextPoint?: InsertParagraphContextPoint
): MenuItemConstructorOptions => ({
  label: t('contextMenu.insertParagraphBefore'),
  id: 'insertParagraphBeforeMenuItem',
  click(_menuItem, targetWindow) {
    sendInsertParagraph(targetWindow as BrowserWindow | undefined, 'before', contextPoint)
  }
})

export const getInsertAfter = (
  contextPoint?: InsertParagraphContextPoint
): MenuItemConstructorOptions => ({
  label: t('contextMenu.insertParagraphAfter'),
  id: 'insertParagraphAfterMenuItem',
  click(_menuItem, targetWindow) {
    sendInsertParagraph(targetWindow as BrowserWindow | undefined, 'after', contextPoint)
  }
})

export const getHyperlink = (): MenuItemConstructorOptions => ({
  label: t('menu.format.hyperlink'),
  id: 'contextHyperlinkMenuItem',
  accelerator: HYPERLINK_ACCELERATOR,
  click(_menuItem, targetWindow) {
    if (targetWindow) {
      ;(targetWindow as BrowserWindow).webContents.send('mt::editor-format-action', {
        type: 'link'
      })
    }
  }
})

export const getOrderedList = (): MenuItemConstructorOptions => ({
  label: t('menu.paragraph.orderedList'),
  id: 'contextOrderListMenuItem',
  click(_menuItem, targetWindow) {
    if (targetWindow) {
      ;(targetWindow as BrowserWindow).webContents.send('mt::editor-paragraph-action', {
        type: 'ol-order'
      })
    }
  }
})

export const getBulletList = (): MenuItemConstructorOptions => ({
  label: t('menu.paragraph.bulletList'),
  id: 'contextBulletListMenuItem',
  click(_menuItem, targetWindow) {
    if (targetWindow) {
      ;(targetWindow as BrowserWindow).webContents.send('mt::editor-paragraph-action', {
        type: 'ul-bullet'
      })
    }
  }
})

export const getTaskList = (): MenuItemConstructorOptions => ({
  label: t('menu.paragraph.taskList'),
  id: 'contextTaskListMenuItem',
  click(_menuItem, targetWindow) {
    if (targetWindow) {
      ;(targetWindow as BrowserWindow).webContents.send('mt::editor-paragraph-action', {
        type: 'ul-task'
      })
    }
  }
})

export const getCodeBlock = (): MenuItemConstructorOptions => ({
  label: t('menu.paragraph.codeFences'),
  id: 'contextCodeBlockMenuItem',
  click(_menuItem, targetWindow) {
    if (targetWindow) {
      ;(targetWindow as BrowserWindow).webContents.send('mt::editor-paragraph-action', {
        type: 'pre'
      })
    }
  }
})

const sendAlertAction = (targetWindow: BrowserWindow | undefined, type: string): void => {
  if (targetWindow) {
    ;(targetWindow as BrowserWindow).webContents.send('mt::editor-paragraph-action', {
      type: `admonition ${type}`
    })
  }
}

export const getAlert = (): MenuItemConstructorOptions => ({
  label: t('menu.paragraph.alert'),
  id: 'contextAlertMenuItem',
  submenu: [
    {
      label: t('menu.paragraph.noteBlock'),
      id: 'contextNoteBlockMenuItem',
      click(_menuItem, targetWindow) {
        sendAlertAction(targetWindow as BrowserWindow | undefined, 'note')
      }
    },
    {
      label: t('menu.paragraph.tipBlock'),
      id: 'contextTipBlockMenuItem',
      click(_menuItem, targetWindow) {
        sendAlertAction(targetWindow as BrowserWindow | undefined, 'tip')
      }
    },
    {
      label: t('menu.paragraph.importantBlock'),
      id: 'contextImportantBlockMenuItem',
      click(_menuItem, targetWindow) {
        sendAlertAction(targetWindow as BrowserWindow | undefined, 'important')
      }
    },
    {
      label: t('menu.paragraph.warningBlock'),
      id: 'contextWarningBlockMenuItem',
      click(_menuItem, targetWindow) {
        sendAlertAction(targetWindow as BrowserWindow | undefined, 'warning')
      }
    },
    {
      label: t('menu.paragraph.cautionBlock'),
      id: 'contextCautionBlockMenuItem',
      click(_menuItem, targetWindow) {
        sendAlertAction(targetWindow as BrowserWindow | undefined, 'caution')
      }
    }
  ]
})

export const getTaskStatus = (): MenuItemConstructorOptions => ({
  label: t('menu.paragraph.taskStatus'),
  id: 'contextTaskStatusMenuItem',
  submenu: [
    {
      label: t('menu.paragraph.markAsComplete'),
      id: 'contextMarkTaskCompleteMenuItem',
      click(_menuItem, targetWindow) {
        if (targetWindow) {
          ;(targetWindow as BrowserWindow).webContents.send('mt::editor-paragraph-action', {
            type: 'task-status-complete'
          })
        }
      }
    },
    {
      label: t('menu.paragraph.markAsIncomplete'),
      id: 'contextMarkTaskIncompleteMenuItem',
      click(_menuItem, targetWindow) {
        if (targetWindow) {
          ;(targetWindow as BrowserWindow).webContents.send('mt::editor-paragraph-action', {
            type: 'task-status-incomplete'
          })
        }
      }
    }
  ]
})

export const getIndentList = (): MenuItemConstructorOptions => ({
  label: t('menu.paragraph.indent'),
  id: 'contextIndentListMenuItem',
  accelerator: LIST_INDENT_ACCELERATOR,
  click(_menuItem, targetWindow) {
    if (targetWindow) {
      ;(targetWindow as BrowserWindow).webContents.send('mt::editor-paragraph-action', {
        type: 'list-indent'
      })
    }
  }
})

export const getOutdentList = (): MenuItemConstructorOptions => ({
  label: t('menu.paragraph.outdent'),
  id: 'contextOutdentListMenuItem',
  accelerator: LIST_OUTDENT_ACCELERATOR,
  click(_menuItem, targetWindow) {
    if (targetWindow) {
      ;(targetWindow as BrowserWindow).webContents.send('mt::editor-paragraph-action', {
        type: 'list-outdent'
      })
    }
  }
})

export const getContinueNumbering = (): MenuItemConstructorOptions => ({
  label: t('contextMenu.continueNumbering'),
  id: 'contextContinueNumberingMenuItem',
  click(_menuItem, targetWindow) {
    if (targetWindow) {
      ;(targetWindow as BrowserWindow).webContents.send('mt::editor-paragraph-action', {
        type: 'continue-numbering'
      })
    }
  }
})

export const getRestartNumbering = (): MenuItemConstructorOptions => ({
  label: t('contextMenu.restartNumbering'),
  id: 'contextRestartNumberingMenuItem',
  click(_menuItem, targetWindow) {
    if (targetWindow) {
      ;(targetWindow as BrowserWindow).webContents.send('mt::editor-paragraph-action', {
        type: 'restart-numbering'
      })
    }
  }
})

// Retained for backward compatibility
export const CUT = getCUT()
export const COPY = getCOPY()
export const PASTE = getPASTE()
export const COPY_AS_RICH = getCopyAsRich()
export const COPY_AS_HTML = getCopyAsHtml()
export const COPY_AS_EXCEL = getCopyAsExcel()
export const PASTE_AS_PLAIN_TEXT = getPasteAsPlainText()
export const INSERT_BEFORE = getInsertBefore()
export const INSERT_AFTER = getInsertAfter()
export const HYPERLINK = getHyperlink()
export const ORDERED_LIST = getOrderedList()
export const BULLET_LIST = getBulletList()
export const TASK_LIST = getTaskList()
export const CODE_BLOCK = getCodeBlock()
export const ALERT = getAlert()
export const TASK_STATUS = getTaskStatus()
export const INDENT_LIST = getIndentList()
export const OUTDENT_LIST = getOutdentList()
export const CONTINUE_NUMBERING = getContinueNumbering()
export const RESTART_NUMBERING = getRestartNumbering()

export const SEPARATOR: MenuItemConstructorOptions = {
  type: 'separator'
}
