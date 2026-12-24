import type { Muya } from '../../../muya';
import type { IDiagramState, TState } from '../../../state/types';
import { fromEvent } from 'rxjs';
import { CLASS_NAMES, GRABBING_CURSOR, PREVIEW_DOMPURIFY_CONFIG } from '../../../config';
import { sanitize, escapeHTML } from '../../../utils';
import loadRenderer from '../../../utils/diagram';
import logger from '../../../utils/logger';
import Parent from '../../base/parent';
import { DIAGRAM_ICONS } from './diagramIcons';

const debug = logger('diagramPreview:');

const MAX_CONCURRENT_DIAGRAM_RENDERS = 2;
const MAX_DIAGRAM_CACHE_ENTRIES = 100;
const MAX_DIAGRAM_CACHE_BYTES = 5 * 1024 * 1024;
const MAX_DIAGRAM_HEIGHT_ENTRIES = 400;
const MAX_DIAGRAM_HEIGHT_BYTES = 256 * 1024;
const MAX_DIAGRAM_PREWARM_FAILED_ENTRIES = 200;
const MAX_DIAGRAM_PREWARM_FAILED_BYTES = 128 * 1024;
const MAX_DIAGRAM_META_KEY_RAW_CHARS = 512;
const MIN_DIAGRAM_PLACEHOLDER_HEIGHT_PX = 140;
const MAX_DIAGRAM_PLACEHOLDER_HEIGHT_PX = 360;
const IDLE_PREWARM_SCAN_FORWARD = 60;
const IDLE_PREWARM_SCAN_BACKWARD = 10;
const IDLE_PREWARM_BURST_LIMIT = 6;
const IDLE_PREWARM_RIC_TIMEOUT_MS = 2000;
const IDLE_PREWARM_FALLBACK_DELAY_MS = 250;

interface DiagramRenderCacheEntry {
    html: string;
    byteSize: number;
    height: number;
}

const diagramRenderCacheByMuya = new WeakMap<Muya, Map<string, DiagramRenderCacheEntry>>();
const diagramHeightCacheByMuya = new WeakMap<Muya, Map<string, number>>();
const diagramPrewarmFailedByMuya = new WeakMap<Muya, Set<string>>();
const lastMermaidThemeByRenderer = new WeakMap<object, string>();
let mermaidRenderCounter = 0;

function buildDiagramCacheKey(muya: Muya, type: string, code: string): string {
    const options = muya.options;
    return [
        type,
        options?.mermaidTheme ?? '',
        options?.vegaTheme ?? '',
        options?.plantumlServer ?? '',
        options?.sequenceTheme ?? '',
        code,
    ].join('\u0000');
}

function getCachedDiagramRender(muya: Muya, key: string): DiagramRenderCacheEntry | null {
    const cache = diagramRenderCacheByMuya.get(muya);
    if (!cache)
        return null;
    const entry = cache.get(key);
    if (!entry)
        return null;
    // Refresh LRU recency.
    cache.delete(key);
    cache.set(key, entry);
    return entry;
}

function setCachedDiagramRender(muya: Muya, key: string, entry: DiagramRenderCacheEntry): void {
    if (entry.byteSize > MAX_DIAGRAM_CACHE_BYTES)
        return;
    let cache = diagramRenderCacheByMuya.get(muya);
    if (!cache) {
        cache = new Map();
        diagramRenderCacheByMuya.set(muya, cache);
    }
    cache.delete(key);
    cache.set(key, entry);
    while (cache.size > MAX_DIAGRAM_CACHE_ENTRIES) {
        const oldestKey = cache.keys().next().value;
        if (oldestKey == null)
            break;
        cache.delete(oldestKey);
    }
    let totalBytes = 0;
    for (const item of cache.values())
        totalBytes += item.byteSize;
    while (totalBytes > MAX_DIAGRAM_CACHE_BYTES && cache.size > 1) {
        const oldestKey = cache.keys().next().value;
        if (oldestKey == null)
            break;
        const oldest = cache.get(oldestKey);
        if (oldest)
            totalBytes -= oldest.byteSize;
        cache.delete(oldestKey);
    }
}

function clearDiagramRenderCache(muya: Muya): void {
    diagramRenderCacheByMuya.delete(muya);
    diagramHeightCacheByMuya.delete(muya);
    diagramPrewarmFailedByMuya.delete(muya);
}

function compactDiagramMetaKey(key: string): string {
    if (key.length <= MAX_DIAGRAM_META_KEY_RAW_CHARS)
        return key;
    // Hash oversized source keys so height / failure metadata caches stay tiny
    // even when large diagrams are edited or evicted.
    let h1 = 0x811c9dc5;
    let h2 = 0x9e3779b9;
    for (let i = 0; i < key.length; i++) {
        const ch = key.charCodeAt(i);
        h1 = Math.imul(h1 ^ ch, 0x01000193) >>> 0;
        h2 = Math.imul(h2 ^ (ch + i), 0x85ebca6b) >>> 0;
    }
    return `meta:${key.length}:${h1.toString(36)}:${h2.toString(36)}`;
}

function pruneKeyedCollectionByLimits<T>(
    collection: Map<string, T> | Set<string>,
    maxEntries: number,
    maxBytes: number,
): void {
    while (collection.size > maxEntries) {
        const oldestKey = collection.keys().next().value;
        if (oldestKey == null)
            break;
        collection.delete(oldestKey);
    }
    let totalBytes = 0;
    for (const k of collection.keys())
        totalBytes += k.length * 2;
    while (totalBytes > maxBytes && collection.size > 1) {
        const oldestKey = collection.keys().next().value;
        if (oldestKey == null)
            break;
        totalBytes -= oldestKey.length * 2;
        collection.delete(oldestKey);
    }
}

function isDiagramPrewarmFailed(muya: Muya, key: string): boolean {
    const metaKey = compactDiagramMetaKey(key);
    return diagramPrewarmFailedByMuya.get(muya)?.has(metaKey) ?? false;
}

function markDiagramPrewarmFailed(muya: Muya, key: string): void {
    const metaKey = compactDiagramMetaKey(key);
    let failed = diagramPrewarmFailedByMuya.get(muya);
    if (!failed) {
        failed = new Set();
        diagramPrewarmFailedByMuya.set(muya, failed);
    }
    failed.delete(metaKey);
    failed.add(metaKey);
    pruneKeyedCollectionByLimits(failed, MAX_DIAGRAM_PREWARM_FAILED_ENTRIES, MAX_DIAGRAM_PREWARM_FAILED_BYTES);
}

function getCachedDiagramHeight(muya: Muya, key: string): number | null {
    const metaKey = compactDiagramMetaKey(key);
    const cache = diagramHeightCacheByMuya.get(muya);
    if (!cache)
        return null;
    const height = cache.get(metaKey);
    if (height == null || height <= 0)
        return null;
    cache.delete(metaKey);
    cache.set(metaKey, height);
    return height;
}

function setCachedDiagramHeight(muya: Muya, key: string, height: number): void {
    if (!Number.isFinite(height) || height <= 0)
        return;
    const metaKey = compactDiagramMetaKey(key);
    let cache = diagramHeightCacheByMuya.get(muya);
    if (!cache) {
        cache = new Map();
        diagramHeightCacheByMuya.set(muya, cache);
    }
    cache.delete(metaKey);
    cache.set(metaKey, Math.round(height));
    pruneKeyedCollectionByLimits(cache, MAX_DIAGRAM_HEIGHT_ENTRIES, MAX_DIAGRAM_HEIGHT_BYTES);
}

function estimateDiagramPlaceholderHeight(code: string): number {
    let nonEmptyLines = 0;
    let start = 0;
    for (let i = 0; i <= code.length; i++) {
        if (i === code.length || code.charCodeAt(i) === 10) {
            if (code.slice(start, i).trim().length > 0)
                nonEmptyLines++;
            start = i + 1;
        }
    }
    const raw = 88 + Math.max(1, nonEmptyLines) * 22;
    return Math.min(MAX_DIAGRAM_PLACEHOLDER_HEIGHT_PX, Math.max(MIN_DIAGRAM_PLACEHOLDER_HEIGHT_PX, raw));
}

