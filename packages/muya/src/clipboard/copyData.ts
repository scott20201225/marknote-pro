import type Content from '../block/base/content';
import type Parent from '../block/base/parent';
import type TreeNode from '../block/base/treeNode';
import type { Muya } from '../muya';
import type { ISelection } from '../selection/types';
import { SelectionDirection } from '../selection/types';
import type { TState } from '../state/types';
import type { Nullable } from '../types';
import type Clipboard from './index';
import StateToMarkdown from '../state/stateToMarkdown';
import { getClipBoardHtml, getSanitizeClipboardHtml } from '../utils/marked';
import { CopyType } from './types';

export const MAX_CLIPBOARD_COPY_CHARS = 50_000;

export interface IClipboardPayload {
    html: string;
    text: string;
    truncated?: boolean;
}

function estimateStateChars(state: TState | undefined): number {
    if (!state)
        return 0;
    let total = typeof (state as { text?: unknown }).text === 'string'
        ? (state as { text: string }).text.length + 2
        : 2;
    const children = (state as { children?: TState[] }).children;
    if (Array.isArray(children)) {
        for (const child of children) {
            total += estimateStateChars(child);
        }
    }
    return total;
}

export function truncateClipboardText(
    text: string,
    limit: number = MAX_CLIPBOARD_COPY_CHARS,
): { text: string; truncated: boolean } {
    if (text.length <= limit)
        return { text, truncated: false };

    let end = limit;
    // Avoid splitting a UTF-16 surrogate pair.
    const prevCode = text.charCodeAt(end - 1);
    if (prevCode >= 0xD800 && prevCode <= 0xDBFF) {
        end -= 1;
    }

    const slice = text.slice(0, end);
    const minBreak = Math.floor(end * 0.7);
    const lastNewline = slice.lastIndexOf('\n');
    const cleanText = lastNewline > minBreak ? slice.slice(0, lastNewline) : slice;
    return { text: cleanText, truncated: true };
}

// Document-order resolution of a cross-block selection: the start/end outmost
// blocks, the start/end content leaves, and their offsets, ordered so `start`
// precedes `end` in the document regardless of selection direction.
interface ICopyOrder {
    anchorBlock: Content;
    focusBlock: Content;
    anchorOutMostBlock: Parent;
    focusOutMostBlock: Parent;
    startOutBlock: Parent;
    endOutBlock: Parent;
    startBlock: Content;
    endBlock: Content;
    startOffset: number;
    endOffset: number;
}

function buildHtmlOptions(options: Muya['options']) {
    const {
        footnote,
        frontMatter = true,
        math,
        isGitlabCompatibilityEnabled,
        superSubScript,
    } = options;

    return { footnote, frontMatter, math, isGitlabCompatibilityEnabled, superSubScript };
}

