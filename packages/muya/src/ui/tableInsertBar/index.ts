import type Table from '../../block/gfm/table';
import type { Muya } from '../../index';
import { BLOCK_DOM_PROPERTY } from '../../config';
import { throttle } from '../../utils';
import { findScrollContainer, forwardWheelToEditorScroll, getBlock, isPointInsideEditorViewport } from '../../utils/dom';
import './index.css';

const ROW_SEAM_TOLERANCE = 5;
const COL_SEAM_TOLERANCE = 5;
const LEADING_EDGE_TOLERANCE = 2;
const OUTER_BADGE_PROTRUSION = 22;
const CORNER_EDGE_BAND = 18;
const OUTER_BOTTOM_ZONE = 8;
const OUTER_TOP_ZONE = 10;

const BLOCKING_FLOAT_SELECTOR = [
    '.mu-table-column-tools-container',
    '.mu-table-row-tools-container',
    '.mu-table-drag-container',
    '.mu-table-delete-button-container',
    '.mu-table-bar-tools',
    '.mu-format-picker',
    '.mu-front-menu',
    '.mu-quick-insert',
].join(', ');

const BAR_THICKNESS = 10;
const BAR_HALF_THICKNESS = BAR_THICKNESS / 2;
const LEADING_BAR_THICKNESS = 5;
const LEADING_BAR_HALF_THICKNESS = 2;

export interface ITableInsertSlot {
    axis: 'row' | 'column';
    table: Table;
    tableElement: HTMLTableElement;
    offset: number;
    tableRect: DOMRect;
    seamPos: number;
    isTrailingEdge: boolean;
}

function isPointerMouseEvent(event: Event): event is MouseEvent {
    return 'clientX' in event && 'clientY' in event;
}

function isSourceOrCodeMode() {
    return document.querySelector(
        '.editor-container.code-file-open, .editor-wrapper.source, .editor-container .source-code',
    ) !== null;
}

function isVisibleElement(el: Element): boolean {
    if (!(el instanceof HTMLElement))
        return false;
    const style = window.getComputedStyle(el);
    if (style.display === 'none' || style.visibility === 'hidden')
        return false;
    if (style.opacity !== '' && Number.parseFloat(style.opacity) <= 0)
        return false;
    const rect = el.getBoundingClientRect();
    return rect.width > 0 && rect.height > 0;
}

function isHoveringBlockingTool(elements: Element[]): boolean {
    for (const el of elements) {
        if (!(el instanceof Element))
            continue;
        const tool = el.closest(BLOCKING_FLOAT_SELECTOR);
        if (tool && isVisibleElement(tool))
            return true;
    }
    return false;
}

function findTableFromElements(elements: Element[], muya: Muya): Table | null {
    for (const el of elements) {
        if (!muya.domNode.contains(el))
            continue;

        const direct = el[BLOCK_DOM_PROPERTY] ?? getBlock(el);
        if (!direct || typeof direct !== 'object')
            continue;

        const table = direct.blockName === 'table'
            ? (direct as Table)
            : (direct.closestBlock?.('table') as Table | null) ?? null;

        if (table && table.scrollPage === muya.editor.scrollPage && table.domNode?.isConnected)
            return table;
    }
    return null;
}

function findNearbyTable(muya: Muya, x: number, y: number, elements: Element[]): Table | null {
    const direct = findTableFromElements(elements, muya);
    if (direct)
        return direct;

    const probes: Array<[number, number]> = [
        [x + 18, y],
        [x - 8, y],
        [x, y + 10],
        [x, y - 8],
    ];
    for (const [px, py] of probes) {
        const hit = findTableFromElements([...document.elementsFromPoint(px, py)], muya);
        if (hit)
            return hit;
    }
    return null;
}

