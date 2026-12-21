import type { Muya } from '../../muya';
import type { TState } from '../../state/types';
import type { Nullable } from '../../types';
import type Content from '../base/content';
import type TreeNode from '../base/treeNode';
import type { IConstructor, TBlockPath } from '../types';
import { BLOCK_DOM_PROPERTY } from '../../config';
import { adoptStateSlug } from '../../state/getTOC';
import { isHTMLElement, isMouseEvent } from '../../utils';
import logger from '../../utils/logger';
import Parent from '../base/parent';

const debug = logger('scrollpage:');

interface IBlurFocus {
    blur: Nullable<Content>;
    focus: Nullable<Content>;
}

function escapeRegExp(value: string) {
    return value.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}

export function buildReferenceLabelRegExp(label: string) {
    return new RegExp(`\\[${escapeRegExp(label)}\\](?!:)`);
}

export const SEGMENTED_RENDER_BYTE_THRESHOLD = 10 * 1024;
export const INITIAL_SYNC_BLOCK_COUNT = 50;
const CHUNK_TIME_BUDGET_MS = 6;
const MIN_BLOCKS_PER_CHUNK = 12;
const SCROLL_CHUNK_TIME_BUDGET_MS = 3;
const SCROLL_MIN_BLOCKS_PER_CHUNK = 4;
const VIEWPORT_HALF_BUFFER_SCREENS = 3;
const VIEWPORT_TOTAL_BUFFER_SCREENS = VIEWPORT_HALF_BUFFER_SCREENS * 2;
const EVICT_BATCH_LIMIT = 40;
const MID_SCROLL_EVICT_THRESHOLD = 600;
const HYDRATE_SYNC_FAST_COUNT = 8;
const HYDRATE_TIME_BUDGET_MS = 6;
const HYDRATE_MIN_PER_FRAME = 6;
const VIEWPORT_RESIZE_REBUILD_DELTA_PX = 80;
const VIEWPORT_WIDTH_INVALIDATE_DELTA_PX = 40;

function cleanupSubtreeObserversForDehydration(root: TreeNode): void {
    const stack: TreeNode[] = [root];
    while (stack.length > 0) {
        const node = stack.pop()!;
        if (node.blockName === 'codeblock.content') {
            (node as unknown as { cleanupObservers?: () => void }).cleanupObservers?.();
        }
        else if (node.blockName === 'diagram-preview') {
            (node as unknown as { cleanupBeforeDehydrate?: () => void }).cleanupBeforeDehydrate?.();
        }
        if (node.isParent()) {
            node.attachments.forEach(att => stack.push(att));
            node.children.forEach(child => stack.push(child));
        }
    }
}

function estimateStateTextLength(states: readonly TState[], cap: number): number {
    let total = 0;
    const stack: TState[] = [...states];
    while (stack.length > 0) {
        const st = stack.pop()!;
        if ('text' in st && typeof st.text === 'string') {
            const text = st.text;
            for (let j = 0; j < text.length; j++) {
                total += text.charCodeAt(j) > 0x7F ? 3 : 1;
                if (total >= cap)
                    return total;
            }
        }
        if ('children' in st && Array.isArray(st.children)) {
            for (let i = 0; i < st.children.length; i++)
                stack.push(st.children[i]);
        }
    }
    return total;
}

export function shouldUseSegmentedRender(
    states: readonly TState[],
    contentLengthHint?: number,
): boolean {
    if (states.length <= INITIAL_SYNC_BLOCK_COUNT)
        return false;

    if (typeof contentLengthHint === 'number' && contentLengthHint > 0)
        return contentLengthHint >= SEGMENTED_RENDER_BYTE_THRESHOLD;

    return (
        estimateStateTextLength(states, SEGMENTED_RENDER_BYTE_THRESHOLD)
        >= SEGMENTED_RENDER_BYTE_THRESHOLD
    );
}

export class ScrollPage extends Parent {
    private _blurFocus: IBlurFocus = { blur: null, focus: null };
    private _pendingStates: TState[] | null = null;
    private _pendingIndex = 0;
    private _pendingRafId: number | null = null;
    private _renderEpoch = 0;
    private _viewportWindowEnabled = false;
    private _viewportObserver: IntersectionObserver | null = null;
    private _viewportResizeObserver: ResizeObserver | null = null;
    private _lastViewportHeight = 0;
    private _lastViewportWidth = 0;
    private _windowTopScreens = 0;
    private _windowBottomScreens = VIEWPORT_TOTAL_BUFFER_SCREENS;
    private _pendingEvictBlocks = new Set<Parent>();
    private _pendingHydrateBlocks = new Map<Parent, boolean>();
    private _dehydratedBlocks = new Map<Parent, string>();
    private _evictRafId: number | null = null;
    private _hydrateRafId: number | null = null;
    private _evictScrollTimer: ReturnType<typeof setTimeout> | null = null;
    private _scrollEl: HTMLElement | null = null;
    private _scrollIdleHandler: (() => void) | null = null;
    private _isActivelyScrolling = false;
    private _copyLockCount = 0;
    private _selectionChangeHandler: (() => void) | null = null;

    static override blockName = 'scrollpage';

