import type Table from '../../block/gfm/table';
import type TableBodyCell from '../../block/gfm/table/cell';
import type TableRow from '../../block/gfm/table/row';
import type TableInner from '../../block/gfm/table/table';
import type { Muya } from '../../muya';

import { getTableInnerElement } from '../tableHighlight';

/**
 * Clicking a hover-driven table toolbar/menu item must not move DOM focus away
 * from the contenteditable editor. Keeping focus on the editor ensures Enter /
 * Shift+Enter continue to reach the active table cell after the action.
 */
export function keepEditorFocusOnMousedown(container: HTMLElement | null): void {
    if (!container)
        return;
    container.addEventListener('mousedown', (event) => {
        if (
            event.target instanceof Element
            && event.target.closest('input, textarea, select, [contenteditable="true"]')
        ) {
            return;
        }
        event.preventDefault();
    });
}

export function focusTableEditor(muya: Muya): void {
    if (typeof document === 'undefined')
        return;
    const domNode = muya?.domNode;
    if (!domNode)
        return;
    const active = document.activeElement;
    if (active !== domNode && !(active instanceof Node && domNode.contains(active)))
        domNode.focus({ preventScroll: true });
}

export interface TableCellContext {
    block: TableBodyCell;
    table: Table;
    row: TableRow;
    tableInner: TableInner;
    tableElement: HTMLTableElement;
    rowOffset: number;
    columnOffset: number;
}

export function resolveTableCellContext(block: TableBodyCell | null): TableCellContext | null {
    if (!block?.domNode?.isConnected)
        return null;

    const table = block.closestBlock('table') as Table | null;
    const row = block.closestBlock('table.row') as TableRow | null;
    if (!table || !row || !table.domNode?.isConnected)
        return null;

    const tableInner = table.firstChild as TableInner | null;
    const tableElement = getTableInnerElement(table);
    if (!tableInner || !tableElement?.isConnected)
        return null;

    return {
        block,
        table,
        row,
        tableInner,
        tableElement,
        rowOffset: tableInner.offset(row),
        columnOffset: row.offset(block),
    };
}
