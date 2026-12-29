import type { VNode } from 'snabbdom';
import type Content from '../../block/base/content';
import type Parent from '../../block/base/parent';
import type AtxHeading from '../../block/commonMark/atxHeading';
import type { Muya } from '../../index';
import type {
    IBulletListState,
    IOrderListState,
    ITaskListState,
    TState,
} from '../../state/types';
import { admonitionColor, admonitionIconNodes } from '../../state/admonition';
import type { IQuickInsertMenuItem } from '../paragraphQuickInsertMenu/config';
import Format from '../../block/base/format';
import OrderList from '../../block/commonMark/orderList';
import { replaceBlockByLabel } from '../../block/blockTransforms';
import { ScrollPage } from '../../block/scrollPage';
import { findEnclosingAdmonition } from '../../block/utils/anchor';
import { resolveAdjacentOrderListStart } from '../../block/utils/orderListNumbering';
import emptyStates from '../../config/emptyStates';

import { isAnyListState, isAtxHeadingState } from '../../state/types';
import { deepClone, isHTMLElement } from '../../utils';
import { h, patch } from '../../utils/snabbdom';
import BaseFloat from '../baseFloat';
import { canTurnIntoMenu, FRONT_MENU } from './config';
import './index.css';

function renderAdmonitionIcon(admonitionType: NonNullable<IQuickInsertMenuItem['children'][number]['admonitionType']>) {
    return h(
        'i.icon.admonition-icon',
        {
            style: {
                color: admonitionColor(admonitionType),
            },
        },
        h(
            'svg',
            {
                attrs: {
                    viewBox: '0 0 24 24',
                    'aria-hidden': 'true',
                    focusable: 'false',
                    fill: 'none',
                    stroke: 'currentColor',
                    'stroke-width': '1.9',
                    'stroke-linecap': 'round',
                    'stroke-linejoin': 'round',
                },
            },
            admonitionIconNodes(admonitionType).map(node => h(node.tag, { attrs: node.attrs })),
        ),
    );
}

function renderContinueIcon() {
    return h(
        'i.icon',
        h(
            'svg',
            {
                attrs: {
                    viewBox: '0 0 24 24',
                    'aria-hidden': 'true',
                    fill: 'none',
                    stroke: 'currentColor',
                    'stroke-width': '2',
                    'stroke-linecap': 'round',
                    'stroke-linejoin': 'round',
                },
                style: {
                    width: '16px',
                    height: '16px',
                },
            },
            [
                h('path', { attrs: { d: 'M9 14l-4-4 4-4' } }),
                h('path', { attrs: { d: 'M5 10h11a4 4 0 1 1 0 8h-1' } }),
            ],
        ),
    );
}

function renderRestartIcon() {
    return h(
        'i.icon',
        h(
            'svg',
            {
                attrs: {
                    viewBox: '0 0 24 24',
                    'aria-hidden': 'true',
                    fill: 'none',
                    stroke: 'currentColor',
                    'stroke-width': '2',
                    'stroke-linecap': 'round',
                    'stroke-linejoin': 'round',
                },
                style: {
                    width: '16px',
                    height: '16px',
                },
            },
            [
                h('line', { attrs: { x1: '10', y1: '6', x2: '21', y2: '6' } }),
                h('line', { attrs: { x1: '10', y1: '12', x2: '21', y2: '12' } }),
                h('line', { attrs: { x1: '10', y1: '18', x2: '21', y2: '18' } }),
                h('path', { attrs: { d: 'M4 6h1v4' } }),
                h('path', { attrs: { d: 'M3 10h3' } }),
            ],
        ),
    );
}

function renderIcon({
    label,
    icon,
    admonitionType,
}: {
    label: string;
    icon?: string;
    admonitionType?: IQuickInsertMenuItem['children'][number]['admonitionType'];
}) {
    if (admonitionType)
        return renderAdmonitionIcon(admonitionType);

    const iconSelector = label === 'diagram sequence'
        ? `i.icon.sequence-badged`
        : 'i.icon';

    return h(
        iconSelector,
        h(
            `i.icon-${label.replace(/\s/g, '-')}`,
            {
                style: {
                    'background': `url(${icon}) no-repeat`,
                    'background-size': '100%',
                },
            },
            '',
        ),
    );
}