    // Registry of block constructors keyed by their static blockName.
    // Stored as Parent constructors — the overwhelming majority of
    // call sites do `loadBlock(...).create(...).append(child)`, which only
    // makes sense for Parent. Content leaves register themselves through
    // their containing Parent's create flow and don't go through
    // `loadBlock(...).create()` externally.
    private static _registeredBlocks = new Map<string, IConstructor<Parent>>();

    static register(Block: IConstructor<TreeNode>) {
        const { blockName } = Block;
        this._registeredBlocks.set(blockName, Block as IConstructor<Parent>);
    }

    // Returns the registered constructor. Asserts non-undefined for
    // callers (the registry is populated by `registerBlocks()` once at
    // `editor.init()` time, and `loadBlock` runs strictly after init.).
    // Mismatched names hit the warn branch and the caller crashes at
    // `.create()` — matches the original loose contract.
    static loadBlock(blockName: string): IConstructor<Parent> {
        const block = this._registeredBlocks.get(blockName);

        if (!block)
            debug.warn(`block:${blockName} is not existed.`);

        return block as IConstructor<Parent>;
    }

    static create(muya: Muya, state: TState[]) {
        const scrollPage = new ScrollPage(muya);

        scrollPage.parent!.domNode!.appendChild(scrollPage.domNode!);
        scrollPage.updateState(state);

        return scrollPage;
    }

    override get path() {
        return [];
    }

    constructor(muya: Muya) {
        super(muya);
        // muya is not extends Parent, but it is the parent of scrollPage.
        // ScrollPage is the tree root; widening the base `TreeNode.parent`
        // declaration would ripple to every node, so spell out the boundary.
        // eslint-disable-next-line no-restricted-syntax
        this.parent = muya as unknown as Parent;
        this.tagName = 'div';
        this.classList = ['mu-container'];

        this.createDomNode();
        this._listenDomEvent();
    }

    override getState() {
        debug.warn('You can never call `getState` in scrollPage');

        return {} as TState;
    }

    private _listenDomEvent() {
        const { eventCenter } = this.muya;
        const { domNode } = this;

        eventCenter.attachDOMEvent(domNode!, 'click', this._clickHandler.bind(this));
    }

    hasPendingRender(): boolean {
        return (
            this._pendingStates !== null
            && this._pendingIndex < this._pendingStates.length
        );
    }

    getPendingStates(): readonly TState[] {
        if (!this._pendingStates || this._pendingIndex >= this._pendingStates.length)
            return [];
        return this._pendingStates.slice(this._pendingIndex);
    }

    private _createTopLevelBlock(state: TState): Parent {
        const block = ScrollPage.loadBlock(state.name).create(this.muya, state);
        if (state.name === 'atx-heading' || state.name === 'setext-heading') {
            adoptStateSlug(state, block);
        }
        return block;
    }

    hasDehydratedBlocks(): boolean {
        return this._dehydratedBlocks.size > 0;
    }

    isBlockDehydrated(block: Parent): boolean {
        return this._dehydratedBlocks.has(block);
    }

    getTopLevelBlockState(block: Parent): TState {
        if (this._dehydratedBlocks.has(block)) {
            const topIndex = this.offset(block);
            const states = this.muya.editor.jsonState.peekState();
            if (topIndex >= 0 && topIndex < states.length) {
                return states[topIndex];
            }
        }
        return block.getState();
    }

    setCopyLock(locked: boolean): void {
        if (locked) {
            this._copyLockCount++;
            return;
        }
        this._copyLockCount = Math.max(0, this._copyLockCount - 1);
        if (this._copyLockCount === 0 && !this._hasDehydrationLock()) {
            this._scheduleEvictSweep();
        }
    }

    private _getScrollContainer(): HTMLElement | null {
        const root = this.muya?.domNode;
        if (!root)
            return null;
        if (this._scrollEl && this._scrollEl.isConnected)
            return this._scrollEl;
        let el: HTMLElement | null = root;
        while (el) {
            const style = typeof getComputedStyle === 'function' ? getComputedStyle(el) : null;
            const oy = style?.overflowY;
            if (oy === 'auto' || oy === 'scroll' || oy === 'overlay') {
                this._scrollEl = el;
                return el;
            }
            if (el.scrollHeight > el.clientHeight && el.clientHeight > 0 && oy !== 'visible') {
                this._scrollEl = el;
                return el;
            }
            el = el.parentElement;
        }
        return null;
    }

