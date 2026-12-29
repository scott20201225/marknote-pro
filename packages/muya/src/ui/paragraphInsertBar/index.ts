import type Parent from '../../block/base/parent';
import type { Muya } from '../../index';
import { BLOCK_DOM_PROPERTY, GRABBING_CURSOR } from '../../config';
import { throttle } from '../../utils';
import { findScrollContainer, forwardWheelToEditorScroll, isPointInsideEditorViewport } from '../../utils/dom';
import './index.css';

const BAR_HEIGHT = 12;
const PROBE_OFFSETS = [8, 16, 26];
const BLOCK_INNER_PADDING = 1;
const TOP_GAP_BAND = 36;
const BOTTOM_GAP_BAND = 16;
const HORIZONTAL_GAP_CLEARANCE = 10;

const BLOCKING_TOOL_SELECTOR = [
    '.mu-front-button-wrapper',
    '.mu-front-menu',
    '.mu-float-wrapper',
    '.mu-transformer',
    '.mu-table-drag-bar',
    '.mu-table-insert-bar',
    '.mu-table-row-tools-container',
    '.mu-table-column-tools-container',
    '.mu-table-delete-button-container',
    '.mu-table-bar-tools',
    '.mu-code-copy',
    '.mu-copy-header-link',
    '.mermaid-popout-btn',
    '.mermaid-viewer-control-panel',
    '.mu-footnote-backlink',
].join(', ');

const TABLE_PERIMETER_FLOAT_NAMES = new Set([
    'mu-table-column-tools',
    'mu-table-drag-bar',
    'mu-table-row-tools',
    'mu-table-delete-button',
]);

export interface IInsertSlot {
    anchorBlock: Parent;
    location: 'before' | 'after';
    barY: number;
    left: number;
    width: number;
}

function isPointerMouseEvent(event: Event): event is MouseEvent {
    return 'clientX' in event && 'clientY' in event;
}

const TABLE_TOP_TOOLBAR_ZONE = 11;
const TABLE_BOTTOM_DRAG_ZONE = 11;

function getTableInnerRect(tableBlock: Parent): DOMRect | null {
    const inner = tableBlock.firstChild?.domNode ?? tableBlock.domNode;
    return inner ? inner.getBoundingClientRect() : null;
}

function isSourceOrCodeMode() {
    return document.querySelector(
        '.editor-container.code-file-open, .editor-wrapper.source, .editor-container .source-code',
    ) !== null;
}

