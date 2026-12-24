// @vitest-environment happy-dom

import type Table from '../../../block/gfm/table';
import type TableBodyCell from '../../../block/gfm/table/cell';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { Muya } from '../../../muya';
import { TableColumnToolbar } from '../../tableColumnToolbar';
import { TableDragBar } from '../../tableDragBar';
import { TableRowToolbar } from '../../tableRowToolbar';
import { TableInsertBar } from '../index';

const TABLE_MD = [
    '| a1 | b1 | c1 |',
    '| --- | --- | --- |',
    '| a2 | b2 | c2 |',
    '| a3 | b3 | c3 |',
    '',
].join('\n');

const bootedHosts: HTMLElement[] = [];
let hadVersion = false;
let originalVersion: string | undefined;
const originalElementsFromPoint = document.elementsFromPoint;

beforeEach(() => {
    hadVersion = 'MUYA_VERSION' in window;
    originalVersion = window.MUYA_VERSION;
    window.MUYA_VERSION = 'test';
});

afterEach(() => {
    vi.useRealTimers();
    vi.restoreAllMocks();
    document.elementsFromPoint = originalElementsFromPoint;
    while (bootedHosts.length) {
        const host = bootedHosts.pop()!;
        host.remove();
    }
    document.querySelectorAll(
        '.mu-table-insert-bar, .mu-float-wrapper',
    ).forEach(el => el.remove());
    if (hadVersion)
        window.MUYA_VERSION = originalVersion as string;
    else
        delete (window as Partial<Window>).MUYA_VERSION;
});

function ensurePlugin<T>(plugin: T) {
    if (!Muya.plugins.some(p => p.plugin === (plugin as unknown)))
        Muya.use(plugin as Parameters<typeof Muya.use>[0]);
}

function bootWithTablePlugins(markdown: string) {
    ensurePlugin(TableColumnToolbar);
    ensurePlugin(TableRowToolbar);
    ensurePlugin(TableDragBar);
    ensurePlugin(TableInsertBar);

    const host = document.createElement('div');
    document.body.appendChild(host);
    const muya = new Muya(host, { markdown } as ConstructorParameters<typeof Muya>[1]);
    muya.init();
    bootedHosts.push(muya.domNode);

    const plugins = (muya as unknown as {
        _uiPlugins: {
            tableColumnTools: TableColumnToolbar;
            tableRowTools: TableRowToolbar;
            tableDragBar: TableDragBar;
            tableInsertBar: TableInsertBar;
        };
    })._uiPlugins;

    return { muya, ...plugins };
}

function firstTable(muya: Muya): Table {
    return muya.editor.scrollPage!.firstContentInDescendant()!.closestBlock('table') as Table;
}

function rectOf(left: number, top: number, width: number, height: number): DOMRect {
    return {
        x: left,
        y: top,
        left,
        top,
        width,
        height,
        right: left + width,
        bottom: top + height,
        toJSON() {
            return this;
        },
    } as DOMRect;
}

/**
 * Assign deterministic 100px x 30px rects to a 3x3 table starting at (100, 100)
 * and wire `document.elementsFromPoint` so seam & edge probes hit real DOM nodes.
 */
function setupTableGeometry(muya: Muya, table: Table) {
    const tableEl = table.firstChild!.domNode as HTMLTableElement;
    const rows = Array.from(tableEl.querySelectorAll('tr'));
    const colW = 100;
    const rowH = 30;
    const baseLeft = 100;
    const baseTop = 100;
    const colCount = rows[0].children.length;

    vi.spyOn(muya.domNode, 'getBoundingClientRect').mockReturnValue(rectOf(0, 0, 800, 600));
    vi.spyOn(table.domNode!, 'getBoundingClientRect').mockReturnValue(
        rectOf(baseLeft, baseTop, colW * colCount, rowH * rows.length),
    );
    vi.spyOn(tableEl, 'getBoundingClientRect').mockReturnValue(
        rectOf(baseLeft, baseTop, colW * colCount, rowH * rows.length),
    );

    const cellBoxes: Array<{ el: HTMLElement; rect: DOMRect }> = [];
    rows.forEach((tr, r) => {
        const rTop = baseTop + r * rowH;
        vi.spyOn(tr, 'getBoundingClientRect').mockReturnValue(rectOf(baseLeft, rTop, colW * colCount, rowH));
        Array.from(tr.children).forEach((cell, c) => {
            const cLeft = baseLeft + c * colW;
            const cRect = rectOf(cLeft, rTop, colW, rowH);
            vi.spyOn(cell as HTMLElement, 'getBoundingClientRect').mockReturnValue(cRect);
            cellBoxes.push({ el: cell as HTMLElement, rect: cRect });
        });
    });

    document.elementsFromPoint = (x: number, y: number): Element[] => {
        const hits: Element[] = [];
        for (const { el, rect } of cellBoxes) {
            if (x >= rect.left && x <= rect.right && y >= rect.top && y <= rect.bottom)
                hits.push(el);
        }
        if (x >= baseLeft && x <= baseLeft + colW * colCount && y >= baseTop && y <= baseTop + rowH * rows.length)
            hits.push(tableEl, table.domNode!);
        if (x >= 0 && x <= 800 && y >= 0 && y <= 600)
            hits.push(muya.domNode);
        return hits;
    };
}