function createPlusSvg(): SVGSVGElement {
    const svgNS = 'http://www.w3.org/2000/svg';
    const svg = document.createElementNS(svgNS, 'svg');
    svg.setAttribute('viewBox', '0 0 16 16');
    svg.setAttribute('fill', 'none');
    svg.setAttribute('aria-hidden', 'true');

    for (const d of ['M8 3.25V12.75', 'M3.25 8H12.75']) {
        const path = document.createElementNS(svgNS, 'path');
        path.setAttribute('d', d);
        path.setAttribute('stroke', 'currentColor');
        path.setAttribute('stroke-width', '1.7');
        path.setAttribute('stroke-linecap', 'round');
        svg.appendChild(path);
    }
    return svg;
}

type SeamCandidate = ITableInsertSlot & { dist: number };

function resolveRowSeam(
    table: Table,
    tableElement: HTMLTableElement,
    rows: HTMLTableRowElement[],
    tableRect: DOMRect,
    x: number,
    y: number,
): SeamCandidate | null {
    if (x < tableRect.left - OUTER_BADGE_PROTRUSION || x > tableRect.right)
        return null;

    let best: SeamCandidate | null = null;
    const consider = (offset: number, seamY: number, isTrailingEdge: boolean) => {
        const dist = Math.abs(y - seamY);
        if (!best || dist < best.dist) {
            best = {
                axis: 'row',
                table,
                tableElement,
                offset,
                tableRect,
                seamPos: seamY,
                isTrailingEdge,
                dist,
            };
        }
    };

    if (Math.abs(y - tableRect.top) <= LEADING_EDGE_TOLERANCE)
        consider(0, tableRect.top, false);

    for (let r = 1; r < rows.length; r++) {
        const prevRect = rows[r - 1].getBoundingClientRect();
        const currRect = rows[r].getBoundingClientRect();
        const seamY = (prevRect.bottom + currRect.top) / 2;
        if (Math.abs(y - seamY) <= ROW_SEAM_TOLERANCE)
            consider(r, seamY, false);
    }

    if (y >= tableRect.bottom - ROW_SEAM_TOLERANCE && y <= tableRect.bottom + OUTER_BOTTOM_ZONE)
        consider(rows.length, tableRect.bottom, true);

    return best;
}

function resolveColumnSeam(
    table: Table,
    tableElement: HTMLTableElement,
    firstRowCells: HTMLTableCellElement[],
    _firstRowRect: DOMRect,
    tableRect: DOMRect,
    x: number,
    y: number,
): SeamCandidate | null {
    if (y < tableRect.top - OUTER_TOP_ZONE || y > tableRect.bottom)
        return null;

    let best: SeamCandidate | null = null;
    const consider = (offset: number, seamX: number, isTrailingEdge: boolean) => {
        const dist = Math.abs(x - seamX);
        if (!best || dist < best.dist) {
            best = {
                axis: 'column',
                table,
                tableElement,
                offset,
                tableRect,
                seamPos: seamX,
                isTrailingEdge,
                dist,
            };
        }
    };

    if (Math.abs(x - tableRect.left) <= LEADING_EDGE_TOLERANCE)
        consider(0, tableRect.left, false);

    for (let c = 1; c < firstRowCells.length; c++) {
        const prevRect = firstRowCells[c - 1].getBoundingClientRect();
        const currRect = firstRowCells[c].getBoundingClientRect();
        const seamX = (prevRect.right + currRect.left) / 2;
        if (Math.abs(x - seamX) <= COL_SEAM_TOLERANCE)
            consider(c, seamX, false);
    }

    const topZoneBottom = Math.max(_firstRowRect.bottom, tableRect.top + CORNER_EDGE_BAND);
    if (y <= topZoneBottom && x >= tableRect.right - COL_SEAM_TOLERANCE && x <= tableRect.right + COL_SEAM_TOLERANCE + 2)
        consider(firstRowCells.length, tableRect.right, true);

    return best;
}

/**
 * Resolve whether `(x, y)` lies on a row or column insertion seam of a Muya
 * table inside `muya.editor.scrollPage`. Shared with `TableRowToolbar` and
 * `TableColumnToolbar` so seam insert guides and outer edge toolbars yield
 * cleanly to one another without fighting over borders.
 */