let cachedDiagramScopeCounter = 0;
const SVG_IDREF_ATTRIBUTES = new Set([
    'aria-labelledby',
    'aria-describedby',
    'aria-controls',
    'aria-owns',
    'for',
    'headers',
]);

function rewriteCachedDiagramIds(root: HTMLElement): void {
    if (!root.querySelector('svg'))
        return;
    const elementsWithId = Array.from(root.querySelectorAll('[id]'));
    if (elementsWithId.length === 0)
        return;

    const prefix = `mu-diagram-scope-${++cachedDiagramScopeCounter}-`;
    const idMap = new Map<string, string>();
    for (const element of elementsWithId) {
        const oldId = element.getAttribute('id');
        if (!oldId || idMap.has(oldId))
            continue;
        const nextId = `${prefix}${oldId}`;
        idMap.set(oldId, nextId);
        element.setAttribute('id', nextId);
    }
    if (idMap.size === 0)
        return;

    const replacements = Array.from(idMap.entries()).map(([oldId, nextId]) => ({
        pattern: new RegExp(`#${oldId.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}(?![\\w-])`, 'g'),
        nextId,
    }));
    const replaceReferences = (value: string): string => {
        let result = value;
        for (const { pattern, nextId } of replacements)
            result = result.replace(pattern, `#${nextId}`);
        return result;
    };

    for (const element of Array.from(root.querySelectorAll('*'))) {
        if (element.tagName.toLowerCase() === 'style' && element.textContent) {
            const next = replaceReferences(element.textContent);
            if (next !== element.textContent)
                element.textContent = next;
        }
        for (const attr of Array.from(element.attributes)) {
            if (attr.name === 'id')
                continue;
            if (SVG_IDREF_ATTRIBUTES.has(attr.name)) {
                const next = attr.value
                    .split(/\s+/)
                    .map(id => idMap.get(id) ?? id)
                    .join(' ');
                if (next !== attr.value)
                    element.setAttribute(attr.name, next);
                continue;
            }
            if (!attr.value.includes('#'))
                continue;
            const next = replaceReferences(attr.value);
            if (next !== attr.value)
                element.setAttribute(attr.name, next);
        }
    }
}

interface DiagramQueueEntry {
    preview: DiagramPreview;
    target: HTMLElement | null;
    task: () => Promise<void>;
    rearmOnSkip?: () => void;
}

interface DiagramRenderQueueState {
    activeCount: number;
    queue: DiagramQueueEntry[];
    observer: IntersectionObserver | null;
    handlers: Map<Element, () => void>;
    prewarmMarginPx: number;
    scrollStateHandler: (() => void) | null;
    renderCompleteHandler: (() => void) | null;
    idlePrewarmHandle: number | null;
    idlePrewarmIsRic: boolean;
    idlePrewarmRunning: boolean;
    idlePrewarmBurstCount: number;
}

const diagramQueueByMuya = new WeakMap<Muya, DiagramRenderQueueState>();
const COMPACT_DIAGRAM_PREWARM_MARGIN_PX = 600;
const NORMAL_DIAGRAM_PREWARM_SCREENS = 2;

function getDiagramPrewarmMarginPx(muya: Muya): number {
    if (muya?.editor?.scrollPage?.shouldUseCompactPrewarmWindow?.())
        return COMPACT_DIAGRAM_PREWARM_MARGIN_PX;
    const screenHeight = typeof window !== 'undefined'
        ? (window.innerHeight || document.documentElement?.clientHeight || 800)
        : 800;
    return Math.max(
        COMPACT_DIAGRAM_PREWARM_MARGIN_PX,
        Math.round(screenHeight * NORMAL_DIAGRAM_PREWARM_SCREENS),
    );
}

function getViewportDistancePx(rect: DOMRect, viewHeight: number): number {
    if (rect.bottom <= 0)
        return -rect.bottom;
    if (rect.top >= viewHeight)
        return rect.top - viewHeight;
    return 0;
}

function isDiagramRenderBusy(muya: Muya, state: DiagramRenderQueueState, includeIdle = true): boolean {
    if (muya.isDestroyed)
        return true;
    if (muya.editor?.scrollPage?.isActivelyScrolling?.())
        return true;
    return state.activeCount > 0 || state.queue.length > 0 || (includeIdle && state.idlePrewarmRunning);
}

function cancelIdleDiagramPrewarm(state: DiagramRenderQueueState): void {
    if (state.idlePrewarmHandle === null)
        return;
    if (state.idlePrewarmIsRic && typeof cancelIdleCallback === 'function') {
        cancelIdleCallback(state.idlePrewarmHandle);
    }
    else {
        clearTimeout(state.idlePrewarmHandle);
    }
    state.idlePrewarmHandle = null;
    state.idlePrewarmIsRic = false;
}

async function runIdleDiagramPrewarmStep(muya: Muya, state: DiagramRenderQueueState): Promise<void> {
    if (state.idlePrewarmRunning || isDiagramRenderBusy(muya, state))
        return;
    if (state.idlePrewarmBurstCount >= IDLE_PREWARM_BURST_LIMIT)
        return;
    if (typeof document === 'undefined' || !document.body)
        return;

    const states = muya.editor?.jsonState?.peekState?.();
    if (!states || states.length === 0)
        return;

    const anchorIdx = muya.editor?.scrollPage?.getCurrentViewportStartIndex?.() ?? 0;
    const startForward = Math.max(0, Math.min(states.length - 1, anchorIdx));
    const endForward = Math.min(states.length, startForward + IDLE_PREWARM_SCAN_FORWARD);
    const startBackward = Math.max(0, startForward - IDLE_PREWARM_SCAN_BACKWARD);

    const candidateIndices: number[] = [];
    for (let i = startForward; i < endForward; i++)
        candidateIndices.push(i);
    for (let i = startForward - 1; i >= startBackward; i--)
        candidateIndices.push(i);

    let targetState: IDiagramState | null = null;
    let targetKey = '';
    for (const idx of candidateIndices) {
        const blockState = states[idx];
        if (!blockState || blockState.name !== 'diagram')
            continue;
        const diagState = blockState as IDiagramState;
        if (diagState.meta?.type !== 'mermaid' || !diagState.text?.trim())
            continue;
        const key = buildDiagramCacheKey(muya, 'mermaid', diagState.text);
        if (getCachedDiagramRender(muya, key) || isDiagramPrewarmFailed(muya, key))
            continue;
        targetState = diagState;
        targetKey = key;
        break;
    }

    if (!targetState)
        return;

    state.idlePrewarmRunning = true;
    state.idlePrewarmBurstCount++;
    // Reserve one active concurrency slot so foreground renders triggered
    // during an idle step stay within MAX_CONCURRENT_DIAGRAM_RENDERS and
    // drain any queued visible items as soon as the idle step settles.
    state.activeCount++;

    const host = document.createElement('div');
    host.className = 'mu-diagram-preview';
    host.setAttribute('aria-hidden', 'true');
    const editorWidth = Math.min(900, Math.max(360, muya.domNode?.clientWidth || 720));
    host.style.cssText = `position:fixed;left:-99999px;top:0;width:${editorWidth}px;visibility:hidden;pointer-events:none;z-index:-1;`;
    document.body.appendChild(host);

    const { mermaidTheme, vegaTheme, plantumlServer, sequenceTheme } = muya.options;
    const isIdleInterrupted = () =>
        Boolean(muya.isDestroyed)
        || Boolean(muya.editor?.scrollPage?.isActivelyScrolling?.())
        || state.activeCount > 1
        || state.queue.length > 0;
    try {
        await renderDiagram({
            target: host,
            code: targetState.text,
            type: 'mermaid',
            mermaidTheme,
            vegaTheme,
            plantumlServer,
            sequenceTheme,
            isStale: isIdleInterrupted,
        });
        if (!isIdleInterrupted()) {
            if (host.querySelector('svg')) {
                const renderedHtml = host.innerHTML;
                const renderedHeight = Math.max(host.offsetHeight || 0, host.scrollHeight || 0);
                if (renderedHtml) {
                    setCachedDiagramRender(muya, targetKey, {
                        html: renderedHtml,
                        height: renderedHeight,
                        byteSize: (renderedHtml.length + targetState.text.length) * 2,
                    });
                    if (renderedHeight > 0)
                        setCachedDiagramHeight(muya, targetKey, renderedHeight);
                }
            }
            else {
                markDiagramPrewarmFailed(muya, targetKey);
            }
        }
    }
    catch {
        // Avoid retrying syntax-broken diagrams repeatedly on subsequent idle ticks.
        markDiagramPrewarmFailed(muya, targetKey);
    }
    finally {
        host.remove();
        state.idlePrewarmRunning = false;
        drainDiagramQueue(muya, state, false);
    }
}

