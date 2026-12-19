// @vitest-environment happy-dom

import type Content from '../../block/base/content';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { CLASS_NAMES } from '../../config';
import { Muya } from '../../muya';
import { renderToStaticHTML } from '../../state/renderToStaticHTML';

const bootedHosts: HTMLElement[] = [];
let originalVersion: string | undefined;
let hadVersion = false;

beforeEach(() => {
    hadVersion = 'MUYA_VERSION' in window;
    originalVersion = window.MUYA_VERSION;
    window.MUYA_VERSION = 'test';
});

afterEach(() => {
    while (bootedHosts.length)
        bootedHosts.pop()!.remove();

    document.getSelection()?.removeAllRanges();
    if (hadVersion)
        window.MUYA_VERSION = originalVersion as string;
    else
        delete (window as Partial<Window>).MUYA_VERSION;
});

function bootMuya(markdown: string): Muya {
    const host = document.createElement('div');
    document.body.appendChild(host);
    const muya = new Muya(host, { markdown } as ConstructorParameters<typeof Muya>[1]);
    muya.init();
    bootedHosts.push(muya.domNode);
    return muya;
}

function tableCells(muya: Muya): Content[] {
    const out: Content[] = [];
    const visit = (block: {
        constructor: { blockName?: string };
        children?: { forEach: (cb: (b: unknown) => void) => void };
    }) => {
        if (block.constructor.blockName === 'table.cell.content')
            out.push(block as unknown as Content);
        block.children?.forEach(b => visit(b as typeof block));
    };
    visit(muya.editor.scrollPage as unknown as Parameters<typeof visit>[0]);
    return out;
}

function flush(): Promise<void> {
    return new Promise<void>(resolve => requestAnimationFrame(() => resolve()));
}

function makeKeyEvent(
    key: string,
    modifiers: { shiftKey?: boolean; metaKey?: boolean; ctrlKey?: boolean } = {},
): KeyboardEvent {
    return {
        key,
        shiftKey: modifiers.shiftKey ?? false,
        metaKey: modifiers.metaKey ?? false,
        ctrlKey: modifiers.ctrlKey ?? false,
        preventDefault: vi.fn(),
        stopPropagation: vi.fn(),
    } as unknown as KeyboardEvent;
}

