// @vitest-environment happy-dom

import type Content from '../block/base/content';
import type Parent from '../block/base/parent';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { ParagraphFrontMenu } from '../ui/paragraphFrontMenu';
import { Muya } from '../muya';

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

beforeEach(() => {
    hadVersion = 'MUYA_VERSION' in window;
    originalVersion = window.MUYA_VERSION;
    window.MUYA_VERSION = 'test';
});

afterEach(() => {
    while (bootedMuyas.length)
        bootedMuyas.pop()!.destroy();
    if (hadVersion)
        window.MUYA_VERSION = originalVersion as string;
    else
        delete (window as Partial<Window>).MUYA_VERSION;
});

function bootMuya(markdown: string, registerFrontMenu = false): Muya {
    if (registerFrontMenu)
        Muya.use(ParagraphFrontMenu);
    const host = document.createElement('div');
    document.body.appendChild(host);
    const muya = new Muya(host, { markdown } as ConstructorParameters<typeof Muya>[1]);
    muya.init();
    bootedMuyas.push(muya);
    return muya;
}

function findContentByText(muya: Muya, text: string): Content {
    let block: Content | null = muya.editor.scrollPage!.firstContentInDescendant();
    while (block && block.text !== text)
        block = block.nextContentInContext() ?? null;
    if (!block)
        throw new Error(`content block "${text}" not found`);
    return block;
}

describe('admonition paragraph insertion and right-click block targeting', () => {
    it('inserts paragraph before and after an admonition outside the alert container', () => {
        const muya = bootMuya('> [!WARNING]\n>\n> alert body\n');
        const body = findContentByText(muya, 'alert body');
        body.setCursor(0, 0, true);

        muya.insertParagraph('before', 'BEFORE');
        muya.editor.activeContentBlock = findContentByText(muya, 'alert body');
        muya.insertParagraph('after', 'AFTER');
        muya.flush();

        const state = muya.getState();
        expect(state.map(b => b.name)).toEqual(['paragraph', 'block-quote', 'paragraph']);
        expect((state[0] as { text?: string }).text).toBe('BEFORE');
        expect((state[1] as { meta?: { admonitionType?: string } }).meta?.admonitionType).toBe('warning');
        expect(((state[1] as { children?: Array<{ text?: string }> }).children ?? []).map(c => c.text)).toEqual(['alert body']);
        expect((state[2] as { text?: string }).text).toBe('AFTER');
    });

    it('front menu "new" inserts outside after an admonition even if triggered from an inner block', () => {
        const muya = bootMuya('> [!NOTE]\n>\n> note text\n', true);
        const body = findContentByText(muya, 'note text');
        const innerParagraph = body.parent as Parent;

        const frontMenu = muya.ui.shownFloat;
        expect(frontMenu).toBeDefined();
        const plugin = (muya as unknown as { _uiPlugins: Record<string, ParagraphFrontMenu> })._uiPlugins.frontMenu;
        (plugin as unknown as { _block: Parent | null })._block = innerParagraph;
        plugin.selectItem(new MouseEvent('click'), { label: 'new' });
        muya.flush();

        const state = muya.getState();
        expect(state.map(b => b.name)).toEqual(['block-quote', 'paragraph']);
        expect(((state[0] as { children?: unknown[] }).children ?? []).length).toBe(1);
    });

    it('inserts before/after the right-clicked table even when caret sits in an earlier paragraph', () => {
        const md = 'Caret paragraph\n\n| A | B |\n| --- | --- |\n| 1 | 2 |\n';
        const muya = bootMuya(md);
        const firstParagraph = findContentByText(muya, 'Caret paragraph');
        firstParagraph.setCursor(0, 5, true);
        expect(muya.editor.activeContentBlock).toBe(firstParagraph);

        const tableCell = findContentByText(muya, '1');
        const tableCellDom = tableCell.domNode!;
        tableCellDom.dispatchEvent(new MouseEvent('contextmenu', { bubbles: true, clientX: 50, clientY: 80 }));

        const targetBlock = muya.resolveContextMenuBlock();
        expect(targetBlock?.blockName).toBe('table');

        muya.insertParagraph('before', 'BEFORE_TABLE', false, targetBlock);
        muya.flush();

        const state = muya.getState();
        expect(state.map(b => b.name)).toEqual(['paragraph', 'paragraph', 'table']);
        expect((state[0] as { text?: string }).text).toBe('Caret paragraph');
        expect((state[1] as { text?: string }).text).toBe('BEFORE_TABLE');
    });

    it('resolves right-click inside an admonition back to the admonition card rather than stale caret', () => {
        const md = 'Top paragraph\n\n> [!CAUTION]\n>\n> Watch out\n';
        const muya = bootMuya(md);
        const topParagraph = findContentByText(muya, 'Top paragraph');
        topParagraph.setCursor(0, 0, true);

        const warnContent = findContentByText(muya, 'Watch out');
        warnContent.domNode!.dispatchEvent(new MouseEvent('contextmenu', { bubbles: true, clientX: 40, clientY: 90 }));

        const targetBlock = muya.resolveContextMenuBlock();
        expect(targetBlock?.blockName).toBe('block-quote');

        muya.insertParagraph('after', 'AFTER_WARN', false, targetBlock);
        muya.flush();

        const state = muya.getState();
        expect(state.map(b => b.name)).toEqual(['paragraph', 'block-quote', 'paragraph']);
        expect((state[2] as { text?: string }).text).toBe('AFTER_WARN');
    });
});