    private _findScrollAnchor(blocks: Parent[], viewTop: number): {
        index: number;
        block: Parent;
        topBefore: number;
    } | null {
        const len = blocks.length;
        if (len === 0)
            return null;

        // Probe middle block height: in real browsers virtually every block has
        // height > 0, enabling O(log N) binary search instead of calling
        // getBoundingClientRect() on hundreds/thousands of prior blocks per scroll tick.
        // Test environments (e.g. Happy-DOM) leave unmocked blocks at height === 0,
        // so fall back to linear scan when the probe has zero height.
        const mid = len >> 1;
        const midRect = blocks[mid]?.domNode?.getBoundingClientRect();
        if (midRect && midRect.height > 0) {
            let lo = 0;
            let hi = len - 1;
            let candidateIdx = -1;
            let candidateTop = 0;

            while (lo <= hi) {
                const idx = (lo + hi) >> 1;
                const dom = blocks[idx]?.domNode;
                const rect = idx === mid ? midRect : dom?.getBoundingClientRect();
                if (!rect || rect.height <= 0) {
                    candidateIdx = -1;
                    break;
                }
                if (rect.bottom > viewTop + 1) {
                    candidateIdx = idx;
                    candidateTop = rect.top;
                    hi = idx - 1;
                }
                else {
                    lo = idx + 1;
                }
            }

            if (candidateIdx >= 0) {
                for (let i = candidateIdx; i < len; i++) {
                    const block = blocks[i];
                    if (!this._dehydratedBlocks.has(block)) {
                        if (i === candidateIdx) {
                            return { index: i, block, topBefore: candidateTop };
                        }
                        const rect = block.domNode?.getBoundingClientRect();
                        if (rect && rect.height > 0) {
                            return { index: i, block, topBefore: rect.top };
                        }
                    }
                }
                return { index: candidateIdx, block: blocks[candidateIdx], topBefore: candidateTop };
            }
        }

        let anchorIndex = -1;
        let anchorBlock: Parent | null = null;
        let anchorTopBefore = 0;
        for (let i = 0; i < len; i++) {
            const block = blocks[i];
            const dom = block.domNode;
            if (dom) {
                const rect = dom.getBoundingClientRect();
                if (rect.height > 0 && rect.bottom > viewTop + 1) {
                    anchorIndex = i;
                    anchorBlock = block;
                    anchorTopBefore = rect.top;
                    if (!this._dehydratedBlocks.has(block))
                        break;
                }
            }
        }
        return anchorBlock && anchorIndex >= 0
            ? { index: anchorIndex, block: anchorBlock, topBefore: anchorTopBefore }
            : null;
    }

    private _withScrollAnchorPreserved(fn: () => void): void {
        const scrollEl = this._getScrollContainer();
        if (!scrollEl || scrollEl.scrollTop <= 0) {
            fn();
            return;
        }

        const viewTop = scrollEl.getBoundingClientRect().top;
        const blocks = Array.from(this.children.iterator()) as Parent[];
        const anchor = this._findScrollAnchor(blocks, viewTop);

        fn();

        if (anchor) {
            const anchorDom = anchor.block.parent === this && anchor.block.domNode?.isConnected
                ? anchor.block.domNode
                : (this.find(anchor.index) as Parent | null)?.domNode;
            if (anchorDom && anchorDom.isConnected) {
                const anchorTopAfter = anchorDom.getBoundingClientRect().top;
                const delta = anchorTopAfter - anchor.topBefore;
                if (Math.abs(delta) >= 0.5) {
                    scrollEl.scrollTop += delta;
                }
            }
        }
    }

    private _hasDehydrationLock(): boolean {
        if (this._copyLockCount > 0)
            return true;
        if (this.muya.editor?.selection?.hasNonCollapsedSelection?.())
            return true;
        if (this.muya.editor?.activeContentBlock?.isComposed)
            return true;
        return false;
    }

    private _getViewportMargins(root: HTMLElement | null): {
        height: number;
        topScreens: number;
        bottomScreens: number;
        topPx: number;
        bottomPx: number;
    } {
        const winH = typeof window !== 'undefined' ? window.innerHeight : 800;
        const height = root?.clientHeight || winH || 800;
        this._lastViewportHeight = height;

        const scrollTop = Math.max(0, root?.scrollTop ?? 0);
        const scrollHeight = root?.scrollHeight ?? 0;
        const half = VIEWPORT_HALF_BUFFER_SCREENS;
        const totalBuf = VIEWPORT_TOTAL_BUFFER_SCREENS;

        // Keep up to 1x7 active screens at all scroll positions: normally 3 above +
        // 1 current + 3 below; at document top/bottom boundaries redistribute the
        // unused side to the other side (e.g. top -> 1..7, bottom -> max-7..max).
        const aboveScreens = Math.min(half, Math.ceil(scrollTop / height));
        const hasScrollableContent = scrollHeight > height;
        const remainingBelow = hasScrollableContent
            ? Math.max(0, scrollHeight - height - scrollTop)
            : Number.POSITIVE_INFINITY;
        const belowScreens = hasScrollableContent
            ? Math.min(half, Math.ceil(remainingBelow / height))
            : half;

        const topScreens = belowScreens < half
            ? Math.min(totalBuf - belowScreens, Math.ceil(scrollTop / height) + (half - belowScreens))
            : aboveScreens;
        const bottomScreens = aboveScreens < half
            ? Math.min(totalBuf, totalBuf - topScreens)
            : belowScreens;

        return {
            height,
            topScreens,
            bottomScreens,
            topPx: Math.round(height * topScreens),
            bottomPx: Math.round(height * bottomScreens),
        };
    }