function scheduleIdleDiagramPrewarm(muya: Muya, state: DiagramRenderQueueState, resetBurst = true): void {
    if (resetBurst)
        state.idlePrewarmBurstCount = 0;
    if (state.idlePrewarmHandle !== null || isDiagramRenderBusy(muya, state))
        return;
    if (state.idlePrewarmBurstCount >= IDLE_PREWARM_BURST_LIMIT)
        return;
    if (!muya.editor?.jsonState?.peekState)
        return;

    if (typeof requestIdleCallback === 'function') {
        state.idlePrewarmIsRic = true;
        state.idlePrewarmHandle = requestIdleCallback(() => {
            state.idlePrewarmHandle = null;
            state.idlePrewarmIsRic = false;
            void runIdleDiagramPrewarmStep(muya, state);
        }, { timeout: IDLE_PREWARM_RIC_TIMEOUT_MS });
    }
    else {
        state.idlePrewarmIsRic = false;
        state.idlePrewarmHandle = setTimeout(() => {
            state.idlePrewarmHandle = null;
            void runIdleDiagramPrewarmStep(muya, state);
        }, IDLE_PREWARM_FALLBACK_DELAY_MS) as unknown as number;
    }
}

function ensureDiagramPrewarmObserver(muya: Muya, state: DiagramRenderQueueState): void {
    if (typeof IntersectionObserver === 'undefined')
        return;
    const marginPx = getDiagramPrewarmMarginPx(muya);
    if (state.observer && state.prewarmMarginPx === marginPx)
        return;
    state.observer?.disconnect();
    state.prewarmMarginPx = marginPx;
    state.observer = new IntersectionObserver(
        (entries) => {
            for (const entry of entries) {
                if (!entry.isIntersecting)
                    continue;
                const trigger = state.handlers.get(entry.target);
                if (trigger) {
                    state.handlers.delete(entry.target);
                    state.observer?.unobserve(entry.target);
                    trigger();
                }
            }
        },
        { rootMargin: `${marginPx}px 0px` },
    );
    for (const target of state.handlers.keys()) {
        if (!target.isConnected) {
            state.handlers.delete(target);
            continue;
        }
        state.observer.observe(target);
    }
}

function getDiagramQueueState(muya: Muya): DiagramRenderQueueState {
    let state = diagramQueueByMuya.get(muya);
    if (state)
        return state;

    state = {
        activeCount: 0,
        queue: [],
        observer: null,
        handlers: new Map(),
        prewarmMarginPx: 0,
        scrollStateHandler: null,
        renderCompleteHandler: null,
        idlePrewarmHandle: null,
        idlePrewarmIsRic: false,
        idlePrewarmRunning: false,
        idlePrewarmBurstCount: 0,
    };
    diagramQueueByMuya.set(muya, state);
    ensureDiagramPrewarmObserver(muya, state);
    if (muya.eventCenter?.on) {
        const handler = () => {
            ensureDiagramPrewarmObserver(muya, state!);
            if (muya.editor?.scrollPage?.isActivelyScrolling?.()) {
                cancelIdleDiagramPrewarm(state!);
            }
            else {
                scheduleIdleDiagramPrewarm(muya, state!);
            }
        };
        state.scrollStateHandler = handler;
        muya.eventCenter.on('scrollpage-scroll-state', handler);

        const completeHandler = () => {
            scheduleIdleDiagramPrewarm(muya, state!);
        };
        state.renderCompleteHandler = completeHandler;
        muya.eventCenter.on('scrollpage-render-complete', completeHandler);
    }
    return state;
}

function pickNextDiagramEntry(muya: Muya, state: DiagramRenderQueueState): DiagramQueueEntry | null {
    const viewWidth = typeof window !== 'undefined'
        ? (window.innerWidth || document.documentElement?.clientWidth || 0)
        : 0;
    const viewHeight = typeof window !== 'undefined'
        ? (window.innerHeight || document.documentElement?.clientHeight || 800)
        : 800;
    const marginPx = getDiagramPrewarmMarginPx(muya);
    const keepEntries: DiagramQueueEntry[] = [];
    let bestVisibleIdx = -1;
    let bestVisibleDist = Number.POSITIVE_INFINITY;
    let bestBufferIdx = -1;
    let bestBufferDist = Number.POSITIVE_INFINITY;

    for (const entry of state.queue) {
        const { preview, target, rearmOnSkip } = entry;
        if (preview.muya.isDestroyed || !preview.domNode?.isConnected)
            continue;

        if (target && typeof window !== 'undefined') {
            const rect = target.getBoundingClientRect();
            const hasGeometry = Boolean(rect && (rect.height > 0 || rect.width > 0));
            if (hasGeometry) {
                const dist = getViewportDistancePx(rect, viewHeight);
                if (dist > marginPx) {
                    rearmOnSkip?.();
                    continue;
                }
                const keepIdx = keepEntries.push(entry) - 1;
                const isVisible = viewWidth > 0 && viewHeight > 0
                    && rect.bottom > 0 && rect.top < viewHeight
                    && rect.right > 0 && rect.left < viewWidth;
                if (isVisible) {
                    const visScore = Math.max(0, rect.top);
                    if (visScore < bestVisibleDist) {
                        bestVisibleDist = visScore;
                        bestVisibleIdx = keepIdx;
                    }
                }
                else if (dist < bestBufferDist) {
                    bestBufferDist = dist;
                    bestBufferIdx = keepIdx;
                }
                continue;
            }
        }

        const keepIdx = keepEntries.push(entry) - 1;
        if (bestBufferIdx === -1)
            bestBufferIdx = keepIdx;
    }

    state.queue = keepEntries;
    const chosenIdx = bestVisibleIdx >= 0 ? bestVisibleIdx : bestBufferIdx;
    if (chosenIdx < 0)
        return null;
    const [chosen] = state.queue.splice(chosenIdx, 1);
    return chosen ?? null;
}

function drainDiagramQueue(
    muya: Muya,
    state: DiagramRenderQueueState,
    resetBurstOnIdle = true,
): void {
    state.activeCount = Math.max(0, state.activeCount - 1);
    const next = pickNextDiagramEntry(muya, state);
    if (next) {
        startDiagramRender(muya, state, next);
    }
    else if (!isDiagramRenderBusy(muya, state)) {
        scheduleIdleDiagramPrewarm(muya, state, resetBurstOnIdle);
    }
}

function startDiagramRender(
    muya: Muya,
    state: DiagramRenderQueueState,
    entry: DiagramQueueEntry,
): void {
    cancelIdleDiagramPrewarm(state);
    state.activeCount++;
    Promise.resolve()
        .then(entry.task)
        .finally(() => {
            drainDiagramQueue(muya, state, true);
        });
}

function isElementVisibleInViewport(target: HTMLElement): boolean {
    if (typeof window === 'undefined')
        return false;
    const rect = target.getBoundingClientRect();
    const width = window.innerWidth || document.documentElement?.clientWidth || 0;
    const height = window.innerHeight || document.documentElement?.clientHeight || 0;
    if (width <= 0 || height <= 0)
        return false;
    return rect.bottom > 0 && rect.top < height && rect.right > 0 && rect.left < width;
}

function enqueueDiagramRender(muya: Muya, entry: DiagramQueueEntry): void {
    const state = getDiagramQueueState(muya);
    cancelIdleDiagramPrewarm(state);

    const existingIdx = state.queue.findIndex(item => item.preview === entry.preview);
    if (existingIdx >= 0)
        state.queue.splice(existingIdx, 1);

    if (state.activeCount < MAX_CONCURRENT_DIAGRAM_RENDERS) {
        startDiagramRender(muya, state, entry);
        return;
    }

    const priority = Boolean(entry.target && isElementVisibleInViewport(entry.target));
    if (priority)
        state.queue.unshift(entry);
    else
        state.queue.push(entry);
}

