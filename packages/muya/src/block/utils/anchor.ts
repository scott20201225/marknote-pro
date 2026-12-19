import type { Muya } from '../../muya';
import type { Nullable } from '../../types';
import type Parent from '../base/parent';
import type TreeNode from '../base/treeNode';
import type BlockQuote from '../commonMark/blockQuote';
import { getBlock } from '../../utils/dom';

const CODE_LIKE_OUTER_BLOCKS = new Set([
    'code-block',
    'frontmatter',
    'math-block',
    'diagram',
    'html-block',
]);

const CODE_LIKE_INNER_BLOCKS = new Set([
    'code',
    'diagram-container',
    'diagram-preview',
    'math-container',
    'math-preview',
    'html-container',
    'html-preview',
]);

const TABLE_BLOCKS = new Set([
    'table',
    'table.inner',
    'table.row',
    'table.cell',
]);

const LIST_ITEM_BLOCKS = new Set([
    'list-item',
    'task-list-item',
]);

/**
 * Return true when `block` is an admonition container (`block-quote` with `meta.admonitionType`).
 */
export function isAdmonitionBlock(block: Nullable<TreeNode>): block is BlockQuote {
    return Boolean(
        block
        && block.blockName === 'block-quote'
        && (block as BlockQuote).meta?.admonitionType,
    );
}

/**
 * Walk upward from `block` (ignoring ScrollPage) to find an enclosing admonition card.
 * Plain blockquotes (without `admonitionType`) return `null` so nested PG13 behaviour stays intact.
 */
export function findEnclosingAdmonition(block: Nullable<TreeNode>): Nullable<Parent> {
    let cur: Nullable<TreeNode> = block && block.isContent() ? block.parent : block;
    while (cur && !cur.isScrollPage) {
        if (isAdmonitionBlock(cur))
            return cur;

        cur = cur.parent;
    }

    return null;
}

/**
 * Normalize a `Content` or `Parent` block to the structural anchor suitable for
 * inserting a sibling paragraph before or after it:
 * - table / table-row / table-cell -> enclosing `table`
 * - code / math / diagram / html inner wrappers -> outer block (`code-block`, `math-block`, ...)
 * - heading-copy-link -> parent heading
 * - task-list-checkbox / list-item -> inner content anchor (when available) or parent list
 * - anything nested inside an admonition -> enclosing admonition `block-quote`
 */
export function resolveBlockAnchorForInsertion(node: Nullable<TreeNode>): Nullable<Parent> {
    if (!node || node.isScrollPage || !node.outMostBlock)
        return null;

    let anchor: Nullable<Parent> = null;
    if (node.isContent()) {
        anchor = node.getAnchor() ?? node.parent;
    }
    else if (node.isParent()) {
        if (TABLE_BLOCKS.has(node.blockName)) {
            anchor = node.blockName === 'table'
                ? node
                : (node.closestBlock('table') as Nullable<Parent>);
        }
        else if (CODE_LIKE_INNER_BLOCKS.has(node.blockName)) {
            let cur: Nullable<Parent> = node;
            while (cur && !cur.isScrollPage) {
                if (CODE_LIKE_OUTER_BLOCKS.has(cur.blockName)) {
                    anchor = cur;
                    break;
                }
                cur = cur.parent;
            }
            if (!anchor)
                anchor = node.firstContentInDescendant()?.getAnchor() ?? node.outMostBlock;
        }
        else if (node.blockName === 'heading-copy-link') {
            anchor = node.parent;
        }
        else if (node.blockName === 'task-list-checkbox') {
            const listItem = node.closestBlock('task-list-item') as Nullable<Parent>;
            anchor = listItem?.firstContentInDescendant()?.getAnchor() ?? listItem?.parent ?? null;
        }
        else if (LIST_ITEM_BLOCKS.has(node.blockName)) {
            anchor = node.firstContentInDescendant()?.getAnchor() ?? node.parent;
        }
        else {
            anchor = node;
        }
    }

    if (!anchor || !anchor.parent)
        return null;

    return findEnclosingAdmonition(anchor) ?? anchor;
}

/**
 * Resolve the insertion anchor block at viewport coordinates `(x, y)` (and optional DOM target),
 * restricted to blocks attached inside `muya.editor.scrollPage`.
 */
export function resolveBlockAnchorAtPoint(
    muya: Muya,
    x?: number,
    y?: number,
    fallbackTarget?: Element | null,
): Nullable<Parent> {
    const candidates: Element[] = [];
    if (
        typeof x === 'number'
        && typeof y === 'number'
        && Number.isFinite(x)
        && Number.isFinite(y)
        && typeof document.elementsFromPoint === 'function'
    ) {
        for (const el of document.elementsFromPoint(x, y))
            candidates.push(el);
    }

    let cur: Element | null = fallbackTarget ?? null;
    while (cur) {
        if (!candidates.includes(cur))
            candidates.push(cur);

        if (cur === muya.domNode)
            break;

        cur = cur.parentElement;
    }

    for (const el of candidates) {
        if (!muya.domNode.contains(el))
            continue;

        const block = getBlock(el);
        if (!block || block.isScrollPage)
            continue;

        const anchor = resolveBlockAnchorForInsertion(block);
        if (anchor && anchor.scrollPage === muya.editor.scrollPage)
            return anchor;
    }

    return null;
}

/**
 * If the heading block's immediate previous sibling in the same container is
 * an empty paragraph (whitespace-only or empty string), remove that empty line
 * and preserve the heading's level and caret position.
 */
export function pullUpOverEmptyParagraph(
    content: { parent: Nullable<Parent>; setCursor: (start: number, end: number, update?: boolean) => unknown },
    event: Event,
    offset: number,
): boolean {
    const prev = content.parent?.prev as Nullable<Parent>;
    if (!prev || prev.blockName !== 'paragraph')
        return false;

    const prevText = prev.firstContentInDescendant()?.text ?? '';
    if (/\S/.test(prevText))
        return false;

    event.preventDefault();
    event.stopPropagation();
    prev.remove();
    content.setCursor(offset, offset, true);
    return true;
}