function buildTooltip(title: string, shortCut?: string) {
    return shortCut ? `${title}\n${shortCut}` : title;
}

const defaultOptions = {
    placement: 'bottom' as const,
    offsetOptions: {
        mainAxis: 0,
        crossAxis: 0,
        alignmentAxis: 0,
    },
    showArrow: false,
};

const FRONT_MENU_LIST_COMMANDS = Object.freeze({
    'order-list': 'ol-order',
    'bullet-list': 'ul-bullet',
    'task-list': 'ul-task',
} as const);

export class ParagraphFrontMenu extends BaseFloat {
    static pluginName = 'frontMenu';
    public override capturesContentKeydown = true;
    private _oldVNode: VNode | null = null;
    private _block: Parent | null = null;
    private _frontMenuContainer: HTMLDivElement = document.createElement('div');

    constructor(muya: Muya, options = {}) {
        const name = 'mu-front-menu';
        const opts = Object.assign({}, defaultOptions, options);
        super(muya, name, opts);
        const parent = this.container!.parentNode;
        if (isHTMLElement(parent)) {
            Object.assign(parent.style, {
                overflow: 'visible',
            });
        }
        this.container!.appendChild(this._frontMenuContainer);
        this.listen();
    }

    override listen() {
        const { container } = this;
        const { eventCenter } = this.muya;
        super.listen();

        eventCenter.subscribe('muya-front-menu', ({ reference, block }) => {
            const inSourceMode = Boolean(
                this.muya.domNode?.closest('.editor-wrapper')?.classList.contains('source')
                || (typeof document !== 'undefined' && (
                    document.querySelector('.editor-wrapper.source')
                    || document.querySelector('.source-code')
                ))
            );
            if (inSourceMode) {
                this.hide();
                return;
            }
            if (reference) {
                this._block = block;

                setTimeout(() => {
                    this.show(reference);
                    this.render();
                }, 0);
            }
        });

        const enterLeaveHandler = () => {
            this.hide();
            this._block = null;
        };

        eventCenter.attachDOMEvent(container!, 'mouseleave', enterLeaveHandler);
    }

    private _renderSubMenu(subMenu: IQuickInsertMenuItem['children']) {
        const { _block: block } = this;
        const { i18n } = this.muya;
        const children = subMenu.map((menuItem) => {
            const { title, label } = menuItem;
            const tooltip = buildTooltip(i18n.t(title), menuItem.shortCut);
            const iconWrapperSelector = 'div.icon-wrapper';
            const iconWrapper = h(
                iconWrapperSelector,
                renderIcon(menuItem),
            );

            let itemSelector = `div.turn-into-item.${label}`;
            if (block?.blockName === 'atx-heading') {
                if (
                    label.startsWith(block.blockName)
                    && label.endsWith(String((block as AtxHeading).meta.level))
                ) {
                    itemSelector += '.active';
                }
            }
            else if (label === block?.blockName) {
                itemSelector += '.active';
            }

            return h(
                itemSelector,
                {
                    attrs: {
                        'data-tooltip': tooltip,
                    },
                    on: {
                        click: (event) => {
                            this.selectItem(event, { label });
                        },
                    },
                },
                [iconWrapper],
            );
        });
        const subMenuSelector = 'li.turn-into-menu';

        return h(subMenuSelector, children);
    }