function cancelQueuedDiagramRender(muya: Muya, preview: DiagramPreview): void {
    const state = diagramQueueByMuya.get(muya);
    if (!state || state.queue.length === 0)
        return;
    state.queue = state.queue.filter(item => item.preview !== preview);
}

export function cleanupDiagramObserversForMuya(muya: Muya): void {
    clearDiagramRenderCache(muya);
    const state = diagramQueueByMuya.get(muya);
    if (!state)
        return;
    cancelIdleDiagramPrewarm(state);
    state.queue.length = 0;
    state.handlers.clear();
    if (state.scrollStateHandler) {
        muya.eventCenter?.off?.('scrollpage-scroll-state', state.scrollStateHandler);
        state.scrollStateHandler = null;
    }
    if (state.renderCompleteHandler) {
        muya.eventCenter?.off?.('scrollpage-render-complete', state.renderCompleteHandler);
        state.renderCompleteHandler = null;
    }
    state.observer?.disconnect();
    diagramQueueByMuya.delete(muya);
}

// Give a fixed-size `<svg>` (one with `width`/`height` px attributes but no
// `viewBox`) a viewBox derived from those dimensions, so `max-width: 100%`
// scales it down to fit instead of clipping it. Returns true once applied.
function addViewBox(target: HTMLElement): boolean {
    const svg = target.querySelector('svg');
    if (!svg || svg.getAttribute('viewBox'))
        return !!svg;
    const width = Number.parseFloat(svg.getAttribute('width') ?? '');
    const height = Number.parseFloat(svg.getAttribute('height') ?? '');
    if (width > 0 && height > 0) {
        svg.setAttribute('viewBox', `0 0 ${width} ${height}`);
        return true;
    }
    return false;
}

// `drawSVG` (js-sequence-diagrams / flowchart.js) renders the `<svg>`
// asynchronously — it's drawn from a theme callback after its font loads — so
// the element and its `width`/`height` attributes aren't there synchronously.
// Try once, then observe `target` until the sized `<svg>` appears.
function ensureViewBox(target: HTMLElement): void {
    if (addViewBox(target))
        return;
    const observer = new MutationObserver(() => {
        if (addViewBox(target))
            observer.disconnect();
    });
    observer.observe(target, {
        childList: true,
        subtree: true,
        attributes: true,
        attributeFilter: ['width', 'height'],
    });
    // Safety net so the observer can't leak if the svg never renders.
    setTimeout(() => observer.disconnect(), 5000);
}

const WHITE_COLOR_VALUES = new Set([
    '#fff',
    '#ffffff',
    'white',
    'rgb(255, 255, 255)',
]);

const BLACK_COLOR_VALUES = new Set([
    '#000',
    '#000000',
    'black',
    'rgb(0, 0, 0)',
]);

const DARK_MARKER_VALUES = new Set([
    '#444',
    '#444444',
    '#333',
    '#333333',
    '#000',
    '#000000',
    'black',
    'rgb(0, 0, 0)',
]);
const DARK_FALLBACK_STROKE = '#d3d3d3';

function isTransparentColor(value: string): boolean {
    const normalized = value.trim().toLowerCase();
    return !normalized || normalized === 'transparent' || normalized === 'rgba(0, 0, 0, 0)';
}

function readCssProperty(el: HTMLElement | null, names: string[]): string {
    let node: HTMLElement | null = el;
    while (node) {
        for (const name of names) {
            const inlineVal = node.style?.getPropertyValue(name)?.trim();
            if (inlineVal && !isTransparentColor(inlineVal))
                return inlineVal;
        }
        if (typeof getComputedStyle === 'function') {
            const style = getComputedStyle(node);
            for (const name of names) {
                const computedVal = style.getPropertyValue(name).trim();
                if (computedVal && !isTransparentColor(computedVal))
                    return computedVal;
            }
        }
        node = node.parentElement;
    }
    if (document.documentElement) {
        const doc = document.documentElement;
        for (const name of names) {
            const inlineVal = doc.style?.getPropertyValue(name)?.trim();
            if (inlineVal && !isTransparentColor(inlineVal))
                return inlineVal;
        }
        if (typeof getComputedStyle === 'function') {
            const docStyle = getComputedStyle(doc);
            for (const name of names) {
                const computedVal = docStyle.getPropertyValue(name).trim();
                if (computedVal && !isTransparentColor(computedVal))
                    return computedVal;
            }
        }
    }
    return '';
}

function resolveDiagramThemeColors(target: HTMLElement): { editorBg: string; editorColor: string } {
    let editorBg = readCssProperty(target, ['--editor-bg-color', '--editorBgColor']);
    if (isTransparentColor(editorBg) && typeof getComputedStyle === 'function') {
        let node: HTMLElement | null = target;
        while (node) {
            const bg = getComputedStyle(node).backgroundColor;
            if (!isTransparentColor(bg)) {
                editorBg = bg;
                break;
            }
            node = node.parentElement;
        }
    }
    if (isTransparentColor(editorBg) && typeof getComputedStyle === 'function' && document.documentElement) {
        const docBg = getComputedStyle(document.documentElement).backgroundColor || '';
        if (!isTransparentColor(docBg))
            editorBg = docBg;
    }
    if (isTransparentColor(editorBg))
        editorBg = '#ffffff';

    let editorColor = readCssProperty(target, ['--editor-color', '--editorColor']);
    if (isTransparentColor(editorColor) && typeof getComputedStyle === 'function') {
        const fg = getComputedStyle(target).color || document.documentElement && getComputedStyle(document.documentElement).color || '';
        if (!isTransparentColor(fg))
            editorColor = fg;
    }
    if (isTransparentColor(editorColor))
        editorColor = '#24292e';

    return { editorBg, editorColor };
}

function applyPopoutThemeToSvg(
    clone: SVGSVGElement,
    type: string,
    editorBg: string,
    editorColor: string,
): void {
    const isSequence = type === 'sequence' || clone.classList.contains('sequence');
    clone.style.color = editorColor;
    clone.style.backgroundColor = editorBg;

    // Inline resolved theme colors so standalone data:image/svg+xml serialization
    // preserves the editor skin even without external blockSyntax.css variables.
    clone.querySelectorAll('rect, path').forEach((el) => {
        const fill = (el.getAttribute('fill') ?? '').trim().toLowerCase();
        if (WHITE_COLOR_VALUES.has(fill))
            el.setAttribute('fill', editorBg);
        if (el.tagName.toLowerCase() === 'path' && BLACK_COLOR_VALUES.has(fill))
            el.setAttribute('fill', editorColor);
    });

    clone.querySelectorAll('text, tspan, use').forEach((el) => {
        const fill = (el.getAttribute('fill') ?? '').trim().toLowerCase();
        if (BLACK_COLOR_VALUES.has(fill) || (isSequence && !fill))
            el.setAttribute('fill', editorColor);
    });

    clone.querySelectorAll('rect, path, line, polyline, polygon, circle, ellipse').forEach((el) => {
        const stroke = (el.getAttribute('stroke') ?? '').trim().toLowerCase();
        if (BLACK_COLOR_VALUES.has(stroke))
            el.setAttribute('stroke', editorColor);
    });

    clone.querySelectorAll('marker path, marker polygon').forEach((el) => {
        const fill = (el.getAttribute('fill') ?? '').trim().toLowerCase();
        if (fill !== 'none' && ((!fill && isSequence) || BLACK_COLOR_VALUES.has(fill)))
            el.setAttribute('fill', editorColor);
    });

    const themeStyle = document.createElementNS('http://www.w3.org/2000/svg', 'style');
    themeStyle.setAttribute('data-muya-popout-theme', 'true');
    themeStyle.textContent = [
        `:root, svg { --editor-bg-color: ${editorBg}; --editor-color: ${editorColor}; color: ${editorColor}; }`,
        `svg rect[fill='#ffffff'], svg path[fill='#ffffff'], svg rect[fill='#fff'], svg path[fill='#fff'], svg rect[fill='white'], svg path[fill='white'] { fill: ${editorBg}; }`,
        `svg text[fill='#000000'], svg text[fill='black'], svg path[fill='#000000'], svg path[fill='black'], svg use[fill='black'], svg use[fill='#000000'] { fill: ${editorColor}; }`,
        `svg rect[stroke='#000000'], svg rect[stroke='black'], svg path[stroke='#000000'], svg path[stroke='black'], svg line[stroke='#000000'], svg line[stroke='black'] { stroke: ${editorColor}; }`,
        `svg.sequence text, svg.sequence marker path, svg.sequence marker polygon { fill: ${editorColor}; }`,
        `svg.sequence rect[fill='#fff'], svg.sequence path[fill='#fff'] { fill: ${editorBg}; }`,
    ].join('\n');
    clone.insertBefore(themeStyle, clone.firstChild);
}

