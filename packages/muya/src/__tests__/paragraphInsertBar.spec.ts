// @vitest-environment happy-dom

import type Parent from '../block/base/parent';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { Muya } from '../muya';
import { ParagraphInsertBar } from '../ui/paragraphInsertBar';

vi.mock('../utils/prism/index', () => ({
    default: {},
    walkTokens: () => null,
    loadedLanguages: new Set(),
    transformAliasToOrigin: (s: string) => s,
    loadLanguage: () => Promise.resolve([]),
    search: () => [],
}));

const bootedMuyas: Muya[] = [];
let hadVersion = false;
let originalVersion: string | undefined;
let originalElementsFromPoint: typeof document.elementsFromPoint | undefined;

beforeEach(() => {
    hadVersion = 'MUYA_VERSION' in window;
    originalVersion = window.MUYA_VERSION;
    window.MUYA_VERSION = 'test';
    originalElementsFromPoint = document.elementsFromPoint;
});

afterEach(() => {
    while (bootedMuyas.length)
        bootedMuyas.pop()!.destroy();
    if (hadVersion)
        window.MUYA_VERSION = originalVersion as string;
    else
        delete (window as Partial<Window>).MUYA_VERSION;
    if (originalElementsFromPoint)
        document.elementsFromPoint = originalElementsFromPoint;
});

function setMockRect(el: Element, rect: { left: number; top: number; width: number; height: number }) {
    Object.defineProperty(el, 'getBoundingClientRect', {
        configurable: true,
        value: () => ({
            left: rect.left,
            top: rect.top,
            right: rect.left + rect.width,
            bottom: rect.top + rect.height,
            width: rect.width,
            height: rect.height,
            x: rect.left,
            y: rect.top,
            toJSON() { return this; },
        }),
    });
}

function bootWithInsertBar(markdown: string): { muya: Muya; plugin: ParagraphInsertBar } {
    if (!Muya.plugins.some(p => p.plugin === ParagraphInsertBar))
        Muya.use(ParagraphInsertBar);
    const host = document.createElement('div');
    document.body.appendChild(host);
    const muya = new Muya(host, { markdown } as ConstructorParameters<typeof Muya>[1]);
    muya.init();
    bootedMuyas.push(muya);
    const plugin = (muya as unknown as { _uiPlugins: Record<string, ParagraphInsertBar> })._uiPlugins.paragraphInsertBar;
    return { muya, plugin };
}

