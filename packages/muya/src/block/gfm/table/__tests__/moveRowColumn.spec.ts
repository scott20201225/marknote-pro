// @vitest-environment happy-dom

import type TreeNode from '../../../base/treeNode';
import type Table from '../index';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { Muya } from '../../../../muya';

const bootedHosts: HTMLElement[] = [];
let originalVersion: string | undefined;
let hadVersion = false;

beforeEach(() => {
    hadVersion = 'MUYA_VERSION' in window;
    originalVersion = window.MUYA_VERSION;
    window.MUYA_VERSION = 'test';
});

afterEach(() => {
    while (bootedHosts.length) {
        const host = bootedHosts.pop()!;
        host.remove();
    }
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

function findTable(muya: Muya): Table {
    let table: Table | null = null;
    const visit = (block: TreeNode) => {
        if ((block.constructor as typeof TreeNode)?.blockName === 'table')
            table = block as Table;
        if (block.isParent())
            block.children.forEach(c => visit(c));
    };
    visit(muya.editor.scrollPage!);
    if (!table)
        throw new Error('no table found');
    return table;
}

function rowTexts(table: Table): string[][] {
    return table.getState().children.map(r => r.children.map(c => c.text));
}

const THREE_BY_THREE = [
    '| c1 | c2 | c3 |',
    '| :--- | :---: | ---: |',
    '| r1a | r1b | r1c |',
    '| r2a | r2b | r2c |',
    '',
].join('\n');

describe('table.moveRow', () => {
    it('moves a row up/down and to top/bottom while returning attached cell content', () => {
        const muya = bootMuya(THREE_BY_THREE);
        const table = findTable(muya);

        const toTopCell = table.moveRow(2, 'top', 1);
        expect(toTopCell?.text).toBe('r2b');
        const afterTop = findTable(muya);
        expect(rowTexts(afterTop)).toEqual([
            ['r2a', 'r2b', 'r2c'],
            ['c1', 'c2', 'c3'],
            ['r1a', 'r1b', 'r1c'],
        ]);

        const toBottomCell = afterTop.moveRow(0, 'bottom', 2);
        expect(toBottomCell?.text).toBe('r2c');
        const afterBottom = findTable(muya);
        expect(rowTexts(afterBottom)).toEqual([
            ['c1', 'c2', 'c3'],
            ['r1a', 'r1b', 'r1c'],
            ['r2a', 'r2b', 'r2c'],
        ]);
    });

    it('is a safe no-op when already at top or bottom', () => {
        const muya = bootMuya(THREE_BY_THREE);
        const table = findTable(muya);

        expect(table.moveRow(0, 'top', 0)?.text).toBe('c1');
        expect(table.moveRow(2, 'bottom', 2)?.text).toBe('r2c');
        expect(rowTexts(findTable(muya))).toEqual([
            ['c1', 'c2', 'c3'],
            ['r1a', 'r1b', 'r1c'],
            ['r2a', 'r2b', 'r2c'],
        ]);
    });
});

describe('table.moveColumn', () => {
    it('moves a column to first/last and preserves cell alignment', () => {
        const muya = bootMuya(THREE_BY_THREE);
        const table = findTable(muya);

        const toFirst = table.moveColumn(2, 'first', 1);
        expect(toFirst?.text).toBe('r1c');
        const afterFirst = findTable(muya);
        expect(rowTexts(afterFirst)).toEqual([
            ['c3', 'c1', 'c2'],
            ['r1c', 'r1a', 'r1b'],
            ['r2c', 'r2a', 'r2b'],
        ]);
        expect(afterFirst.getState().children[0].children.map(c => c.meta.align)).toEqual([
            'right',
            'left',
            'center',
        ]);

        const toLast = afterFirst.moveColumn(0, 'last', 2);
        expect(toLast?.text).toBe('r2c');
        const afterLast = findTable(muya);
        expect(rowTexts(afterLast)).toEqual([
            ['c1', 'c2', 'c3'],
            ['r1a', 'r1b', 'r1c'],
            ['r2a', 'r2b', 'r2c'],
        ]);
    });

    it('is a safe no-op when already first or last', () => {
        const muya = bootMuya(THREE_BY_THREE);
        const table = findTable(muya);

        expect(table.moveColumn(0, 'first', 0)?.text).toBe('c1');
        expect(table.moveColumn(2, 'last', 0)?.text).toBe('c3');
    });
});
