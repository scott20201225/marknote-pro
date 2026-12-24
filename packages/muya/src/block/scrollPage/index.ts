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
const VIEWPORT_HALF_BUFFER_SCREENS = 10;
const VIEWPORT_WINDOW_SHIFT_SCREENS = 5;
const EVICT_BATCH_LIMIT = 40;
const EVICT_TIME_BUDGET_MS = 5;
const EVICT_MIN_PER_FRAME = 4;
const MID_SCROLL_EVICT_THRESHOLD = 600;
const HYDRATE_SYNC_FAST_COUNT = 8;
const HYDRATE_TIME_BUDGET_MS = 6;
const HYDRATE_MIN_PER_FRAME = 6;
const SCROLL_HYDRATE_TIME_BUDGET_MS = 5;
const SCROLL_HYDRATE_MIN_PER_FRAME = 5;
const SCROLL_HYDRATE_NEAR_SCREENS = 1;
const SCROLL_EVICT_TIME_BUDGET_MS = 2;
const SCROLL_EVICT_MIN_PER_FRAME = 2;
const VIEWPORT_RESIZE_REBUILD_DELTA_PX = 80;
const VIEWPORT_WIDTH_INVALIDATE_DELTA_PX = 40;
const OBSERVE_HEADROOM_SCREENS = 2;
const OBSERVE_RETIRE_EXTRA_SCREENS = 1;
const OBSERVE_JUMP_REBUILD_SCREENS = 3;
const OBSERVE_FALLBACK_RETRY_INTERVAL_MS = 500;
const NORMAL_SCROLL_INPUT_TTL_MS = 300;

export type ScrollSource = 'normal' | 'toc' | 'programmatic' | 'scrollbar';

