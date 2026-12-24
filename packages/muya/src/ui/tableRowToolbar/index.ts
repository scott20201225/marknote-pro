import type { VNode } from 'snabbdom';
import type TableBodyCell from '../../block/gfm/table/cell';
import type { Muya } from '../../index';
import type { TableRowToolAction } from './config';
import { BLOCK_DOM_PROPERTY } from '../../config';
import { isMouseEvent, throttle } from '../../utils';
import { isPointInsideEditorViewport } from '../../utils/dom';
import { h, patch } from '../../utils/snabbdom';
import BaseFloat from '../baseFloat';
import { focusTableEditor, keepEditorFocusOnMousedown, resolveTableCellContext } from '../tableContext';
import { clearTableHighlight, getRowHighlightCells, setTableHighlight } from '../tableHighlight';
import { resolveTableSeamAtPoint } from '../tableInsertBar';
import actions from './config';

import './index.css';

const OFFSET = 27;
const SHOW_DELAY = 100;

const defaultOptions = {
    placement: 'left-start' as const,
    offsetOptions: {
        mainAxis: 6,
        crossAxis: 0,
        alignmentAxis: 0,
    },
    showArrow: false,
};

export class TableRowToolbar extends BaseFloat {
    private static readonly HIGHLIGHT_OWNER = 'table-row-toolbar';
    private _oldVNode: VNode | null = null;
    private _block: TableBodyCell | null = null;
    private _showTimer: ReturnType<typeof setTimeout> | null = null;
    private _pendingCell: HTMLElement | null = null;
    private _pendingBlock: TableBodyCell | null = null;
    private _actions: TableRowToolAction[] = [...actions];
    private _toolsContainer: HTMLDivElement = document.createElement('div');

    static pluginName = 'tableRowTools';
    // Hover-driven table chrome must not consume Enter/Shift+Enter while the
    // caret remains inside a table cell.
    public override capturesContentKeydown = false;

    constructor(muya: Muya, options = {}) {
        const name = 'mu-table-row-tools';
        const opts = Object.assign({}, defaultOptions, options);
        super(muya, name, opts);
        this.options = opts;
        this.container!.appendChild(this._toolsContainer);
        this.floatBox!.classList.add('mu-table-row-tools-container');
        keepEditorFocusOnMousedown(this.container);
        this.listen();
    }

    override listen() {
        const { eventCenter } = this.muya;
        super.listen();

        const handler = throttle((event: Event) => {
            if (!isMouseEvent(event))
                return;

            const { x, y } = event;
            const eles = [...document.elementsFromPoint(x, y)];
            if (this._isHoveringSelf(eles))
                return;
            if (event.buttons !== 0) {
                this._clearShowTimer();
                this.hide();
                return;
            }
            if (!isPointInsideEditorViewport(this.muya.domNode, x, y, eles)) {
                this._clearShowTimer();
                this.hide();
                return;
            }
            if (eles.some(el => el instanceof Element && !!el.closest('.mu-table-insert-bar'))) {
                this._clearShowTimer();
                this.hide();
                return;
            }
            if (this._isInsideHoverBridge(x, y))
                return;
            const seamSlot = resolveTableSeamAtPoint(this.muya, x, y, eles);
            if (seamSlot) {
                this._clearShowTimer();
                this.hide();
                return;
            }
            const rightEles = [...document.elementsFromPoint(x + OFFSET, y)];

            const hitCellInEles = eles.find(
                element =>
                    element[BLOCK_DOM_PROPERTY]
                    && element[BLOCK_DOM_PROPERTY].blockName === 'table.cell',
            );
            const hitCellRight = !hitCellInEles
                ? rightEles.find(
                    element =>
                        element[BLOCK_DOM_PROPERTY]
                        && element[BLOCK_DOM_PROPERTY].blockName === 'table.cell',
                )
                : undefined;

            let targetCellEle: Element | undefined;
            if (hitCellInEles) {
                const cellBlock = hitCellInEles[BLOCK_DOM_PROPERTY] as TableBodyCell;
                const context = resolveTableCellContext(cellBlock);
                if (context && context.columnOffset === 0)
                    targetCellEle = hitCellInEles;
            }
            else if (hitCellRight) {
                const cellBlock = hitCellRight[BLOCK_DOM_PROPERTY] as TableBodyCell;
                const context = resolveTableCellContext(cellBlock);
                if (context && context.columnOffset === 0)
                    targetCellEle = hitCellRight;
            }

            if (targetCellEle) {
                const cellBlock = targetCellEle[BLOCK_DOM_PROPERTY] as TableBodyCell;
                this._scheduleShow(targetCellEle as HTMLElement, cellBlock);
            }
            else {
                this._clearShowTimer();
                this.hide();
            }
        });

        eventCenter.attachDOMEvent(document.body, 'mousemove', handler);
        eventCenter.attachDOMEvent(this.container!, 'mouseenter', () => {
            if (this._block)
                this._highlightCurrentRow(this._block);
        });
        eventCenter.attachDOMEvent(this.container!, 'mouseleave', () => {
            clearTableHighlight(TableRowToolbar.HIGHLIGHT_OWNER);
        });
    }