function getDiagramPinTitle(type: string): string {
    switch (type) {
        case 'sequence':
            return '时序图';
        case 'flowchart':
            return '流程图';
        case 'plantuml':
            return 'PlantUML 图表';
        case 'vega-lite':
            return 'Vega-Lite 图表';
        default:
            return 'Mermaid 图表';
    }
}

const escapeSvgSelectorId = (id: string): string => {
    if (typeof CSS !== 'undefined' && typeof CSS.escape === 'function')
        return CSS.escape(id);

    return id.replace(/([^\w-])/g, '\\$1');
};

/**
 * Normalize Mermaid SVG elements that retain dark colors under `theme: 'dark'`
 * (e.g. sequence stick-arrow markers, C4 `#444444` relations/boundaries,
 * mindmap `#0b0000` edges, radar curves, sankey multiply blend, and pie borders).
 */
function applyMermaidDarkSvgFix(target: HTMLElement): void {
    const svg = target.querySelector('svg');
    if (!svg)
        return;

    svg.querySelectorAll('defs marker path, defs marker polygon').forEach((el) => {
        const stroke = (el.getAttribute('stroke') ?? '').trim().toLowerCase();
        const fill = (el.getAttribute('fill') ?? '').trim().toLowerCase();
        if (DARK_MARKER_VALUES.has(stroke))
            el.setAttribute('stroke', DARK_FALLBACK_STROKE);
        if (DARK_MARKER_VALUES.has(fill))
            el.setAttribute('fill', DARK_FALLBACK_STROKE);
    });

    svg.querySelectorAll('path[stroke], line[stroke], rect[stroke], polyline[stroke], polygon[stroke], circle[stroke]').forEach((el) => {
        const stroke = (el.getAttribute('stroke') ?? '').trim().toLowerCase();
        if (stroke === '#444' || stroke === '#444444')
            el.setAttribute('stroke', DARK_FALLBACK_STROKE);
    });

    svg.querySelectorAll('text[fill], tspan[fill]').forEach((el) => {
        const fill = (el.getAttribute('fill') ?? '').trim().toLowerCase();
        if (fill === '#444' || fill === '#444444')
            el.setAttribute('fill', DARK_FALLBACK_STROKE);
    });

    const id = svg.getAttribute('id');
    const scope = id ? `#${escapeSvgSelectorId(id)} ` : '';
    const styleEl = document.createElementNS('http://www.w3.org/2000/svg', 'style');
    styleEl.setAttribute('data-muya-dark-fix', 'true');
    styleEl.textContent = [
        `${scope}path.edge[class*="section-edge-"] { stroke: #9aa5ce; }`,
        `${scope}path.edge.section-edge--1 { stroke: #9aa5ce; }`,
        `${scope}path.edge.section-edge-0 { stroke: #7aa2f7; }`,
        `${scope}path.edge.section-edge-1 { stroke: #bb9af7; }`,
        `${scope}path.edge.section-edge-2 { stroke: #7dcfff; }`,
        `${scope}path.edge.section-edge-3 { stroke: #e0af68; }`,
        `${scope}path.edge.section-edge-4 { stroke: #f7768e; }`,
        `${scope}path.edge.section-edge-5 { stroke: #9ece6a; }`,
        `${scope}.radarCurve-0 { color: #7aa2f7; fill: #7aa2f7; stroke: #7aa2f7; }`,
        `${scope}.radarLegendBox-0 { fill: #7aa2f7; stroke: #7aa2f7; }`,
        `${scope}.radarCurve-1 { color: #9ece6a; fill: #9ece6a; stroke: #9ece6a; }`,
        `${scope}.radarLegendBox-1 { fill: #9ece6a; stroke: #9ece6a; }`,
        `${scope}.radarCurve-2 { color: #bb9af7; fill: #bb9af7; stroke: #bb9af7; }`,
        `${scope}.radarLegendBox-2 { fill: #bb9af7; stroke: #bb9af7; }`,
        `${scope}.radarCurve-3 { color: #e0af68; fill: #e0af68; stroke: #e0af68; }`,
        `${scope}.radarLegendBox-3 { fill: #e0af68; stroke: #e0af68; }`,
        `${scope}.link { mix-blend-mode: normal; }`,
        `${scope}.pieCircle, ${scope}.pieOuterCircle { stroke: #94a3b8; }`,
    ].join('\n');
    svg.appendChild(styleEl);
}

interface IRenderOptions {
    type: string;
    code: string;
    target: HTMLElement;
    vegaTheme: string;
    mermaidTheme: string;
    plantumlServer: string;
    sequenceTheme: 'hand' | 'simple';
    isStale?: () => boolean;
}

async function renderDiagram({
    type,
    code,
    target,
    vegaTheme,
    mermaidTheme,
    plantumlServer,
    sequenceTheme,
    isStale,
}: IRenderOptions) {
    const render = await loadRenderer(type);
    if (isStale?.())
        return;
    const options = {};
    if (type === 'vega-lite') {
        Object.assign(options, {
            actions: false,
            tooltip: false,
            renderer: 'svg',
            theme: vegaTheme,
            ast: true,
        });
    }
    else if (type === 'sequence') {
        Object.assign(options, { theme: sequenceTheme });
    }

    if (type === 'plantuml') {
        const diagram = render.parse(code, plantumlServer);
        target.innerHTML = '';
        diagram.insertImgElement(target);
    }
    else if (type === 'vega-lite') {
        await render(target, JSON.parse(code), options);
    }
    else if (type === 'flowchart' || type === 'sequence') {
        const diagram = render.parse(code);
        target.innerHTML = '';
        diagram.drawSVG(target, options);
        // js-sequence-diagrams / flowchart.js emit an <svg> with a fixed pixel
        // width/height but NO viewBox, so the `max-width: 100%` style can only
        // clip a wide diagram, not scale it. Derive a viewBox from those pixel
        // dimensions (once the async draw completes) so it scales to fit.
        ensureViewBox(target);
    }
    else if (type === 'mermaid') {
        if (lastMermaidThemeByRenderer.get(render) !== mermaidTheme) {
            render.initialize({
                startOnLoad: false,
                securityLevel: 'strict',
                theme: mermaidTheme,
            });
            lastMermaidThemeByRenderer.set(render, mermaidTheme);
        }
        if (typeof render.render === 'function') {
            const renderId = `mu-mermaid-${++mermaidRenderCounter}`;
            // Render into a temporary offscreen host so Mermaid's synchronous
            // `svgContainingElement.innerHTML = ""` does not wipe out our
            // loading placeholder or active live SVG before the new SVG is ready.
            let renderHost: HTMLElement | undefined;
            if (typeof document !== 'undefined' && document.body) {
                const hostWidth = Math.max(360, target.clientWidth || 720);
                renderHost = document.createElement('div');
                renderHost.className = 'mu-diagram-preview';
                renderHost.setAttribute('aria-hidden', 'true');
                renderHost.style.cssText = `position:fixed;left:-99999px;top:0;width:${hostWidth}px;visibility:hidden;pointer-events:none;z-index:-1;`;
                document.body.appendChild(renderHost);
            }
            try {
                const result = await render.render(renderId, code, renderHost);
                if (isStale?.())
                    return;
                target.innerHTML = result?.svg ?? '';
                result?.bindFunctions?.(target);
            }
            finally {
                renderHost?.remove();
                if (typeof document !== 'undefined')
                    document.getElementById(`d${renderId}`)?.remove();
            }
        }
        else {
            await render.parse(code);
            if (isStale?.())
                return;
            target.innerHTML = sanitize(code, PREVIEW_DOMPURIFY_CONFIG, true) as string;
            target.removeAttribute('data-processed');
            await render.run({
                nodes: [target],
            });
        }
        if (mermaidTheme === 'dark') {
            applyMermaidDarkSvgFix(target);
        }
    }
}

