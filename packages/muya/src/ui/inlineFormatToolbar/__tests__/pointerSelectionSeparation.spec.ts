// @vitest-environment happy-dom

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { Muya } from '../../../muya';
import { ParagraphFrontButton } from '../../paragraphFrontButton';
import { InlineFormatToolbar } from '../index';

const bootedHosts: HTMLElement[] = [];

beforeEach(() => {
    window.MUYA_VERSION = 'test';
    if (typeof globalThis.ResizeObserver === 'undefined') {
        globalThis.ResizeObserver = class {
            observe() {}
            unobserve() {}
            disconnect() {}
        } as never;
    }
});

afterEach(() => {
    while (bootedHosts.length) bootedHosts.pop()!.remove();
    vi.restoreAllMocks();
});

function bootMuya(markdown: string): Muya {
    const host = document.createElement('div');
    document.body.appendChild(host);
    const muya = new Muya(host, { markdown } as ConstructorParameters<typeof Muya>[1]);
    muya.init();
    bootedHosts.push(muya.domNode);
    return muya;
}

describe('Pointer selection vs line-start front button separation', () => {
    it('opens InlineFormatToolbar on document mouseup even when selection ends outside editor domNode and ignores trailing click hide', async () => {
        const muya = bootMuya('hello world\n');
        const toolbar = new InlineFormatToolbar(muya);
        const content = muya.editor.scrollPage!.firstContentInDescendant()!;

        // Mock live selection inside the paragraph content
        vi.spyOn(muya.editor.selection, 'getSelection').mockReturnValue({
            anchor: { offset: 0, block: content as never, path: content.path },
            focus: { offset: 5, block: content as never, path: content.path },
            start: { offset: 0 },
            end: { offset: 5 },
            isCollapsed: false,
            isSelectionInSameBlock: true,
            anchorBlock: content as never,
            focusBlock: content as never,
        } as never);

        const textNode = content.domNode!.firstChild ?? content.domNode!;
        const range = document.createRange();
        range.selectNodeContents(textNode);
        vi.spyOn(Range.prototype, 'getClientRects').mockReturnValue([
            { left: 20, top: 20, right: 80, bottom: 40, width: 60, height: 20, x: 20, y: 20, toJSON: () => ({}) },
        ] as unknown as DOMRectList);
        const domSel = document.getSelection()!;
        domSel.removeAllRanges();
        domSel.addRange(range);

        // Start mouse drag inside editor content
        content.domNode!.dispatchEvent(new MouseEvent('mousedown', { bubbles: true, button: 0 }));
        expect(muya.editor.isPointerSelecting).toBe(true);

        // Release mouse outside editor domNode (e.g. gutter / margin)
        document.dispatchEvent(new MouseEvent('mouseup', { bubbles: true, button: 0 }));
        expect(muya.editor.isPointerSelecting).toBe(false);

        await vi.waitFor(() => {
            expect(toolbar.status).toBe(true);
        });

        // Trailing document click from the same gesture must not hide the format toolbar
        document.dispatchEvent(new MouseEvent('click', { bubbles: true }));
        expect(toolbar.status).toBe(true);

        toolbar.destroy();
    });

    it('hides ParagraphFrontButton while pointer selecting or while InlineFormatToolbar is shown', () => {
        const muya = bootMuya('hello world\n');
        const frontButton = new ParagraphFrontButton(muya);
        const toolbar = new InlineFormatToolbar(muya);
        const hideSpy = vi.spyOn(frontButton, 'hide');

        muya.eventCenter.emit('muya-pointer-selecting', true);
        expect(hideSpy).toHaveBeenCalledTimes(1);

        // While dragging with buttons !== 0, mousemove does not show front button
        const showSpy = vi.spyOn(frontButton, 'show');
        document.dispatchEvent(new MouseEvent('mousemove', { bubbles: true, buttons: 1, clientX: 40, clientY: 20 }));
        expect(showSpy).not.toHaveBeenCalled();

        muya.eventCenter.emit('muya-pointer-selecting', false);
        muya.eventCenter.emit('muya-float', toolbar, true);
        expect(hideSpy).toHaveBeenCalledTimes(3);

        toolbar.destroy();
        frontButton.destroy();
    });
});