    private _syncWindowMarginIfNeeded(root: HTMLElement): void {
        const next = this._getViewportMargins(root);
        if (next.topScreens === this._windowTopScreens && next.bottomScreens === this._windowBottomScreens) {
            return;
        }

        const scrollTop = Math.max(0, root.scrollTop ?? 0);
        const scrollHeight = root.scrollHeight ?? 0;
        const remainingBelow = scrollHeight > next.height
            ? Math.max(0, scrollHeight - next.height - scrollTop)
            : Number.POSITIVE_INFINITY;
        const atExactExtreme = scrollTop <= 1 || remainingBelow <= 1;
        const bucketJump = Math.max(
            Math.abs(next.topScreens - this._windowTopScreens),
            Math.abs(next.bottomScreens - this._windowBottomScreens),
        );

        // Apply ~10% viewport height hysteresis on 1-screen boundary steps away from
        // exact top/bottom extremes so resting near multiples (e.g. 595px <-> 605px)
        // does not repeatedly recreate the IntersectionObserver.
        if (!atExactExtreme && bucketJump < 2 && this._windowTopScreens > 0 && this._windowBottomScreens > 0) {
            const hysteresisPx = next.height * 0.1;
            const topMod = scrollTop % next.height;
            const topBoundaryDist = Math.min(topMod, next.height - topMod);
            const bottomBoundaryDist = Number.isFinite(remainingBelow)
                ? Math.min(remainingBelow % next.height, next.height - (remainingBelow % next.height))
                : Number.POSITIVE_INFINITY;
            const topNearBoundary = next.topScreens !== this._windowTopScreens && topBoundaryDist < hysteresisPx;
            const bottomNearBoundary = next.bottomScreens !== this._windowBottomScreens && bottomBoundaryDist < hysteresisPx;
            if (topNearBoundary || bottomNearBoundary) {
                return;
            }
        }

        this._createViewportObserver(root);
    }

    private _setupViewportWindow(): void {
        this._teardownViewportWindow();
        if (
            !this._viewportWindowEnabled
            || typeof IntersectionObserver === 'undefined'
            || !this.muya?.domNode
        ) {
            return;
        }

        const root = this._getScrollContainer() || this.muya.domNode;
        const winW = typeof window !== 'undefined' ? window.innerWidth : 1024;
        this._lastViewportWidth = root?.clientWidth || winW || 1024;
        this._createViewportObserver(root);

        if (typeof ResizeObserver !== 'undefined' && !this._viewportResizeObserver) {
            this._viewportResizeObserver = new ResizeObserver(() => {
                if (this.muya.isDestroyed || !this._viewportWindowEnabled)
                    return;
                const winH = typeof window !== 'undefined' ? window.innerHeight : 800;
                const nextH = root.clientHeight || winH || 800;
                const curWinW = typeof window !== 'undefined' ? window.innerWidth : 1024;
                const nextW = root.clientWidth || curWinW || 1024;
                const heightChanged = Math.abs(nextH - this._lastViewportHeight) >= VIEWPORT_RESIZE_REBUILD_DELTA_PX;
                const widthChanged = Math.abs(nextW - this._lastViewportWidth) >= VIEWPORT_WIDTH_INVALIDATE_DELTA_PX;
                if (heightChanged || widthChanged) {
                    this._lastViewportWidth = nextW;
                    this.invalidateViewportLayout({ rebuildObserver: true });
                }
            });
            this._viewportResizeObserver.observe(root);
        }

        if (typeof document !== 'undefined' && !this._selectionChangeHandler) {
            this._selectionChangeHandler = () => {
                if (this.muya.isDestroyed || !this._viewportWindowEnabled)
                    return;
                if (!this._hasDehydrationLock() && this._pendingEvictBlocks.size > 0) {
                    this._scheduleEvictSweep();
                }
            };
            document.addEventListener('selectionchange', this._selectionChangeHandler);
        }

        const scrollEl = this._getScrollContainer();
        if (scrollEl && !this._scrollIdleHandler) {
            this._scrollIdleHandler = () => {
                this._isActivelyScrolling = true;
                if (this._evictScrollTimer !== null) {
                    clearTimeout(this._evictScrollTimer);
                }
                this._evictScrollTimer = setTimeout(() => {
                    this._evictScrollTimer = null;
                    this._isActivelyScrolling = false;
                    // Rebalance boundary 1x7 window only after scrolling stops (avoid O(N) re-observe mid-scroll).
                    this._syncWindowMarginIfNeeded(scrollEl);
                    if (!this.muya.isDestroyed && this._viewportWindowEnabled && !this._hasDehydrationLock() && this._pendingEvictBlocks.size > 0) {
                        this._scheduleEvictSweep();
                    }
                }, 120);
            };
            scrollEl.addEventListener('scroll', this._scrollIdleHandler, { passive: true });
        }
    }

    private _createViewportObserver(root: HTMLElement): void {
        if (!this._viewportWindowEnabled || typeof IntersectionObserver === 'undefined')
            return;

        this._viewportObserver?.disconnect();
        this._viewportObserver = null;
        // Drop stale pending eviction candidates from the previous window bounds so
        // the rebuilt observer's fresh callbacks repopulate truly offscreen blocks.
        this._pendingEvictBlocks.clear();
        const { topScreens, bottomScreens, topPx, bottomPx } = this._getViewportMargins(root);
        this._windowTopScreens = topScreens;
        this._windowBottomScreens = bottomScreens;

        this._viewportObserver = new IntersectionObserver(
            (entries) => {
                if (this.muya.isDestroyed)
                    return;

                const scrollEl = this._getScrollContainer();
                const scrollRect = scrollEl ? scrollEl.getBoundingClientRect() : null;
                const viewTop = scrollRect ? scrollRect.top : 0;
                const viewBottom = scrollRect ? scrollRect.bottom : 800;

                for (const entry of entries) {
                    const block = (entry.target as unknown as Record<symbol | string, Parent | undefined>)[
                        BLOCK_DOM_PROPERTY
                    ];
                    if (!block || block.parent !== this)
                        continue;

                    if (entry.isIntersecting) {
                        this._pendingEvictBlocks.delete(block);
                        if (this._dehydratedBlocks.has(block)) {
                            const rect = entry.boundingClientRect;
                            const inViewport = rect && scrollRect && (rect.height > 0 || rect.width > 0)
                                ? rect.bottom >= viewTop - 40 && rect.top <= viewBottom + 40
                                : true;
                            this._pendingHydrateBlocks.set(block, inViewport);
                        }
                    }
                    else {
                        this._pendingHydrateBlocks.delete(block);
                        if (!this._dehydratedBlocks.has(block)) {
                            this._pendingEvictBlocks.add(block);
                        }
                    }
                }

                if (this._pendingHydrateBlocks.size > 0) {
                    this._flushPendingHydrationSlice(this._pendingHydrateBlocks.size <= HYDRATE_SYNC_FAST_COUNT);
                }

                if (this._pendingEvictBlocks.size > 0 && !this._hasDehydrationLock()) {
                    this._scheduleEvictSweep();
                }
            },
            {
                root,
                rootMargin: `${topPx}px 0px ${bottomPx}px 0px`,
            },
        );

        for (const child of this.children.iterator()) {
            const node = child as Parent;
            if (node.domNode)
                this._viewportObserver.observe(node.domNode);
        }
    }

