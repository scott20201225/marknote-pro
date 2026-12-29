export interface IOrderListSiblingLike {
    blockName?: string;
    meta?: { start?: number };
    children?: { length: number };
    prev?: IOrderListSiblingLike | null | void;
}

/**
 * Resolve the starting number for a newly created or converted ordered list.
 * Continues numbering only when the immediately preceding sibling block is
 * itself an ordered list with no intervening content; otherwise starts at 1.
 */
export function resolveAdjacentOrderListStart(
    anchorBlock?: IOrderListSiblingLike | null,
): number {
    const prev = anchorBlock?.prev;
    if (prev && prev.blockName === 'order-list') {
        const prevStart = prev.meta?.start || 1;
        const prevCount = prev.children?.length ?? 0;
        if (prevCount > 0) {
            return prevStart + prevCount;
        }
    }
    return 1;
}