function isVisibleElement(el: Element): el is HTMLElement {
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

function isVisibleLangInput(el: Element): boolean {
    if (!isVisibleElement(el))
        return false;
    const codeBlock = el.closest('.mu-code-block');
    if (codeBlock && !codeBlock.classList.contains('mu-active'))
        return false;
    return true;
}

function createPushApartSvg(): SVGSVGElement {
    const svgNS = 'http://www.w3.org/2000/svg';
    const svg = document.createElementNS(svgNS, 'svg');
    svg.setAttribute('viewBox', '0 0 16 16');
    svg.setAttribute('fill', 'none');
    svg.setAttribute('aria-hidden', 'true');

    const paths = [
        'M5.25 4.25L8 1.75L10.75 4.25',
        'M2.5 8H13.5',
        'M5.25 11.75L8 14.25L10.75 11.75',
    ];
    for (const d of paths) {
        const path = document.createElementNS(svgNS, 'path');
        path.setAttribute('d', d);
        path.setAttribute('stroke', 'currentColor');
        path.setAttribute('stroke-width', '1.5');
        path.setAttribute('stroke-linecap', 'round');
        path.setAttribute('stroke-linejoin', 'round');
        svg.appendChild(path);
    }
    return svg;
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

function findOutMostBlockInElements(
    elements: Element[],
    muya: Muya,
): Parent | null {
    for (const el of elements) {
        if (!muya.domNode.contains(el))
            continue;
        const block = (el as unknown as Record<string, Parent | undefined>)[BLOCK_DOM_PROPERTY];
        if (block && block.isOutMostBlock && block.scrollPage === muya.editor.scrollPage)
            return block;
    }
    return null;
}

export class ParagraphInsertBar {
    static pluginName = 'paragraphInsertBar';
    public name = 'mu-insert-bar';

    private _floatBox: HTMLDivElement = document.createElement('div');
    private _bar: HTMLDivElement = document.createElement('div');
    private _line: HTMLDivElement = document.createElement('div');
    private _leftPlus: HTMLDivElement = document.createElement('div');
    private _badge: HTMLDivElement = document.createElement('div');
    private _slot: IInsertSlot | null = null;
    private _status = false;
    private _isPointerSelecting = false;
    private _isFormatPickerOpen = false;

    constructor(public muya: Muya) {
        this.init();
        this.listen();
    }

    init() {
        const { _floatBox: floatBox, _bar: bar, _line: line, _leftPlus: leftPlus, _badge: badge, muya } = this;
        floatBox.classList.add('mu-insert-bar-wrapper');
        bar.classList.add(this.name);
        bar.setAttribute('role', 'button');
        bar.setAttribute('aria-label', muya.i18n.t('Insert Paragraph Here'));
        bar.setAttribute('title', muya.i18n.t('Insert Paragraph Here'));
        line.classList.add('mu-insert-bar-line');
        leftPlus.classList.add('mu-insert-bar-left-plus');
        leftPlus.appendChild(createPlusSvg());
        badge.classList.add('mu-insert-bar-badge');
        badge.appendChild(createPushApartSvg());

        bar.appendChild(line);
        bar.appendChild(leftPlus);
        bar.appendChild(badge);
        floatBox.appendChild(bar);
        document.body.appendChild(floatBox);
    }

    private _hasBlockingFloatOpen(): boolean {
        for (const floatTool of this.muya.ui.shownFloat) {
            if (floatTool.capturesContentKeydown && floatTool.name !== 'mu-table-delete-button' && floatTool.name !== 'mu-table-column-tools')
                return true;
        }
        return false;
    }

    private _isOverBlockingTrigger(elements: Element[], x: number, y: number): boolean {
        for (const el of elements) {
            if (!(el instanceof HTMLElement))
                continue;

            if (el === this._floatBox || this._floatBox.contains(el))
                continue;

            if (el.closest(BLOCKING_TOOL_SELECTOR))
                return true;

            const langInput = el.closest('.mu-language-input');
            if (langInput && isVisibleLangInput(langInput))
                return true;
        }

        // Also yield when an active language-input's expanded hover box covers (x, y)
        const activeLangInputs = this.muya.domNode.querySelectorAll('.mu-code-block.mu-active > .mu-language-input');
        for (const langEl of activeLangInputs) {
            if (!isVisibleLangInput(langEl))
                continue;
            const rect = langEl.getBoundingClientRect();
            if (
                x >= rect.left - 6
                && x <= rect.right + 8
                && y >= rect.top - 4
                && y <= rect.bottom + 4
            ) {
                return true;
            }
        }

        // Yield when cursor sits on or inside the hover bridge of any visible float toolbar
        // (such as TableColumnToolbar, TableDragBar, TableDeleteButton, PreviewToolBar).
        for (const floatTool of this.muya.ui.shownFloat) {
            if (!floatTool.status || !floatTool.floatBox)
                continue;
            const rect = floatTool.floatBox.getBoundingClientRect();
            if (rect.width <= 0 || rect.height <= 0)
                continue;
            if (
                x >= rect.left - 8
                && x <= rect.right + 8
                && y >= rect.top - 8
                && y <= rect.bottom + 8
            ) {
                return true;
            }
        }

        return false;
    }

    private _getContentHorizontalBounds(viewportRect: DOMRect): { left: number; right: number } | null {
        const scrollPageDom = this.muya.editor.scrollPage?.domNode;
        if (!scrollPageDom)
            return null;

        const containerRect = scrollPageDom.getBoundingClientRect();
        if (containerRect.width <= 0)
            return null;

        const styles = window.getComputedStyle(scrollPageDom);
        const paddingLeft = Number.parseFloat(styles.paddingLeft) || 0;
        const paddingRight = Number.parseFloat(styles.paddingRight) || 0;

        let left = containerRect.left + paddingLeft;
        let right = containerRect.right - paddingRight;
        if (viewportRect.width > 0) {
            left = Math.max(left, viewportRect.left);
            right = Math.min(right, viewportRect.right);
        }

        if (right - left < 40)
            return null;

        return { left, right };
    }

    private _clipHorizontalForGapObstacles(
        left: number,
        right: number,
        barY: number,
        x: number,
        blocks: Array<Parent | null>,
    ): { left: number; width: number } | null {
        let adjustedLeft = left;
        const adjustedRight = right;
        const bandTop = barY - BAR_HEIGHT / 2;
        const bandBottom = barY + BAR_HEIGHT / 2;

        for (const block of blocks) {
            if (!block?.domNode)
                continue;
            const activeLang = block.domNode.querySelector('.mu-language-input');
            if (!activeLang || !isVisibleLangInput(activeLang))
                continue;

            const langRect = activeLang.getBoundingClientRect();
            const verticallyOverlaps = langRect.bottom + 3 >= bandTop && langRect.top - 3 <= bandBottom;
            if (!verticallyOverlaps)
                continue;

            if (x >= langRect.left - 6 && x <= langRect.right + HORIZONTAL_GAP_CLEARANCE)
                return null;

            adjustedLeft = Math.max(adjustedLeft, langRect.right + HORIZONTAL_GAP_CLEARANCE);
        }

        const width = adjustedRight - adjustedLeft;
        if (width < 40)
            return null;

        return { left: adjustedLeft, width };
    }

    private _resolveSlotAtPoint(x: number, y: number, cursorEls: Element[]): IInsertSlot | null {
        const scrollPage = this.muya.editor.scrollPage;
        if (!scrollPage?.domNode)
            return null;

        const scrollContainer = findScrollContainer(this.muya.domNode);
        const viewportRect = scrollContainer.getBoundingClientRect();
        const bounds = this._getContentHorizontalBounds(viewportRect);
        if (!bounds || x < bounds.left || x > bounds.right)
            return null;

        let prevBlock: Parent | null = null;
        let nextBlock: Parent | null = null;

        const hitBlock = findOutMostBlockInElements(cursorEls, this.muya);
        if (hitBlock?.domNode) {
            const rect = hitBlock.domNode.getBoundingClientRect();
            if (y <= rect.top + BLOCK_INNER_PADDING) {
                prevBlock = (hitBlock.prev as Parent | null) ?? null;
                nextBlock = hitBlock;
            }
            else if (y >= rect.bottom - BLOCK_INNER_PADDING) {
                prevBlock = hitBlock;
                nextBlock = (hitBlock.next as Parent | null) ?? null;
            }
            else {
                return null;
            }
        }
        else {
            let foundBelow: Parent | null = null;
            for (const offset of PROBE_OFFSETS) {
                foundBelow = findOutMostBlockInElements(
                    [...document.elementsFromPoint(x, y + offset)],
                    this.muya,
                );
                if (foundBelow)
                    break;
            }

            let foundAbove: Parent | null = null;
            for (const offset of PROBE_OFFSETS) {
                foundAbove = findOutMostBlockInElements(
                    [...document.elementsFromPoint(x, y - offset)],
                    this.muya,
                );
                if (foundAbove)
                    break;
            }

            if (foundAbove) {
                prevBlock = foundAbove;
                nextBlock = (foundAbove.next as Parent | null) ?? null;
            }
            else if (foundBelow) {
                nextBlock = foundBelow;
                prevBlock = (foundBelow.prev as Parent | null) ?? null;
            }
            else {
                const head = scrollPage.children.head as Parent | null;
                const tail = scrollPage.children.tail as Parent | null;
                if (head?.domNode && y < head.domNode.getBoundingClientRect().top) {
                    nextBlock = head;
                }
                else if (tail?.domNode && y > tail.domNode.getBoundingClientRect().bottom) {
                    prevBlock = tail;
                }
                else {
                    return null;
                }
            }
        }

        // Case 1: Above first block.
        // When the first block is a table, reserve the lower 11px hugging the
        // table top border for TableColumnToolbar and trigger insert bar above it.
        if (!prevBlock && nextBlock?.domNode) {
            const nextRect = nextBlock.domNode.getBoundingClientRect();
            const effectiveBottom = nextBlock.blockName === 'table'
                ? (getTableInnerRect(nextBlock)?.top ?? nextRect.top) - TABLE_TOP_TOOLBAR_ZONE
                : nextRect.top;
            const minTop = viewportRect.width > 0
                ? Math.max(viewportRect.top, effectiveBottom - TOP_GAP_BAND)
                : effectiveBottom - TOP_GAP_BAND;
            const maxBottom = effectiveBottom + (nextBlock.blockName === 'table' ? 0 : BLOCK_INNER_PADDING);
            if (y < minTop || y > maxBottom || effectiveBottom - minTop < 4)
                return null;

            const idealBarY = Math.max(minTop + BAR_HEIGHT / 2, effectiveBottom - 7);
            const barY = Math.min(effectiveBottom - (nextBlock.blockName === 'table' ? 4 : 1), idealBarY);
            const clipped = this._clipHorizontalForGapObstacles(
                bounds.left,
                bounds.right,
                barY,
                x,
                [nextBlock],
            );
            if (!clipped || x < clipped.left || x > clipped.left + clipped.width)
                return null;

            return {
                anchorBlock: nextBlock,
                location: 'before',
                barY,
                left: clipped.left,
                width: clipped.width,
            };
        }

        // Case 2: Between two adjacent top-level blocks.
        // Reserve the 8px band hugging top/bottom of any adjacent table for
        // TableColumnToolbar / TableDragBar, using the remaining outer gap for insert bar.
        if (prevBlock?.domNode && nextBlock?.domNode) {
            const prevRect = prevBlock.domNode.getBoundingClientRect();
            const nextRect = nextBlock.domNode.getBoundingClientRect();
            const effectiveTop = prevBlock.blockName === 'table'
                ? (getTableInnerRect(prevBlock)?.bottom ?? prevRect.bottom) + TABLE_BOTTOM_DRAG_ZONE
                : prevRect.bottom;
            const effectiveBottom = nextBlock.blockName === 'table'
                ? (getTableInnerRect(nextBlock)?.top ?? nextRect.top) - TABLE_TOP_TOOLBAR_ZONE
                : nextRect.top;

            if (effectiveBottom <= effectiveTop)
                return null;

            const midY = (effectiveTop + effectiveBottom) / 2;
            const gapSize = effectiveBottom - effectiveTop;
            const padTop = prevBlock.blockName === 'table' ? 0 : 1;
            const padBottom = nextBlock.blockName === 'table' ? 0 : 1;
            const hitMin = gapSize >= 8 ? Math.max(effectiveTop - padTop, midY - 10) : effectiveTop - padTop;
            const hitMax = gapSize >= 8 ? Math.min(effectiveBottom + padBottom, midY + 10) : effectiveBottom + padBottom;
            if (y < hitMin || y > hitMax)
                return null;

            const clipped = this._clipHorizontalForGapObstacles(
                bounds.left,
                bounds.right,
                midY,
                x,
                [prevBlock, nextBlock],
            );
            if (!clipped || x < clipped.left || x > clipped.left + clipped.width)
                return null;

            return {
                anchorBlock: nextBlock,
                location: 'before',
                barY: midY,
                left: clipped.left,
                width: clipped.width,
            };
        }

        // Case 3: Immediately below the last block (yield inner 8px below a trailing table to TableDragBar).
        if (prevBlock?.domNode && !nextBlock) {
            const prevRect = prevBlock.domNode.getBoundingClientRect();
            const effectiveTop = prevBlock.blockName === 'table'
                ? (getTableInnerRect(prevBlock)?.bottom ?? prevRect.bottom) + TABLE_BOTTOM_DRAG_ZONE
                : prevRect.bottom;
            const minY = effectiveTop - (prevBlock.blockName === 'table' ? 0 : 1);
            const maxBottom = viewportRect.height > 0
                ? Math.min(viewportRect.bottom, effectiveTop + BOTTOM_GAP_BAND)
                : effectiveTop + BOTTOM_GAP_BAND;
            if (y < minY || y > maxBottom || maxBottom - effectiveTop < 6)
                return null;

            const barY = Math.min(maxBottom - BAR_HEIGHT / 2, effectiveTop + 7);
            const clipped = this._clipHorizontalForGapObstacles(
                bounds.left,
                bounds.right,
                barY,
                x,
                [prevBlock],
            );
            if (!clipped || x < clipped.left || x > clipped.left + clipped.width)
                return null;

            return {
                anchorBlock: prevBlock,
                location: 'after',
                barY,
                left: clipped.left,
                width: clipped.width,
            };
        }

        return null;
    }

    listen() {
        const { eventCenter } = this.muya;
        const { _bar: bar, _floatBox: floatBox } = this;

        const mousemoveHandler = throttle((event: Event) => {
            if (
                !this.muya.domNode.isConnected
                || this.muya.domNode.style.visibility === 'hidden'
                || isSourceOrCodeMode()
                || this._isPointerSelecting
                || this._isFormatPickerOpen
                || (isPointerMouseEvent(event) && event.buttons !== 0)
                || document.body.style.cursor === GRABBING_CURSOR
                || this._hasBlockingFloatOpen()
            ) {
                this.hide();
                return;
            }
            if (!isPointerMouseEvent(event))
                return;

            const { clientX: x, clientY: y } = event;
            const cursorEls = [...document.elementsFromPoint(x, y)];
            if (this._isOverBlockingTrigger(cursorEls, x, y)) {
                this.hide();
                return;
            }

            if (!isPointInsideEditorViewport(this.muya.domNode, x, y, cursorEls)) {
                this.hide();
                return;
            }

            if (
                this._status
                && this._slot
                && (
                    (event.target instanceof Node && floatBox.contains(event.target))
                    || cursorEls.some(el => el === floatBox || floatBox.contains(el))
                )
            ) {
                const boxRect = floatBox.getBoundingClientRect();
                if (x >= boxRect.left && x <= boxRect.right && y >= boxRect.top && y <= boxRect.bottom)
                    return;
            }

            const slot = this._resolveSlotAtPoint(x, y, cursorEls);
            if (slot)
                this.show(slot);
            else
                this.hide();
        }, 16);

        const mouseDownHandler = (event: Event) => {
            event.preventDefault();
            event.stopPropagation();
        };

        const clickHandler = (event: Event) => {
            event.preventDefault();
            event.stopPropagation();
            const slot = this._slot;
            if (!slot)
                return;

            const { anchorBlock, location } = slot;
            this.hide();
            if (!anchorBlock.parent || anchorBlock.scrollPage !== this.muya.editor.scrollPage)
                return;

            this.muya.domNode.focus({ preventScroll: true });
            this.muya.insertParagraph(location, '', false, anchorBlock);
        };

        const hideOnActivity = () => {
            if (this._status)
                this.hide();
        };

        const wheelHandler = (event: Event) => {
            forwardWheelToEditorScroll(this.muya.domNode, event, () => this.hide());
        };

        const scrollContainer = findScrollContainer(this.muya.domNode);
        eventCenter.attachDOMEvent(bar, 'mousedown', mouseDownHandler);
        eventCenter.attachDOMEvent(bar, 'click', clickHandler);
        eventCenter.attachDOMEvent(floatBox, 'wheel', wheelHandler, { passive: false });
        eventCenter.attachDOMEvent(document, 'mousemove', mousemoveHandler);
        eventCenter.attachDOMEvent(scrollContainer, 'scroll', hideOnActivity);
        eventCenter.attachDOMEvent(this.muya.domNode, 'keydown', hideOnActivity);
        eventCenter.attachDOMEvent(this.muya.domNode, 'mouseleave', (event: Event) => {
            if (isPointerMouseEvent(event) && event.relatedTarget instanceof Node && floatBox.contains(event.relatedTarget))
                return;
            hideOnActivity();
        });
        eventCenter.subscribe('muya-pointer-selecting', (selecting: boolean) => {
            this._isPointerSelecting = selecting;
            if (selecting)
                this.hide();
        });
        eventCenter.subscribe('muya-float', (tool: unknown, status: boolean) => {
            if (!status) {
                if ((tool as { name?: string } | null)?.name === 'mu-format-picker')
                    this._isFormatPickerOpen = false;
                return;
            }
            const floatName = (tool as { name?: string } | null)?.name;
            if (floatName === 'mu-format-picker') {
                this._isFormatPickerOpen = true;
                this.hide();
                return;
            }
            if (this._hasBlockingFloatOpen() || (floatName && TABLE_PERIMETER_FLOAT_NAMES.has(floatName)))
                this.hide();
        });
        eventCenter.subscribe('muya-float-button', (tool: unknown, status: boolean) => {
            if (!status)
                return;
            const buttonName = (tool as { name?: string } | null)?.name;
            if (buttonName && TABLE_PERIMETER_FLOAT_NAMES.has(buttonName))
                this.hide();
        });
    }

    show(slot: IInsertSlot) {
        const { _floatBox: floatBox, _bar: bar, muya } = this;
        const label = muya.i18n.t('Insert Paragraph Here');
        bar.setAttribute('aria-label', label);
        bar.setAttribute('title', label);

        this._slot = slot;
        this._status = true;
        floatBox.classList.add('active');
        Object.assign(floatBox.style, {
            left: `${slot.left}px`,
            top: `${Math.round(slot.barY - BAR_HEIGHT / 2)}px`,
            width: `${slot.width}px`,
        });
    }

    hide() {
        if (!this._status)
            return;

        this._status = false;
        this._slot = null;
        this._floatBox.classList.remove('active');
        Object.assign(this._floatBox.style, {
            left: '-9999px',
            top: '-9999px',
            width: '0px',
        });
    }

    destroy() {
        this.hide();
        this._floatBox.remove();
    }
}