    invalidateViewportLayout(options: { rebuildObserver?: boolean } = {}): void {
        if (!this._viewportWindowEnabled || this.muya?.isDestroyed || !this.muya?.domNode)
            return;

        if (options.rebuildObserver !== false) {
            this._rebuildViewportObserver();
        }
    }

    private _rebuildViewportObserver(): void {
        if (!this._viewportWindowEnabled || typeof IntersectionObserver === 'undefined' || !this.muya?.domNode)
            return;
        const root = this._getScrollContainer() || this.muya.domNode;
        // Rebuild only the IntersectionObserver with the updated rootMargin — never
        // tear down `_dehydratedBlocks`, otherwise offscreen blocks would be orphaned.
        this._createViewportObserver(root);
    }

    private _observeTopLevelBatch(nodes: Parent[]): void {
        if (!this._viewportObserver)
            return;
        for (const node of nodes) {
            if (node.domNode)
                this._viewportObserver.observe(node.domNode);
        }
    }

    private _scheduleHydrateSweep(): void {
        if (
            this.muya.isDestroyed
            || !this._viewportWindowEnabled
            || this._hydrateRafId !== null
            || this._pendingHydrateBlocks.size === 0
        ) {
            return;
        }
        const schedule = typeof requestAnimationFrame === 'function'
            ? requestAnimationFrame
            : (cb: () => void) => setTimeout(cb, 0) as unknown as number;

        this._hydrateRafId = schedule(() => {
            this._hydrateRafId = null;
            if (!this.muya.isDestroyed && this._viewportWindowEnabled && this._pendingHydrateBlocks.size > 0) {
                this._flushPendingHydrationSlice(false);
            }
        });
    }

    private _flushPendingHydrationSlice(hydrateAllSync: boolean): void {
        if (this._pendingHydrateBlocks.size === 0)
            return;

        // Prune blocks that are no longer dehydrated or attached before indexing.
        for (const block of Array.from(this._pendingHydrateBlocks.keys())) {
            if (block.parent !== this || !this._dehydratedBlocks.has(block)) {
                this._pendingHydrateBlocks.delete(block);
            }
        }
        if (this._pendingHydrateBlocks.size === 0)
            return;

        const states = this.muya.editor.jsonState.peekState();
        const indexByBlock = new Map<Parent, number>();
        let idx = 0;
        for (const child of this.children.iterator()) {
            const p = child as Parent;
            if (this._pendingHydrateBlocks.has(p)) {
                indexByBlock.set(p, idx);
            }
            idx++;
        }

        const visibleTargets: Parent[] = [];
        const bufferTargets: Parent[] = [];
        for (const [block, inViewport] of this._pendingHydrateBlocks) {
            if (inViewport)
                visibleTargets.push(block);
            else
                bufferTargets.push(block);
        }
        const orderedTargets = visibleTargets.length > 0 && bufferTargets.length > 0
            ? [...visibleTargets, ...bufferTargets]
            : visibleTargets.length > 0 ? visibleTargets : bufferTargets;

        let hydratedHeading = false;
        const start = typeof performance !== 'undefined' ? performance.now() : Date.now();
        let processed = 0;

        this._withScrollAnchorPreserved(() => {
            for (const block of orderedTargets) {
                if (!hydrateAllSync && processed >= HYDRATE_MIN_PER_FRAME) {
                    const elapsed = (typeof performance !== 'undefined' ? performance.now() : Date.now()) - start;
                    if (elapsed >= HYDRATE_TIME_BUDGET_MS)
                        break;
                }
                this._pendingHydrateBlocks.delete(block);
                const topIndex = indexByBlock.get(block);
                if (topIndex == null || block.parent !== this || !this._dehydratedBlocks.has(block))
                    continue;
                const fresh = this._rehydrateBlock(block, states[topIndex]);
                processed++;
                if (fresh !== block && (fresh.blockName === 'atx-heading' || fresh.blockName === 'setext-heading')) {
                    hydratedHeading = true;
                }
            }
        });

        if (hydratedHeading) {
            this.muya.eventCenter.emit('scrollpage-block-hydrated');
        }

        if (this._pendingHydrateBlocks.size > 0) {
            this._scheduleHydrateSweep();
        }
    }

