import type { Muya } from '../../../index';
import type { CodeEmojiMathToken, HTMLTagToken, ImageToken, LinkToken, ReferenceLinkToken, Token } from '../../../inlineRenderer/types';
import type { IRenderCursor } from '../../../selection/types';
import type {
    IBlockQuoteState,
    IBulletListState,
    IDiagramMeta,
    IListItemState,
    IOrderListState,
    IParagraphState,
    ITaskListItemState,
    ITaskListState,
} from '../../../state/types';
import type { Nullable } from '../../../types';
import type Content from '../../base/content';
import type Parent from '../../base/parent';
import type BulletList from '../../commonMark/bulletList';
import type Paragraph from '../../commonMark/paragraph';
import { EVENT_KEYS, HTML_TAGS, VOID_HTML_TAGS } from '../../../config';
import { tokenizer } from '../../../inlineRenderer/lexer';
import { isListItemState, isTaskListItemState } from '../../../state/types';
import { isKeyboardEvent, isLengthEven } from '../../../utils';
import logger from '../../../utils/logger';
import Format from '../../base/format';
import OrderList from '../../commonMark/orderList';
import TaskList from '../../gfm/taskList';
import { ScrollPage } from '../../scrollPage';

// `_unindentListItem` / `_indentListItem` walk parents typed as the loose
// `Parent` super-class; at runtime the relevant nodes are always one of
// these three list kinds, which carry a `meta` field with the bullet/order
// shape. Narrow once instead of casting per access.
type TListBlock = BulletList | OrderList | TaskList;
type TFootnoteBlock = Parent & { focusIdentifierAtEnd?: () => void };

enum UnindentType {
    INDENT,
    REPLACEMENT,
}

const debug = logger('paragraph:content');