interface PendingHydrateInfo {
    inViewport: boolean;
    measured: boolean;
    top: number;
    bottom: number;
    height: number;
    width: number;
    scrollTop: number;
    rootTop: number;
}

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
    private _viewportObserverRoot: HTMLElement | null = null;
    private _viewportObserverMargin: string | null = null;
    private _viewportResizeObserver: ResizeObserver | null = null;
    private _lastViewportHeight = 0;
    private _lastViewportWidth = 0;
    private _windowTopPx = 0;
    private _windowBottomPx = 0;
    private _windowAnchorScreen = 0;
    private _wholeDocumentRetained = false;
    private _windowShiftCheckFromContent = false;
    private _lastMeasuredScrollHeight = 0;
    private _observedBlocks = new Set<Parent>();
    private _observedFirst: Parent | null = null;
    private _observedLast: Parent | null = null;
    private _lastObservedScrollTop = 0;
    private _lastScrollAnchorBlock: Parent | null = null;
    private _topBlocksCache: Parent[] | null = null;
    private _topBlockIndexCache: Map<Parent, number> | null = null;
    private _topBlocksVersion = -1;
    private _coarseWindowFallback = false;
    private _coarseFallbackRetryAt = 0;
    private _observeRefreshRafId: number | null = null;
    private _pendingEvictBlocks = new Set<Parent>();
    private _pendingHydrateBlocks = new Map<Parent, PendingHydrateInfo>();
    private _dehydratedBlocks = new Map<Parent, string>();
    private _evictRafId: number | null = null;
    private _hydrateRafId: number | null = null;
    private _evictScrollTimer: ReturnType<typeof setTimeout> | null = null;
    private _scrollEl: HTMLElement | null = null;
    private _scrollIdleHandler: (() => void) | null = null;
    private _scrollSourceIntent: ScrollSource = 'normal';
    private _scrollSourceIntentUntil = 0;
    private _lastNormalInputAt = 0;
    private _scrollbarDragging = false;
    private _scrollInputHandlers: {
        scrollEl: HTMLElement;
        onWheel: () => void;
        onTouch: () => void;
        onKeyDown: (event: KeyboardEvent) => void;
        onPointerDown: (event: PointerEvent) => void;
        onPointerUp: () => void;
    } | null = null;
    private _isActivelyScrolling = false;
    private _copyLockCount = 0;
    private _selectionChangeHandler: (() => void) | null = null;
    private _jsonChangeHandler: (() => void) | null = null;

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

    isActivelyScrolling(): boolean {
        return this._isActivelyScrolling;
    }

    getCurrentViewportStartIndex(): number {
        if (this._lastScrollAnchorBlock && this._lastScrollAnchorBlock.parent === this) {
            const idx = this._getTopBlockIndex(this._lastScrollAnchorBlock);
            if (idx != null && idx >= 0)
                return idx;
        }
        if (this._observedFirst && this._observedFirst.parent === this) {
            const idx = this._getTopBlockIndex(this._observedFirst);
            if (idx != null && idx >= 0)
                return idx;
        }
        return 0;
    }

    shouldUseCompactPrewarmWindow(): boolean {
        if (!this._isActivelyScrolling)
            return false;
        if (this._scrollbarDragging)
            return true;
        const source = this._getEffectiveScrollSource();
        return source === 'toc' || source === 'programmatic';
    }

    markScrollIntent(source: ScrollSource, durationMs = 600): void {
        const now = this._sourceNow();
        this._scrollSourceIntent = source;
        if (source !== 'scrollbar') {
            this._scrollbarDragging = false;
        }
        if (source === 'normal') {
            this._lastNormalInputAt = now;
            this._scrollSourceIntentUntil = 0;
        }
        else {
            this._scrollSourceIntentUntil = now + Math.max(0, durationMs);
        }
    }

    private _sourceNow(): number {
        return typeof performance !== 'undefined' ? performance.now() : Date.now();
    }

    private _markNormalScrollInput(): void {
        const now = this._sourceNow();
        this._lastNormalInputAt = now;
        this._scrollSourceIntent = 'normal';
        this._scrollSourceIntentUntil = 0;
        // Native scrollbar pointerup can be swallowed by Chromium/macOS overlay
        // scrollbars; any normal wheel/touch/key input definitively ends the drag.
        this._scrollbarDragging = false;
    }

    private _getEffectiveScrollSource(): ScrollSource {
        if (this._scrollbarDragging)
            return 'scrollbar';
        const now = this._sourceNow();
        if (now < this._scrollSourceIntentUntil)
            return this._scrollSourceIntent;
        if (now - this._lastNormalInputAt <= NORMAL_SCROLL_INPUT_TTL_MS)
            return 'normal';
        return 'scrollbar';
    }

    private _attachScrollSourceListeners(scrollEl: HTMLElement): void {
        if (this._scrollInputHandlers || typeof window === 'undefined')
            return;

        const onWheel = () => this._markNormalScrollInput();
        const onTouch = () => this._markNormalScrollInput();
        const onKeyDown = (event: KeyboardEvent) => {
            if (
                event.key === 'ArrowUp'
                || event.key === 'ArrowDown'
                || event.key === 'PageUp'
                || event.key === 'PageDown'
                || event.key === 'Home'
                || event.key === 'End'
                || event.key === ' '
            ) {
                this._markNormalScrollInput();
            }
        };
        const onPointerDown = (event: PointerEvent) => {
            if (event.button !== 0)
                return;
            const rect = scrollEl.getBoundingClientRect();
            if (rect.width <= 0 || scrollEl.scrollHeight <= scrollEl.clientHeight)
                return;
            const x = event.clientX - rect.left;
            const scrollbarWidth = Math.max(6, scrollEl.offsetWidth - scrollEl.clientWidth);
            if (x >= scrollEl.clientWidth - 1 && x <= scrollEl.clientWidth + scrollbarWidth + 2) {
                this._scrollbarDragging = true;
                this._scrollSourceIntent = 'scrollbar';
                this._scrollSourceIntentUntil = this._sourceNow() + 1000;
            }
        };
        const onPointerUp = () => {
            if (!this._scrollbarDragging)
                return;
            this._scrollbarDragging = false;
            this._scrollSourceIntent = 'scrollbar';
            this._scrollSourceIntentUntil = this._sourceNow() + 500;
        };

        window.addEventListener('wheel', onWheel, { passive: true });
        scrollEl.addEventListener('touchstart', onTouch, { passive: true });
        scrollEl.addEventListener('touchmove', onTouch, { passive: true });
        window.addEventListener('keydown', onKeyDown, true);
        scrollEl.addEventListener('pointerdown', onPointerDown, true);
        window.addEventListener('pointerup', onPointerUp, true);
        window.addEventListener('pointercancel', onPointerUp, true);
        window.addEventListener('blur', onPointerUp);

        this._scrollInputHandlers = {
            scrollEl,
            onWheel,
            onTouch,
            onKeyDown,
            onPointerDown,
            onPointerUp,
        };
    }

    private _detachScrollSourceListeners(): void {
        const handlers = this._scrollInputHandlers;
        if (!handlers)
            return;
        if (typeof window !== 'undefined') {
            window.removeEventListener('wheel', handlers.onWheel);
            window.removeEventListener('keydown', handlers.onKeyDown, true);
            window.removeEventListener('pointerup', handlers.onPointerUp, true);
            window.removeEventListener('pointercancel', handlers.onPointerUp, true);
            window.removeEventListener('blur', handlers.onPointerUp);
        }
        handlers.scrollEl.removeEventListener('touchstart', handlers.onTouch);
        handlers.scrollEl.removeEventListener('touchmove', handlers.onTouch);
        handlers.scrollEl.removeEventListener('pointerdown', handlers.onPointerDown, true);
        this._scrollInputHandlers = null;
    }

    private _setActivelyScrolling(active: boolean): void {
        if (this._isActivelyScrolling === active)
            return;
        this._isActivelyScrolling = active;
        if (!this.muya.isDestroyed) {
            this.muya.eventCenter.emit('scrollpage-scroll-state', { active });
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

    private _invalidateTopBlocksCache(): void {
        this._topBlocksCache = null;
        this._topBlockIndexCache = null;
        this._topBlocksVersion = -1;
    }

    private _getTopBlocks(): Parent[] {
        if (this._topBlocksCache && this._topBlocksVersion === this.children.version)
            return this._topBlocksCache;

        const blocks = Array.from(this.children.iterator()) as Parent[];
        const indexByBlock = new Map<Parent, number>();
        for (let i = 0; i < blocks.length; i++) {
            indexByBlock.set(blocks[i], i);
        }
        this._topBlocksCache = blocks;
        this._topBlockIndexCache = indexByBlock;
        this._topBlocksVersion = this.children.version;
        return blocks;
    }

    private _getTopBlockIndex(block: Parent): number | undefined {
        this._getTopBlocks();
        return this._topBlockIndexCache?.get(block);
    }

    private _updateTopBlocksCacheAfterReplace(oldBlock: Parent, fresh: Parent): void {
        if (!this._topBlocksCache || !this._topBlockIndexCache)
            return;

        const idx = this._topBlockIndexCache.get(oldBlock);
        if (idx == null || this._topBlocksCache[idx] !== oldBlock) {
            this._invalidateTopBlocksCache();
            return;
        }
        this._topBlocksCache[idx] = fresh;
        this._topBlockIndexCache.delete(oldBlock);
        this._topBlockIndexCache.set(fresh, idx);
        this._topBlocksVersion = this.children.version;
        if (this._lastScrollAnchorBlock === oldBlock)
            this._lastScrollAnchorBlock = fresh;
    }

    protected override appendBatch(nodes: Parent[]): void {
        const versionBefore = this.children.version;
        super.appendBatch(nodes);
        if (nodes.length === 0)
            return;
        if (this._topBlocksCache && this._topBlocksVersion === versionBefore) {
            for (const node of nodes) {
                this._topBlockIndexCache?.set(node, this._topBlocksCache.length);
                this._topBlocksCache.push(node);
            }
            this._topBlocksVersion = this.children.version;
        }
        else {
            this._invalidateTopBlocksCache();
        }
    }

    private _findScrollAnchorBinary(viewTop: number): {
        index: number;
        block: Parent;
        topBefore: number;
    } | null {
        const blocks = this._getTopBlocks();
        const len = blocks.length;
        if (len === 0)
            return null;

        const getRectAt = (idx: number): DOMRect | null => {
            const rect = blocks[idx]?.domNode?.getBoundingClientRect();
            return rect && rect.height > 0 ? rect : null;
        };
        const mid = len >> 1;
        const midRect = getRectAt(mid);
        if (midRect) {
            let lo = 0;
            let hi = len - 1;
            let candidateIdx = -1;
            let candidateTop = 0;

            while (lo <= hi) {
                const idx = (lo + hi) >> 1;
                const rect = idx === mid ? midRect : getRectAt(idx);
                if (!rect) {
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
                            const index = this._getTopBlockIndex(block) ?? i;
                            this._lastScrollAnchorBlock = block;
                            return { index, block, topBefore: candidateTop };
                        }
                        const rect = getRectAt(i);
                        if (rect) {
                            const index = this._getTopBlockIndex(block) ?? i;
                            this._lastScrollAnchorBlock = block;
                            return { index, block, topBefore: rect.top };
                        }
                    }
                }
                const fallbackBlock = blocks[candidateIdx];
                if (fallbackBlock) {
                    const index = this._getTopBlockIndex(fallbackBlock) ?? candidateIdx;
                    this._lastScrollAnchorBlock = fallbackBlock;
                    return { index, block: fallbackBlock, topBefore: candidateTop };
                }
            }
        }

        let anchorIndex = -1;
        let anchorBlock: Parent | null = null;
        let anchorTopBefore = 0;
        for (let i = 0; i < len; i++) {
            const block = blocks[i];
            const rect = getRectAt(i);
            if (rect && rect.bottom > viewTop + 1) {
                anchorIndex = i;
                anchorBlock = block;
                anchorTopBefore = rect.top;
                if (!this._dehydratedBlocks.has(block))
                    break;
            }
        }
        if (!anchorBlock || anchorIndex < 0)
            return null;
        const index = this._getTopBlockIndex(anchorBlock) ?? anchorIndex;
        this._lastScrollAnchorBlock = anchorBlock;
        return { index, block: anchorBlock, topBefore: anchorTopBefore };
    }

    private _findScrollAnchor(scrollEl: HTMLElement, viewTop: number): {
        index: number;
        block: Parent;
        topBefore: number;
    } | null {
        if (this.children.length === 0)
            return null;

        const getRect = (block: Parent | null): DOMRect | null => {
            if (!block || block.parent !== this)
                return null;
            const rect = block.domNode?.getBoundingClientRect();
            return rect && rect.height > 0 ? rect : null;
        };
        const height = this._lastViewportHeight || scrollEl.clientHeight || 800;

        let start: Parent | null = null;
        let startRect: DOMRect | null = null;
        const lastAnchor = this._lastScrollAnchorBlock;
        if (lastAnchor && lastAnchor.parent === this) {
            const rect = getRect(lastAnchor);
            if (rect && rect.bottom >= viewTop - height * 2 && rect.top <= viewTop + height * 2) {
                start = lastAnchor;
                startRect = rect;
            }
        }
        if (!start) {
            if (this._observedFirst && this._observedFirst.parent === this)
                start = this._observedFirst;
            else
                start = (this.children.head as Parent | null);
        }
        if (!start)
            return null;

        let cur: Parent | null = start;
        let curRect: DOMRect | null = startRect ?? getRect(cur);
        if (curRect && (curRect.bottom < viewTop - height * 2 || curRect.top > viewTop + height * 2)) {
            const binaryAnchor = this._findScrollAnchorBinary(viewTop);
            if (binaryAnchor)
                return binaryAnchor;
        }

        // If the cached start is below the viewport (e.g. scrolling upward),
        // walk backward locally to the first block crossing the viewport top.
        if (curRect && curRect.bottom > viewTop + 1) {
            let prev = cur.prev as Parent | null;
            while (prev && prev.parent === this) {
                const rect = getRect(prev);
                if (rect) {
                    if (rect.bottom <= viewTop + 1)
                        break;
                    cur = prev;
                    curRect = rect;
                }
                prev = prev.prev as Parent | null;
            }
        }

        // Walk forward from the nearby coarse-window block until the viewport top.
        while (cur) {
            const rect = curRect ?? getRect(cur);
            if (rect && rect.bottom > viewTop + 1) {
                curRect = rect;
                break;
            }
            cur = cur.next as Parent | null;
            curRect = null;
        }
        if (!cur)
            return null;

        let anchor: Parent | null = cur;
        let anchorRect: DOMRect | null = curRect;
        while (anchor) {
            const rect = anchorRect ?? getRect(anchor);
            if (rect && !this._dehydratedBlocks.has(anchor)) {
                const index = this._getTopBlockIndex(anchor);
                this._lastScrollAnchorBlock = anchor;
                return { index: index ?? -1, block: anchor, topBefore: rect.top };
            }
            anchor = anchor.next as Parent | null;
            anchorRect = null;
        }
        return null;
    }

    private _withScrollAnchorPreserved(fn: () => void): void {
        const scrollEl = this._getScrollContainer();
        if (!scrollEl || scrollEl.scrollTop <= 0) {
            fn();
            return;
        }

        const viewTop = scrollEl.getBoundingClientRect().top;
        const anchor = this._findScrollAnchor(scrollEl, viewTop);

        fn();

        if (anchor) {
            const cached = anchor.index >= 0 ? this._getTopBlocks()[anchor.index] : null;
            const anchorDom = anchor.block.parent === this && anchor.block.domNode?.isConnected
                ? anchor.block.domNode
                : cached?.domNode;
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

    private _getViewportWindowHalfScreens(): number {
        const configured = this.muya?.options?.viewportWindowHalfScreens;
        return typeof configured === 'number' && Number.isFinite(configured) && configured > 0
            ? Math.floor(configured)
            : VIEWPORT_HALF_BUFFER_SCREENS;
    }

    private _getViewportWindowShiftScreens(): number {
        const half = this._getViewportWindowHalfScreens();
        const configured = this.muya?.options?.viewportWindowShiftScreens;
        const requested = typeof configured === 'number' && Number.isFinite(configured) && configured > 0
            ? Math.floor(configured)
            : VIEWPORT_WINDOW_SHIFT_SCREENS;
        // Keep the step within the retained buffer so the viewport can never
        // scroll past the observed window before the next shift.
        return Math.max(1, Math.min(half, requested));
    }

    private _documentFitsFullRetentionWindow(root: HTMLElement | null): boolean {
        if (!root)
            return false;
        const height = root.clientHeight || this._lastViewportHeight || 0;
        const scrollHeight = root.scrollHeight || 0;
        if (height <= 0 || scrollHeight <= 0)
            return false;
        return scrollHeight <= height * (this._getViewportWindowHalfScreens() * 2 + 1);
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
        const half = this._getViewportWindowHalfScreens();

        return {
            height,
            topScreens: half,
            bottomScreens: half,
            topPx: Math.round(height * half),
            bottomPx: Math.round(height * half),
        };
    }

    private _syncWindowMarginIfNeeded(root: HTMLElement, fromContentChange = false): void {
        if (!this._viewportWindowEnabled || !this.muya?.domNode || this.muya.isDestroyed)
            return;

        const fitsFull = this._documentFitsFullRetentionWindow(root);
        if (fitsFull !== this._wholeDocumentRetained) {
            this._createViewportObserver(root, !fitsFull);
            if (this._pendingEvictBlocks.size > 0)
                this._scheduleEvictSweep();
            return;
        }
        if (fitsFull)
            return;
        const height = root.clientHeight || this._lastViewportHeight || 800;
        const currentScreen = Math.max(0, root.scrollTop || 0) / height;
        if (this._coarseWindowFallback) {
            if (this._tryRecoverCoarseWindow(root))
                return;
            // Geometry is still unavailable (e.g. a hidden editor). Keep the
            // anchor aligned so recovery starts near the current viewport.
            if (Math.abs(currentScreen - this._windowAnchorScreen) >= this._getViewportWindowShiftScreens())
                this._windowAnchorScreen = currentScreen;
            return;
        }

        if (fromContentChange) {
            const scrollHeight = root.scrollHeight || 0;
            const lastScrollHeight = this._lastMeasuredScrollHeight;
            this._lastMeasuredScrollHeight = scrollHeight;
            // Large single-edit content shifts (deleting/pasting many screens)
            // move previously dehydrated blocks far enough that the scroll
            // anchor alone would not trigger a window rebuild.
            if (height > 0 && lastScrollHeight > 0 && Math.abs(scrollHeight - lastScrollHeight) >= height) {
                this._createViewportObserver(root);
                if (this._pendingEvictBlocks.size > 0)
                    this._scheduleEvictSweep();
                return;
            }
        }

        // Only shift the retained window after scrolling a full 5-screen step.
        // Between shifts the observer set stays stable and the bottom/top buffer
        // naturally shrinks from 10 to 5 screens before the next async prebuild.
        if (Math.abs(currentScreen - this._windowAnchorScreen) >= this._getViewportWindowShiftScreens()) {
            this._createViewportObserver(root);
            if (this._pendingEvictBlocks.size > 0)
                this._scheduleEvictSweep();
        }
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

        if (this.muya.eventCenter?.on && !this._jsonChangeHandler) {
            this._jsonChangeHandler = () => {
                if (this.muya.isDestroyed || !this._viewportWindowEnabled)
                    return;
                const root = this._getScrollContainer() || this.muya.domNode;
                if (root)
                    this._scheduleWindowShiftCheck(root, true);
            };
            this.muya.eventCenter.on('json-change', this._jsonChangeHandler);
        }

        const scrollEl = this._getScrollContainer();
        if (scrollEl && !this._scrollIdleHandler) {
            this._lastObservedScrollTop = Math.max(0, scrollEl.scrollTop || 0);
            this._scrollIdleHandler = () => {
                this._setActivelyScrolling(true);
                this._scheduleWindowShiftCheck(scrollEl);
                if (this._evictScrollTimer !== null) {
                    clearTimeout(this._evictScrollTimer);
                }
                this._evictScrollTimer = setTimeout(() => {
                    this._evictScrollTimer = null;
                    this._setActivelyScrolling(false);
                    if (!this._scrollbarDragging) {
                        this._scrollSourceIntent = 'normal';
                        this._scrollSourceIntentUntil = 0;
                    }
                    // The rAF shift check handles 5-screen window moves while scrolling;
                    // this idle pass aligns the final scroll position and schedules work
                    // after scrolling has stopped.
                    this._syncWindowMarginIfNeeded(scrollEl);
                    if (!this.muya.isDestroyed && this._viewportWindowEnabled && this._pendingHydrateBlocks.size > 0) {
                        this._scheduleHydrateSweep();
                    }
                    if (!this.muya.isDestroyed && this._viewportWindowEnabled && !this._hasDehydrationLock() && this._pendingEvictBlocks.size > 0) {
                        this._scheduleEvictSweep();
                    }
                }, 120);
            };
            scrollEl.addEventListener('scroll', this._scrollIdleHandler, { passive: true });
            this._attachScrollSourceListeners(scrollEl);
        }
    }

    private _createViewportObserver(root: HTMLElement, forceQueueAllOutside = false): void {
        if (!this._viewportWindowEnabled || typeof IntersectionObserver === 'undefined')
            return;

        const fitsFull = this._documentFitsFullRetentionWindow(root);
        const wasRetained = this._wholeDocumentRetained;
        this._wholeDocumentRetained = fitsFull;
        if (wasRetained && !fitsFull)
            forceQueueAllOutside = true;
        const previousObserved = Array.from(this._observedBlocks);
        const { topPx, bottomPx, height } = this._getViewportMargins(root);
        const rootMargin = `${topPx}px 0px ${bottomPx}px 0px`;
        const canReuseObserver = Boolean(
            this._viewportObserver
            && this._viewportObserverRoot === root
            && this._viewportObserverMargin === rootMargin,
        );
        if (!canReuseObserver) {
            this._viewportObserver?.disconnect();
            this._viewportObserver = null;
            this._viewportObserverRoot = null;
            this._viewportObserverMargin = null;
            this._observedBlocks.clear();
            this._observedFirst = null;
            this._observedLast = null;
        }
        this._windowTopPx = topPx;
        this._windowBottomPx = bottomPx;
        this._windowAnchorScreen = height > 0
            ? Math.max(0, root.scrollTop || 0) / height
            : 0;
        this._lastMeasuredScrollHeight = root.scrollHeight || 0;
        if (fitsFull)
            this._pendingEvictBlocks.clear();

        if (!canReuseObserver) {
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
                                const scrollTop = scrollEl ? Math.max(0, scrollEl.scrollTop || 0) : 0;
                                const hasGeometry = Boolean(
                                    rect
                                    && scrollRect
                                    && (rect.height > 0 || rect.width > 0),
                                );
                                const inViewport = hasGeometry && rect
                                    ? rect.bottom >= viewTop - 40 && rect.top <= viewBottom + 40
                                    : true;
                                this._pendingHydrateBlocks.set(block, hasGeometry && rect && scrollRect
                                    ? {
                                        inViewport,
                                        measured: true,
                                        top: rect.top,
                                        bottom: rect.bottom,
                                        height: rect.height,
                                        width: rect.width,
                                        scrollTop,
                                        rootTop: scrollRect.top,
                                    }
                                    : {
                                        inViewport,
                                        measured: false,
                                        top: 0,
                                        bottom: 0,
                                        height: 0,
                                        width: 0,
                                        scrollTop: 0,
                                        rootTop: 0,
                                    });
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
                    rootMargin,
                },
            );
            this._viewportObserverRoot = root;
            this._viewportObserverMargin = rootMargin;
        }

        if (this._viewportObserver) {
            this._rebuildObservedWindow(root, previousObserved, forceQueueAllOutside);
            if (fitsFull && this._dehydratedBlocks.size > 0)
                this.ensureAllHydrated();
            if (this._pendingEvictBlocks.size > 0 && !this._wholeDocumentRetained)
                this._scheduleEvictSweep();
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

    private _observeBlock(block: Parent): void {
        if (!this._viewportObserver || this._observedBlocks.has(block))
            return;
        const dom = block.domNode;
        if (!dom)
            return;
        this._viewportObserver.observe(dom);
        this._observedBlocks.add(block);
    }

    private _queueEvictIfEligible(block: Parent): void {
        if (this._wholeDocumentRetained)
            return;
        if (block.parent !== this || this._dehydratedBlocks.has(block))
            return;
        const activeOutMost = this.muya.editor?.activeContentBlock?.outMostBlock ?? null;
        const menuOutMost = this.muya.editor?.contextMenuAnchor?.outMostBlock ?? null;
        if (block !== activeOutMost && block !== menuOutMost)
            this._pendingEvictBlocks.add(block);
    }

    private _unobserveBlock(block: Parent): void {
        if (!this._observedBlocks.has(block))
            return;
        const dom = block.domNode;
        if (dom)
            this._viewportObserver?.unobserve(dom);
        this._observedBlocks.delete(block);
        this._pendingHydrateBlocks.delete(block);
        this._queueEvictIfEligible(block);
    }

    private _getCoarseWindowBounds(root: HTMLElement): { top: number; bottom: number; height: number } {
        const rect = root.getBoundingClientRect();
        const height = root.clientHeight || this._lastViewportHeight || 800;
        const headroom = Math.round(height * OBSERVE_HEADROOM_SCREENS);
        return {
            top: rect.top - this._windowTopPx - headroom,
            bottom: rect.bottom + this._windowBottomPx + headroom,
            height,
        };
    }

    private _isMeasurableRect(rect: DOMRect | null | undefined): rect is DOMRect {
        return !!rect && (rect.height > 0 || rect.width > 0);
    }

    private _findCoarseWindowRange(
        blocks: Parent[],
        coarseTop: number,
        coarseBottom: number,
    ): { start: number; end: number } | null {
        const len = blocks.length;
        if (len === 0)
            return null;

        const rectCache = new Map<number, DOMRect | null>();
        const getMeasuredRect = (idx: number): DOMRect | null => {
            if (rectCache.has(idx))
                return rectCache.get(idx) ?? null;
            const rect = blocks[idx]?.domNode?.getBoundingClientRect() ?? null;
            const measured = this._isMeasurableRect(rect) ? rect : null;
            rectCache.set(idx, measured);
            return measured;
        };
        const findMeasuredProbe = (
            idx: number,
            lo: number,
            hi: number,
        ): { index: number; rect: DOMRect } | null => {
            const direct = getMeasuredRect(idx);
            if (direct)
                return { index: idx, rect: direct };
            for (let offset = 1; idx - offset >= lo || idx + offset <= hi; offset++) {
                if (idx - offset >= lo) {
                    const left = getMeasuredRect(idx - offset);
                    if (left)
                        return { index: idx - offset, rect: left };
                }
                if (idx + offset <= hi) {
                    const right = getMeasuredRect(idx + offset);
                    if (right)
                        return { index: idx + offset, rect: right };
                }
            }
            return null;
        };

        // If no block has any layout geometry at all (e.g. zero-height test DOM),
        // keep the safe full-observation fallback.
        if (!findMeasuredProbe(len >> 1, 0, len - 1))
            return null;

        let lo = 0;
        let hi = len - 1;
        let start = len;
        while (lo <= hi) {
            const idx = (lo + hi) >> 1;
            const probe = findMeasuredProbe(idx, lo, hi);
            if (!probe) {
                start = Math.min(start, lo);
                break;
            }
            if (probe.rect.bottom >= coarseTop) {
                start = probe.index;
                hi = probe.index - 1;
            }
            else {
                lo = probe.index + 1;
            }
        }
        if (start >= len)
            return null;

        lo = 0;
        hi = len - 1;
        let end = -1;
        while (lo <= hi) {
            const idx = (lo + hi) >> 1;
            const probe = findMeasuredProbe(idx, lo, hi);
            if (!probe) {
                end = Math.max(end, hi);
                break;
            }
            if (probe.rect.top <= coarseBottom) {
                end = probe.index;
                lo = probe.index + 1;
            }
            else {
                hi = probe.index - 1;
            }
        }
        if (end < start)
            return null;
        return { start, end };
    }

    private _hasMeasurableViewportGeometry(root: HTMLElement): boolean {
        const rootRect = root.getBoundingClientRect();
        const height = root.clientHeight || rootRect.height;
        const width = root.clientWidth || rootRect.width;
        if (height <= 0 && width <= 0)
            return false;

        const head = this.children.head as Parent | null;
        const tail = this.children.tail as Parent | null;
        if (this._isMeasurableRect(head?.domNode?.getBoundingClientRect())
            || this._isMeasurableRect(tail?.domNode?.getBoundingClientRect())) {
            return true;
        }

        // Head/tail may be hidden while other blocks are laid out; sample the
        // observed set (which contains all blocks in full-observation fallback).
        let checked = 0;
        for (const block of this._observedBlocks) {
            if (this._isMeasurableRect(block.domNode?.getBoundingClientRect()))
                return true;
            if (++checked >= 8)
                break;
        }
        return false;
    }

    private _tryRecoverCoarseWindow(root: HTMLElement): boolean {
        const now = typeof performance !== 'undefined' ? performance.now() : Date.now();
        if (now < this._coarseFallbackRetryAt)
            return false;
        this._coarseFallbackRetryAt = now + OBSERVE_FALLBACK_RETRY_INTERVAL_MS;
        if (!this._hasMeasurableViewportGeometry(root))
            return false;
        this._rebuildObservedWindow(root);
        if (this._coarseWindowFallback)
            return false;
        const height = root.clientHeight || this._lastViewportHeight || 0;
        if (height > 0)
            this._windowAnchorScreen = Math.max(0, root.scrollTop || 0) / height;
        this._lastMeasuredScrollHeight = root.scrollHeight || 0;
        if (this._pendingEvictBlocks.size > 0 && !this._wholeDocumentRetained)
            this._scheduleEvictSweep();
        return true;
    }

    private _rebuildObservedWindow(
        root: HTMLElement,
        previousObserved: Parent[] = Array.from(this._observedBlocks),
        forceQueueAllOutside = false,
    ): void {
        if (!this._viewportObserver)
            return;
        const bounds = this._getCoarseWindowBounds(root);
        const blocks = this._getTopBlocks();
        this._lastObservedScrollTop = Math.max(0, root.scrollTop || 0);
        const range = this._findCoarseWindowRange(blocks, bounds.top, bounds.bottom);
        if (!range) {
            // Geometry unavailable (e.g. zero-height test DOM): keep legacy full observation.
            this._coarseWindowFallback = true;
            this._pendingEvictBlocks.clear();
            for (const block of Array.from(this._observedBlocks)) {
                if (block.domNode)
                    this._viewportObserver.unobserve(block.domNode);
            }
            this._observedBlocks.clear();
            for (const block of blocks)
                this._observeBlock(block);
            this._observedFirst = blocks[0] ?? null;
            this._observedLast = blocks[blocks.length - 1] ?? null;
            return;
        }
        this._coarseWindowFallback = false;
        this._coarseFallbackRetryAt = 0;

        const desired = new Set<Parent>();
        for (let i = range.start; i <= range.end; i++)
            desired.add(blocks[i]);

        // Blocks inside the new window must not be evicted by a stale pending entry.
        for (const block of desired)
            this._pendingEvictBlocks.delete(block);

        // Only blocks that were observed in the previous window can have been
        // hydrated offscreen; queue just those instead of scanning every block.
        for (const block of previousObserved) {
            if (desired.has(block) && block.parent === this)
                continue;
            if (this._observedBlocks.has(block))
                this._unobserveBlock(block);
            else
                this._queueEvictIfEligible(block);
        }

        // Initial window setup (or transition out of whole-document retention):
        // queue hydrated blocks outside the coarse window that never went through
        // the observer yet (at most the initial sync batch).
        if (forceQueueAllOutside || (previousObserved.length === 0 && this._pendingEvictBlocks.size === 0)) {
            for (const block of blocks) {
                if (!desired.has(block))
                    this._queueEvictIfEligible(block);
            }
        }

        for (let i = range.start; i <= range.end; i++)
            this._observeBlock(blocks[i]);
        this._observedFirst = blocks[range.start] ?? null;
        this._observedLast = blocks[range.end] ?? null;
    }

    private _scheduleWindowShiftCheck(scrollEl: HTMLElement, fromContentChange = false): void {
        if (fromContentChange)
            this._windowShiftCheckFromContent = true;
        if (this._observeRefreshRafId !== null)
            return;
        const schedule = typeof requestAnimationFrame === 'function'
            ? requestAnimationFrame
            : (cb: () => void) => setTimeout(cb, 0) as unknown as number;

        this._observeRefreshRafId = schedule(() => {
            this._observeRefreshRafId = null;
            const fromContent = this._windowShiftCheckFromContent;
            this._windowShiftCheckFromContent = false;
            if (!this.muya.isDestroyed && this._viewportWindowEnabled && this._viewportObserver)
                this._syncWindowMarginIfNeeded(scrollEl, fromContent);
        });
    }

    private _refreshObservedWindow(scrollEl: HTMLElement): void {
        if (!this._viewportWindowEnabled || !this._viewportObserver || this.muya.isDestroyed)
            return;
        if (this._coarseWindowFallback) {
            this._tryRecoverCoarseWindow(scrollEl);
            return;
        }
        const height = this._lastViewportHeight || scrollEl.clientHeight || 800;
        const scrollTop = Math.max(0, scrollEl.scrollTop || 0);
        const jump = Math.abs(scrollTop - this._lastObservedScrollTop);
        const hasValidObservedWindow = Boolean(
            this._observedFirst
            && this._observedLast
            && this._observedFirst.parent === this
            && this._observedLast.parent === this,
        );
        const bounds = this._getCoarseWindowBounds(scrollEl);
        if (
            !hasValidObservedWindow
            || jump > Math.round(height * OBSERVE_JUMP_REBUILD_SCREENS)
        ) {
            this._rebuildObservedWindow(scrollEl);
            return;
        }

        let last: Parent | null = this._observedLast;
        while (last) {
            const next = last.next as Parent | null;
            if (!next || next.parent !== this)
                break;
            const dom = next.domNode;
            if (!dom)
                break;
            const rect = dom.getBoundingClientRect();
            if (!rect)
                break;
            if (rect.height <= 0 && rect.width <= 0) {
                this._observeBlock(next);
                last = next;
                continue;
            }
            if (rect.top > bounds.bottom)
                break;
            this._observeBlock(next);
            last = next;
        }
        this._observedLast = last;

        let first: Parent | null = this._observedFirst;
        while (first) {
            const prev = first.prev as Parent | null;
            if (!prev || prev.parent !== this)
                break;
            const dom = prev.domNode;
            if (!dom)
                break;
            const rect = dom.getBoundingClientRect();
            if (!rect)
                break;
            if (rect.height <= 0 && rect.width <= 0) {
                this._observeBlock(prev);
                first = prev;
                continue;
            }
            if (rect.bottom < bounds.top)
                break;
            this._observeBlock(prev);
            first = prev;
        }
        this._observedFirst = first;

        const retireMargin = Math.round(bounds.height * OBSERVE_RETIRE_EXTRA_SCREENS);
        const retireTop = bounds.top - retireMargin;
        const retireBottom = bounds.bottom + retireMargin;
        let curFirst: Parent | null = this._observedFirst;
        while (curFirst) {
            const rect = curFirst.domNode?.getBoundingClientRect();
            if (!rect || rect.bottom >= retireTop)
                break;
            const next = curFirst.next as Parent | null;
            this._unobserveBlock(curFirst);
            curFirst = next && next.parent === this ? next : null;
        }
        this._observedFirst = curFirst;
        let curLast: Parent | null = this._observedLast;
        while (curLast) {
            const rect = curLast.domNode?.getBoundingClientRect();
            if (!rect || rect.top <= retireBottom)
                break;
            const prev = curLast.prev as Parent | null;
            this._unobserveBlock(curLast);
            curLast = prev && prev.parent === this ? prev : null;
        }
        this._observedLast = curLast;

        if (!this._observedFirst || !this._observedLast) {
            this._rebuildObservedWindow(scrollEl);
            return;
        }
        this._lastObservedScrollTop = scrollTop;
    }

    private _observeTopLevelBatch(nodes: Parent[]): void {
        if (!this._viewportObserver)
            return;
        if (this._coarseWindowFallback) {
            this._tryRecoverCoarseWindow(this._getScrollContainer() || this.muya.domNode);
            if (this._coarseWindowFallback) {
                for (const node of nodes) {
                    this._pendingEvictBlocks.delete(node);
                    this._observeBlock(node);
                }
                if (!this._observedFirst)
                    this._observedFirst = nodes[0] ?? null;
                if (nodes.length > 0)
                    this._observedLast = nodes[nodes.length - 1];
                return;
            }
        }
        else {
            this._refreshObservedWindow(this._getScrollContainer() || this.muya.domNode);
        }
        for (const node of nodes) {
            if (this._observedBlocks.has(node) || this._dehydratedBlocks.has(node))
                continue;
            this._queueEvictIfEligible(node);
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
        for (const block of this._pendingHydrateBlocks.keys()) {
            if (block.parent !== this || !this._dehydratedBlocks.has(block)) {
                this._pendingHydrateBlocks.delete(block);
            }
        }
        if (this._pendingHydrateBlocks.size === 0)
            return;

        const states = this.muya.editor.jsonState.peekState();
        this._getTopBlocks();

        const scrollEl = this._getScrollContainer();
        const scrollRect = scrollEl ? scrollEl.getBoundingClientRect() : null;
        const scrollTop = scrollEl ? Math.max(0, scrollEl.scrollTop || 0) : 0;
        const viewHeight = this._lastViewportHeight
            || (scrollRect ? Math.max(0, scrollRect.bottom - scrollRect.top) : 800);
        const nearLimit = Math.max(120, Math.round(viewHeight * SCROLL_HYDRATE_NEAR_SCREENS));
        const isScrolling = this._isActivelyScrolling;
        const visibleTargets: Parent[] = [];
        const bufferTargets: Array<{ block: Parent; distance: number }> = [];
        for (const [block, info] of this._pendingHydrateBlocks) {
            let inViewport = info.inViewport;
            let distance = 0;
            const dom = block.domNode;
            if (scrollRect && dom) {
                let rect: { top: number; bottom: number; height: number; width: number } | null = null;
                if (info.measured) {
                    const shift = (info.scrollTop - scrollTop) + (scrollRect.top - info.rootTop);
                    const estTop = info.top + shift;
                    const estBottom = estTop + info.height;
                    const estVisible = estBottom >= scrollRect.top - 40 && estTop <= scrollRect.bottom + 40;
                    const estDistance = estBottom < scrollRect.top
                        ? scrollRect.top - estBottom
                        : estTop > scrollRect.bottom
                            ? estTop - scrollRect.bottom
                            : 0;
                    if (!estVisible && estDistance > nearLimit + viewHeight) {
                        // Far buffered block: use IO snapshot plus scroll delta without forcing layout.
                        rect = { top: estTop, bottom: estBottom, height: info.height, width: info.width };
                    }
                    else {
                        const live = dom.getBoundingClientRect();
                        if (live && (live.height > 0 || live.width > 0)) {
                            rect = live;
                            info.top = live.top;
                            info.bottom = live.bottom;
                            info.height = live.height;
                            info.width = live.width;
                            info.scrollTop = scrollTop;
                            info.rootTop = scrollRect.top;
                            info.measured = true;
                        }
                        else {
                            rect = { top: estTop, bottom: estBottom, height: info.height, width: info.width };
                        }
                    }
                }
                else {
                    const live = dom.getBoundingClientRect();
                    if (live && (live.height > 0 || live.width > 0)) {
                        rect = live;
                        info.top = live.top;
                        info.bottom = live.bottom;
                        info.height = live.height;
                        info.width = live.width;
                        info.scrollTop = scrollTop;
                        info.rootTop = scrollRect.top;
                        info.measured = true;
                    }
                }
                if (rect) {
                    inViewport = rect.bottom >= scrollRect.top - 40 && rect.top <= scrollRect.bottom + 40;
                    distance = rect.bottom < scrollRect.top
                        ? scrollRect.top - rect.bottom
                        : rect.top > scrollRect.bottom
                            ? rect.top - scrollRect.bottom
                            : 0;
                    info.inViewport = inViewport;
                }
            }
            if (inViewport) {
                visibleTargets.push(block);
            }
            else {
                bufferTargets.push({ block, distance });
            }
        }
        if (visibleTargets.length === 0 && bufferTargets.length === 0)
            return;

        const visibleCount = visibleTargets.length;
        const canPrioritizeVisible = visibleCount > 0 && Boolean(scrollRect);
        const byDocumentOrder = (a: Parent, b: Parent): number =>
            (this._topBlockIndexCache?.get(a) ?? 0) - (this._topBlockIndexCache?.get(b) ?? 0);
        visibleTargets.sort(byDocumentOrder);
        // Hydrate whichever buffered block is closest to the current viewport first.
        // This makes reverse scrolling symmetric with forward scrolling and also
        // promotes large blocks (tables/diagrams) that already overlap the viewport
        // even if their first IntersectionObserver callback arrived while buffered.
        bufferTargets.sort((a, b) => a.distance - b.distance || byDocumentOrder(a.block, b.block));
        const orderedTargets = [...visibleTargets, ...bufferTargets.map(item => item.block)];

        let hydratedHeading = false;
        const start = typeof performance !== 'undefined' ? performance.now() : Date.now();
        const scrollSource = this._getEffectiveScrollSource();
        const isScrollbarDrag = isScrolling
            && scrollSource === 'scrollbar'
            && this._scrollbarDragging;
        const budgetMs = isScrollbarDrag ? SCROLL_HYDRATE_TIME_BUDGET_MS : HYDRATE_TIME_BUDGET_MS;
        const minPerFrame = isScrollbarDrag ? SCROLL_HYDRATE_MIN_PER_FRAME : HYDRATE_MIN_PER_FRAME;
        let processed = 0;
        let nextIndex = 0;

        this._withScrollAnchorPreserved(() => {
            for (; nextIndex < orderedTargets.length; nextIndex++) {
                const block = orderedTargets[nextIndex];
                const prioritizingVisible = canPrioritizeVisible && nextIndex < visibleCount;
                if (!hydrateAllSync && !prioritizingVisible && processed >= minPerFrame) {
                    const elapsed = (typeof performance !== 'undefined' ? performance.now() : Date.now()) - start;
                    if (elapsed >= budgetMs)
                        break;
                }
                this._pendingHydrateBlocks.delete(block);
                const topIndex = this._topBlockIndexCache?.get(block);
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

        const hasMoreEligible = nextIndex < orderedTargets.length;
        if (this._pendingHydrateBlocks.size > 0 && (!isScrolling || hasMoreEligible)) {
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
        if (this._observeRefreshRafId !== null && typeof cancelAnimationFrame === 'function') {
            cancelAnimationFrame(this._observeRefreshRafId);
        }
        this._observeRefreshRafId = null;
        if (this._evictScrollTimer !== null) {
            clearTimeout(this._evictScrollTimer);
            this._evictScrollTimer = null;
        }
        if (this._isActivelyScrolling)
            this._setActivelyScrolling(false);
        if (this._scrollEl && this._scrollIdleHandler) {
            this._scrollEl.removeEventListener('scroll', this._scrollIdleHandler);
        }
        this._detachScrollSourceListeners();
        this._scrollIdleHandler = null;
        this._scrollEl = null;
        this._scrollSourceIntent = 'normal';
        this._scrollSourceIntentUntil = 0;
        this._lastNormalInputAt = 0;
        this._scrollbarDragging = false;
        this._viewportObserver?.disconnect();
        this._viewportObserver = null;
        this._viewportObserverRoot = null;
        this._viewportObserverMargin = null;
        this._viewportResizeObserver?.disconnect();
        this._viewportResizeObserver = null;
        if (this._selectionChangeHandler && typeof document !== 'undefined') {
            document.removeEventListener('selectionchange', this._selectionChangeHandler);
        }
        this._selectionChangeHandler = null;
        if (this._jsonChangeHandler) {
            this.muya.eventCenter?.off?.('json-change', this._jsonChangeHandler);
            this._jsonChangeHandler = null;
        }
        this._observedBlocks.clear();
        this._observedFirst = null;
        this._observedLast = null;
        this._lastObservedScrollTop = 0;
        this._lastScrollAnchorBlock = null;
        this._coarseWindowFallback = false;
        this._coarseFallbackRetryAt = 0;
        this._pendingEvictBlocks.clear();
        this._pendingHydrateBlocks.clear();
        this._dehydratedBlocks.clear();
        this._windowAnchorScreen = 0;
        this._wholeDocumentRetained = false;
        this._windowShiftCheckFromContent = false;
        this._lastMeasuredScrollHeight = 0;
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
            || this._wholeDocumentRetained
            || this._hasDehydrationLock()
            || this.hasPendingRender()
            || this._pendingEvictBlocks.size === 0
        ) {
            return;
        }

        const activeOutMost = this.muya.editor?.activeContentBlock?.outMostBlock ?? null;
        const menuOutMost = this.muya.editor?.contextMenuAnchor?.outMostBlock ?? null;
        const isScrolling = this._isActivelyScrolling;
        const start = typeof performance !== 'undefined' ? performance.now() : Date.now();
        let processed = 0;
        const budgetMs = isScrolling ? SCROLL_EVICT_TIME_BUDGET_MS : EVICT_TIME_BUDGET_MS;
        const minPerFrame = isScrolling ? SCROLL_EVICT_MIN_PER_FRAME : EVICT_MIN_PER_FRAME;

        this._withScrollAnchorPreserved(() => {
            for (const block of this._pendingEvictBlocks) {
                if (processed >= EVICT_BATCH_LIMIT)
                    break;
                if (processed >= minPerFrame) {
                    const elapsed = (typeof performance !== 'undefined' ? performance.now() : Date.now()) - start;
                    if (elapsed >= budgetMs)
                        break;
                }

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

        // If any eligible offscreen blocks remain, yield to the next frame.
        if (this._pendingEvictBlocks.size > 0) {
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
        const wasObserved = this._observedBlocks.has(block);
        if (block.domNode)
            this._viewportObserver?.unobserve(block.domNode);
        this._observedBlocks.delete(block);

        this._dehydratedBlocks.delete(block);
        this._pendingEvictBlocks.delete(block);
        this._pendingHydrateBlocks.delete(block);
        block.replaceWith(fresh, 'api');
        this._updateTopBlocksCacheAfterReplace(block, fresh);

        if (fresh.domNode) {
            this._viewportObserver?.observe(fresh.domNode);
            this._observedBlocks.add(fresh);
        }
        if (wasObserved) {
            if (this._observedFirst === block)
                this._observedFirst = fresh;
            if (this._observedLast === block)
                this._observedLast = fresh;
        }
        else if (!this._observedFirst) {
            this._observedFirst = fresh;
        }
        if (this._observedFirst && !this._observedLast)
            this._observedLast = fresh;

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
        const children = this._getTopBlocks();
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
            const scrollEl = this._getScrollContainer() || this.muya.domNode;
            if (scrollEl)
                this._syncWindowMarginIfNeeded(scrollEl);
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
            const scrollEl = this._getScrollContainer() || this.muya.domNode;
            if (scrollEl)
                this._syncWindowMarginIfNeeded(scrollEl);
            this._scheduleEvictSweep();
        }
    }

    updateState(state: TState[]) {
        const { muya } = this;
        this.cancelPendingRender();
        this._teardownViewportWindow();
        this._invalidateTopBlocksCache();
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