    private _teardownViewportWindow(): void {
        if (this._evictRafId !== null && typeof cancelAnimationFrame === 'function') {
            cancelAnimationFrame(this._evictRafId);
        }
        this._evictRafId = null;
        if (this._hydrateRafId !== null && typeof cancelAnimationFrame === 'function') {
            cancelAnimationFrame(this._hydrateRafId);
        }
        this._hydrateRafId = null;
        if (this._evictScrollTimer !== null) {
            clearTimeout(this._evictScrollTimer);
            this._evictScrollTimer = null;
        }
        this._isActivelyScrolling = false;
        if (this._scrollEl && this._scrollIdleHandler) {
            this._scrollEl.removeEventListener('scroll', this._scrollIdleHandler);
        }
        this._scrollIdleHandler = null;
        this._scrollEl = null;
        this._viewportObserver?.disconnect();
        this._viewportObserver = null;
        this._viewportResizeObserver?.disconnect();
        this._viewportResizeObserver = null;
        if (this._selectionChangeHandler && typeof document !== 'undefined') {
            document.removeEventListener('selectionchange', this._selectionChangeHandler);
        }
        this._selectionChangeHandler = null;
        this._pendingEvictBlocks.clear();
        this._pendingHydrateBlocks.clear();
        this._dehydratedBlocks.clear();
    }

    private _scheduleEvictSweep(): void {
        if (
            !this._viewportWindowEnabled
            || this._evictRafId !== null
            || this._hasDehydrationLock()
            || this.hasPendingRender()
            || this._pendingEvictBlocks.size === 0
        ) {
            return;
        }
        if (this._isActivelyScrolling && this._pendingEvictBlocks.size < MID_SCROLL_EVICT_THRESHOLD) {
            return;
        }
        const schedule = typeof requestAnimationFrame === 'function'
            ? requestAnimationFrame
            : (cb: () => void) => setTimeout(cb, 0) as unknown as number;

        this._evictRafId = schedule(() => {
            this._evictRafId = null;
            this._runEvictSweep();
        });
    }

    private _runEvictSweep(): void {
        if (
            this.muya.isDestroyed
            || !this._viewportWindowEnabled
            || this._hasDehydrationLock()
            || this.hasPendingRender()
            || this._pendingEvictBlocks.size === 0
        ) {
            return;
        }

        const activeOutMost = this.muya.editor?.activeContentBlock?.outMostBlock ?? null;
        const menuOutMost = this.muya.editor?.contextMenuAnchor?.outMostBlock ?? null;
        let processed = 0;

        this._withScrollAnchorPreserved(() => {
            for (const block of Array.from(this._pendingEvictBlocks)) {
                if (processed >= EVICT_BATCH_LIMIT)
                    break;

                this._pendingEvictBlocks.delete(block);
                if (
                    block.parent !== this
                    || this._dehydratedBlocks.has(block)
                    || block === activeOutMost
                    || block === menuOutMost
                ) {
                    continue;
                }

                if (this._dehydrateBlock(block))
                    processed++;
            }
        });

        // If any non-dehydrated offscreen blocks remain eligible, yield to next frame.
        if (processed >= EVICT_BATCH_LIMIT && this._pendingEvictBlocks.size > 0) {
            this._scheduleEvictSweep();
        }
    }

    private _dehydrateBlock(block: Parent): boolean {
        const dom = block.domNode;
        if (!dom || block.isScrollPage)
            return false;

        const rect = dom.getBoundingClientRect();
        if (!rect || rect.height <= 0)
            return false;

        const prevMinHeight = dom.style.minHeight || '';
        cleanupSubtreeObserversForDehydration(block);

        block.attachments.forEach((att) => {
            if (att.isParent())
                att.remove('api');
            block.attachments.remove(att);
        });
        // IMPORTANT: never call polymorphic `block.empty()` here — Table overrides
        // empty() to clear every cell's `.text = ''`, corrupting jsonState and
        // marking the document dirty on scroll.
        block.clearChildrenSilently();
        dom.innerHTML = '';
        dom.style.minHeight = `${Math.round(rect.height * 100) / 100}px`;
        dom.dataset.muDehydrated = '1';
        this._dehydratedBlocks.set(block, prevMinHeight);
        return true;
    }

    private _rehydrateBlock(block: Parent, state: TState | undefined): Parent {
        if (!state || !this._dehydratedBlocks.has(block) || block.parent !== this)
            return block;

        const prevMinHeight = this._dehydratedBlocks.get(block) ?? '';
        const lockedHeight = block.domNode?.style.minHeight || '';
        const fresh = this._createTopLevelBlock(state);
        adoptStateSlug(block, fresh);
        if (fresh.blockName === 'diagram' && fresh.domNode && lockedHeight) {
            fresh.domNode.dataset.muKeepMinHeight = prevMinHeight;
            fresh.domNode.style.minHeight = lockedHeight;
        }
        if (block.domNode)
            this._viewportObserver?.unobserve(block.domNode);

        this._dehydratedBlocks.delete(block);
        this._pendingEvictBlocks.delete(block);
        this._pendingHydrateBlocks.delete(block);
        block.replaceWith(fresh, 'api');

        if (fresh.domNode)
            this._viewportObserver?.observe(fresh.domNode);

        return fresh;
    }

