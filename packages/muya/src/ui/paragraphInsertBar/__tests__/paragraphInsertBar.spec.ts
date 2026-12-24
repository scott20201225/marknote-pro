// @vitest-environment happy-dom

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { Muya } from '../../../muya';
import { ParagraphInsertBar } from '../index';

const bootedHosts: HTMLElement[] = [];
let hadVersion = false;
let originalVersion: string | undefined;

beforeEach(() => {
    hadVersion = 'MUYA_VERSION' in window;
    originalVersion = window.MUYA_VERSION;
    window.MUYA_VERSION = 'test';
});

afterEach(() => {
    vi.restoreAllMocks();
    while (bootedHosts.length)
        bootedHosts.pop()!.remove();
    document.querySelectorAll('.mu-insert-bar-wrapper').forEach(el => el.remove());
    if (hadVersion)
        window.MUYA_VERSION = originalVersion as string;
    else
        delete (window as Partial<Window>).MUYA_VERSION;
});

function bootWithParagraphInsertBar(markdown: string) {
    if (!Muya.plugins.some(p => p.plugin === (ParagraphInsertBar as unknown)))
        Muya.use(ParagraphInsertBar as Parameters<typeof Muya.use>[0]);

    const host = document.createElement('div');
    document.body.appendChild(host);
    const muya = new Muya(host, { markdown } as ConstructorParameters<typeof Muya>[1]);
    muya.init();
    bootedHosts.push(muya.domNode);

    const insertBar = (muya as unknown as {
        _uiPlugins: { paragraphInsertBar: ParagraphInsertBar };
    })._uiPlugins.paragraphInsertBar;

    return { muya, insertBar };
}

describe('ParagraphInsertBar wheel scroll forwarding', () => {
    it('forwards wheel delta to the editor scroll container and hides the bar', () => {
        const { muya, insertBar } = bootWithParagraphInsertBar('First paragraph\n\nSecond paragraph\n');
        const firstPara = muya.editor.scrollPage!.firstContentInDescendant()!.parent!;

        Object.defineProperty(muya.domNode, 'scrollHeight', { configurable: true, value: 1800 });
        Object.defineProperty(muya.domNode, 'clientHeight', { configurable: true, value: 600 });
        muya.domNode.scrollTop = 50;

        insertBar.show({
            anchorBlock: firstPara,
            location: 'after',
            barY: 120,
            left: 100,
            width: 500,
        });

        const wrapper = document.body.querySelector('.mu-insert-bar-wrapper.active') as HTMLElement | null;
        expect(wrapper).not.toBeNull();

        // Line-mode wheel delta (deltaMode = 1 -> 16px per line)
        const wheelEvt = new WheelEvent('wheel', {
            deltaY: 5,
            deltaMode: 1,
            cancelable: true,
            bubbles: true,
        });
        wrapper!.dispatchEvent(wheelEvt);

        expect(wheelEvt.defaultPrevented).toBe(true);
        expect(muya.domNode.scrollTop).toBe(130);
        expect(wrapper!.classList.contains('active')).toBe(false);
    });
});