const HTML_BLOCK_REG = /^<([a-z\d-]+)(?=\s|>)[^<>]*>$/i;
const CODE_BLOCK_REG = /(^ {0,3}`{3,})([^` ]*)/;
const MATH_BLOCK_REG = /^\$\$[ \t]*$/;
// eslint-disable-next-line regexp/no-super-linear-backtracking
const TABLE_BLOCK_REG = /^\|.*?(\\*)\|.*?(\\*)\|/;
const FOOTNOTE_DEFINITION_REG = /^\[\^[^^[\]\s]*\]:/;
const FOOTNOTE_DEFINITION_START_REG = /^\[\^/;

interface IDefinitionMarkerBoundary {
    markerStart: number;
    labelStart: number;
    labelEnd: number;
    rightMarkerEnd: number;
    contentStart: number;
}

type BlockConversion
    = | { kind: 'math' }
        | { kind: 'code'; lang: string }
        | { kind: 'table' }
        | { kind: 'html'; tagName: string };

// Single source of truth for "what block, if any, does this paragraph text
// convert into on Enter". Shared by the enterHandler guard (to decide whether
// to convert in place) and `_enterConvert` (to perform it), so the match rules
// can never drift between the two.
function matchBlockConversion(text: string): BlockConversion | null {
    if (MATH_BLOCK_REG.test(text))
        return { kind: 'math' };

    const codeBlockToken = text.match(CODE_BLOCK_REG);
    if (codeBlockToken)
        return { kind: 'code', lang: codeBlockToken[2] };

    const tableMatch = TABLE_BLOCK_REG.exec(text);
    if (tableMatch && isLengthEven(tableMatch[1]) && isLengthEven(tableMatch[2]))
        return { kind: 'table' };

    const htmlMatch = HTML_BLOCK_REG.exec(text);
    const tagName = htmlMatch && htmlMatch[1] && HTML_TAGS.find(t => t === htmlMatch[1]);
    if (tagName && VOID_HTML_TAGS.every(tag => tag !== tagName))
        return { kind: 'html', tagName };

    return null;
}

const BOTH_SIDES_FORMATS = [
    'strong',
    'em',
    'inline_code',
    'image',
    'link',
    'reference_image',
    'reference_link',
    'emoji',
    'del',
    'html_tag',
    'inline_math',
];

interface IEndFormatHit {
    offset: number;
}

type TEndFormatHandler = (token: Token, offset: number) => Nullable<IEndFormatHit>;

function endHitStrongLike(token: Token, offset: number): Nullable<IEndFormatHit> {
    const { end } = token.range;
    const { marker } = token as CodeEmojiMathToken;
    if (marker && offset === end - marker.length)
        return { offset: marker.length };

    return null;
}

function endHitImageLink(token: Token, offset: number): Nullable<IEndFormatHit> {
    const { end } = token.range;
    const { backlash } = token as ImageToken;
    const srcAndTitle = (token as ImageToken).srcAndTitle;
    const hrefAndTitle = (token as LinkToken).hrefAndTitle;
    const linkTitleLen = (srcAndTitle || hrefAndTitle).length;
    const secondLashLen
        = backlash && backlash.second ? backlash.second.length : 0;
    if (offset === end - 3 - (linkTitleLen + secondLashLen))
        return { offset: 2 };
    if (offset === end - 1)
        return { offset: 1 };

    return null;
}

function endHitReference(token: Token, offset: number): Nullable<IEndFormatHit> {
    const { end } = token.range;
    const { backlash, isFullLink, label } = token as ReferenceLinkToken;
    const labelLen = label ? label.length : 0;
    const secondLashLen
        = backlash && backlash.second ? backlash.second.length : 0;
    if (isFullLink) {
        if (offset === end - 3 - labelLen - secondLashLen)
            return { offset: 2 };
        if (offset === end - 1)
            return { offset: 1 };
        return null;
    }
    if (offset === end - 1)
        return { offset: 1 };

    return null;
}

function endHitHtmlTag(token: Token, offset: number): Nullable<IEndFormatHit> {
    const { end } = token.range;
    const { closeTag } = token as HTMLTagToken;
    if (closeTag && offset === end - closeTag.length)
        return { offset: closeTag.length };

    return null;
}

const END_FORMAT_HANDLERS: Record<string, TEndFormatHandler> = {
    strong: endHitStrongLike,
    em: endHitStrongLike,
    inline_code: endHitStrongLike,
    emoji: endHitStrongLike,
    del: endHitStrongLike,
    inline_math: endHitStrongLike,
    image: endHitImageLink,
    link: endHitImageLink,
    reference_image: endHitReference,
    reference_link: endHitReference,
    html_tag: endHitHtmlTag,
};

function parseTableHeader(text: string) {
    const rowHeader = [];
    const len = text.length;
    let i;

    for (i = 0; i < len; i++) {
        const char = text[i];
        if (/^[^|]$/.test(char))
            rowHeader[rowHeader.length - 1] += char;

        if (/\\/.test(char))
            rowHeader[rowHeader.length - 1] += text[++i];

        if (/\|/.test(char) && i !== len - 1)
            rowHeader.push('');
    }

    return rowHeader;
}

/**
 * ParagraphContent
 */
class ParagraphContent extends Format {
    public override parent: Nullable<Paragraph> = null;

    static override blockName = 'paragraph.content';

    static create(muya: Muya, text: string) {
        const content = new ParagraphContent(muya, text);

        return content;
    }

    private _lastRefLabel: string | null = null;

    constructor(muya: Muya, text: string) {
        super(muya, text);

        this.classList = [...this.classList, 'mu-paragraph-content'];
        this.attributes['empty-hint'] = muya.i18n.t('Type / to insert...');
        this.createDomNode();
    }

    override getAnchor() {
        return this.parent;
    }

    override update(cursor?: IRenderCursor, highlights = []) {
        const { label, info } = this.inlineRenderer.getLabelInfo(this);
        if (label !== null || this._lastRefLabel !== null) {
            this.inlineRenderer.updateLiveLabel(this._lastRefLabel, label, info);
        }
        this.inlineRenderer.patch(this, cursor, highlights);
        const previousLabel = this._lastRefLabel;
        this._lastRefLabel = label;

        if (this.scrollPage) {
            if (label)
                this.scrollPage.updateRefLinkAndImage(label);
            if (previousLabel && previousLabel !== label)
                this.scrollPage.updateRefLinkAndImage(previousLabel);
        }
    }

    override backspaceHandler(event: Event) {
        const { start, end } = this.getCursor()!;
        const { eventCenter } = this.muya;

        if (this._handleDefinitionBoundaryBackspace(event, start.offset, end.offset)) {
            eventCenter.emit('content-change', { block: this });
            return;
        }

        if (start.offset !== 0 || end.offset !== 0) {
            super.backspaceHandler(event);
            eventCenter.emit('content-change', { block: this });
            return;
        }

        event.preventDefault();
        const type = this._paragraphParentType();

        switch (type) {
            case 'paragraph':
                return this._handleBackspaceInParagraph();

            case 'block-quote':
                return this._handleBackspaceInBlockQuote();

            case 'footnote':
                return this._handleBackspaceInFootnote();

            case 'list-item': // fall through
            case 'task-list-item':
                return this._handleBackspaceInList();

            default:
                debug.error('Unknown backspace type');
                break;
        }
    }

    override inputHandler(event: Event) {
        const isFootnote = this._paragraphParentType() === 'footnote'
            || this._looksLikeFootnoteDefinition();
        super.inputHandler(event);
        if (isFootnote)
            this._normalizeFootnoteLineBreaks();

        const { eventCenter } = this.muya;

        eventCenter.emit('content-change', { block: this });
    }

    override clickHandler(event: Event): void {
        super.clickHandler(event);
        requestAnimationFrame(() => this._normalizeDefinitionMarkerCursor());
    }

    override arrowHandler(event: Event) {
        if (this._handleDefinitionBoundaryArrow(event))
            return;

        if (
            isKeyboardEvent(event)
            && event.key === EVENT_KEYS.ArrowLeft
            && this._paragraphParentType() === 'footnote'
        ) {
            const cursor = this.getCursor();
            const footnote = this.parent?.parent as TFootnoteBlock | undefined;
            if (
                cursor
                && cursor.start.offset === 0
                && cursor.end.offset === 0
                && !event.shiftKey
                && footnote?.blockName === 'footnote'
                && typeof footnote.focusIdentifierAtEnd === 'function'
            ) {
                event.preventDefault();
                event.stopPropagation();
                footnote.focusIdentifierAtEnd();
                return;
            }
        }

        super.arrowHandler(event);
    }

    private _enterConvert(event: KeyboardEvent) {
        event.preventDefault();
        event.stopPropagation();

        const match = matchBlockConversion(this.text);
        if (!match)
            return super.enterHandler(event);

        switch (match.kind) {
            case 'math': {
                const state = {
                    name: 'math-block',
                    text: '',
                    meta: {
                        mathStyle: '',
                    },
                };
                const mathBlock = ScrollPage.loadBlock('math-block').create(
                    this.muya,
                    state,
                );
                this.parent!.replaceWith(mathBlock);
                mathBlock.firstContentInDescendant().setCursor(0, 0);
                break;
            }

            case 'code': {
                const { lang } = match;
                // Diagram fences (```mermaid etc.) become diagram blocks,
                // mirroring the file-load path in markdownToState; everything
                // else is a fenced code block.
                const diagramMatch = /^(?:mermaid|vega-lite|plantuml|flowchart|sequence)$/.exec(lang);
                if (diagramMatch) {
                    const type = lang as IDiagramMeta['type'];
                    const state = {
                        name: 'diagram',
                        text: '',
                        meta: {
                            type,
                            lang: type === 'vega-lite' ? 'json' : 'yaml',
                        },
                    };
                    const diagramBlock = ScrollPage.loadBlock(state.name).create(
                        this.muya,
                        state,
                    );

                    this.parent!.replaceWith(diagramBlock);

                    diagramBlock.firstContentInDescendant().setCursor(0, 0, true);
                }
                else {
                    const state = {
                        name: 'code-block',
                        meta: {
                            lang,
                            type: 'fenced',
                        },
                        text: '',
                    };
                    const codeBlock = ScrollPage.loadBlock(state.name).create(
                        this.muya,
                        state,
                    );

                    this.parent!.replaceWith(codeBlock);

                    codeBlock.lastContentInDescendant().setCursor(0, 0);
                }
                break;
            }

            case 'table': {
                const tableHeader = parseTableHeader(this.text);
                // Table extends the base `create` shape with a static
                // `createWithHeader(muya, header)` factory; the registry-level
                // IConstructor doesn't surface it. Cast to a structural view
                // that names only the static slot we read.
                const tableCtor = ScrollPage.loadBlock('table') as {
                    createWithHeader?: (muya: Muya, header: string[]) => Parent;
                };
                const tableBlock = tableCtor.createWithHeader!(this.muya, tableHeader);

                this.parent!.replaceWith(tableBlock);

                // Set cursor at the first cell of second row. The runtime chain
                // is: table → table-body (Parent.firstChild) → row (find(1)) →
                // first cell content (firstContentInDescendant). Asserted as
                // Parent at each container hop since createWithHeader guarantees
                // a populated structure.
                const tableBody = tableBlock.firstChild as Parent;
                const secondRow = tableBody.find(1) as Parent;
                secondRow.firstContentInDescendant()?.setCursor(0, 0, true);
                break;
            }

            case 'html': {
                const { tagName } = match;
                const state = {
                    name: 'html-block',
                    text: `<${tagName}>\n\n</${tagName}>`,
                };
                const htmlBlock = ScrollPage.loadBlock('html-block').create(
                    this.muya,
                    state,
                );
                this.parent!.replaceWith(htmlBlock);
                const offset = tagName.length + 3;
                htmlBlock.firstContentInDescendant().setCursor(offset, offset);
                break;
            }
        }
    }

    private _enterInBlockQuote(event: KeyboardEvent) {
        const { text, parent } = this;
        if (text.length !== 0)
            return super.enterHandler(event);

        event.preventDefault();
        event.stopPropagation();

        const newNode = parent!.clone() as Paragraph;
        const blockQuote = parent!.parent;

        switch (true) {
            case parent!.isOnlyChild():
                blockQuote!.parent!.insertBefore(newNode, blockQuote);
                blockQuote!.remove();
                break;

            case parent!.isFirstChild():
                blockQuote!.parent!.insertBefore(newNode, blockQuote);
                parent!.remove();
                break;

            case parent!.isLastChild():
                blockQuote!.parent!.insertAfter(newNode, blockQuote);
                parent!.remove();
                break;

            default: {
                const newBlockState: IBlockQuoteState = {
                    name: 'block-quote',
                    children: [],
                };
                const offset = blockQuote!.offset(parent!);
                blockQuote!.forEachAt(offset + 1, undefined, (node) => {
                    // forEachAt's callback gets `TreeNode` but the runtime
                    // children of a blockquote are always Parent-derived
                    // blocks (paragraph, list, …). isParent() narrows so
                    // `getState()` (defined on Parent, not TreeNode) resolves.
                    if (node.isParent())
                        newBlockState.children.push(node.getState());
                    node.remove();
                });
                const newBlockQuote = ScrollPage.loadBlock(newBlockState.name).create(
                    this.muya,
                    newBlockState,
                );
                blockQuote!.parent!.insertAfter(newNode, blockQuote);
                blockQuote!.parent!.insertAfter(newBlockQuote, newNode);
                parent!.remove();
                break;
            }
        }

        (newNode.children.head as ParagraphContent).setCursor(0, 0, true);
    }

    private _enterOutOfFootnote(event: KeyboardEvent) {
        event.preventDefault();
        event.stopPropagation();

        const footnote = this.parent?.parent;
        if (!footnote?.parent)
            return;

        const paragraphState: IParagraphState = {
            name: 'paragraph',
            text: '',
        };
        const paragraphBlock = ScrollPage.loadBlock('paragraph').create(
            this.muya,
            paragraphState,
        );

        footnote.parent.insertAfter(paragraphBlock, footnote);
        paragraphBlock.firstContentInDescendant()?.setCursor(0, 0, true);
    }

    private _enterInListItem(event: KeyboardEvent) {
        event.preventDefault();
        event.stopPropagation();

        const { text, parent, muya } = this;
        const { start, end } = this.getCursor()!;
        const listItem = parent!.parent!;
        const list = listItem!.parent! as BulletList | OrderList | TaskList;

        if (text.length === 0) {
            if (parent!.isOnlyChild()) {
                switch (true) {
                    case listItem.isOnlyChild(): {
                        const newParagraph = parent!.clone() as Paragraph;
                        list.replaceWith(newParagraph);
                        newParagraph?.firstContentInDescendant()?.setCursor(0, 0);
                        break;
                    }

                    case listItem.isFirstChild(): {
                        const newParagraph = parent!.clone() as Paragraph;
                        listItem.remove();
                        list.parent!.insertBefore(newParagraph, list);
                        newParagraph?.firstContentInDescendant()?.setCursor(0, 0);
                        break;
                    }

                    case listItem.isLastChild(): {
                        const newParagraph = parent!.clone() as Paragraph;
                        listItem.remove();
                        list.parent!.insertAfter(newParagraph, list);
                        newParagraph?.firstContentInDescendant()?.setCursor(0, 0);
                        break;
                    }

                    default: {
                        const newParagraph = parent!.clone() as Paragraph;
                        const offset = list.offset(listItem);
                        const nextStart = list instanceof OrderList
                            ? (list.meta.start || 1) + offset
                            : 1;
                        const newListState: IBulletListState | IOrderListState | ITaskListState
                            = list instanceof TaskList
                                ? { name: 'task-list', meta: { ...list.meta }, children: [] }
                                : list instanceof OrderList
                                    ? { name: 'order-list', meta: { ...list.meta, start: nextStart }, children: [] }
                                    : { name: 'bullet-list', meta: { ...list.meta }, children: [] };
                        list.forEachAt(offset + 1, undefined, (node) => {
                            if (node.isParent()) {
                                const childState = node.getState();
                                if (newListState.name === 'task-list') {
                                    if (isTaskListItemState(childState))
                                        newListState.children.push(childState);
                                }
                                else if (isListItemState(childState)) {
                                    newListState.children.push(childState);
                                }
                            }
                            node.remove();
                        });
                        const newList = ScrollPage.loadBlock(newListState.name).create(
                            this.muya,
                            newListState,
                        );
                        list.parent!.insertAfter(newParagraph, list);
                        list.parent!.insertAfter(newList, newParagraph);
                        listItem.remove();
                        newParagraph?.firstContentInDescendant()?.setCursor(0, 0);
                        break;
                    }
                }
            }
            else {
                const newListItemState: IListItemState | ITaskListItemState
                    = listItem.blockName === 'task-list-item'
                        ? { name: 'task-list-item', meta: { checked: false }, children: [] }
                        : { name: 'list-item', children: [] };

                const offset = listItem.offset(parent!);
                // Splitting from index 0 would empty the original list item,
                // leaving a childless list-item that breaks arrow navigation
                // (#4644). Keep the empty first paragraph and split below it.
                const from = offset === 0 ? 1 : offset;
                listItem.forEachAt(from, undefined, (node) => {
                    if (node.isParent())
                        newListItemState.children.push(node.getState());
                    node.remove();
                });

                const newListItem = ScrollPage.loadBlock(newListItemState.name).create(
                    this.muya,
                    newListItemState,
                );
                list.insertAfter(newListItem, listItem);

                newListItem.firstContentInDescendant().setCursor(0, 0);
            }
        }
        else {
            if (parent!.isOnlyChild()) {
                this.text = text.substring(0, start.offset);
                const paragraphChild: IParagraphState = {
                    name: 'paragraph',
                    text: text.substring(end.offset),
                };
                const newNodeState: IListItemState | ITaskListItemState
                    = listItem.blockName === 'task-list-item'
                        ? { name: 'task-list-item', meta: { checked: false }, children: [paragraphChild] }
                        : { name: 'list-item', children: [paragraphChild] };

                const newListItem = ScrollPage.loadBlock(newNodeState.name).create(
                    muya,
                    newNodeState,
                );

                list.insertAfter(newListItem, listItem);

                this.update();
                newListItem.firstContentInDescendant().setCursor(0, 0, true);
            }
            else {
                super.enterHandler(event);
            }
        }
    }

    override enterHandler(event: Event) {
        if (!isKeyboardEvent(event))
            return;

        const type = this._paragraphParentType();

        if (type === 'footnote' || this._isFootnoteDefinition()) {
            if (event.shiftKey) {
                event.preventDefault();
                event.stopPropagation();
                return;
            }

            return type === 'footnote'
                ? this._enterOutOfFootnote(event)
                : this._enterAfterFootnoteDefinition(event);
        }

        if (event.shiftKey)
            return this.shiftEnterHandler(event);

        // Any paragraph that would convert to a block (code fence, math block,
        // table, HTML block) converts in place, even inside a block-quote or
        // list item — the resulting block stays nested in its container
        // (matches muyajs). Otherwise typing the block syntax in a list would
        // split the item and strand an empty list entry (#2276, plus table /
        // HTML block).
        if (matchBlockConversion(this.text))
            return this._enterConvert(event);

        if (type === 'block-quote')
            this._enterInBlockQuote(event);
        else if (type === 'list-item' || type === 'task-list-item')
            this._enterInListItem(event);
        else
            this._enterConvert(event);
    }

    private _paragraphParentType() {
        if (this.blockName !== 'paragraph.content') {
            debug.warn('Only paragraph content can call _paragraphParentType');

            return;
        }

        let parent: Nullable<Parent> = this.parent;
        let type = 'paragraph';

        while (parent && !parent.isScrollPage) {
            if (
                parent.blockName === 'block-quote'
                || parent.blockName === 'footnote'
                || parent.blockName === 'list-item'
                || parent.blockName === 'task-list-item'
            ) {
                type = parent.blockName;
                break;
            }

            parent = parent.parent;
        }

        return type;
    }

    private _isFootnoteDefinition() {
        return FOOTNOTE_DEFINITION_REG.test(this.text);
    }

    private _looksLikeFootnoteDefinition() {
        return this._isFootnoteDefinition() || FOOTNOTE_DEFINITION_START_REG.test(this.text);
    }

    private _definitionMarkerBoundary(): IDefinitionMarkerBoundary | null {
        const footnote = /^(\[\^)([^^[\]\s]*)(\]:[ \t]*)/.exec(this.text);
        if (footnote) {
            const markerStart = 0;
            const labelStart = footnote[1].length;
            const labelEnd = labelStart + footnote[2].length;

            return {
                markerStart,
                labelStart,
                labelEnd,
                rightMarkerEnd: labelEnd + 2,
                contentStart: labelEnd + footnote[3].length,
            };
        }

        const reference = /^( {0,3})(\[)([^\]]*)(\]:[ \t]*)/.exec(this.text);
        if (!reference)
            return null;

        const markerStart = reference[1].length;
        const labelStart = markerStart + reference[2].length;
        const labelEnd = labelStart + reference[3].length;

        return {
            markerStart,
            labelStart,
            labelEnd,
            rightMarkerEnd: labelEnd + 2,
            contentStart: labelEnd + reference[4].length,
        };
    }

    private _normalizeDefinitionMarkerCursor() {
        const cursor = this.getCursor();
        if (!cursor || !cursor.isCollapsed)
            return false;

        const boundary = this._definitionMarkerBoundary();
        if (!boundary)
            return false;

        const { markerStart, labelStart, labelEnd, rightMarkerEnd, contentStart } = boundary;
        const offset = cursor.start.offset;

        if (offset > markerStart && offset < labelStart) {
            this.setCursor(labelStart, labelStart, true);
            return true;
        }

        if (offset > labelEnd && offset <= rightMarkerEnd) {
            this.setCursor(labelEnd, labelEnd, true);
            return true;
        }

        if (offset > rightMarkerEnd && offset < contentStart) {
            this.setCursor(contentStart, contentStart, true);
            return true;
        }

        return false;
    }

    private _handleDefinitionBoundaryArrow(event: Event) {
        if (!isKeyboardEvent(event) || event.shiftKey)
            return false;

        if (event.key !== EVENT_KEYS.ArrowLeft && event.key !== EVENT_KEYS.ArrowRight)
            return false;

        const cursor = this.getCursor();
        if (!cursor || !cursor.isCollapsed)
            return false;

        const boundary = this._definitionMarkerBoundary();
        if (!boundary)
            return false;

        const { markerStart, labelStart, labelEnd, rightMarkerEnd, contentStart } = boundary;
        const offset = cursor.start.offset;

        if (event.key === EVENT_KEYS.ArrowRight && offset >= markerStart && offset < labelStart) {
            event.preventDefault();
            event.stopPropagation();
            this.setCursor(labelStart, labelStart, true);
            return true;
        }

        if (event.key === EVENT_KEYS.ArrowLeft && offset > markerStart && offset <= labelStart) {
            event.preventDefault();
            event.stopPropagation();
            this.setCursor(markerStart, markerStart, true);
            return true;
        }

        if (event.key === EVENT_KEYS.ArrowRight && offset >= labelEnd && offset < contentStart) {
            event.preventDefault();
            event.stopPropagation();
            this.setCursor(contentStart, contentStart, true);
            return true;
        }

        if (event.key === EVENT_KEYS.ArrowLeft && offset > labelEnd && offset <= contentStart) {
            event.preventDefault();
            event.stopPropagation();
            this.setCursor(labelEnd, labelEnd, true);
            return true;
        }

        if (
            (offset > markerStart && offset < labelStart)
            || (offset > labelEnd && offset <= rightMarkerEnd)
        ) {
            return this._normalizeDefinitionMarkerCursor();
        }

        return false;
    }

    private _handleDefinitionBoundaryBackspace(event: Event, startOffset: number, endOffset: number) {
        if (startOffset !== endOffset)
            return false;

        const boundary = this._definitionMarkerBoundary();
        if (!boundary)
            return false;

        const { markerStart, labelStart, labelEnd, contentStart } = boundary;

        if (startOffset > labelEnd && startOffset <= contentStart) {
            event.preventDefault();
            event.stopPropagation();
            this.setCursor(labelEnd, labelEnd, true);
            return true;
        }

        if (startOffset === labelStart) {
            event.preventDefault();
            event.stopPropagation();
            const prefix = this.text.slice(0, markerStart);
            const label = this.text.slice(labelStart, labelEnd);
            const content = this.text.slice(contentStart);
            this.text = `${prefix}${label}${label && content ? ' ' : ''}${content}`;
            this.setCursor(markerStart, markerStart, true);
            return true;
        }

        return false;
    }

    private _normalizeFootnoteLineBreaks() {
        if (!/[\r\n]/.test(this.text))
            return;

        const cursor = this.getCursor();
        const oldText = this.text;
        const normalize = (text: string) => text.replace(/[\r\n]+/g, ' ');
        const normalizedText = normalize(oldText);

        this.text = normalizedText;

        if (!cursor) {
            this.update();
            return;
        }

        const startOffset = normalize(oldText.substring(0, cursor.start.offset)).length;
        const endOffset = normalize(oldText.substring(0, cursor.end.offset)).length;
        this.setCursor(startOffset, endOffset, true);
    }

    private _enterAfterFootnoteDefinition(event: KeyboardEvent) {
        event.preventDefault();
        event.stopPropagation();

        const paragraph = this.parent;
        if (!paragraph?.parent)
            return;

        const paragraphState: IParagraphState = {
            name: 'paragraph',
            text: '',
        };
        const paragraphBlock = ScrollPage.loadBlock('paragraph').create(
            this.muya,
            paragraphState,
        );

        paragraph.parent.insertAfter(paragraphBlock, paragraph);
        paragraphBlock.firstContentInDescendant()?.setCursor(0, 0, true);
    }

    private _handleBackspaceInParagraph(this: ParagraphContent) {
        const previousContentBlock = this.previousContentInContext();
        // Handle no previous content block, the first paragraph in document:
        // when this leading paragraph is empty and followed by another block,
        // pressing Backspace deletes it and moves the caret to the start of the
        // promoted block (code body for code blocks, after `# ` for ATX headings).
        if (!previousContentBlock) {
            const nextBlock = this.parent?.next as Nullable<Parent>;
            if (!nextBlock || /\S/.test(this.text))
                return;

            const cursorBlock = nextBlock.blockName === 'code-block'
                ? nextBlock.lastContentInDescendant()
                : nextBlock.firstContentInDescendant();
            this.parent!.remove();
            if (cursorBlock) {
                const headingPrefix = cursorBlock.parent?.blockName === 'atx-heading'
                    ? /^\s{0,3}#{1,6}(?:\s+|$)/.exec(cursorBlock.text)
                    : null;
                const offset = headingPrefix ? headingPrefix[0].length : 0;
                cursorBlock.setCursor(offset, offset, true);
            }
            return;
        }

        const { text: oldText } = previousContentBlock;
        const offset = oldText.length;
        previousContentBlock.text += this.text;
        this.parent!.remove();
        previousContentBlock.setCursor(offset, offset, true);
    }

    private _handleBackspaceInBlockQuote() {
        const parent = this.parent!;
        const blockQuote = parent!.parent!;
        let cursorBlock: Content | null;

        if (!parent!.isOnlyChild() && !parent!.isFirstChild())
            return this._handleBackspaceInParagraph();

        if (parent.isOnlyChild()) {
            blockQuote.replaceWith(parent);
            cursorBlock = parent.firstContentInDescendant();
        }
        else if (parent.isFirstChild()) {
            const cloneParagraph = parent.clone() as Paragraph;
            blockQuote.parent!.insertBefore(cloneParagraph, blockQuote);
            parent.remove();
            cursorBlock = cloneParagraph.firstContentInDescendant();
        }

        cursorBlock!.setCursor(0, 0, true);
    }

    private _handleBackspaceInFootnote() {
        const parent = this.parent!;
        const footnote = parent.parent!;

        if (!parent.isFirstChild())
            return this._handleBackspaceInParagraph();

        if (parent.isOnlyChild() && !/\S/.test(this.text)) {
            let cursorBlock = footnote.prev?.lastContentInDescendant()
                ?? footnote.next?.firstContentInDescendant()
                ?? null;

            if (!cursorBlock) {
                const paragraphState: IParagraphState = {
                    name: 'paragraph',
                    text: '',
                };
                const paragraphBlock = ScrollPage.loadBlock('paragraph').create(
                    this.muya,
                    paragraphState,
                );

                footnote.parent!.insertAfter(paragraphBlock, footnote);
                cursorBlock = paragraphBlock.firstContentInDescendant();
            }

            footnote.remove();
            cursorBlock?.setCursor(0, 0, true);
            return;
        }

        let cursorBlock: Content | null = null;
        footnote.forEach((node, i: number) => {
            const block = (node as Parent).clone() as Parent;
            footnote.parent!.insertBefore(block, footnote);
            if (i === 0)
                cursorBlock = block.firstContentInDescendant();
        });

        footnote.remove();
        cursorBlock?.setCursor(0, 0, true);
    }

    private _handleBackspaceInList() {
        const parent = this.parent!;
        const listItem = parent.parent!;
        const list = listItem.parent!;

        if (!parent.isFirstChild())
            return this._handleBackspaceInParagraph();

        if (listItem.isOnlyChild()) {
            listItem.forEach((node, i: number) => {
                const paragraph = (node as Parent).clone() as Parent;
                list.parent!.insertBefore(paragraph, list);
                if (i === 0)
                    paragraph?.firstContentInDescendant()?.setCursor(0, 0, true);
            });

            list.remove();
        }
        else if (listItem.isFirstChild()) {
            listItem.forEach((node, i: number) => {
                const paragraph = (node as Parent).clone() as Parent;
                list.parent!.insertBefore(paragraph, list);
                if (i === 0)
                    paragraph?.firstContentInDescendant()?.setCursor(0, 0, true);
            });

            listItem.remove();
        }
        else {
            const previousListItem = listItem.prev;
            listItem.forEach((node, i: number) => {
                const paragraph = (node as Parent).clone() as Parent;
                previousListItem!.append(paragraph, 'user');
                if (i === 0)
                    paragraph?.firstContentInDescendant()?.setCursor(0, 0, true);
            });

            listItem.remove();
        }
    }

    private _getUnindentType(): Nullable<UnindentType> {
        const cursor = this._getSingleLineListSelectionCursor();
        if (!cursor)
            return null;

        const { parent } = this;
        const listItem = parent!.parent;
        const list = listItem?.parent;
        const listParent = list?.parent;

        if (
            listParent
            && (listParent.blockName === 'list-item'
                || listParent.blockName === 'task-list-item')
        ) {
            return list.prev ? UnindentType.INDENT : UnindentType.REPLACEMENT;
        }

        return null;
    }

    private _getSingleLineListSelectionCursor() {
        const cursor = this.getCursor();
        if (!cursor)
            return null;

        if (cursor.isCollapsed)
            return cursor;

        const selectedText = this.text.slice(cursor.start.offset, cursor.end.offset);
        return /[\r\n]/.test(selectedText) ? null : cursor;
    }

    private _canIndentListItem() {
        const { parent } = this;
        if (parent!.blockName !== 'paragraph' || !parent!.parent)
            return false;

        const listItem = parent?.parent;
        // Now we know it's a list item. Check whether we can indent the list item.
        const list = listItem?.parent;

        if (listItem == null || list == null)
            return false;

        if (
            (listItem.blockName !== 'list-item'
                && listItem.blockName !== 'task-list-item')
        ) {
            return false;
        }

        if (!this._getSingleLineListSelectionCursor())
            return false;

        return list && /ol|ul/.test(list.tagName) && listItem.prev;
    }

    private _placeCursorIn(block: Nullable<Parent>, startOffset: number, endOffset: number) {
        block?.firstContentInDescendant()?.setCursor(startOffset, endOffset, true);
    }

    private _unindentListItem(type: UnindentType) {
        const { parent } = this;
        const listItem = parent?.parent;
        const list = listItem?.parent;
        const listParent = list?.parent;
        const cursor = this.getCursor();

        if (
            parent == null
            || listItem == null
            || list == null
            || listParent == null
            || cursor == null
        ) {
            return;
        }

        const { start, end } = cursor;

        const cursorParagraphOffset = listItem.offset(parent);

        if (type === UnindentType.REPLACEMENT) {
            const paragraph = parent.clone() as Paragraph;
            listParent.insertBefore(paragraph, list);

            if (listItem.isOnlyChild())
                list.remove();
            else
                listItem.remove();

            this._placeCursorIn(paragraph, start.offset, end.offset);
        }
        else if (type === UnindentType.INDENT) {
            const newListItem = listItem.clone() as Parent;
            listParent.parent!.insertAfter(newListItem, listParent);

            // At runtime, when unindentListItem runs, the surrounding `list`
            // is always one of the three list block kinds — narrow once
            // so `meta` resolves without `as any`.
            const listAsList = list as TListBlock;

            // The nested child list only exists to carry the SIBLING LIST
            // ITEMS that stay indented below the outdented item.
            if (
                listItem.next
                && newListItem.lastChild!.blockName !== list.blockName
            ) {
                const state = {
                    name: list.blockName,
                    meta: { ...listAsList.meta },
                    children: [],
                };
                const childList = ScrollPage.loadBlock(state.name).create(
                    this.muya,
                    state,
                );
                newListItem.append(childList, 'user');
            }

            if (listItem.next) {
                const offset = list.offset(listItem);

                list.forEachAt(offset + 1, undefined, (node) => {
                    if (node.isParent()) {
                        (newListItem.lastChild as Parent).append(
                            node.clone() as Parent,
                            'user',
                        );
                    }
                    node.remove();
                });
            }

            if (list.next) {
                const offset = listParent.offset(list);
                listParent.forEachAt(offset + 1, undefined, (node) => {
                    if (node.isParent()) {
                        // Blocks that followed the nested list are the list
                        // item's own trailing content (paragraphs etc.), not
                        // list items — putting them inside a list block
                        // corrupts the state and the next composed op crashes
                        // ot-json1 (#4899). Append them to the item itself.
                        newListItem.append(node.clone() as Parent, 'user');
                    }
                    node.remove();
                });
            }

            if (listItem.isOnlyChild())
                list.remove();
            else
                listItem.remove();

            if (newListItem == null) {
                debug.error('newListItem is null');
                return;
            }

            this._placeCursorIn(
                newListItem.find(cursorParagraphOffset) as Parent,
                start.offset,
                end.offset,
            );
        }
    }

    private _indentListItem() {
        const { parent, muya } = this;
        const listItem = parent?.parent;
        const list = listItem?.parent;
        const prevListItem = listItem?.prev;
        const { start, end } = this.getCursor()!;

        if (parent == null || listItem == null || list == null)
            return;

        // Remember the offset of cursor paragraph in listItem
        const offset = listItem.offset(parent);

        // Search for a list in previous block
        let newList = prevListItem?.lastChild;

        if (!newList || !/ol|ul/.test(newList.tagName)) {
            const state = {
                name: list.blockName,
                meta: { ...(list as TListBlock).meta },
                children: [listItem.getState()],
            };
            newList = ScrollPage.loadBlock(state.name).create(muya, state);
            prevListItem!.append(newList as Parent, 'user');
        }
        else {
            (newList as Parent).append(listItem.clone() as Parent, 'user');
        }

        listItem.remove();

        // newList.lastChild is the just-appended list-item (a Parent) at
        // runtime; find/firstContentInDescendant live on Parent. find()
        // returns the matched TreeNode (which is itself a Parent at runtime
        // for nested-list cases).
        const matched = ((newList as Parent).lastChild as Parent).find(offset) as Parent | undefined;
        const cursorBlock = matched?.firstContentInDescendant();
        cursorBlock?.setCursor(start.offset, end.offset, true);
    }

    protected override insertTab() {
        const { muya, text } = this;
        const { tabSize } = muya.options;
        const tabCharacter = String.fromCharCode(32).repeat(tabSize);
        const { start, end } = this.getCursor()!;

        if (this.isCollapsed) {
            this.text
                = text.substring(0, start.offset)
                    + tabCharacter
                    + text.substring(end.offset);
            const offset = start.offset + tabCharacter.length;

            this.setCursor(offset, offset, true);
        }
    }

    private _checkCursorAtEndFormat(): Nullable<{ offset: number }> {
        const { offset } = this.getCursor()!.start;
        // TODO: add labels in tokenizer...
        const { muya, text } = this;
        const tokens = tokenizer(text, {
            hasBeginRules: false,
            options: muya.options,
        });
        let result = null;

        const walkTokens = (ts: Token[]) => {
            for (const token of ts) {
                const { type, range } = token;
                const { start, end } = range;

                if (
                    BOTH_SIDES_FORMATS.includes(type)
                    && offset > start
                    && offset < end
                ) {
                    const handler = END_FORMAT_HANDLERS[type];
                    const hit = handler ? handler(token, offset) : null;
                    if (hit) {
                        result = hit;

                        return;
                    }
                }

                if ('children' in token && Array.isArray(token.children))
                    walkTokens(token.children);
            }
        };

        walkTokens(tokens);

        return result;
    }

    override tabHandler(event: Event) {
    // disable tab focus
        event.preventDefault();

        if (!isKeyboardEvent(event))
            return;

        const { start, end } = this.getCursor()!;
        if (!start || !end)
            return;

        if (event.shiftKey) {
            const unindentType = this._getUnindentType();

            if (unindentType != null)
                this._unindentListItem(unindentType);

            return;
        }

        // Handle `tab` to jump to the end of format when the cursor is at the end of format content.
        if (this.isCollapsed) {
            const atEnd = this._checkCursorAtEndFormat();

            if (atEnd) {
                const offset = start.offset + atEnd.offset;

                this.setCursor(offset, offset, true);
                return;
            }
        }

        if (this._canIndentListItem()) {
            this._indentListItem();
            return;
        }

        this.insertTab();
    }

    canIndentCurrentListItem() {
        return this._canIndentListItem();
    }

    canOutdentCurrentListItem() {
        return this._getUnindentType() != null;
    }

    indentCurrentListItem() {
        if (this._canIndentListItem())
            this._indentListItem();
    }

    outdentCurrentListItem() {
        const unindentType = this._getUnindentType();

        if (unindentType != null)
            this._unindentListItem(unindentType);
    }
}

export default ParagraphContent;