class DiagramPreview extends Parent {
    private _code: string;
    private _type: string;
    private _viewerCleanup?: () => void;
    private _justDragged: boolean = false;
    private _renderToken: number = 0;
    private _deferredVisibleRenderPending: boolean = false;
    private _viewportObserveTarget: HTMLElement | null = null;
    static override blockName = 'diagram-preview';

    static create(muya: Muya, state: IDiagramState) {
        const diagramPreview = new DiagramPreview(muya, state);

        return diagramPreview;
    }

    override get path() {
        debug.warn('You can never call `get path` in diagramPreview');
        return [];
    }

    constructor(muya: Muya, { text, meta }: IDiagramState) {
        super(muya);
        this.tagName = 'div';
        this._code = text;
        this._type = meta.type;
        this.classList = ['mu-diagram-preview'];
        this.attributes = {
            spellcheck: 'false',
            contenteditable: 'false',
        };
        this.createDomNode();
        this._attachDOMEvents();
        if (this._shouldDeferViewportRender(text)) {
            this._scheduleViewportRender();
        }
        else {
            this.update();
        }
    }

    private _shouldDeferViewportRender(text: string): boolean {
        return (
            Boolean(text)
            && Boolean(this.muya?.domNode)
            && typeof IntersectionObserver !== 'undefined'
        );
    }

    private _getViewportObserveTarget(): HTMLElement | null {
        // Observe the outer diagram figure, not the inner preview placeholder.
        // The placeholder sits at the top of the block and is only one line tall;
        // when a tall diagram re-enters the viewport from the bottom during
        // reverse scrolling, observing the placeholder would defer rendering
        // until the user scrolls all the way back to the diagram start.
        const figure = this.domNode?.closest('figure.mu-diagram-block') as HTMLElement | null;
        if (figure)
            return figure;
        if (this.parent?.blockName === 'diagram' && this.parent.domNode)
            return this.parent.domNode;
        return this.domNode ?? null;
    }

    private _getPlaceholderHeight(type = this._type, code = this._code): number {
        const key = buildDiagramCacheKey(this.muya, type, code);
        return getCachedDiagramHeight(this.muya, key) ?? estimateDiagramPlaceholderHeight(code);
    }

    private _renderLoadingPlaceholder(type = this._type, code = this._code): void {
        if (!this.domNode)
            return;
        const { i18n } = this.muya;
        const height = this._getPlaceholderHeight(type, code);
        const label = escapeHTML((type || 'diagram').toUpperCase());
        const loadingText = escapeHTML(i18n.t('Loading...'));
        this.domNode.style.minHeight = `${height}px`;
        this.domNode.innerHTML = `<div class="mu-diagram-placeholder" role="status" aria-live="polite">`
            + `<span class="mu-diagram-placeholder-spinner" aria-hidden="true"></span>`
            + `<span class="mu-diagram-placeholder-badge">${label}</span>`
            + `<span class="mu-diagram-placeholder-text">${loadingText}</span>`
            + `</div>`;
    }

    private _scheduleViewportRender(): void {
        if (!this.domNode)
            return;

        this._deferredVisibleRenderPending = true;
        this._renderLoadingPlaceholder();

        // DiagramPreview is constructed before DiagramBlock.appendAttachment(),
        // so resolve the outer figure after the current synchronous creation pass.
        const defer = typeof queueMicrotask === 'function'
            ? queueMicrotask
            : (fn: () => void) => Promise.resolve().then(fn);
        defer(() => {
            if (!this._deferredVisibleRenderPending || this.muya.isDestroyed)
                return;
            const cacheKey = buildDiagramCacheKey(this.muya, this._type, this._code);
            if (getCachedDiagramRender(this.muya, cacheKey)) {
                this._deferredVisibleRenderPending = false;
                this._viewportObserveTarget = null;
                void this.update(this._code);
                return;
            }
            const target = this._getViewportObserveTarget();
            if (!target)
                return;
            this._viewportObserveTarget = target;

            const queueState = getDiagramQueueState(this.muya);
            if (!queueState.observer) {
                this._deferredVisibleRenderPending = false;
                this._viewportObserveTarget = null;
                void this.update();
                return;
            }

            queueState.handlers.set(target, () => {
                this._viewportObserveTarget = null;
                if (!this._deferredVisibleRenderPending || this.muya.isDestroyed)
                    return;
                this._deferredVisibleRenderPending = false;
                enqueueDiagramRender(this.muya, {
                    preview: this,
                    target,
                    task: () => {
                        if (this.muya.isDestroyed || !this.domNode?.isConnected)
                            return Promise.resolve();
                        return this.update(this._code);
                    },
                    rearmOnSkip: () => {
                        if (!this.muya.isDestroyed && this.domNode?.isConnected && this._shouldDeferViewportRender(this._code))
                            this._scheduleViewportRender();
                    },
                });
            });
            queueState.observer.observe(target);
        });
    }

    private _cancelViewportRender(): void {
        cancelQueuedDiagramRender(this.muya, this);
        if (!this._deferredVisibleRenderPending)
            return;
        this._deferredVisibleRenderPending = false;
        const target = this._viewportObserveTarget ?? this._getViewportObserveTarget();
        this._viewportObserveTarget = null;
        const queueState = diagramQueueByMuya.get(this.muya);
        if (target && queueState) {
            queueState.handlers.delete(target);
            queueState.observer?.unobserve(target);
        }
    }

    override getState(): TState {
        debug.warn('You can never call `getState` in diagramPreview');
        return {} as TState;
    }

    private _cleanupViewer() {
        if (typeof this._viewerCleanup === 'function') {
            this._viewerCleanup();
        }
        this._viewerCleanup = undefined;
    }

    cleanupBeforeDehydrate() {
        ++this._renderToken;
        this._cancelViewportRender();
        this._cleanupViewer();
    }

    override remove(source = 'user') {
        this.cleanupBeforeDehydrate();
        if ((this.muya as any)?.editor?.jsonState) {
            super.remove(source);
        }
        else {
            this.domNode?.remove();
        }
        return this;
    }

    private _attachDOMEvents() {
        const clickObservable = fromEvent(this.domNode!, 'click');
        clickObservable.subscribe(this.clickHandler.bind(this));
    }

    clickHandler(event: Event) {
        event.preventDefault();
        event.stopPropagation();

        if (this._justDragged) {
            this._justDragged = false;
            return;
        }

        if (this.domNode?.closest('.mu-read-only') || (this.muya as any)?.options?.readOnly) {
            return;
        }

        if (this.parent == null)
            return;

        const cursorBlock = this.parent.firstContentInDescendant();
        cursorBlock?.setCursor(0, 0);
    }

