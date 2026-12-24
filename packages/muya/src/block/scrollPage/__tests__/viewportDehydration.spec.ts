// @vitest-environment happy-dom
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { MAX_CLIPBOARD_COPY_CHARS } from '../../../clipboard/copyData';
import { BLOCK_DOM_PROPERTY } from '../../../config';
import { Muya } from '../../../muya';

type IOCallback = (entries: Array<{ target: Element; isIntersecting: boolean }>) => void;

class MockIntersectionObserver {
    static instances: MockIntersectionObserver[] = [];
    callback: IOCallback;
    options: IntersectionObserverInit;
    observed = new Set<Element>();

    constructor(callback: IOCallback, options: IntersectionObserverInit = {}) {
        this.callback = callback;
        this.options = options;
        MockIntersectionObserver.instances.push(this);
    }

    observe(el: Element) {
        this.observed.add(el);
    }

    unobserve(el: Element) {
        this.observed.delete(el);
    }

    disconnect() {
        this.observed.clear();
    }

    trigger(entries: Array<{ target: Element; isIntersecting: boolean }>) {
        this.callback(entries);
    }
}

const flushRaf = () => new Promise<void>(resolve => setTimeout(resolve, 35));

describe('ScrollPage 10x10 viewport dehydration and selection/copy locks', () => {
    let origIO: unknown;
    let host: HTMLElement | null = null;
    let muya: Muya | null = null;

    beforeEach(() => {
        MockIntersectionObserver.instances = [];
        origIO = globalThis.IntersectionObserver;
        (globalThis as unknown as { IntersectionObserver: unknown }).IntersectionObserver = MockIntersectionObserver;
    });

    afterEach(() => {
        muya?.destroy();
        muya = null;
        host?.remove();
        host = null;
        (globalThis as unknown as { IntersectionObserver: unknown }).IntersectionObserver = origIO;
        vi.restoreAllMocks();
    });

    function buildLargeMarkdown(count = 70): string {
        return Array.from({ length: count }, (_, i) =>
            `## Heading ${i}\n\nParagraph content block number ${i} with **bold** details and enough padding text to exceed ten kilobytes across the whole document.\n`,
        ).join('\n');
    }

    it('uses a 10-screen buffer, dehydrates offscreen blocks with minHeight, pauses on selection/copy, and rehydrates cleanly', async () => {
        host = document.createElement('div');
        document.body.appendChild(host);

        const md = buildLargeMarkdown(85); // 170 top-level blocks, > 10KB
        muya = new Muya(host, { markdown: md });
        Object.defineProperty(muya.domNode, 'clientHeight', { value: 600, configurable: true });
        muya.init();

        // Wait for chunked render completion
        for (let i = 0; i < 30 && muya.editor.scrollPage!.hasPendingRender(); i++) {
            await flushRaf();
        }
        expect(muya.editor.scrollPage!.length()).toBe(170);

        // Pick a paragraph block at index 5 (not the active caret block 0)
        const targetBlock = muya.editor.scrollPage!.find(5) as any;
        expect(targetBlock.domNode).toBeTruthy();
        vi.spyOn(targetBlock.domNode, 'getBoundingClientRect').mockReturnValue({
            height: 72,
            width: 800,
            top: -1500,
            bottom: -1428,
            left: 0,
            right: 800,
            x: 0,
            y: -1500,
            toJSON: () => ({}),
        });

        // Root viewport observer is the first MockIntersectionObserver created for ScrollPage (root = muya.domNode)
        const scrollObserver = MockIntersectionObserver.instances.find(
            inst => inst.options.root === muya!.domNode,
        )!;
        expect(scrollObserver).toBeDefined();
        expect(scrollObserver.options.rootMargin).toBe('6000px 0px 6000px 0px'); // 10 screens above/below at 600px

        // 1. Copy lock pauses dehydration even when block goes offscreen
        muya.editor.scrollPage!.setCopyLock(true);
        scrollObserver.trigger([{ target: targetBlock.domNode, isIntersecting: false }]);
        await flushRaf();
        expect(targetBlock.domNode.dataset.muDehydrated).toBeUndefined();
        expect(targetBlock.domNode.innerHTML).not.toBe('');

        // 2. Releasing copy lock resumes dehydration immediately
        muya.editor.scrollPage!.setCopyLock(false);
        await flushRaf();
        expect(targetBlock.domNode.dataset.muDehydrated).toBe('1');
        expect(targetBlock.domNode.style.minHeight).toBe('72px');
        expect(targetBlock.domNode.innerHTML).toBe('');
        expect(muya.editor.scrollPage!.hasDehydratedBlocks()).toBe(true);

        // 3. Re-entering 1x5 window rehydrates the block from jsonState
        scrollObserver.trigger([{ target: targetBlock.domNode, isIntersecting: true }]);
        const restoredBlock = muya.editor.scrollPage!.find(5) as any;
        expect(restoredBlock.domNode.dataset.muDehydrated).toBeUndefined();
        expect(restoredBlock.domNode.textContent).toContain('Paragraph content block number');
        expect(muya.editor.scrollPage!.hasDehydratedBlocks()).toBe(false);

        // 4. Non-collapsed selection pauses dehydration; collapsing selection triggers eviction
        vi.spyOn(restoredBlock.domNode, 'getBoundingClientRect').mockReturnValue({
            height: 64,
            width: 800,
            top: -1500,
            bottom: -1436,
            left: 0,
            right: 800,
            x: 0,
            y: -1500,
            toJSON: () => ({}),
        });
        vi.spyOn(muya.editor.selection, 'hasNonCollapsedSelection').mockReturnValue(true);
        scrollObserver.trigger([{ target: restoredBlock.domNode, isIntersecting: false }]);
        await flushRaf();
        expect(restoredBlock.domNode.dataset.muDehydrated).toBeUndefined();

        // Selection collapses -> selectionchange fires -> block dehydrates
        vi.spyOn(muya.editor.selection, 'hasNonCollapsedSelection').mockReturnValue(false);
        document.dispatchEvent(new Event('selectionchange'));
        await flushRaf();
        expect(restoredBlock.domNode.dataset.muDehydrated).toBe('1');
        expect(restoredBlock.domNode.style.minHeight).toBe('64px');

        // 5. selectAll / ensureAllHydrated restores all dehydrated blocks for full copy
        // First selectAll expands collapsed cursor to the current single block; second escalates to selectAllContent()
        muya.selectAll();
        muya.selectAll();
        expect(muya.editor.scrollPage!.hasDehydratedBlocks()).toBe(false);
        const rehydratedForCopy = muya.editor.scrollPage!.find(5) as any;
        expect(rehydratedForCopy.domNode[BLOCK_DOM_PROPERTY]).toBe(rehydratedForCopy);
        expect(rehydratedForCopy.domNode.textContent).toContain('Paragraph content block number');
    });

    it('truncates oversized copy (> 50k chars) without inflating middle dehydrated blocks', async () => {
        const longPara = 'X'.repeat(180);
        const hugeMd = Array.from({ length: 420 }, (_, i) => `Section ${i}: ${longPara}`).join('\n\n'); // > 80KB (> 50k chars)
        host = document.createElement('div');
        document.body.appendChild(host);

        muya = new Muya(host, { markdown: hugeMd });
        Object.defineProperty(muya.domNode, 'clientHeight', { value: 600, configurable: true });
        muya.init();
        for (let i = 0; i < 40 && muya.editor.scrollPage!.hasPendingRender(); i++) {
            await flushRaf();
        }

        // Dehydrate middle block #10 and confirm copying from first -> last keeps #10 dehydrated & truncates <= 50k
        const midBlock = muya.editor.scrollPage!.find(10) as any;
        vi.spyOn(midBlock.domNode, 'getBoundingClientRect').mockReturnValue({
            height: 60,
            width: 600,
            top: -1200,
            bottom: -1140,
            left: 0,
            right: 600,
            x: 0,
            y: -1200,
            toJSON: () => ({}),
        });
        const scrollObserver = MockIntersectionObserver.instances[0]!;
        scrollObserver.trigger([{ target: midBlock.domNode, isIntersecting: false }]);
        await flushRaf();
        expect(midBlock.domNode.dataset.muDehydrated).toBe('1');

        const firstBlock = muya.editor.scrollPage!.firstContentInDescendant()!;
        const lastBlock = muya.editor.scrollPage!.lastContentInDescendant()!;
        muya.editor.selection.setSelection(
            { offset: 0, block: firstBlock, path: firstBlock.path },
            { offset: lastBlock.text.length, block: lastBlock, path: lastBlock.path },
        );

        const payload = muya.editor.clipboard.getClipboardData({ includeHtml: false });
        expect(payload.truncated).toBe(true);
        expect(payload.text.length).toBeLessThanOrEqual(MAX_CLIPBOARD_COPY_CHARS);
        expect(payload.html).toBe('');
        expect(midBlock.domNode.dataset.muDehydrated).toBe('1');
    });

    it('preserves Table cell data and fires zero json-change events on dehydrate/rehydrate, while compensating scrollTop', async () => {
        const tableMd = [
            '| Column A | Column B | Column C |',
            '| --- | --- | --- |',
            '| DB_TRX_ID | Transaction ID | 6 bytes |',
            '| DB_ROLL_PTR | Rollback Pointer | 7 bytes |',
            '| DB_ROW_ID | Hidden Row ID | 6 bytes |',
        ].join('\n');

        const filler = Array.from({ length: 120 }, (_, i) =>
            `## Section ${i}\n\nParagraph ${i} with enough detail text to exceed ten kilobytes across the document.`,
        ).join('\n\n');
        const fullMd = `${filler.slice(0, Math.floor(filler.length / 2))}\n\n${tableMd}\n\n${filler.slice(Math.floor(filler.length / 2))}`;

        host = document.createElement('div');
        host.style.overflowY = 'auto';
        document.body.appendChild(host);

        muya = new Muya(host, { markdown: fullMd });
        Object.defineProperty(muya.domNode, 'clientHeight', { value: 600, configurable: true });
        let jsonChanges = 0;
        muya.on('json-change', () => {
            jsonChanges++;
        });
        muya.init();
        for (let i = 0; i < 40 && muya.editor.scrollPage!.hasPendingRender(); i++) {
            await flushRaf();
        }

        const expectedMd = muya.getMarkdown();
        let tableIdx = -1;
        let idx = 0;
        for (const child of muya.editor.scrollPage!.children.iterator()) {
            if ((child as any).blockName === 'table') {
                tableIdx = idx;
                break;
            }
            idx++;
        }
        expect(tableIdx).toBeGreaterThan(-1);

        const tableBlock = muya.editor.scrollPage!.find(tableIdx) as any;
        expect(tableBlock.domNode.textContent).toContain('DB_TRX_ID');

        vi.spyOn(tableBlock.domNode, 'getBoundingClientRect').mockReturnValue({
            height: 180,
            width: 700,
            top: -2000,
            bottom: -1820,
            left: 0,
            right: 700,
            x: 0,
            y: -2000,
            toJSON: () => ({}),
        });

        // Also test scroll anchor compensation with visible block below
        muya.domNode.scrollTop = 1500;
        const anchorBlock = muya.editor.scrollPage!.find(tableIdx + 5) as any;
        let anchorReadCount = 0;
        vi.spyOn(anchorBlock.domNode, 'getBoundingClientRect').mockImplementation(() => {
            anchorReadCount++;
            // Simulate height delta (+90px) occurring above visible anchor during rehydration:
            // First 2 reads happen before/after evict sweep at top=120; during rehydration before=120, after=210.
            const top = anchorReadCount >= 4 ? 210 : 120;
            return {
                height: 40,
                width: 700,
                top,
                bottom: top + 40,
                left: 0,
                right: 700,
                x: 0,
                y: top,
                toJSON: () => ({}),
            };
        });

        const scrollObserver = MockIntersectionObserver.instances[0]!;
        scrollObserver.trigger([{ target: tableBlock.domNode, isIntersecting: false }]);
        await flushRaf();

        expect(tableBlock.domNode.dataset.muDehydrated).toBe('1');
        expect(jsonChanges).toBe(0);
        expect(muya.getMarkdown()).toBe(expectedMd);

        scrollObserver.trigger([{ target: tableBlock.domNode, isIntersecting: true }]);

        const restoredTable = muya.editor.scrollPage!.find(tableIdx) as any;
        expect(restoredTable.domNode.dataset.muDehydrated).toBeUndefined();
        expect(restoredTable.domNode.textContent).toContain('DB_TRX_ID');
        expect(restoredTable.domNode.textContent).toContain('Rollback Pointer');
        expect(restoredTable.domNode.textContent).toContain('Hidden Row ID');
        expect(jsonChanges).toBe(0);
        expect(muya.domNode.scrollTop).toBe(1590);

        // Also verify hydrateBlockElement returns live connected DOM element when dehydrating a heading
        const headingBefore = muya.editor.scrollPage!.find(tableIdx - 2) as any;
        vi.spyOn(headingBefore.domNode, 'getBoundingClientRect').mockReturnValue({
            height: 40,
            width: 700,
            top: -1800,
            bottom: -1760,
            left: 0,
            right: 700,
            x: 0,
            y: -1800,
            toJSON: () => ({}),
        });
        const oldHeadingEl = headingBefore.domNode;
        const tocBeforeDehydrate = muya.getTOC();
        scrollObserver.trigger([{ target: oldHeadingEl, isIntersecting: false }]);
        await flushRaf();
        expect(oldHeadingEl.dataset.muDehydrated).toBe('1');

        // TOC must still keep non-empty heading titles and matching slugs while heading is dehydrated
        const tocWhileDehydrated = muya.getTOC();
        expect(tocWhileDehydrated.length).toBe(tocBeforeDehydrate.length);
        expect(tocWhileDehydrated.every(item => item.content.length > 0)).toBe(true);
        expect(tocWhileDehydrated.map(i => i.slug)).toEqual(tocBeforeDehydrate.map(i => i.slug));

        const hydratedEl = muya.hydrateBlockElement(oldHeadingEl);
        expect(hydratedEl).toBeTruthy();
        expect(hydratedEl).not.toBe(oldHeadingEl);
        expect((hydratedEl as Element).isConnected).toBe(true);
        expect(oldHeadingEl.isConnected).toBe(false);
        expect(muya.getTOC().map(i => i.slug)).toEqual(tocBeforeDehydrate.map(i => i.slug));
        expect(jsonChanges).toBe(0);
    });

    it('re-evaluates segmented render when small doc expands past 10KB via replaceContent', async () => {
        host = document.createElement('div');
        document.body.appendChild(host);

        const smallMd = '# Short\n\nUnder 10KB.';
        muya = new Muya(host, { markdown: smallMd });
        Object.defineProperty(muya.domNode, 'clientHeight', { value: 600, configurable: true });
        muya.init();

        expect(MockIntersectionObserver.instances.length).toBe(0);

        const largeMd = buildLargeMarkdown(85);
        muya.replaceContent(largeMd);
        expect(muya.editor.jsonState.lastContentLength).toBe(0);
        expect(MockIntersectionObserver.instances.length).toBeGreaterThan(0);

        for (let i = 0; i < 30 && muya.editor.scrollPage!.hasPendingRender(); i++) {
            await flushRaf();
        }
        expect(muya.editor.scrollPage!.length()).toBe(170);
    });

    it('time-slices bulk fast-scroll rehydration across frames and cancels blocks that leave window', async () => {
        host = document.createElement('div');
        document.body.appendChild(host);

        const md = buildLargeMarkdown(85); // 170 top-level blocks
        muya = new Muya(host, { markdown: md });
        Object.defineProperty(muya.domNode, 'clientHeight', { value: 600, configurable: true });
        muya.init();

        for (let i = 0; i < 30 && muya.editor.scrollPage!.hasPendingRender(); i++) {
            await flushRaf();
        }

        const scrollObserver = MockIntersectionObserver.instances.find(
            inst => inst.options.root === muya!.domNode,
        )!;
        const targets: any[] = [];
        for (let i = 2; i < 32; i++) {
            const b = muya.editor.scrollPage!.find(i) as any;
            vi.spyOn(b.domNode, 'getBoundingClientRect').mockReturnValue({
                height: 40,
                width: 700,
                top: -2000,
                bottom: -1960,
                left: 0,
                right: 700,
                x: 0,
                y: -2000,
                toJSON: () => ({}),
            });
            targets.push(b);
        }

        // Dehydrate 30 blocks offscreen
        scrollObserver.trigger(targets.map(b => ({ target: b.domNode, isIntersecting: false })));
        await flushRaf();
        expect(targets.every(b => b.domNode.dataset.muDehydrated === '1')).toBe(true);

        // Simulate rapid scroll: all 30 enter offscreen buffer (outside visible 1x1 screen),
        // then first 15 immediately exit before the next animation frame arrives.
        let nowMs = 0;
        vi.spyOn(performance, 'now').mockImplementation(() => {
            nowMs += 4;
            return nowMs;
        });

        scrollObserver.trigger(
            targets.map(b => ({
                target: b.domNode,
                isIntersecting: true,
                boundingClientRect: { top: 2000, bottom: 2040, height: 40, width: 700, left: 0, right: 700, x: 0, y: 2000, toJSON: () => ({}) } as DOMRectReadOnly,
            })) as unknown as Array<{ target: Element; isIntersecting: boolean }>,
        );

        // At most one frame slice should have hydrated synchronously
        const hydratedAfterFirstTick = targets.filter((_, idx) => {
            const b = muya!.editor.scrollPage!.find(idx + 2) as any;
            return b.domNode.dataset.muDehydrated === undefined;
        }).length;
        expect(hydratedAfterFirstTick).toBeGreaterThanOrEqual(6);
        expect(hydratedAfterFirstTick).toBeLessThan(30);

        // Remaining buffer blocks that immediately leave window get cancelled
        const tailTargets = targets.slice(20);
        scrollObserver.trigger(tailTargets.map(b => ({ target: b.domNode, isIntersecting: false })));
        for (let i = 0; i < 6; i++) {
            await flushRaf();
        }
        // Tail blocks that left before their frame should remain dehydrated rather than wasting CPU
        expect(tailTargets.every(b => b.domNode.dataset.muDehydrated === '1')).toBe(true);
    });

    it('preserves dehydrated state across viewport resize / typography rebuilds without losing track', async () => {
        host = document.createElement('div');
        document.body.appendChild(host);

        const md = buildLargeMarkdown(85);
        muya = new Muya(host, { markdown: md });
        Object.defineProperty(muya.domNode, 'clientHeight', { value: 600, configurable: true });
        muya.init();

        for (let i = 0; i < 30 && muya.editor.scrollPage!.hasPendingRender(); i++) {
            await flushRaf();
        }

        const blockBefore = muya.editor.scrollPage!.find(5) as any;
        const reusedBlock = muya.editor.scrollPage!.find(12) as any;
        vi.spyOn(blockBefore.domNode, 'getBoundingClientRect').mockReturnValue({
            height: 60,
            width: 700,
            top: -2000,
            bottom: -1940,
            left: 0,
            right: 700,
            x: 0,
            y: -2000,
            toJSON: () => ({}),
        });

        const firstObserver = MockIntersectionObserver.instances.find(
            inst => inst.options.root === muya!.domNode,
        )!;
        firstObserver.trigger([{ target: blockBefore.domNode, isIntersecting: false }]);
        await flushRaf();
        expect(blockBefore.domNode.dataset.muDehydrated).toBe('1');
        expect(muya.editor.scrollPage!.hasDehydratedBlocks()).toBe(true);

        // Simulate window height resize + fontSize change triggering invalidateViewportLayout
        Object.defineProperty(muya.domNode, 'clientHeight', { value: 900, configurable: true });
        muya.setOptions({ fontSize: 20 });

        const rebuiltObserver = MockIntersectionObserver.instances.at(-1)!;
        expect(rebuiltObserver).not.toBe(firstObserver);
        expect(rebuiltObserver.options.rootMargin).toBe('9000px 0px 9000px 0px'); // 10 * 900 = 9000
        // Dehydrated map must stay intact across observer rebuild, and non-dehydrated overlap stays reused
        expect(muya.editor.scrollPage!.hasDehydratedBlocks()).toBe(true);
        expect(muya.editor.scrollPage!.find(12)).toBe(reusedBlock);

        // Entering the resized window still cleanly rehydrates the preserved block
        rebuiltObserver.trigger([{ target: blockBefore.domNode, isIntersecting: true }]);
        const restored = muya.editor.scrollPage!.find(5) as any;
        expect(restored.domNode.dataset.muDehydrated).toBeUndefined();
        expect(restored.domNode.textContent).toContain('Paragraph content block number');
    });

    it('retains the whole document without dehydration when it fits within 21 screens', async () => {
        host = document.createElement('div');
        document.body.appendChild(host);

        const md = buildLargeMarkdown(85);
        muya = new Muya(host, { markdown: md });
        Object.defineProperty(muya.domNode, 'clientHeight', { value: 600, configurable: true });
        Object.defineProperty(muya.domNode, 'scrollHeight', { value: 600 * 18, configurable: true });
        muya.init();

        for (let i = 0; i < 30 && muya.editor.scrollPage!.hasPendingRender(); i++) {
            await flushRaf();
        }

        const block = muya.editor.scrollPage!.find(5) as any;
        vi.spyOn(block.domNode, 'getBoundingClientRect').mockReturnValue({
            height: 72,
            width: 800,
            top: -1500,
            bottom: -1428,
            left: 0,
            right: 800,
            x: 0,
            y: -1500,
            toJSON: () => ({}),
        });
        const scrollObserver = MockIntersectionObserver.instances.find(
            inst => inst.options.root === muya!.domNode,
        )!;
        scrollObserver.trigger([{ target: block.domNode, isIntersecting: false }]);
        await flushRaf();
        await flushRaf();
        expect(muya.editor.scrollPage!.hasDehydratedBlocks()).toBe(false);
        expect((muya.editor.scrollPage!.find(5) as any).domNode.dataset.muDehydrated).toBeUndefined();
        expect((muya.editor.scrollPage!.find(5) as any).domNode.textContent).toContain('Paragraph content block number');
    });

    it('shifts the 10-screen window only after scrolling a 5-screen step', async () => {
        host = document.createElement('div');
        document.body.appendChild(host);

        const md = buildLargeMarkdown(85);
        muya = new Muya(host, { markdown: md });
        Object.defineProperty(muya.domNode, 'clientHeight', { value: 600, configurable: true });
        Object.defineProperty(muya.domNode, 'scrollHeight', { value: 600 * 40, configurable: true });
        muya.init();

        for (let i = 0; i < 30 && muya.editor.scrollPage!.hasPendingRender(); i++) {
            await flushRaf();
        }

        const initialCount = MockIntersectionObserver.instances.length;
        const scrollPage = muya.editor.scrollPage as any;

        // 4 screens down: still inside the same 5-screen step, no window shift.
        Object.defineProperty(muya.domNode, 'scrollTop', { value: 2400, configurable: true });
        muya.domNode.dispatchEvent(new Event('scroll'));
        await new Promise(resolve => setTimeout(resolve, 80));
        expect(scrollPage._windowAnchorScreen).toBe(0);
        expect(MockIntersectionObserver.instances.length).toBe(initialCount);

        // 5 screens down: shift happens from the scroll rAF (before the 120ms idle
        // timer), while reusing the single observer for the constant ±10 margin.
        Object.defineProperty(muya.domNode, 'scrollTop', { value: 3000, configurable: true });
        muya.domNode.dispatchEvent(new Event('scroll'));
        await new Promise(resolve => setTimeout(resolve, 80));
        expect(scrollPage._windowAnchorScreen).toBeCloseTo(5, 1);
        expect(MockIntersectionObserver.instances.length).toBe(initialCount);
        expect(MockIntersectionObserver.instances.at(-1)!.options.rootMargin).toBe('6000px 0px 6000px 0px');
    });

    it('re-evaluates whole-document retention when pending render is flushed by a jump', async () => {
        host = document.createElement('div');
        document.body.appendChild(host);

        const md = buildLargeMarkdown(85);
        muya = new Muya(host, { markdown: md });
        Object.defineProperty(muya.domNode, 'clientHeight', { value: 600, configurable: true });
        Object.defineProperty(muya.domNode, 'scrollHeight', { value: 600 * 18, configurable: true });
        muya.init();

        const scrollPage = muya.editor.scrollPage as any;
        expect(scrollPage.hasPendingRender()).toBe(true);
        expect(scrollPage._wholeDocumentRetained).toBe(true);

        // Simulate the document growing past 21 screens before a TOC/search jump
        // flushes the remaining pending blocks in one call.
        Object.defineProperty(muya.domNode, 'scrollHeight', { value: 600 * 40, configurable: true });
        scrollPage.flushPendingRender();

        expect(scrollPage.hasPendingRender()).toBe(false);
        expect(scrollPage._wholeDocumentRetained).toBe(false);
    });
});