    render() {
        const { _oldVNode: oldVNode, _frontMenuContainer: frontMenuContainer, _block: block } = this;
        const { i18n } = this.muya;
        const { blockName } = block!;
        const children = FRONT_MENU.map(({ icon, label, text, shortCut }) => {
            const iconWrapperSelector = 'div.icon-wrapper';
            const iconWrapper = h(iconWrapperSelector, renderIcon({ icon, label }));
            const textWrapper = h('span.text', i18n.t(text));
            const shortCutWrapper = h('div.short-cut', [h('span', shortCut)]);
            const itemSelector = `li.item.${label}`;
            const itemChildren = [iconWrapper, textWrapper, shortCutWrapper];

            return h(
                itemSelector,
                {
                    on: {
                        click: (event) => {
                            this.selectItem(event, { label });
                        },
                    },
                },
                itemChildren,
            );
        });

        // Frontmatter can not be duplicated
        if (blockName === 'frontmatter')
            children.splice(0, 1);

        const subMenu = canTurnIntoMenu(block!);
        if (subMenu.length) {
            const line = h('li.divider');
            children.unshift(line);
            children.unshift(this._renderSubMenu(subMenu));
        }

        let orderList: OrderList | null = null;
        let cur: any = block;
        while (cur) {
            if (cur.blockName === 'order-list') {
                orderList = cur as OrderList;
                break;
            }
            cur = cur.parent;
        }
        if (!orderList) {
            let activeCur: any = this.muya.editor.activeContentBlock;
            while (activeCur) {
                if (activeCur.blockName === 'order-list') {
                    orderList = activeCur as OrderList;
                    break;
                }
                activeCur = activeCur.parent;
            }
        }

        if (orderList) {
            const prevOl = orderList.findPreviousOrderList ? orderList.findPreviousOrderList() : null;
            const expectedContinuedStart = prevOl ? (prevOl.meta.start || 1) + prevOl.children.length : 1;
            const canContinue = !!prevOl && orderList.meta.start !== expectedContinuedStart;
            const canRestart = orderList.meta.start !== 1;

            const continueItem = h(
                `li.item.continueNumbering${canContinue ? '' : '.disabled'}`,
                {
                    on: {
                        click: (event: Event) => {
                            if (canContinue) {
                                this.selectItem(event, { label: 'continueNumbering' });
                            }
                        },
                    },
                },
                [
                    h('div.icon-wrapper', renderContinueIcon()),
                    h('span.text', i18n.t('Continue Previous Numbering')),
                    h('div.short-cut', []),
                ],
            );

            const restartItem = h(
                `li.item.restartNumbering${canRestart ? '' : '.disabled'}`,
                {
                    on: {
                        click: (event: Event) => {
                            if (canRestart) {
                                this.selectItem(event, { label: 'restartNumbering' });
                            }
                        },
                    },
                },
                [
                    h('div.icon-wrapper', renderRestartIcon()),
                    h('span.text', i18n.t('Start New List')),
                    h('div.short-cut', []),
                ],
            );

            children.unshift(h('li.divider'));
            children.unshift(restartItem);
            children.unshift(continueItem);
        }

        const vnode = h('ul', children);

        if (oldVNode)
            patch(oldVNode, vnode);
        else patch(frontMenuContainer, vnode);

        this._oldVNode = vnode;
    }