    hydrateBlockElement(el: Element | null | undefined): Element | null {
        if (!el)
            return null;
        if (this._dehydratedBlocks.size === 0)
            return el;

        let cur: Element | null = el;
        let block: Parent | undefined;
        while (cur && cur !== this.domNode) {
            const candidate = (cur as unknown as Record<symbol | string, Parent | undefined>)[
                BLOCK_DOM_PROPERTY
            ];
            if (candidate && candidate.parent === this) {
                block = candidate;
                break;
            }
            cur = cur.parentElement;
        }

        if (!block || block.parent !== this)
            return el;

        const topIndex = this.offset(block);
        if (topIndex < 0)
            return el;

        const states = this.muya.editor.jsonState.peekState();
        let targetDom: Element = block.domNode ?? el;
        let hydratedHeading = false;

        // Hydrate target plus a ±12 block neighborhood via linked prev/next pointers
        // so TOC/search jumps avoid repeated full-list index walks.
        const targets: Array<{ block: Parent; index: number }> = [{ block, index: topIndex }];
        let prevCursor = block.prev as Parent | null;
        for (let step = 1; step <= 12 && prevCursor; step++) {
            targets.push({ block: prevCursor, index: topIndex - step });
            prevCursor = prevCursor.prev as Parent | null;
        }
        let nextCursor = block.next as Parent | null;
        for (let step = 1; step <= 12 && nextCursor; step++) {
            targets.push({ block: nextCursor, index: topIndex + step });
            nextCursor = nextCursor.next as Parent | null;
        }
        targets.sort((a, b) => a.index - b.index);

        for (const item of targets) {
            if (!this._dehydratedBlocks.has(item.block))
                continue;
            const fresh = this._rehydrateBlock(item.block, states[item.index]);
            if (item.index === topIndex && fresh.domNode) {
                targetDom = fresh.domNode;
            }
            if (fresh !== item.block && (fresh.blockName === 'atx-heading' || fresh.blockName === 'setext-heading')) {
                hydratedHeading = true;
            }
        }

        if (hydratedHeading) {
            this.muya.eventCenter.emit('scrollpage-block-hydrated');
        }
        return targetDom;
    }

    hydrateTopBlockIndex(topIndex: number): void {
        if (topIndex < 0)
            return;
        if (this.hasPendingRender()) {
            this.flushUntilIndex(topIndex);
        }
        if (this._dehydratedBlocks.size === 0)
            return;
        const block = this.find(topIndex) as Parent | null;
        if (block && this._dehydratedBlocks.has(block)) {
            const state = this.muya.editor.jsonState.peekState()[topIndex];
            this._rehydrateBlock(block, state);
        }
    }

    ensureAllHydrated(): void {
        this.flushPendingRender();
        if (this._dehydratedBlocks.size === 0)
            return;

        const states = this.muya.editor.jsonState.peekState();
        const children = Array.from(this.children.iterator()) as Parent[];
        let hydratedHeading = false;

        for (let i = 0; i < children.length; i++) {
            const block = children[i];
            if (!this._dehydratedBlocks.has(block))
                continue;
            const fresh = this._rehydrateBlock(block, states[i]);
            if (fresh !== block && (fresh.blockName === 'atx-heading' || fresh.blockName === 'setext-heading')) {
                hydratedHeading = true;
            }
        }

        if (hydratedHeading) {
            this.muya.eventCenter.emit('scrollpage-block-hydrated');
        }
    }

    destroyViewportManager(): void {
        this.cancelPendingRender();
        this._viewportWindowEnabled = false;
        this._teardownViewportWindow();
    }

    cancelPendingRender(): void {
        this._renderEpoch++;
        if (this._pendingRafId !== null && typeof cancelAnimationFrame === 'function') {
            cancelAnimationFrame(this._pendingRafId);
        }
        this._pendingRafId = null;
        this._pendingStates = null;
        this._pendingIndex = 0;
    }

    flushUntilIndex(targetTopIndex: number): void {
        if (!this._pendingStates || this._pendingIndex >= this._pendingStates.length)
            return;

        const endIndex = Math.min(this._pendingStates.length, targetTopIndex + 1);
        if (endIndex <= this._pendingIndex)
            return;

        const nodes: Parent[] = [];
        for (let i = this._pendingIndex; i < endIndex; i++) {
            nodes.push(this._createTopLevelBlock(this._pendingStates[i]));
        }
        this._pendingIndex = endIndex;
        this.appendBatch(nodes);
        this._observeTopLevelBatch(nodes);

        if (this._pendingIndex >= this._pendingStates.length) {
            this.cancelPendingRender();
            this.muya.eventCenter.emit('scrollpage-render-complete');
            this._scheduleEvictSweep();
        }
    }

    flushPendingRender(): void {
        if (!this._pendingStates || this._pendingIndex >= this._pendingStates.length) {
            this.cancelPendingRender();
            return;
        }
        this.flushUntilIndex(this._pendingStates.length - 1);
    }

    private _scheduleNextChunk(epoch: number): void {
        const schedule = typeof requestAnimationFrame === 'function'
            ? requestAnimationFrame
            : (cb: () => void) => setTimeout(cb, 0) as unknown as number;

        this._pendingRafId = schedule(() => {
            this._pendingRafId = null;
            this._renderNextChunk(epoch);
        });
    }