    private _attachDiagramViewer() {
        this._cleanupViewer();

        const target = this.domNode;
        if (!target)
            return;

        const media = target.querySelector('svg, img') as (SVGSVGElement | HTMLImageElement | null);
        if (!media) {
            if (this._type === 'flowchart' || this._type === 'sequence') {
                const token = this._renderToken;
                const observer = new MutationObserver(() => {
                    if (token !== this._renderToken) {
                        observer.disconnect();
                        clearTimeout(timeoutId);
                        return;
                    }
                    if (target.querySelector('svg, img')) {
                        observer.disconnect();
                        clearTimeout(timeoutId);
                        this._attachDiagramViewer();
                    }
                });
                const timeoutId = setTimeout(() => observer.disconnect(), 5000);
                observer.observe(target, { childList: true, subtree: true });
                this._viewerCleanup = () => {
                    observer.disconnect();
                    clearTimeout(timeoutId);
                };
            }
            return;
        }

        target.classList.add('mu-diagram-interactive');
        media.classList.add('mu-diagram-svg');

        let scale = 1;
        let x = 0;
        let y = 0;
        let isExpanded = false;

        const applyTransform = (smooth = false) => {
            media.style.transition = smooth ? 'transform 0.15s ease-out' : 'none';
            media.style.transform = `translate(${x}px, ${y}px) scale(${scale})`;
        };

        const zoom = (delta: number) => {
            scale = Math.min(Math.max(0.2, Number.parseFloat((scale + delta).toFixed(2))), 8);
            applyTransform(true);
        };

        const pan = (dx: number, dy: number) => {
            x += dx;
            y += dy;
            applyTransform(true);
        };

        const reset = () => {
            scale = 1;
            x = 0;
            y = 0;
            isExpanded = false;
            fitBtn?.classList.remove('active');
            applyTransform(true);
        };

        const panel = document.createElement('div');
        panel.className = 'mermaid-viewer-control-panel';
        panel.setAttribute('contenteditable', 'false');

        panel.addEventListener('mousedown', (e) => {
            e.stopPropagation();
        });
        panel.addEventListener('click', (e) => {
            e.stopPropagation();
            e.preventDefault();
        });

        const createBtn = (
            className: string,
            svgIcon: string,
            onClick: () => void,
            label: string,
        ) => {
            const btn = document.createElement('button');
            btn.className = `btn ${className}`;
            btn.setAttribute('type', 'button');
            btn.setAttribute('aria-label', label);
            btn.setAttribute('title', label);
            btn.innerHTML = svgIcon;
            btn.addEventListener('click', (e) => {
                e.stopPropagation();
                e.preventDefault();
                onClick();
            });
            return btn;
        };

        const fitBtn = createBtn('fit-width', DIAGRAM_ICONS.fitWidth, () => {
            isExpanded = !isExpanded;
            fitBtn.classList.toggle('active', isExpanded);
            if (isExpanded) {
                const containerWidth = target.clientWidth || 600;
                const mediaRect = media.getBoundingClientRect();
                const currentWidth = mediaRect.width / scale;
                if (currentWidth > 0) {
                    scale = Math.min(Math.max(0.5, (containerWidth - 32) / currentWidth), 3);
                } else {
                    scale = 1.5;
                }
            } else {
                scale = 1;
            }
            x = 0;
            y = 0;
            applyTransform(true);
        }, '适应宽度');

        let isDockedOutside = false;
        const blockNode = (target.closest('.mu-diagram-block') as HTMLElement) || target;

        const popoutBtn = createBtn('mermaid-popout-btn', DIAGRAM_ICONS.popout, async () => {
            try {
                const pinTitle = getDiagramPinTitle(this._type);
                const invokePin = (content: string, w: number, h: number) => {
                    if ((window as any).electron?.ipcRenderer?.invoke) {
                        (window as any).electron.ipcRenderer.invoke('mt::pin-create', {
                            type: 'image',
                            content,
                            width: w,
                            height: h,
                            logicalWidth: w,
                            logicalHeight: h,
                            title: pinTitle,
                        });
                    }
                };
                const { editorBg, editorColor } = resolveDiagramThemeColors(target);
                const mediaRect = media.getBoundingClientRect();
                const logicalWidth = Math.max(300, Math.round(mediaRect.width / scale)) || 800;
                const logicalHeight = Math.max(200, Math.round(mediaRect.height / scale)) || 600;
                const MAX_EXPORT_DIM = 8192;
                const baseScale = Math.max(2, window.devicePixelRatio || 2) * 2;
                const maxFitScale = Math.min(
                    MAX_EXPORT_DIM / Math.max(1, logicalWidth),
                    MAX_EXPORT_DIM / Math.max(1, logicalHeight),
                );
                const exportScale = Math.max(1, Math.min(baseScale, maxFitScale));
                const exportWidth = Math.round(logicalWidth * exportScale);
                const exportHeight = Math.round(logicalHeight * exportScale);

                const isSvg = media.tagName.toLowerCase() === 'svg';
                let sourceUrl = '';
                if (isSvg) {
                    const svgEl = media as SVGSVGElement;
                    const clone = svgEl.cloneNode(true) as SVGSVGElement;
                    clone.setAttribute('xmlns', 'http://www.w3.org/2000/svg');
                    clone.style.transform = '';
                    clone.style.transition = '';

                    if (!clone.getAttribute('viewBox') && mediaRect.width > 0 && mediaRect.height > 0) {
                        clone.setAttribute('viewBox', `0 0 ${logicalWidth} ${logicalHeight}`);
                    }
                    clone.setAttribute('width', `${exportWidth}`);
                    clone.setAttribute('height', `${exportHeight}`);

                    applyPopoutThemeToSvg(clone, this._type, editorBg, editorColor);

                    const svgString = new XMLSerializer().serializeToString(clone);
                    let base64Data = '';
                    try {
                        base64Data = btoa(unescape(encodeURIComponent(svgString)));
                    } catch {
                        base64Data = btoa(svgString);
                    }
                    sourceUrl = `data:image/svg+xml;base64,${base64Data}`;
                } else {
                    sourceUrl = (media as HTMLImageElement).currentSrc || (media as HTMLImageElement).src || '';
                    if (!sourceUrl)
                        return;
                }

                const img = new Image();
                img.crossOrigin = 'anonymous';
                img.onload = () => {
                    try {
                        const canvas = document.createElement('canvas');
                        canvas.width = exportWidth;
                        canvas.height = exportHeight;
                        const ctx = canvas.getContext('2d');
                        if (ctx) {
                            ctx.imageSmoothingEnabled = true;
                            ctx.imageSmoothingQuality = 'high';
                            ctx.fillStyle = editorBg;
                            ctx.fillRect(0, 0, exportWidth, exportHeight);
                            ctx.drawImage(img, 0, 0, exportWidth, exportHeight);
                            const pngDataUrl = canvas.toDataURL('image/png');
                            invokePin(pngDataUrl, logicalWidth, logicalHeight);
                            return;
                        }
                    } catch (err) {
                        console.warn('[Mermaid Popout] Canvas rasterization failed, using source fallback:', err);
                    }

                    invokePin(sourceUrl, logicalWidth, logicalHeight);
                };
                img.onerror = (err) => {
                    console.warn('[Mermaid Popout] Image rasterization failed, using source fallback:', err);
                    invokePin(sourceUrl, logicalWidth, logicalHeight);
                };
                img.src = sourceUrl;
            } catch (err) {
                console.error('[Mermaid Popout] Failed to pop out diagram:', err);
            }
        }, '独立窗口展示 (置顶贴图)');

        const updateDockState = () => {
            if (isDockedOutside) {
                panel.classList.add('dock-outside');
                popoutBtn.classList.add('dock-outside');
                blockNode.classList.add('has-docked-outside');
                if (panel.parentElement !== blockNode) {
                    blockNode.appendChild(panel);
                }
                if (popoutBtn.parentElement !== blockNode) {
                    blockNode.appendChild(popoutBtn);
                }
                dockBtn.innerHTML = DIAGRAM_ICONS.dockInside;
                dockBtn.setAttribute('title', '移到内部');
                dockBtn.setAttribute('aria-label', '移到内部');
            } else {
                panel.classList.remove('dock-outside');
                popoutBtn.classList.remove('dock-outside');
                blockNode.classList.remove('has-docked-outside');
                if (panel.parentElement !== target) {
                    target.appendChild(panel);
                }
                if (popoutBtn.parentElement !== target) {
                    target.appendChild(popoutBtn);
                }
                dockBtn.innerHTML = DIAGRAM_ICONS.dockOutside;
                dockBtn.setAttribute('title', '移到外部');
                dockBtn.setAttribute('aria-label', '移到外部');
            }
        };

        const dockBtn = createBtn('dock-toggle', DIAGRAM_ICONS.dockOutside, () => {
            isDockedOutside = !isDockedOutside;
            updateDockState();
        }, '移到外部');

        panel.appendChild(fitBtn);
        panel.appendChild(createBtn('up', DIAGRAM_ICONS.chevronUp, () => pan(0, 100), '向上平移'));
        panel.appendChild(createBtn('zoom-in', DIAGRAM_ICONS.zoomIn, () => zoom(0.2), '放大'));
        panel.appendChild(createBtn('left', DIAGRAM_ICONS.chevronLeft, () => pan(100, 0), '向左平移'));
        panel.appendChild(createBtn('reset', DIAGRAM_ICONS.reset, () => reset(), '重置视图'));
        panel.appendChild(createBtn('right', DIAGRAM_ICONS.chevronRight, () => pan(-100, 0), '向右平移'));
        panel.appendChild(dockBtn);
        panel.appendChild(createBtn('down', DIAGRAM_ICONS.chevronDown, () => pan(0, -100), '向下平移'));
        panel.appendChild(createBtn('zoom-out', DIAGRAM_ICONS.zoomOut, () => zoom(-0.2), '缩小'));

        const updatePanelScale = () => {
            if (!target || !panel) return;
            const w = target.clientWidth || 0;
            const h = target.clientHeight || 0;
            if (w > 0 && h > 0) {
                const availableW = Math.max(20, w - 16);
                const availableH = Math.max(20, h - 16);
                const scaleFactor = Math.min(1.0, Math.max(0.42, Math.min(availableW / 92, availableH / 92)));
                panel.style.setProperty('--panel-scale', scaleFactor.toFixed(3));
            }
        };

        updatePanelScale();
        const ro = new ResizeObserver(() => {
            updatePanelScale();
        });
        ro.observe(target);

        target.appendChild(panel);
        target.appendChild(popoutBtn);

        let isDragging = false;
        let startX = 0;
        let startY = 0;
        let initialX = 0;
        let initialY = 0;
        let hasMoved = false;

        const onMouseDown = (e: MouseEvent) => {
            if (e.button !== 0)
                return;
            if ((e.target as HTMLElement).closest('.mermaid-viewer-control-panel') || (e.target as HTMLElement).closest('.mermaid-popout-btn'))
                return;

            isDragging = true;
            hasMoved = false;
            startX = e.clientX;
            startY = e.clientY;
            initialX = x;
            initialY = y;

            target.style.cursor = GRABBING_CURSOR;
            media.style.transition = 'none';

            window.addEventListener('mousemove', onMouseMove);
            window.addEventListener('mouseup', onMouseUp);
        };

        const onMouseMove = (e: MouseEvent) => {
            if (!isDragging)
                return;
            const dx = e.clientX - startX;
            const dy = e.clientY - startY;
            if (Math.hypot(dx, dy) > 4) {
                hasMoved = true;
            }
            x = initialX + dx;
            y = initialY + dy;
            applyTransform(false);
        };

        const onMouseUp = () => {
            if (!isDragging)
                return;
            isDragging = false;
            target.style.cursor = '';
            media.style.transition = 'transform 0.15s ease-out';
            window.removeEventListener('mousemove', onMouseMove);
            window.removeEventListener('mouseup', onMouseUp);

            if (hasMoved) {
                this._justDragged = true;
                setTimeout(() => {
                    this._justDragged = false;
                }, 100);
            }
        };

        const onWheel = (e: WheelEvent) => {
            if (e.ctrlKey || e.metaKey) {
                e.preventDefault();
                e.stopPropagation();
                const delta = e.deltaY < 0 ? 0.15 : -0.15;
                zoom(delta);
            }
        };

        target.addEventListener('mousedown', onMouseDown);
        target.addEventListener('wheel', onWheel, { passive: false });

        this._viewerCleanup = () => {
            target.removeEventListener('mousedown', onMouseDown);
            target.removeEventListener('wheel', onWheel);
            window.removeEventListener('mousemove', onMouseMove);
            window.removeEventListener('mouseup', onMouseUp);
            ro.disconnect();
            blockNode.classList.remove('has-docked-outside');
            panel.remove();
            popoutBtn.remove();
            target.classList.remove('mu-diagram-interactive', 'mu-diagram-fullwidth');
            target.style.cursor = '';
        };
    }