    selectItem(event: Event, { label }: { label: string }) {
        event.preventDefault();
        event.stopPropagation();

        // A single menu open performs at most one action: consume the target
        // synchronously, then bail unless it is still in the document. This
        // covers both a rapid second click (a real double-click before the
        // deferred hide()) and an external command — e.g. the app menu bar —
        // that unwrapped the block while this menu stayed open. Every action
        // below assumes `block.parent` (#4686).
        const block = this._block;
        this._block = null;
        if (!block?.parent)
            return;

        if (label === 'continueNumbering' || label === 'restartNumbering') {
            let targetOl: OrderList | null = null;
            let cur: any = block;
            while (cur) {
                if (cur.blockName === 'order-list') {
                    targetOl = cur as OrderList;
                    break;
                }
                cur = cur.parent;
            }
            if (!targetOl) {
                let activeCur: any = this.muya.editor.activeContentBlock;
                while (activeCur) {
                    if (activeCur.blockName === 'order-list') {
                        targetOl = activeCur as OrderList;
                        break;
                    }
                    activeCur = activeCur.parent;
                }
            }
            if (targetOl) {
                if (label === 'continueNumbering') {
                    targetOl.continuePreviousNumbering();
                } else {
                    targetOl.restartNewList();
                }
            }
            setTimeout(this.hide.bind(this));
            return;
        }

        const selectionStore = this.muya.editor.selection;
        const selection = selectionStore.getSelection();
        const cachedCrossBlockSelection = !!selectionStore.anchorBlock
            && !!selectionStore.focusBlock
            && selectionStore.anchorBlock !== selectionStore.focusBlock;
        const paragraphCommand = FRONT_MENU_LIST_COMMANDS[
            label as keyof typeof FRONT_MENU_LIST_COMMANDS
        ];

        if (
            paragraphCommand
            && (
                cachedCrossBlockSelection
                || (
                    !!selection
                    && !selection.isCollapsed
                    && !selection.isSelectionInSameBlock
                )
            )
        ) {
            this.muya.updateParagraph(paragraphCommand);
            setTimeout(this.hide.bind(this));
            return;
        }

        const oldState = block.getState();

        const cursorBlock = /duplicate|new|delete/.test(label)
            ? this._applyMetaAction(label, block, oldState)
            : this._turnIntoBlock(label, block, oldState);

        if (cursorBlock) {
            if (document.activeElement !== this.muya.domNode && !this.muya.domNode.contains(document.activeElement))
                this.muya.domNode.focus({ preventScroll: true });
            // mock cursorBlock focus
            cursorBlock.setCursor(0, 0, true);
        }
        // Delay hide to avoid dispatch enter handler
        setTimeout(this.hide.bind(this));
    }

    private _applyMetaAction(label: string, block: Parent, oldState: TState) {
        const { muya } = this;
        switch (label) {
            case 'duplicate': {
                const state = deepClone(oldState);
                const dupBlock = ScrollPage.loadBlock(state.name).create(muya, state);
                block.parent!.insertAfter(dupBlock, block);
                return dupBlock.lastContentInDescendant();
            }

            case 'new': {
                const anchor = findEnclosingAdmonition(block) ?? block;
                const state = deepClone(emptyStates.paragraph);
                const newBlock = ScrollPage.loadBlock('paragraph').create(
                    muya,
                    state,
                );
                anchor.parent!.insertAfter(newBlock, anchor);
                return newBlock.lastContentInDescendant();
            }

            case 'delete': {
                let cursorBlock = null;
                if (block.prev) {
                    cursorBlock = block.prev.lastContentInDescendant();
                }
                else if (block.next) {
                    cursorBlock = block.next.firstContentInDescendant();
                }
                else {
                    const state = deepClone(emptyStates.paragraph);
                    const newBlock = ScrollPage.loadBlock('paragraph').create(
                        muya,
                        state,
                    );
                    block.parent!.insertAfter(newBlock, block);
                    cursorBlock = newBlock.lastContentInDescendant();
                }
                block.remove();

                return cursorBlock;
            }

            default:
                return null;
        }
    }