function dispatchMove(x: number, y: number, buttons = 0) {
    const ev = new MouseEvent('mousemove', {
        bubbles: true,
        cancelable: true,
        clientX: x,
        clientY: y,
        buttons,
    });
    if (!('x' in ev))
        Object.defineProperty(ev, 'x', { value: x, configurable: true });
    if (!('y' in ev))
        Object.defineProperty(ev, 'y', { value: y, configurable: true });
    document.body.dispatchEvent(ev);
}

describe('tableInsertBar + expanded edge toolbars', () => {
    it('shows row insert bar on interior row seam and inserts row on badge click', () => {
        const { muya } = bootWithTablePlugins(TABLE_MD);
        const table = firstTable(muya);
        setupTableGeometry(muya, table);

        // Hover seam between row 0 (100..130) and row 1 (130..160), in middle column
        dispatchMove(250, 130);

        const bar = document.body.querySelector('.mu-table-insert-bar.active') as HTMLElement | null;
        expect(bar).not.toBeNull();
        expect(bar!.dataset.axis).toBe('row');

        // Clicking anywhere on the strip itself inserts the row
        bar!.click();

        expect(table.rowCount).toBe(4);
        const state = table.getState();
        expect(state.children[1].children.map(c => c.text)).toEqual(['', '', '']);
    });

    it('shows column insert bar on interior vertical seam and inserts column on badge click', () => {
        const { muya } = bootWithTablePlugins(TABLE_MD);
        const table = firstTable(muya);
        setupTableGeometry(muya, table);

        // Hover vertical seam between col 0 (100..200) and col 1 (200..300)
        dispatchMove(200, 145);

        const bar = document.body.querySelector('.mu-table-insert-bar.active') as HTMLElement | null;
        expect(bar).not.toBeNull();
        expect(bar!.dataset.axis).toBe('column');

        // Clicking anywhere along the vertical strip inserts the column
        bar!.click();

        expect(table.columnCount).toBe(4);
        expect(table.getState().children[0].children.map(c => c.text)).toEqual(['a1', '', 'b1', 'c1']);
    });

    it('shows TableColumnToolbar anywhere in topmost row, yielding on vertical seams', () => {
        vi.useFakeTimers();
        const { muya, tableColumnTools } = bootWithTablePlugins(TABLE_MD);
        const table = firstTable(muya);
        setupTableGeometry(muya, table);

        // Center of row 0 col 1 (250, 115) — well inside the header cell, not just top 5px edge
        dispatchMove(250, 115);
        vi.advanceTimersByTime(120);

        expect(tableColumnTools.status).toBe(true);
        const icons = tableColumnTools.container!.querySelectorAll('li.item');
        expect(icons.length).toBe(8);

        // Moving onto the vertical seam (200, 115) yields to column insert bar
        dispatchMove(200, 115);
        expect(tableColumnTools.status).toBe(false);
        const bar = document.body.querySelector('.mu-table-insert-bar.active') as HTMLElement | null;
        expect(bar?.dataset.axis).toBe('column');
    });

    it('shows TableRowToolbar anywhere in leftmost column and supports move-row-top / bottom', () => {
        vi.useFakeTimers();
        const { muya, tableRowTools } = bootWithTablePlugins(TABLE_MD);
        const table = firstTable(muya);
        setupTableGeometry(muya, table);

        // Center of row 2 col 0 (150, 175)
        dispatchMove(150, 175);
        vi.advanceTimersByTime(120);

        expect(tableRowTools.status).toBe(true);
        const items = Array.from(tableRowTools.container!.querySelectorAll('li.item'));
        expect(items.map(el => (el as HTMLElement).dataset.action)).toEqual([
            'move-row-up',
            'move-row-down',
            'move-row-top',
            'move-row-bottom',
            'remove-row',
        ]);

        const moveTopBtn = items.find(el => (el as HTMLElement).dataset.action === 'move-row-top') as HTMLElement;
        moveTopBtn.click();

        const updated = firstTable(muya);
        expect(updated.getState().children[0].children.map(c => c.text)).toEqual(['a3', 'b3', 'c3']);
    });

    it('shows TableDragBar across entire rightmost column and bottommost row with 6-dot SVG grip', () => {
        vi.useFakeTimers();
        const { muya, tableDragBar } = bootWithTablePlugins(TABLE_MD);
        const table = firstTable(muya);
        setupTableGeometry(muya, table);

        // Center of row 1 rightmost col (350, 145)
        dispatchMove(350, 145);
        vi.advanceTimersByTime(120);

        expect(tableDragBar.status).toBe(true);
        expect(tableDragBar.container!.dataset.drag).toBe('right');
        expect(tableDragBar.container!.querySelectorAll('svg circle').length).toBe(6);

        // Center of bottommost row middle col (250, 175)
        dispatchMove(250, 175);
        vi.advanceTimersByTime(120);

        expect(tableDragBar.status).toBe(true);
        expect(tableDragBar.container!.dataset.drag).toBe('bottom');
        expect(tableDragBar.container!.querySelectorAll('svg circle').length).toBe(6);

        // Moving with left button pressed (text drag-selection) keeps bars suppressed
        dispatchMove(250, 175, 1);
        expect(tableDragBar.status).toBe(false);
    });

    it('supports move first / move last from TableColumnToolbar', () => {
        vi.useFakeTimers();
        const { muya, tableColumnTools } = bootWithTablePlugins(TABLE_MD);
        const table = firstTable(muya);
        setupTableGeometry(muya, table);

        // Hover row 0 col 2 (350, 115)
        dispatchMove(350, 115);
        vi.advanceTimersByTime(120);

        expect(tableColumnTools.status).toBe(true);
        const moveFirstBtn = tableColumnTools.container!.querySelector('li.item[data-action="move first"]') as HTMLElement;
        expect(moveFirstBtn).not.toBeNull();
        moveFirstBtn.click();

        const updated = firstTable(muya);
        expect(updated.getState().children[0].children.map(c => c.text)).toEqual(['c1', 'a1', 'b1']);
        // Wait: ensure no unused type import lint error
        expect((updated.cellAt(0, 0) as TableBodyCell).firstContentInDescendant()?.text).toBe('c1');
    });

    it('appends a trailing row at bottom edge and trailing column at top-right edge', () => {
        vi.useFakeTimers();
        const { muya } = bootWithTablePlugins(TABLE_MD);
        const table = firstTable(muya);
        setupTableGeometry(muya, table);

        // Hover bottom border (y = 190, bottom of row 2)
        dispatchMove(250, 190);
        vi.advanceTimersByTime(50);
        let bar = document.body.querySelector('.mu-table-insert-bar.active') as HTMLElement | null;
        expect(bar?.dataset.axis).toBe('row');
        expect(bar?.classList.contains('is-trailing')).toBe(true);
        (bar!.querySelector('.mu-table-insert-badge') as HTMLButtonElement).click();
        expect(table.rowCount).toBe(4);

        // Re-apply geometry for updated 4x3 table and hover top-right border (x = 400, y = 115)
        setupTableGeometry(muya, table);
        dispatchMove(400, 115);
        vi.advanceTimersByTime(50);
        bar = document.body.querySelector('.mu-table-insert-bar.active') as HTMLElement | null;
        expect(bar?.dataset.axis).toBe('column');
        expect(bar?.classList.contains('is-trailing')).toBe(true);
        (bar!.querySelector('.mu-table-insert-badge') as HTMLButtonElement).click();
        expect(table.columnCount).toBe(4);
    });

    it('stays active without flickering when the active strip itself is top hit target in elementsFromPoint', () => {
        vi.useFakeTimers();
        const { muya } = bootWithTablePlugins(TABLE_MD);
        const table = firstTable(muya);
        setupTableGeometry(muya, table);

        dispatchMove(250, 130);
        vi.advanceTimersByTime(50);
        const activeBar = document.body.querySelector('.mu-table-insert-bar.active') as HTMLElement | null;
        expect(activeBar).not.toBeNull();

        // Simulate real browser hit-testing where the active `.mu-table-insert-bar`
        // appended to document.body is returned as elementsFromPoint(x, y)[0].
        const baseElementsFromPoint = document.elementsFromPoint;
        document.elementsFromPoint = (x: number, y: number) => [
            activeBar!,
            ...baseElementsFromPoint(x, y),
        ];

        dispatchMove(251, 130);
        vi.advanceTimersByTime(50);
        expect(activeBar!.classList.contains('active')).toBe(true);
    });

    it('shows top-row insert bar in ±2px around top border across full width while showing TableColumnToolbar above and below', () => {
        vi.useFakeTimers();
        const { muya, tableColumnTools } = bootWithTablePlugins(TABLE_MD);
        const table = firstTable(muya);
        setupTableGeometry(muya, table);

        // Inside row 0 below +2px (250, 105) -> TableColumnToolbar shows
        dispatchMove(250, 105);
        vi.advanceTimersByTime(120);
        expect(tableColumnTools.status).toBe(true);

        // Exactly on top border in middle column (250, 100) -> yields menu, shows row-0 insert bar!
        dispatchMove(250, 100);
        vi.advanceTimersByTime(50);
        expect(tableColumnTools.status).toBe(false);
        const bar = document.body.querySelector('.mu-table-insert-bar.active') as HTMLElement | null;
        expect(bar?.dataset.axis).toBe('row');
        expect(bar?.style.height).toBe('5px');

        // Move above -2px band (250, 96) -> insert bar hides, TableColumnToolbar shows again
        dispatchMove(250, 96);
        vi.advanceTimersByTime(120);
        expect(bar?.classList.contains('active')).toBe(false);
        expect(tableColumnTools.status).toBe(true);

        // Return to (250, 100) and click strip to insert new top row at offset 0
        dispatchMove(250, 100);
        vi.advanceTimersByTime(50);
        expect(bar?.classList.contains('active')).toBe(true);
        bar!.click();
        expect(table.rowCount).toBe(4);
        expect(table.getState().children[0].children.map(c => c.text)).toEqual(['', '', '']);
    });

    it('shows left-col insert bar in ±2px around left border across full height while showing TableRowToolbar left and right', () => {
        vi.useFakeTimers();
        const { muya, tableRowTools } = bootWithTablePlugins(TABLE_MD);
        const table = firstTable(muya);
        setupTableGeometry(muya, table);

        // Inside col 0 right of +2px (105, 145) -> TableRowToolbar shows
        dispatchMove(105, 145);
        vi.advanceTimersByTime(120);
        expect(tableRowTools.status).toBe(true);

        // Exactly on left border in body row 1 (100, 145) -> yields row menu, shows col-0 insert bar!
        dispatchMove(100, 145);
        vi.advanceTimersByTime(50);
        expect(tableRowTools.status).toBe(false);
        const bar = document.body.querySelector('.mu-table-insert-bar.active') as HTMLElement | null;
        expect(bar?.dataset.axis).toBe('column');
        expect(bar?.style.width).toBe('5px');

        // Move left outside -2px band (96, 145) -> insert bar hides, TableRowToolbar shows again
        dispatchMove(96, 145);
        vi.advanceTimersByTime(120);
        expect(bar?.classList.contains('active')).toBe(false);
        expect(tableRowTools.status).toBe(true);

        // Return to (100, 145) and click strip to insert new leftmost column at offset 0
        dispatchMove(100, 145);
        vi.advanceTimersByTime(50);
        expect(bar?.classList.contains('active')).toBe(true);
        bar!.click();
        expect(table.columnCount).toBe(4);
        expect(table.getState().children[0].children.map(c => c.text)).toEqual(['', 'a1', 'b1', 'c1']);
    });

    it('forwards wheel scroll to the editor scroll container and hides the active table insert bar', () => {
        vi.useFakeTimers();
        const { muya } = bootWithTablePlugins(TABLE_MD);
        const table = firstTable(muya);
        setupTableGeometry(muya, table);

        Object.defineProperty(muya.domNode, 'scrollHeight', { configurable: true, value: 2000 });
        Object.defineProperty(muya.domNode, 'clientHeight', { configurable: true, value: 600 });
        muya.domNode.scrollTop = 100;

        dispatchMove(250, 130);
        vi.advanceTimersByTime(50);
        const bar = document.body.querySelector('.mu-table-insert-bar.active') as HTMLElement | null;
        expect(bar).not.toBeNull();

        // Ctrl+wheel zoom should not hijack zoom or hide the bar
        const zoomEvt = new WheelEvent('wheel', { deltaY: 120, ctrlKey: true, cancelable: true, bubbles: true });
        if (!zoomEvt.ctrlKey)
            Object.defineProperty(zoomEvt, 'ctrlKey', { configurable: true, value: true });
        bar!.dispatchEvent(zoomEvt);
        expect(muya.domNode.scrollTop).toBe(100);
        expect(bar!.classList.contains('active')).toBe(true);

        // Normal wheel scroll forwards delta to editor container and hides the bar
        const wheelEvt = new WheelEvent('wheel', { deltaY: 120, cancelable: true, bubbles: true });
        bar!.dispatchEvent(wheelEvt);
        expect(wheelEvt.defaultPrevented).toBe(true);
        expect(muya.domNode.scrollTop).toBe(220);
        expect(bar!.classList.contains('active')).toBe(false);
    });
});
