// @vitest-environment happy-dom

import type Content from '../../../base/content';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { Muya } from '../../../../muya';

const bootedHosts: HTMLElement[] = [];
let hadVersion = false;
let originalVersion: string | undefined;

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

function findHeadingContent(muya: Muya): Content {
    let block: Content | null = muya.editor.scrollPage!.firstContentInDescendant();
    while (block && block.blockName !== 'atxheading.content')
        block = block.nextContentInContext() ?? null;
    if (!block)
        throw new Error('no atxheading.content in document');
    return block;
}

function pressBackspace(content: Content): KeyboardEvent {
    const event = new KeyboardEvent('keydown', { key: 'Backspace', bubbles: true, cancelable: true });
    content.domNode!.dispatchEvent(event);
    return event;
}

describe('atxHeadingContent.backspaceHandler', () => {
    it('deletes an empty preceding paragraph and keeps the heading level when cursor is at offset 0', () => {
        const muya = bootMuya('para\n\n## My Title\n');
        const heading = findHeadingContent(muya);
        heading.setCursor(0, 0, true);
        muya.insertParagraph('before');
        muya.flush();
        expect(muya.getState().map(b => b.name)).toEqual(['paragraph', 'paragraph', 'atx-heading']);

        const headingAfter = findHeadingContent(muya);
        headingAfter.setCursor(0, 0, true);
        const event = pressBackspace(headingAfter);

        expect(event.defaultPrevented).toBe(true);
        muya.editor.jsonState.flush();
        const state = muya.getState();
        expect(state.map(b => b.name)).toEqual(['paragraph', 'atx-heading']);
        expect((state[1] as { meta: { level: number }; text: string }).meta.level).toBe(2);
        expect((state[1] as { text: string }).text).toBe('## My Title');
        expect(findHeadingContent(muya).getCursor()?.start.offset).toBe(0);
    });

    it('deletes an empty preceding paragraph and keeps heading level when cursor sits right after `## `', () => {
        const muya = bootMuya('para\n\n### Third Level\n');
        const heading = findHeadingContent(muya);
        heading.setCursor(0, 0, true);
        muya.insertParagraph('before');
        muya.flush();
        expect(muya.getState().map(b => b.name)).toEqual(['paragraph', 'paragraph', 'atx-heading']);

        const headingAfter = findHeadingContent(muya);
        headingAfter.setCursor(4, 4, true); // `### |Third Level`
        const event = pressBackspace(headingAfter);

        expect(event.defaultPrevented).toBe(true);
        muya.editor.jsonState.flush();
        const state = muya.getState();
        expect(state.map(b => b.name)).toEqual(['paragraph', 'atx-heading']);
        expect((state[1] as { meta: { level: number }; text: string }).meta.level).toBe(3);
        expect((state[1] as { text: string }).text).toBe('### Third Level');
        expect(findHeadingContent(muya).getCursor()?.start.offset).toBe(4);
    });

    it('still converts to a plain paragraph at offset 0 when the preceding block has content', () => {
        const muya = bootMuya('Non-empty line\n\n## My Title\n');
        const heading = findHeadingContent(muya);

        heading.setCursor(0, 0, true);
        const event = pressBackspace(heading);

        expect(event.defaultPrevented).toBe(true);
        muya.editor.jsonState.flush();
        const state = muya.getState();
        expect(state.map(b => b.name)).toEqual(['paragraph', 'paragraph']);
        expect((state[1] as { text: string }).text).toBe('My Title');
    });
});