    private _turnIntoBlock(label: string, block: Parent, oldState: TState) {
        const { muya } = this;
        if (label === 'choose-image' || label === 'choose-link') {
            const cursorBlock = block.firstContentInDescendant();
            if (cursorBlock instanceof Format) {
                cursorBlock.setCursor(0, 0, true);
                cursorBlock.format(label === 'choose-image' ? 'image' : 'link');
            }
            return null;
        }

        if (label === 'reference-definition' || label === 'footnote-definition') {
            const cursorBlock = block.firstContentInDescendant();
            if (cursorBlock instanceof Format) {
                cursorBlock.setCursor(0, 0, true);
                if (label === 'reference-definition')
                    muya.insertReferenceLink(cursorBlock);
                else
                    muya.insertFootnote(cursorBlock);
            }
            return null;
        }

        switch (block.blockName) {
            case 'paragraph':
                // fall through
            case 'atx-heading': {
                if (block.blockName === 'paragraph' && block.blockName === label)
                    return null;

                const headingLevel = isAtxHeadingState(oldState) ? oldState.meta.level : null;
                if (
                    block.blockName === 'atx-heading'
                    && headingLevel !== null
                    && label.split(' ')[1] === String(headingLevel)
                ) {
                    return null;
                }

                const rawText = 'text' in oldState ? oldState.text : '';
                const text
                    = block.blockName === 'paragraph'
                        ? rawText
                        : rawText.replace(/^ {0,3}#{1,6}(?:\s+|$)/, '');
                replaceBlockByLabel({
                    block,
                    label,
                    muya,
                    text,
                });

                return null;
            }

            case 'order-list':
                // fall through
            case 'bullet-list':
                // fall through
            case 'task-list':
                return this._turnIntoList(label, block, oldState);

            default:
                return null;
        }
    }

    private _turnIntoList(label: string, block: Parent, oldState: TState) {
        const { muya } = this;
        const { editor } = muya;
        const { bulletListMarker, orderListDelimiter } = muya.options;

        if (!isAnyListState(oldState))
            return null;

        // Clicking the active list type toggles the list off,
        // unwrapping every item back into plain paragraphs (matches
        // the command-palette/menu `reset-to-paragraph` behaviour).
        if (block.blockName === label) {
            muya.resetToParagraph(block);

            return null;
        }

        // The conversion between order/bullet/task lists re-shapes both
        // the parent `meta` and each item's `meta` (only task-list-items
        // carry meta). Rebuild a fresh state of the target shape rather
        // than mutating the old one in place — the in-place form requires
        // discriminant-changing casts that TS can't track.
        const sourceMeta = oldState.meta;
        const loose = sourceMeta.loose;
        const delimiter = 'delimiter' in sourceMeta
            ? sourceMeta.delimiter
            : orderListDelimiter;
        const marker = 'marker' in sourceMeta
            ? sourceMeta.marker
            : bulletListMarker;

        const childContents: TState[][] = oldState.children.map(
            li => deepClone(li.children),
        );

        let state: ITaskListState | IOrderListState | IBulletListState;
        if (label === 'task-list') {
            state = {
                name: 'task-list',
                meta: { marker: marker ?? bulletListMarker, loose: !!loose },
                children: childContents.map(children => ({
                    name: 'task-list-item',
                    meta: { checked: false },
                    children,
                })),
            };
        }
        else if (label === 'order-list') {
            state = {
                name: 'order-list',
                meta: { delimiter, loose: !!loose, start: resolveAdjacentOrderListStart(block, delimiter) },
                children: childContents.map(children => ({
                    name: 'list-item',
                    children,
                })),
            };
        }
        else {
            state = {
                name: 'bullet-list',
                meta: { marker: marker ?? bulletListMarker, loose: !!loose },
                children: childContents.map(children => ({
                    name: 'list-item',
                    children,
                })),
            };
        }
        // TODO: @JOCS, remove use this.selection directly.
        const { anchorPath, anchor, focus, isSelectionInSameBlock }
            = editor.selection;
        const listBlock = ScrollPage.loadBlock(label).create(muya, state);
        block.replaceWith(listBlock);
        const guessCursorBlock
            = muya.editor.scrollPage?.queryBlock(anchorPath);
        if (guessCursorBlock && isSelectionInSameBlock) {
            const begin = Math.min(anchor!.offset, focus!.offset);
            const end = Math.max(anchor!.offset, focus!.offset);
            // Make guessCursorBlock active. queryBlock returns the
            // closest block at the given path; for an inline path
            // it's a Content leaf (which has setCursor).
            (guessCursorBlock as Content).setCursor(begin, end, true);

            return null;
        }

        return listBlock.firstContentInDescendant();
    }
}