export function resolveTableSeamAtPoint(
    muya: Muya,
    x: number,
    y: number,
    elements: Element[],
): ITableInsertSlot | null {
    if (isHoveringBlockingTool(elements))
        return null;

    const table = findNearbyTable(muya, x, y, elements);
    const tableElement = table?.firstChild?.domNode;
    if (!table || !(tableElement instanceof HTMLTableElement) || !tableElement.isConnected)
        return null;

    const rows = Array.from(tableElement.querySelectorAll('tr'));
    if (rows.length === 0)
        return null;

    const firstRowCells = Array.from(rows[0].children).filter(
        (el): el is HTMLTableCellElement => el instanceof HTMLTableCellElement,
    );
    if (firstRowCells.length === 0)
        return null;

    const tableRect = tableElement.getBoundingClientRect();
    if (tableRect.width <= 0 || tableRect.height <= 0)
        return null;

    const firstRowRect = rows[0].getBoundingClientRect();
    const bestRow = resolveRowSeam(table, tableElement, rows, tableRect, x, y);
    const bestCol = resolveColumnSeam(table, tableElement, firstRowCells, firstRowRect, tableRect, x, y);

    if (bestRow && bestCol)
        return bestRow.dist <= bestCol.dist ? bestRow : bestCol;

    return bestRow ?? bestCol;
}

export class TableInsertBar {
    static pluginName = 'tableInsertBar';

    private readonly _wrapper: HTMLDivElement;
    private readonly _badge: HTMLButtonElement;
    private _activeSlot: ITableInsertSlot | null = null;
    private _isDestroyed = false;
    private _lastPointer: { x: number; y: number } | null = null;
    private _windowHideHandler: () => void;

    constructor(public muya: Muya) {
        const wrapper = document.createElement('div');
        wrapper.className = 'mu-table-insert-bar';

        const guide = document.createElement('div');
        guide.className = 'mu-table-insert-guide';

        const badge = document.createElement('button');
        badge.type = 'button';
        badge.className = 'mu-table-insert-badge';
        badge.appendChild(createPlusSvg());

        wrapper.appendChild(guide);
        wrapper.appendChild(badge);
        document.body.appendChild(wrapper);

        this._wrapper = wrapper;
        this._badge = badge;
        this._windowHideHandler = () => {
            this._hide();
        };

        this._listen();
    }

    private _listen() {
        const { eventCenter } = this.muya;

        const onMouseMove = throttle((event: Event) => {
            if (!isPointerMouseEvent(event))
                return;

            this._lastPointer = { x: event.clientX, y: event.clientY };
            this._updateFromPoint(event.clientX, event.clientY, event.buttons);
        }, 40);

        const onBarMouseDown = (event: Event) => {
            event.preventDefault();
            event.stopPropagation();
        };

        const onBarClick = (event: Event) => {
            event.preventDefault();
            event.stopPropagation();
            this._insertAtActiveSlot();
        };

        const onBarWheel = (event: Event) => {
            forwardWheelToEditorScroll(this.muya.domNode, event, () => this._hide());
        };

        eventCenter.attachDOMEvent(document.body, 'mousemove', onMouseMove);
        eventCenter.attachDOMEvent(this._wrapper, 'mousedown', onBarMouseDown);
        eventCenter.attachDOMEvent(this._wrapper, 'click', onBarClick);
        eventCenter.attachDOMEvent(this._wrapper, 'wheel', onBarWheel, { passive: false });
        window.addEventListener('blur', this._windowHideHandler);
        window.addEventListener('resize', this._windowHideHandler);

        const scrollContainer = findScrollContainer(this.muya.domNode);
        if (scrollContainer) {
            eventCenter.attachDOMEvent(scrollContainer, 'scroll', this._windowHideHandler);
        }
        else {
            window.addEventListener('scroll', this._windowHideHandler);
        }

        eventCenter.subscribe('muya-float', (tool: { container?: HTMLElement }, status: boolean) => {
            if (status && tool?.container?.closest('.mu-format-picker, .mu-front-menu, .mu-quick-insert'))
                this._hide();
        });
    }