function escapeHtml(text: string): string {
    return text
        .replace(/&/g, '&amp;')
        .replace(/</g, '&lt;')
        .replace(/>/g, '&gt;')
        .replace(/"/g, '&quot;')
        .replace(/'/g, '&#39;');
}

function tableCellTextToHtml(text: string): string {
    return escapeHtml(text).replace(/&lt;br\s*\/?&gt;/gi, '<br>');
}

function getTableSelectionExcelClipboardData(
    clipboard: Clipboard,
): Nullable<IClipboardPayload> {
    const state = clipboard.selection.table.getStateForCopy();
    if (state == null)
        return null;

    const rows = state.children.map(row => row.children.map(cell => cell.text ?? ''));
    const text = rows.map(row => row.join('\t')).join('\n');
    const html = [
        '<table>',
        ...rows.map(row => `<tr>${row.map(cell => `<td>${tableCellTextToHtml(cell)}</td>`).join('')}</tr>`),
        '</table>',
    ].join('');

    return { html, text };
}

/**
 * Clipboard payload for a frozen cross-cell table selection, or `null` when
 * none is active. A single selected cell with text yields its plain text and
 * no HTML (so a paste lands as literal text, matching legacy
 * `docCopyHandler`); a larger rectangle serialises to GFM table markdown.
 */
function getTableSelectionClipboardData(
    clipboard: Clipboard,
): Nullable<IClipboardPayload> {
    const state = clipboard.selection.table.getStateForCopy();
    if (state == null)
        return null;

    const isSingleCell
        = state.children.length === 1 && state.children[0].children.length === 1;
    if (isSingleCell) {
        return { html: '', text: state.children[0].children[0].text };
    }

    const text = new StateToMarkdown().generate([state]);
    const html = getClipBoardHtml(text, buildHtmlOptions(clipboard.muya.options));

    return { html, text };
}

// Returns `null` when the outmost-block offsets can't be read (e.g. no scroll page).
function resolveSelectionOrder(
    clipboard: Clipboard,
    selection: ISelection,
): Nullable<ICopyOrder> {
    const { anchor, focus } = selection;
    const anchorBlock = anchor.block;
    const focusBlock = focus.block;
    const anchorOutMostBlock = anchorBlock.outMostBlock!;
    const focusOutMostBlock = focusBlock.outMostBlock!;
    const anchorOutMostBlockOffset = clipboard.scrollPage?.offset(anchorOutMostBlock);
    const focusOutMostBlockOffset = clipboard.scrollPage?.offset(focusOutMostBlock);
    if (anchorOutMostBlockOffset == null || focusOutMostBlockOffset == null)
        return null;

    // Prefer the browser selection direction. In particular, list items share
    // their list as the outmost block, so its offset cannot distinguish a
    // backward selection's endpoints. Falling back to outmost offsets only
    // preserves compatibility for a directionless synthetic selection.
    const anchorFirst = selection.direction === SelectionDirection.BACKWARD
        ? false
        : selection.direction === SelectionDirection.FORWARD
            ? true
            : anchorOutMostBlockOffset < focusOutMostBlockOffset;

    return {
        anchorBlock,
        focusBlock,
        anchorOutMostBlock,
        focusOutMostBlock,
        startOutBlock: anchorFirst ? anchorOutMostBlock : focusOutMostBlock,
        endOutBlock: anchorFirst ? focusOutMostBlock : anchorOutMostBlock,
        startBlock: anchorFirst ? anchorBlock : focusBlock,
        endBlock: anchorFirst ? focusBlock : anchorBlock,
        startOffset: anchorFirst ? anchor.offset : focus.offset,
        endOffset: anchorFirst ? focus.offset : anchor.offset,
    };
}

// Truncate a leaf block's state (paragraph, heading, …) to the selected side
// of `offset`. Keeps the head (`0..offset`) for an end edge, the tail
// (`offset..`) for a start edge.
function truncateLeafState(
    leafState: TState,
    leaf: Content,
    offset: number,
    position: 'start' | 'end',
): TState {
    const text
        = position === 'start'
            ? leaf.text.substring(offset)
            : leaf.text.substring(0, offset);

    return { ...leafState, text } as TState;
}

// Build the partial state of a container (block-quote and any nested
// containers) for whichever edge `position` names: keep the sibling blocks on
// the selected side of the boundary leaf, recurse into the boundary child, and
// truncate the boundary leaf's own text. Mirrors the legacy DOM-selection
// serialization, which carried only the selected portion of a quote.
function buildPartialContainerState(
    container: Parent,
    leaf: Content,
    offset: number,
    position: 'start' | 'end',
): TState {
    const fullState = container.getState() as TState & { children?: TState[] };
    const childStates = fullState.children;
    if (childStates == null)
        return truncateLeafState(fullState, leaf, offset, position);

    const childBlocks = container.children.map(child => child);
    const idx = childBlocks.findIndex(
        child => child === leaf || leaf.isInBlock(child as Parent),
    );
    if (idx < 0)
        return fullState;

    const boundaryChild = childBlocks[idx];
    const boundaryFullState = childStates[idx] as TState & { children?: TState[] };
    const boundaryState
        = boundaryFullState.children != null
            ? buildPartialContainerState(boundaryChild as Parent, leaf, offset, position)
            : truncateLeafState(boundaryFullState, leaf, offset, position);

    const keptChildren
        = position === 'start'
            ? [boundaryState, ...childStates.slice(idx + 1)]
            : [...childStates.slice(0, idx), boundaryState];

    return { ...fullState, children: keptChildren } as TState;
}

// Build the partial state of a container when BOTH selection boundaries stay
// inside it (e.g. selecting across items of one list, or paragraphs of one
// block-quote): keep the children between the two boundary leaves, truncate
// both boundary leaves to the caret, and recurse into nested containers.
function buildRangeContainerState(
    container: Parent,
    startLeaf: Content,
    startOffset: number,
    endLeaf: Content,
    endOffset: number,
): TState {
    const fullState = container.getState() as TState & { children?: TState[] };
    const childStates = fullState.children;
    if (childStates == null) {
        // A leaf-text block with both boundaries in the same content leaf:
        // truncate to the selected span. When the boundaries are in different
        // leaves of the same block (e.g. a code fence's language line and its
        // body), there is no single text to slice — copy the whole block.
        if (startLeaf !== endLeaf)
            return fullState;

        return {
            ...fullState,
            text: startLeaf.text.substring(startOffset, endOffset),
        } as TState;
    }

    const childBlocks = container.children.map(child => child);
    const startIdx = childBlocks.findIndex(
        child => child === startLeaf || startLeaf.isInBlock(child as Parent),
    );
    const endIdx = childBlocks.findIndex(
        child => child === endLeaf || endLeaf.isInBlock(child as Parent),
    );
    if (startIdx < 0 || endIdx < 0)
        return fullState;

    // Both boundaries share a child: recurse into it (or truncate it if it is a
    // leaf block holding text directly).
    if (startIdx === endIdx) {
        const child = childBlocks[startIdx];
        const childFull = childStates[startIdx] as TState & { children?: TState[] };
        const childState
            = childFull.children != null
                ? buildRangeContainerState(child as Parent, startLeaf, startOffset, endLeaf, endOffset)
                : { ...childFull, text: startLeaf.text.substring(startOffset, endOffset) } as TState;

        return { ...fullState, children: [childState] } as TState;
    }

    const startChildFull = childStates[startIdx] as TState & { children?: TState[] };
    const startState
        = startChildFull.children != null
            ? buildPartialContainerState(childBlocks[startIdx] as Parent, startLeaf, startOffset, 'start')
            : truncateLeafState(startChildFull, startLeaf, startOffset, 'start');

    const endChildFull = childStates[endIdx] as TState & { children?: TState[] };
    const endState
        = endChildFull.children != null
            ? buildPartialContainerState(childBlocks[endIdx] as Parent, endLeaf, endOffset, 'end')
            : truncateLeafState(endChildFull, endLeaf, endOffset, 'end');

    return {
        ...fullState,
        children: [startState, ...childStates.slice(startIdx + 1, endIdx), endState],
    } as TState;
}

// Handle the start / end outmost block of a cross-block selection, pushing the
// partial state for whichever edge `position` names.
function appendPartialState(
    copyState: TState[],
    order: ICopyOrder,
    position: 'start' | 'end',
): void {
    const { startOutBlock, endOutBlock, startBlock, endBlock, startOffset, endOffset } = order;
    const outBlock = position === 'start' ? startOutBlock : endOutBlock;
    const block = position === 'start' ? startBlock : endBlock;
    const offset = position === 'start' ? startOffset : endOffset;

    // A block-quote or list endpoint is partially selected: carry only the
    // selected side of the container, with the boundary item's own text
    // truncated to the caret, rather than the whole container/item.
    if (/block-quote|bullet-list|order-list|task-list/.test(outBlock!.blockName)) {
        copyState.push(
            buildPartialContainerState(outBlock as Parent, block, offset, position),
        );

        return;
    }

    const truncated
        = position === 'start'
            ? block.text.substring(offset)
            : block.text.substring(0, offset);

    // Blocks whose marker lives in meta, not in the text: setext heading (its
    // `===`/`---` underline) and the code-family (code-block, html-block,
    // math-block, frontmatter, diagram fences/wrappers). Keep the block's own
    // type + meta and truncate only its text — the serializer rebuilds the
    // marker from meta. A fully-selected endpoint keeps the whole block. A code
    // fence's language line has no place in the body text, so copy it whole.
    if (
        /setext-heading|code-block|html-block|math-block|frontmatter|diagram/.test(outBlock!.blockName)
        && block.blockName !== 'language-input'
    ) {
        if (truncated.length === 0)
            return;
        copyState.push({ ...(outBlock as Parent).getState(), text: truncated } as TState);

        return;
    }

    // A table, or a code fence's language line, is copied whole.
    if (outBlock!.blockName === 'table' || block.blockName === 'language-input') {
        copyState.push((outBlock as Parent).getState());

        return;
    }

    // Paragraph, atx/setext heading and thematic-break: emit the substring as a
    // paragraph. An atx heading's `# ` marker lives in the text, so it rides
    // along when selected (and re-parses to a heading on paste) and is dropped
    // when the selection starts after it — matching the in-place cut.
    if (truncated.length === 0)
        return;

    copyState.push({ name: 'paragraph', text: truncated });
}

function collectSameOutMostBlockState(order: ICopyOrder): TState[] {
    const { anchorOutMostBlock, startBlock, endBlock, startOffset, endOffset } = order;
    const copyState: TState[] = [];

    // A table is copied whole (its own cross-cell selection path handles
    // partial rectangles elsewhere).
    if (anchorOutMostBlock!.blockName === 'table') {
        copyState.push((anchorOutMostBlock as Parent).getState());

        return copyState;
    }

    // List or block-quote: keep only the selected range, with both boundary
    // items/paragraphs truncated to the caret.
    copyState.push(
        buildRangeContainerState(
            anchorOutMostBlock as Parent,
            startBlock,
            startOffset,
            endBlock,
            endOffset,
        ),
    );

    return copyState;
}

function collectCopyState(
    clipboard: Clipboard,
    order: ICopyOrder,
): { copyState: TState[]; hitBudget: boolean } {
    const { anchorOutMostBlock, focusOutMostBlock, startOutBlock, endOutBlock } = order;

    if (anchorOutMostBlock === focusOutMostBlock) {
        return { copyState: collectSameOutMostBlockState(order), hitBudget: false };
    }

    const copyState: TState[] = [];
    appendPartialState(copyState, order, 'start');
    let approxChars = 0;
    for (const s of copyState) {
        approxChars += estimateStateChars(s);
    }

    // Read dehydrated middle blocks straight from jsonState.peekState() without inflating DOM,
    // and stop early once selection comfortably exceeds MAX_CLIPBOARD_COPY_CHARS.
    const maxScanBudget = MAX_CLIPBOARD_COPY_CHARS + 2048;
    let hitBudget = false;
    let node: Nullable<TreeNode> = startOutBlock?.next;
    while (node && node !== endOutBlock) {
        if (approxChars > maxScanBudget) {
            hitBudget = true;
            break;
        }
        const parentNode = node as Parent;
        const state = clipboard.scrollPage?.getTopLevelBlockState
            ? clipboard.scrollPage.getTopLevelBlockState(parentNode)
            : parentNode.getState();
        copyState.push(state);
        approxChars += estimateStateChars(state);
        node = node.next;
    }

    if (!hitBudget && approxChars <= maxScanBudget) {
        appendPartialState(copyState, order, 'end');
    }
    else {
        hitBudget = true;
    }

    return { copyState, hitBudget };
}

export function getClipboardData(
    clipboard: Clipboard,
    dataOptions?: { includeHtml?: boolean },
): IClipboardPayload {
    const { copyType, copyInfo } = clipboard;
    const includeHtml = dataOptions?.includeHtml ?? true;

    if (copyType === CopyType.COPY_CODE_CONTENT) {
        const capped = truncateClipboardText(copyInfo);
        return {
            html: '',
            text: capped.text,
            truncated: capped.truncated,
        };
    }

    // A frozen cross-cell table selection copies just that rectangle.
    const tableData = getTableSelectionClipboardData(clipboard);
    if (tableData != null) {
        const capped = truncateClipboardText(tableData.text);
        return {
            html: capped.truncated && includeHtml
                ? getClipBoardHtml(capped.text, buildHtmlOptions(clipboard.muya.options))
                : (includeHtml ? tableData.html : ''),
            text: capped.text,
            truncated: capped.truncated,
        };
    }

    const selection = clipboard.selection.getSelection();
    if (selection == null)
        return { html: '', text: '' };

    const { isSelectionInSameBlock, anchor, focus } = selection;
    const anchorBlock = anchor.block;
    const focusBlock = focus.block;

    if (anchorBlock == null || focusBlock == null)
        return { html: '', text: '' };

    const options = buildHtmlOptions(clipboard.muya.options);

    // Handler copy/cut in one block.
    if (isSelectionInSameBlock) {
        const begin = Math.min(anchor.offset, focus.offset);
        const end = Math.max(anchor.offset, focus.offset);

        const rawText = anchorBlock.text.substring(begin, end);
        const capped = truncateClipboardText(rawText);

        return {
            html: includeHtml ? getClipBoardHtml(capped.text, options) : '',
            text: capped.text,
            truncated: capped.truncated,
        };
    }

    // Handle select multiple blocks.
    const order = resolveSelectionOrder(clipboard, selection);
    if (order == null)
        return { html: '', text: '' };

    const { copyState, hitBudget } = collectCopyState(clipboard, order);

    const rawText = new StateToMarkdown().generate(copyState);
    const capped = truncateClipboardText(rawText);
    const truncated = capped.truncated || hitBudget;
    const html = includeHtml ? getClipBoardHtml(capped.text, options) : '';

    return { html, text: capped.text, truncated };
}

export function writeClipboardData(
    clipboard: Clipboard,
    event: ClipboardEvent,
): void {
    if (!event.clipboardData)
        return;

    // A selected inline image copies its raw `![alt](src)` markdown
    // verbatim, short-circuiting the text-selection clipboard data.
    const selectedImage = clipboard.muya.editor?.selection?.image;
    if (selectedImage) {
        const { raw } = selectedImage.token;
        if (raw.length > 0) {
            event.clipboardData.setData('text/html', raw);
            event.clipboardData.setData('text/plain', raw);
        }
        return;
    }

    const { copyType } = clipboard;
    const needsRichHtml
        = copyType === CopyType.COPY_AS_RICH || copyType === CopyType.COPY_AS_EXCEL;
    const payload
        = copyType === CopyType.COPY_AS_EXCEL
            ? getTableSelectionExcelClipboardData(clipboard) ?? clipboard.getClipboardData({ includeHtml: true })
            : clipboard.getClipboardData({ includeHtml: needsRichHtml });
    const { html, text } = payload;

    if (payload.truncated) {
        clipboard.muya.eventCenter?.emit('clipboard-copy-truncated', {
            limit: MAX_CLIPBOARD_COPY_CHARS,
        });
    }

    // Mirror native copy behavior: leave the system clipboard untouched
    // when the selection has nothing to contribute, so a previous copy
    // from another app isn't silently clobbered (marknotepro #3130).
    switch (copyType) {
        case CopyType.NORMAL: {
            if (text.length === 0)
                return;
            event.clipboardData.setData('text/html', '');
            event.clipboardData.setData('text/plain', text);
            break;
        }

        case CopyType.COPY_AS_HTML: {
            if (text.length === 0)
                return;
            event.clipboardData.setData('text/html', '');
            event.clipboardData.setData(
                'text/plain',
                getSanitizeClipboardHtml(
                    text,
                    buildHtmlOptions(clipboard.muya.options ?? {}),
                ),
            );
            break;
        }

        // "Copy as Rich Text": put the rendered HTML in the html slot so a
        // rich-text target (Word, email, contenteditable) renders formatted
        // content, and keep the markdown source in the plain slot. Mirrors
        // the `normal` branch; `copyAsHtml` instead blanks text/html and
        // drops the markup into text/plain as literal source.
        case CopyType.COPY_AS_RICH: {
            if (text.length === 0)
                return;
            event.clipboardData.setData('text/html', html);
            event.clipboardData.setData('text/plain', text);
            break;
        }

        case CopyType.COPY_AS_EXCEL: {
            if (text.length === 0)
                return;
            event.clipboardData.setData('text/html', html);
            event.clipboardData.setData('text/plain', text);
            break;
        }

        case CopyType.COPY_AS_MARKDOWN: {
            if (text.length === 0)
                return;
            event.clipboardData.setData('text/html', '');
            event.clipboardData.setData('text/plain', text);
            break;
        }

        case CopyType.COPY_CODE_CONTENT: {
            if (text.length === 0)
                return;
            event.clipboardData.setData('text/html', '');
            event.clipboardData.setData('text/plain', text);
            break;
        }
    }
}