    render() {
        const { _actions: actionList, _oldVNode: oldVNode, _toolsContainer: toolsContainer } = this;
        const { i18n } = this.muya;
        const children = actionList.map((action) => {
            const icon = h(
                'i.icon',
                h(
                    'i.icon-inner',
                    {
                        style: {
                            background: `url(${action.icon}) no-repeat`,
                            'background-size': '100%',
                        },
                    },
                    '',
                ),
            );
            const iconWrapper = h('div.icon-wrapper', icon);

            return h(
                'li.item',
                {
                    class: {
                        delete: action.type === 'remove-row',
                    },
                    dataset: {
                        action: action.type,
                        tooltip: i18n.t(action.tooltip),
                    },
                    attrs: {
                        title: i18n.t(action.tooltip),
                    },
                    on: {
                        click: (event) => {
                            this.selectItem(event, action);
                        },
                    },
                },
                [iconWrapper],
            );
        });

        const vnode = h('ul', children);

        if (oldVNode)
            patch(oldVNode, vnode);
        else
            patch(toolsContainer, vnode);

        this._oldVNode = vnode;
    }

    selectItem(event: Event, action: TableRowToolAction) {
        event.preventDefault();
        event.stopPropagation();

        const context = resolveTableCellContext(this._block);
        if (!context) {
            this.hide();
            return;
        }

        const { table, rowOffset: rowCount, columnOffset: columnCount } = context;
        focusTableEditor(this.muya);
        let cursorBlock = null;

        switch (action.type) {
            case 'move-row-up':
                cursorBlock = table.moveRow(rowCount, 'up', columnCount);
                break;
            case 'move-row-down':
                cursorBlock = table.moveRow(rowCount, 'down', columnCount);
                break;
            case 'move-row-top':
                cursorBlock = table.moveRow(rowCount, 'top', columnCount);
                break;
            case 'move-row-bottom':
                cursorBlock = table.moveRow(rowCount, 'bottom', columnCount);
                break;
            case 'remove-row':
                cursorBlock = table.removeRow(rowCount);
                break;
            default:
                return;
        }

        if (cursorBlock)
            cursorBlock.setCursor(0, 0);

        this.hide();
    }

    override hide() {
        this._clearShowTimer();
        this._block = null;
        clearTableHighlight(TableRowToolbar.HIGHLIGHT_OWNER);
        super.hide();
    }

    private _scheduleShow(cellElement: HTMLElement, block: TableBodyCell) {
        if (this.status && this._block === block)
            return;
        if (this._pendingCell === cellElement && this._pendingBlock === block)
            return;

        this._clearShowTimer();
        if (this.status)
            this.hide();

        this._pendingCell = cellElement;
        this._pendingBlock = block;
        this._showTimer = setTimeout(() => {
            if (this._pendingCell !== cellElement || this._pendingBlock !== block || !cellElement.isConnected)
                return;

            this._showTimer = null;
            this._pendingCell = null;
            this._pendingBlock = null;
            this._block = block;
            this._highlightCurrentRow(block);
            this.show(cellElement);
            this.render();
        }, SHOW_DELAY);
    }

    private _clearShowTimer() {
        if (this._showTimer) {
            clearTimeout(this._showTimer);
            this._showTimer = null;
        }
        this._pendingCell = null;
        this._pendingBlock = null;
    }

    private _highlightCurrentRow(block: TableBodyCell) {
        const context = resolveTableCellContext(block);
        if (!context)
            return;

        setTableHighlight(
            TableRowToolbar.HIGHLIGHT_OWNER,
            getRowHighlightCells(context.tableElement, context.rowOffset),
        );
    }

    private _isHoveringSelf(elements: Element[]) {
        const { floatBox, container } = this;
        if (!floatBox || !container)
            return false;

        return elements.some(element =>
            floatBox.contains(element) || container.contains(element),
        );
    }

    private _isInsideHoverBridge(x: number, y: number) {
        const { _block: block, floatBox } = this;
        if (!this.status || !block || !floatBox)
            return false;
        if (!block.domNode?.isConnected) {
            this._block = null;
            return false;
        }

        const cellRect = block.domNode?.getBoundingClientRect();
        const floatRect = floatBox.getBoundingClientRect();
        if (!cellRect || !floatRect.width || !floatRect.height)
            return false;

        const left = Math.min(cellRect.left, floatRect.left) - 12;
        const right = cellRect.left - 2;
        const top = Math.min(cellRect.top, floatRect.top) - 6;
        const bottom = Math.max(cellRect.bottom, floatRect.bottom) + 6;

        return x >= left && x <= right && y >= top && y <= bottom;
    }
}