describe('paragraphInsertBar hover strip', () => {
    it('shows above the first non-frontmatter block and clicking anywhere on the strip inserts at index 0', () => {
        const { muya } = bootWithInsertBar('# First Heading\n\nSecond paragraph\n');
        const containerDom = muya.editor.scrollPage!.domNode!;
        const blocks: Parent[] = [];
        muya.editor.scrollPage!.forEach(b => blocks.push(b as Parent));

        setMockRect(muya.domNode, { left: 0, top: 0, width: 800, height: 600 });
        setMockRect(containerDom, { left: 50, top: 0, width: 700, height: 600 });
        setMockRect(blocks[0].domNode!, { left: 100, top: 24, width: 600, height: 32 });
        setMockRect(blocks[1].domNode!, { left: 100, top: 72, width: 600, height: 24 });

        document.elementsFromPoint = (_x: number, y: number) => {
            if (y >= 24 && y <= 56)
                return [blocks[0].domNode!, containerDom, muya.domNode];
            if (y >= 72 && y <= 96)
                return [blocks[1].domNode!, containerDom, muya.domNode];
            return [containerDom, muya.domNode];
        };

        // Hover in the gap above the first block (x near left side of content bar, not center icon)
        document.dispatchEvent(new MouseEvent('mousemove', { clientX: 120, clientY: 14 }));

        const wrapper = document.querySelector('.mu-insert-bar-wrapper') as HTMLElement;
        expect(wrapper).toBeTruthy();
        expect(wrapper.classList.contains('active')).toBe(true);
        expect(Number.parseFloat(wrapper.style.width)).toBeGreaterThan(500);

        const bar = wrapper.querySelector('.mu-insert-bar') as HTMLElement;
        bar.dispatchEvent(new MouseEvent('click', { bubbles: true, clientX: 120, clientY: 14 }));
        muya.flush();

        const state = muya.getState();
        expect(state.map(b => b.name)).toEqual(['paragraph', 'atx-heading', 'paragraph']);
        expect((state[0] as { text?: string }).text).toBe('');
        const insertedFirst = muya.editor.scrollPage!.firstContentInDescendant();
        expect(muya.editor.activeContentBlock).toBe(insertedFirst);
        expect(muya.editor.selection.anchorBlock).toBe(insertedFirst);
        expect(wrapper.classList.contains('active')).toBe(false);
    });

    it('inserts between two blocks on clicking the inter-block strip', () => {
        const { muya } = bootWithInsertBar('# Heading\n\n```js\ncode\n```\n');
        const containerDom = muya.editor.scrollPage!.domNode!;
        const blocks: Parent[] = [];
        muya.editor.scrollPage!.forEach(b => blocks.push(b as Parent));

        setMockRect(muya.domNode, { left: 0, top: 0, width: 800, height: 600 });
        setMockRect(containerDom, { left: 50, top: 0, width: 700, height: 600 });
        setMockRect(blocks[0].domNode!, { left: 100, top: 20, width: 600, height: 30 });
        setMockRect(blocks[1].domNode!, { left: 100, top: 70, width: 600, height: 60 });

        document.elementsFromPoint = (_x: number, y: number) => {
            if (y >= 20 && y <= 50)
                return [blocks[0].domNode!, containerDom, muya.domNode];
            if (y >= 70 && y <= 130)
                return [blocks[1].domNode!, containerDom, muya.domNode];
            return [containerDom, muya.domNode];
        };

        document.dispatchEvent(new MouseEvent('mousemove', { clientX: 520, clientY: 60 }));

        const wrapper = document.querySelector('.mu-insert-bar-wrapper') as HTMLElement;
        expect(wrapper.classList.contains('active')).toBe(true);

        const bar = wrapper.querySelector('.mu-insert-bar') as HTMLElement;
        bar.dispatchEvent(new MouseEvent('click', { bubbles: true, clientX: 520, clientY: 60 }));
        muya.flush();

        const state = muya.getState();
        expect(state.map(b => b.name)).toEqual(['atx-heading', 'paragraph', 'code-block']);
    });

    it('yields cleanly to a visible active .mu-language-input without covering or intercepting it', async () => {
        const { muya } = bootWithInsertBar('# Heading\n\n```js\ncode\n```\n');
        const containerDom = muya.editor.scrollPage!.domNode!;
        const blocks: Parent[] = [];
        muya.editor.scrollPage!.forEach(b => blocks.push(b as Parent));

        blocks[1].domNode!.classList.add('mu-active');
        const langInput = blocks[1].domNode!.querySelector('.mu-language-input') as HTMLElement;
        langInput.style.opacity = '1';

        setMockRect(muya.domNode, { left: 0, top: 0, width: 800, height: 600 });
        setMockRect(containerDom, { left: 50, top: 0, width: 700, height: 600 });
        setMockRect(blocks[0].domNode!, { left: 100, top: 20, width: 600, height: 30 });
        setMockRect(blocks[1].domNode!, { left: 100, top: 74, width: 600, height: 60 });
        setMockRect(langInput, { left: 120, top: 52, width: 200, height: 18 });

        document.elementsFromPoint = (x: number, y: number) => {
            if (x >= 120 && x <= 320 && y >= 52 && y <= 70)
                return [langInput, blocks[1].domNode!, containerDom, muya.domNode];
            if (y >= 20 && y <= 50)
                return [blocks[0].domNode!, containerDom, muya.domNode];
            if (y >= 74 && y <= 134)
                return [blocks[1].domNode!, containerDom, muya.domNode];
            return [containerDom, muya.domNode];
        };

        // Hover directly over ` ``text ` -> insert bar must NOT appear there
        document.dispatchEvent(new MouseEvent('mousemove', { clientX: 160, clientY: 61 }));
        const wrapper = document.querySelector('.mu-insert-bar-wrapper') as HTMLElement;
        expect(wrapper.classList.contains('active')).toBe(false);

        // Advance past the 40ms throttle before moving right of `.mu-language-input`
        await new Promise(resolve => setTimeout(resolve, 60));

        // Hover to the right of `.mu-language-input` -> bar starts strictly after langInput
        document.dispatchEvent(new MouseEvent('mousemove', { clientX: 480, clientY: 62 }));
        expect(wrapper.classList.contains('active')).toBe(true);
        expect(Number.parseFloat(wrapper.style.left)).toBeGreaterThanOrEqual(330);
    });

    it('shows before frontmatter at document start and allows inserting before it or after the last block', async () => {
        const { muya } = bootWithInsertBar('---\ntitle: doc\n---\n\nLast body\n');
        const containerDom = muya.editor.scrollPage!.domNode!;
        const blocks: Parent[] = [];
        muya.editor.scrollPage!.forEach(b => blocks.push(b as Parent));

        setMockRect(muya.domNode, { left: 0, top: 0, width: 800, height: 600 });
        setMockRect(containerDom, { left: 50, top: 0, width: 700, height: 600 });
        setMockRect(blocks[0].domNode!, { left: 100, top: 36, width: 600, height: 40 });
        setMockRect(blocks[1].domNode!, { left: 100, top: 92, width: 600, height: 24 });

        document.elementsFromPoint = (_x: number, y: number) => {
            if (y >= 36 && y <= 76)
                return [blocks[0].domNode!, containerDom, muya.domNode];
            if (y >= 92 && y <= 116)
                return [blocks[1].domNode!, containerDom, muya.domNode];
            return [containerDom, muya.domNode];
        };

        // Hover above frontmatter -> shows insert bar and clicking inserts at index 0
        document.dispatchEvent(new MouseEvent('mousemove', { clientX: 200, clientY: 16 }));
        const wrapper = document.querySelector('.mu-insert-bar-wrapper') as HTMLElement;
        expect(wrapper.classList.contains('active')).toBe(true);

        const bar = wrapper.querySelector('.mu-insert-bar') as HTMLElement;
        bar.dispatchEvent(new MouseEvent('click', { bubbles: true, clientX: 200, clientY: 16 }));
        muya.flush();
        expect(muya.getState().map(b => b.name)).toEqual(['paragraph', 'frontmatter', 'paragraph']);

        // Re-sync rects with the new leading paragraph before hovering after last block
        const updated: Parent[] = [];
        muya.editor.scrollPage!.forEach(b => updated.push(b as Parent));
        setMockRect(updated[0].domNode!, { left: 100, top: 10, width: 600, height: 20 });
        setMockRect(updated[1].domNode!, { left: 100, top: 36, width: 600, height: 40 });
        setMockRect(updated[2].domNode!, { left: 100, top: 92, width: 600, height: 24 });
        document.elementsFromPoint = (_x: number, y: number) => {
            if (y >= 10 && y <= 30)
                return [updated[0].domNode!, containerDom, muya.domNode];
            if (y >= 36 && y <= 76)
                return [updated[1].domNode!, containerDom, muya.domNode];
            if (y >= 92 && y <= 116)
                return [updated[2].domNode!, containerDom, muya.domNode];
            return [containerDom, muya.domNode];
        };

        await new Promise(resolve => setTimeout(resolve, 60));

        // Hover below the last block -> shows bar and inserts after last block
        document.dispatchEvent(new MouseEvent('mousemove', { clientX: 200, clientY: 124 }));
        expect(wrapper.classList.contains('active')).toBe(true);
        bar.dispatchEvent(new MouseEvent('click', { bubbles: true, clientX: 200, clientY: 124 }));
        muya.flush();

        expect(muya.getState().map(b => b.name)).toEqual(['paragraph', 'frontmatter', 'paragraph', 'paragraph']);
    });

    it('separates outer inter-block insert zones cleanly from 10px+3px table toolbar/drag zones', async () => {
        const { muya } = bootWithInsertBar('# Heading\n\n| A | B |\n| --- | --- |\n| 1 | 2 |\n\nAfter table\n');
        const containerDom = muya.editor.scrollPage!.domNode!;
        const blocks: Parent[] = [];
        muya.editor.scrollPage!.forEach(b => blocks.push(b as Parent));
        const tableInnerDom = blocks[1].firstChild!.domNode!;

        setMockRect(muya.domNode, { left: 0, top: 0, width: 800, height: 600 });
        setMockRect(containerDom, { left: 50, top: 0, width: 700, height: 600 });
        // 24px gap above table (46..70) and 24px gap below table (150..174)
        setMockRect(blocks[0].domNode!, { left: 100, top: 20, width: 600, height: 26 });
        setMockRect(blocks[1].domNode!, { left: 100, top: 70, width: 600, height: 80 });
        setMockRect(tableInnerDom, { left: 100, top: 70, width: 600, height: 80 });
        setMockRect(blocks[2].domNode!, { left: 100, top: 174, width: 600, height: 24 });

        document.elementsFromPoint = (_x: number, y: number) => {
            if (y >= 20 && y <= 46)
                return [blocks[0].domNode!, containerDom, muya.domNode];
            if (y >= 70 && y <= 150)
                return [blocks[1].domNode!, containerDom, muya.domNode];
            if (y >= 174 && y <= 198)
                return [blocks[2].domNode!, containerDom, muya.domNode];
            return [containerDom, muya.domNode];
        };

        const wrapper = document.querySelector('.mu-insert-bar-wrapper') as HTMLElement;

        // 1) Inside 11px hugging table top (70 - 6 = 64) -> reserved for TableColumnToolbar, insert bar stays hidden
        document.dispatchEvent(new MouseEvent('mousemove', { clientX: 300, clientY: 64 }));
        expect(wrapper.classList.contains('active')).toBe(false);

        await new Promise(resolve => setTimeout(resolve, 40));

        // 2) In upper gap above table (52, between 46 and 59) -> insert bar shows & clicking inserts before table!
        document.dispatchEvent(new MouseEvent('mousemove', { clientX: 300, clientY: 52 }));
        expect(wrapper.classList.contains('active')).toBe(true);
        const bar = wrapper.querySelector('.mu-insert-bar') as HTMLElement;
        expect(bar.querySelector('.mu-insert-bar-left-plus svg')).not.toBeNull();
        bar.dispatchEvent(new MouseEvent('click', { bubbles: true, clientX: 300, clientY: 52 }));
        muya.flush();
        expect(muya.getState().map(b => b.name)).toEqual(['atx-heading', 'paragraph', 'table', 'paragraph']);

        // Re-sync block rects after insertion (table is now blocks[2], After table is blocks[3])
        const nextBlocks: Parent[] = [];
        muya.editor.scrollPage!.forEach(b => nextBlocks.push(b as Parent));
        setMockRect(nextBlocks[2].domNode!, { left: 100, top: 70, width: 600, height: 80 });
        setMockRect(nextBlocks[2].firstChild!.domNode!, { left: 100, top: 70, width: 600, height: 80 });
        setMockRect(nextBlocks[3].domNode!, { left: 100, top: 174, width: 600, height: 24 });
        document.elementsFromPoint = (_x: number, y: number) => {
            if (y >= 70 && y <= 150)
                return [nextBlocks[2].domNode!, containerDom, muya.domNode];
            if (y >= 174 && y <= 198)
                return [nextBlocks[3].domNode!, containerDom, muya.domNode];
            return [containerDom, muya.domNode];
        };

        await new Promise(resolve => setTimeout(resolve, 40));

        // 3) Inside 11px hugging table bottom (156) -> reserved for TableDragBar, insert bar stays hidden
        document.dispatchEvent(new MouseEvent('mousemove', { clientX: 300, clientY: 156 }));
        expect(wrapper.classList.contains('active')).toBe(false);

        await new Promise(resolve => setTimeout(resolve, 40));

        // 4) In lower gap below table (168, between 161 and 174) -> insert bar shows & clicking inserts after table!
        document.dispatchEvent(new MouseEvent('mousemove', { clientX: 300, clientY: 168 }));
        expect(wrapper.classList.contains('active')).toBe(true);
        bar.dispatchEvent(new MouseEvent('click', { bubbles: true, clientX: 300, clientY: 168 }));
        muya.flush();
        expect(muya.getState().map(b => b.name)).toEqual([
            'atx-heading',
            'paragraph',
            'table',
            'paragraph',
            'paragraph',
        ]);
    });
});