describe('html <br> rendering and line breaks in tables and paragraphs', () => {
    it.each([
        '<br>',
        '<br/>',
        '<br />',
        '<BR>',
        '<BR/>',
    ])('renders %s in a table cell as a real <br> with hidden raw tag syntax', (tag) => {
        const muya = bootMuya(`| col1 | col2 |\n| --- | --- |\n| line1${tag}line2 | ok |\n`);
        const cells = tableCells(muya);
        const bodyCell = cells[2];
        const dom = bodyCell.domNode!;

        const marker = dom.querySelector<HTMLElement>(`.${CLASS_NAMES.MU_HTML_TAG}[data-tag="br"]`);
        expect(marker).not.toBeNull();
        expect(marker!.classList.contains(CLASS_NAMES.MU_HIDE)).toBe(true);
        expect(marker!.classList.contains(CLASS_NAMES.MU_REMOVE)).toBe(true);
        expect(marker!.textContent).toBe(tag);

        const brs = dom.querySelectorAll('br');
        expect(brs.length).toBe(1);
        expect(brs[0].previousSibling).toBe(marker);
        expect(brs[0].nextSibling?.textContent).toBe('line2');
    });

    it('renders <br/> cleanly in normal paragraphs as well', () => {
        const muya = bootMuya('first<br />second\n');
        const pContent = muya.editor.scrollPage!.firstContentInDescendant()!;
        const dom = pContent.domNode!;
        const marker = dom.querySelector<HTMLElement>(`.${CLASS_NAMES.MU_HTML_TAG}[data-tag="br"]`);
        expect(marker).not.toBeNull();
        expect(marker!.classList.contains(CLASS_NAMES.MU_HIDE)).toBe(true);
        expect(dom.querySelectorAll('br').length).toBe(1);
    });

    it('keeps <br/> syntax hidden at endpoints and reveals only strictly inside the tag', () => {
        const muya = bootMuya('| a<br/>b | c |\n| --- | --- |\n| x | y |\n');
        const cell = tableCells(muya)[0];

        cell.setCursor(1, 1, true); // a|<br/>b (end of line 1)
        expect(cell.domNode!.querySelector(`.${CLASS_NAMES.MU_HTML_TAG}`)!.classList.contains(CLASS_NAMES.MU_HIDE)).toBe(true);

        cell.setCursor(6, 6, true); // a<br/>|b (start of line 2)
        expect(cell.domNode!.querySelector(`.${CLASS_NAMES.MU_HTML_TAG}`)!.classList.contains(CLASS_NAMES.MU_HIDE)).toBe(true);

        cell.setCursor(3, 3, true); // strictly inside `<br/>`
        const markerInside = cell.domNode!.querySelector(`.${CLASS_NAMES.MU_HTML_TAG}`)!;
        expect(markerInside.classList.contains(CLASS_NAMES.MU_GRAY)).toBe(true);
        expect(markerInside.classList.contains(CLASS_NAMES.MU_HIDE)).toBe(false);
    });

    it('places the DOM caret AFTER <br> at line 2 start and before leading hidden <br/>', () => {
        const muya = bootMuya('| a<br/>b | <br/>c |\n| --- | --- |\n| x | y |\n');
        const [cellMid, cellLead] = tableCells(muya);

        cellMid.setCursor(6, 6, true);
        const selMid = document.getSelection()!;
        expect(selMid.anchorNode?.nodeValue).toBe('b');
        expect(selMid.anchorOffset).toBe(0);
        expect(cellMid.getCursor()?.start.offset).toBe(6);

        cellLead.setCursor(0, 0, true);
        const selLead = document.getSelection()!;
        expect(selLead.anchorNode).toBe(cellLead.domNode);
        expect(selLead.anchorOffset).toBe(0);
        expect(cellLead.getCursor()?.start.offset).toBe(0);
    });

    it('shift+Enter at end of table cell adds a trailing line-end <br>, parks caret on line 2, and typing flows into line 2', async () => {
        const muya = bootMuya('| ab | cd |\n| --- | --- |\n| ef | gh |\n');
        const cell = tableCells(muya)[0];

        muya.editor.activeContentBlock = cell;
        cell.setCursor(2, 2, true);
        cell.enterHandler(makeKeyEvent('Enter', { shiftKey: true }));
        await flush();

        expect(cell.text).toBe('ab<br/>');
        const brs = cell.domNode!.querySelectorAll('br');
        expect(brs.length).toBe(2);
        expect(brs[1].dataset.lineEnd).toBe('true');

        const sel = document.getSelection()!;
        // Caret sits between the real <br> (index 2) and sentinel <br> (index 3)
        expect(sel.anchorNode).toBe(cell.domNode);
        expect(sel.anchorOffset).toBe(3);
        expect(cell.getCursor()?.start.offset).toBe(7);

        // Simulate typing 'x' right on line 2 before the sentinel <br>
        const textNode = document.createTextNode('x');
        cell.domNode!.insertBefore(textNode, brs[1]);
        const range = document.createRange();
        range.setStart(textNode, 1);
        range.collapse(true);
        sel.removeAllRanges();
        sel.addRange(range);

        cell.inputHandler(new InputEvent('input', { inputType: 'insertText', data: 'x' }));
        await flush();

        expect(cell.text).toBe('ab<br/>x');
        expect(cell.domNode!.querySelectorAll('br').length).toBe(1);
        expect(cell.domNode!.querySelector('br[data-line-end]')).toBeNull();
        expect(cell.getCursor()?.start.offset).toBe(8);
        expect(muya.getMarkdown()).toContain('| ab<br/>x |');
    });

    it('backspace at start of line 2 and Delete at end of line 1 remove <br/> atomically', () => {
        const muya = bootMuya('| ab<br/>cd | ok |\n| --- | --- |\n| e | f |\n');
        const cell = tableCells(muya)[0];

        // Backspace right after <br/> (offset 7 -> offset 2)
        cell.setCursor(7, 7, true);
        cell.backspaceHandler(makeKeyEvent('Backspace'));
        expect(cell.text).toBe('abcd');
        expect(cell.getCursor()?.start.offset).toBe(2);

        // Shift+Enter then Delete at end of line 1 (offset 2)
        cell.enterHandler(makeKeyEvent('Enter', { shiftKey: true }));
        expect(cell.text).toBe('ab<br/>cd');
        cell.setCursor(2, 2, true);
        cell.deleteHandler(makeKeyEvent('Delete'));
        expect(cell.text).toBe('abcd');
        expect(cell.getCursor()?.start.offset).toBe(2);
    });

    it('exports table cells with <br>/<br/>/<BR> cleanly in HTML output', () => {
        const html = renderToStaticHTML('| a<br>b | c<br/>d | e<BR>f |\n| --- | --- | --- |\n| 1 | 2 | 3 |\n');
        expect(html).toContain('a<br>b');
        expect(html).toMatch(/c<br\s*\/?>d/);
        expect(html).toMatch(/e<br\s*\/?>f/i);
    });
});