    private _renderNextChunk(epoch: number): void {
        if (epoch !== this._renderEpoch || this.muya.isDestroyed || !this._pendingStates)
            return;

        const states = this._pendingStates;
        const nodes: Parent[] = [];
        const start = typeof performance !== 'undefined' ? performance.now() : Date.now();
        const budgetMs = this._isActivelyScrolling ? SCROLL_CHUNK_TIME_BUDGET_MS : CHUNK_TIME_BUDGET_MS;
        const minBlocks = this._isActivelyScrolling ? SCROLL_MIN_BLOCKS_PER_CHUNK : MIN_BLOCKS_PER_CHUNK;
        let count = 0;

        while (this._pendingIndex < states.length) {
            nodes.push(this._createTopLevelBlock(states[this._pendingIndex++]));
            count++;
            const elapsed = (typeof performance !== 'undefined' ? performance.now() : Date.now()) - start;
            if (count >= minBlocks && elapsed >= budgetMs)
                break;
        }

        this.appendBatch(nodes);
        this._observeTopLevelBatch(nodes);

        if (this._pendingIndex < states.length) {
            this._scheduleNextChunk(epoch);
        }
        else {
            this.cancelPendingRender();
            this.muya.eventCenter.emit('scrollpage-render-complete');
            this._scheduleEvictSweep();
        }
    }

    updateState(state: TState[]) {
        const { muya } = this;
        this.cancelPendingRender();
        this._teardownViewportWindow();
        // Empty scrollPage dom
        this.empty();

        const lengthHint = muya.editor?.jsonState?.lastContentLength;
        const useSegmented = typeof requestAnimationFrame === 'function'
            && shouldUseSegmentedRender(state, lengthHint);

        this._viewportWindowEnabled = useSegmented;

        if (!useSegmented) {
            this.appendBatch(
                state.map(block => this._createTopLevelBlock(block)),
            );
            return;
        }

        const initialNodes = state
            .slice(0, INITIAL_SYNC_BLOCK_COUNT)
            .map(block => this._createTopLevelBlock(block));
        this.appendBatch(initialNodes);
        this._setupViewportWindow();

        if (state.length > INITIAL_SYNC_BLOCK_COUNT) {
            this._pendingStates = state;
            this._pendingIndex = INITIAL_SYNC_BLOCK_COUNT;
            const epoch = ++this._renderEpoch;
            this._scheduleNextChunk(epoch);
        }
    }

    /**
     * Find the content block by the path
     * @param {Array} path
     */
    queryBlock(path: TBlockPath) {
        if (path.length === 0)
            return this;

        const p = path.shift() as number;
        const block = this.find(p) as Parent & { queryBlock: (p: TBlockPath) => Parent | Content | undefined };
        return block && path.length ? block.queryBlock(path) : block;
    }

    updateRefLinkAndImage(label: string) {
        const REG = buildReferenceLabelRegExp(label);

        this.breadthFirstTraverse((node) => {
            if (node.isContent() && REG.test(node.text))
                node.update();
        });
    }

    handleBlurFromContent(block: Content) {
        this._blurFocus.blur = block;
        requestAnimationFrame(this._updateActiveStatus);
    }

    handleFocusFromContent(block: Content) {
        this._blurFocus.focus = block;
        requestAnimationFrame(this._updateActiveStatus);
    }

    private _updateActiveStatus = () => {
        const { blur, focus } = this._blurFocus;

        if (blur == null && focus == null)
            return;

        let needBlurBlocks: Parent[] = [];
        let needFocusBlocks: Parent[] = [];
        let block;

        if (blur && focus) {
            needFocusBlocks = focus.getAncestors();
            block = blur.parent;
            while (block && block.isParent && block.isParent() && !needFocusBlocks.includes(block)) {
                needBlurBlocks.push(block);
                block = block.parent;
            }
        }
        else if (blur) {
            needBlurBlocks = blur.getAncestors();
        }
        else if (focus) {
            needFocusBlocks = focus.getAncestors();
        }

        if (needBlurBlocks.length) {
            needBlurBlocks.forEach((b) => {
                b.active = false;
            });
        }

        if (needFocusBlocks.length) {
            needFocusBlocks.forEach((b) => {
                b.active = true;
            });
        }

        this._blurFocus = {
            blur: null,
            focus: null,
        };
    };

    // Create a new paragraph if click the blank area in editor.
    private _clickHandler(event: Event) {
        if (!isMouseEvent(event) || !isHTMLElement(event.target))
            return;

        const target = event.target;

        if (target[BLOCK_DOM_PROPERTY] === this) {
            const lastChild = this.lastChild as Parent;
            const lastContentBlock = lastChild.lastContentInDescendant()!;
            const { clientY } = event;
            const lastChildDom = lastChild.domNode;
            const { bottom } = lastChildDom!.getBoundingClientRect();

            if (clientY > bottom) {
                if (
                    lastChild.blockName === 'paragraph'
                    && lastContentBlock.text === ''
                ) {
                    lastContentBlock.setCursor(0, 0);
                }
                else {
                    const state = {
                        name: 'paragraph',
                        text: '',
                    };
                    const newNode = ScrollPage.loadBlock(state.name).create(
                        this.muya,
                        state,
                    );
                    this.append(newNode, 'user');
                    const cursorBlock = newNode.lastContentInDescendant();
                    cursorBlock.setCursor(0, 0, true);
                }
            }
        }
    }
}