    private _findDiagramScrollContainer(): HTMLElement | null {
        let cur: HTMLElement | null = this.muya?.domNode ?? null;
        while (cur) {
            const oy = typeof getComputedStyle === 'function' ? getComputedStyle(cur).overflowY : '';
            if (oy === 'auto' || oy === 'scroll' || oy === 'overlay')
                return cur;
            cur = cur.parentElement;
        }
        return null;
    }

    private _restoreDiagramLayout(fig: HTMLElement | null, heightBefore: number): void {
        if (!fig)
            return;
        if ('muKeepMinHeight' in fig.dataset) {
            fig.style.minHeight = fig.dataset.muKeepMinHeight || '';
            delete fig.dataset.muKeepMinHeight;
        }
        const scrollEl = this._findDiagramScrollContainer();
        if (scrollEl && scrollEl.scrollTop > 0 && heightBefore > 0) {
            const heightAfter = fig.offsetHeight;
            const delta = heightAfter - heightBefore;
            if (Math.abs(delta) >= 0.5) {
                const scrollTopPx = scrollEl.getBoundingClientRect().top;
                const figTop = fig.getBoundingClientRect().top;
                if (figTop < scrollTopPx) {
                    scrollEl.scrollTop += delta;
                }
            }
        }
    }

    async update(code = this._code) {
        this._cancelViewportRender();
        const { i18n } = this.muya;
        if (this._code !== code)
            this._code = code;

        if (code) {
            const token = ++this._renderToken;
            const wasConnected = Boolean(this.domNode?.isConnected);
            const isAborted = () =>
                token !== this._renderToken
                || Boolean(this.muya.isDestroyed)
                || (wasConnected && !this.domNode?.isConnected);
            const fig = this.domNode?.closest('figure.mu-diagram-block') as HTMLElement | null;
            const heightBefore = fig ? fig.offsetHeight : 0;
            const { mermaidTheme, vegaTheme, plantumlServer, sequenceTheme } = this.muya.options;
            const { _type: type } = this;
            const cacheKey = buildDiagramCacheKey(this.muya, type, code);
            const cached = getCachedDiagramRender(this.muya, cacheKey);
            if (cached) {
                this._cleanupViewer();
                this.domNode!.style.minHeight = '';
                this.domNode!.innerHTML = cached.html;
                rewriteCachedDiagramIds(this.domNode!);
                this._attachDiagramViewer();
                this._restoreDiagramLayout(fig, heightBefore);
                return;
            }

            const hasExistingLiveGraphic = Boolean(
                type === 'mermaid'
                && fig?.classList.contains('mu-active')
                && this.domNode?.querySelector('svg, img'),
            );
            if (!hasExistingLiveGraphic) {
                this._cleanupViewer();
                this._renderLoadingPlaceholder(type, code);
            }

            try {
                await renderDiagram({
                    target: this.domNode!,
                    code,
                    type,
                    mermaidTheme,
                    vegaTheme,
                    plantumlServer,
                    sequenceTheme,
                    isStale: isAborted,
                });
                if (isAborted())
                    return;
                this.domNode!.style.minHeight = '';
                const renderedHtml = this.domNode!.innerHTML;
                const hasRenderableSvg = type !== 'flowchart' && type !== 'sequence'
                    || Boolean(this.domNode!.querySelector('svg'));
                if (renderedHtml && hasRenderableSvg) {
                    const renderedHeight = Math.max(
                        this.domNode!.offsetHeight || 0,
                        this.domNode!.scrollHeight || 0,
                    );
                    setCachedDiagramRender(this.muya, cacheKey, {
                        html: renderedHtml,
                        height: renderedHeight,
                        byteSize: (renderedHtml.length + code.length) * 2,
                    });
                    if (renderedHeight > 0)
                        setCachedDiagramHeight(this.muya, cacheKey, renderedHeight);
                }
                this._attachDiagramViewer();
            }
            catch (error) {
                if (isAborted())
                    return;
                this.domNode!.style.minHeight = '';
                this._cleanupViewer();
                const detail
                    = error instanceof Error ? error.message : String(error);
                debug.error(`render ${type} diagram failed: ${detail}`);
                this.domNode!.innerHTML = `<div class="mu-diagram-error">&lt; ${i18n.t(
                    'Invalid Diagram Code',
                )} &gt;<div class="mu-diagram-error-detail">${sanitize(
                    detail,
                    PREVIEW_DOMPURIFY_CONFIG,
                    true,
                )}</div></div>`;
            }
            finally {
                if (!isAborted())
                    this._restoreDiagramLayout(fig, heightBefore);
            }
        }
        else {
            ++this._renderToken;
            this.domNode!.style.minHeight = '';
            this._cleanupViewer();
            this.domNode!.innerHTML = `<div class="${CLASS_NAMES.MU_EMPTY}">&lt; ${i18n.t(
                'Empty Diagram',
            )} &gt;</div>`;
        }
    }
}

export default DiagramPreview;