    private _updateFromPoint(x: number, y: number, buttons = 0) {
        if (this._isDestroyed)
            return;
        if (isSourceOrCodeMode() || buttons !== 0) {
            this._hide();
            return;
        }

        const eles = [...document.elementsFromPoint(x, y)];
        if (this._activeSlot && this._badge.contains(eles[0] ?? null)) {
            return;
        }
        if (this._activeSlot && eles.some(el => this._badge.contains(el))) {
            return;
        }

        if (!isPointInsideEditorViewport(this.muya.domNode, x, y, eles)) {
            this._hide();
            return;
        }

        const slot = resolveTableSeamAtPoint(this.muya, x, y, eles);
        if (!slot) {
            this._hide();
            return;
        }

        this._showSlot(slot);
    }

    private _showSlot(slot: ITableInsertSlot) {
        const prev = this._activeSlot;
        this._activeSlot = slot;
        if (
            prev
            && prev.axis === slot.axis
            && prev.offset === slot.offset
            && prev.table === slot.table
            && Math.abs(prev.seamPos - slot.seamPos) < 0.5
            && this._wrapper.classList.contains('active')
        ) {
            return;
        }

        const { wrapper, badge } = { wrapper: this._wrapper, badge: this._badge };
        const { axis, offset, tableRect, seamPos, isTrailingEdge } = slot;
        const thickness = offset === 0 ? LEADING_BAR_THICKNESS : BAR_THICKNESS;
        const halfThickness = offset === 0 ? LEADING_BAR_HALF_THICKNESS : BAR_HALF_THICKNESS;

        wrapper.dataset.axis = axis;
        wrapper.classList.toggle('is-trailing', isTrailingEdge);
        badge.setAttribute(
            'aria-label',
            this.muya.i18n.t(axis === 'row' ? 'Insert Row Here' : 'Insert Column Here'),
        );
        badge.title = this.muya.i18n.t(axis === 'row' ? 'Insert Row Here' : 'Insert Column Here');

        if (axis === 'row') {
            wrapper.style.left = `${Math.round(tableRect.left)}px`;
            wrapper.style.top = `${Math.round(seamPos - halfThickness)}px`;
            wrapper.style.width = `${Math.max(24, Math.round(tableRect.width))}px`;
            wrapper.style.height = `${thickness}px`;
        }
        else {
            wrapper.style.left = `${Math.round(seamPos - halfThickness)}px`;
            wrapper.style.top = `${Math.round(tableRect.top)}px`;
            wrapper.style.width = `${thickness}px`;
            wrapper.style.height = `${Math.max(24, Math.round(tableRect.height))}px`;
        }

        wrapper.classList.add('active');
    }

    private _hide() {
        this._activeSlot = null;
        this._wrapper.classList.remove('active', 'is-trailing');
        delete this._wrapper.dataset.axis;
        this._wrapper.style.left = '-9999px';
        this._wrapper.style.top = '-9999px';
    }

    private _insertAtActiveSlot() {
        const slot = this._activeSlot;
        if (!slot || !slot.table.domNode?.isConnected) {
            this._hide();
            return;
        }

        const { axis, table, offset } = slot;
        const cursorBlock = axis === 'row'
            ? table.insertRow(offset)
            : table.insertColumn(offset);

        this._hide();
        if (cursorBlock)
            cursorBlock.setCursor(0, 0, true);
    }

    refresh() {
        if (this._lastPointer)
            this._updateFromPoint(this._lastPointer.x, this._lastPointer.y, 0);
    }

    destroy() {
        this._isDestroyed = true;
        window.removeEventListener('blur', this._windowHideHandler);
        window.removeEventListener('resize', this._windowHideHandler);
        window.removeEventListener('scroll', this._windowHideHandler);
        this._wrapper.remove();
    }
}

export default TableInsertBar;
