import type Content from '../block/base/content';
import type Parent from '../block/base/parent';
import type { Muya } from '../muya';
import type { IAtxHeadingState, ISetextHeadingState, TState } from './types';
import { tokenizer, tokensToPlainText } from '../inlineRenderer/lexer';
import { getUniqueId } from '../utils';
import { generateGithubSlug } from '../utils/slug';

export interface ITocItem {
    content: string;
    lvl: number;
    slug: string;
    githubSlug: string;
}

interface IHeadingBlock extends Parent {
    meta: { level: number };
}

const slugCache = new WeakMap<object, string>();

export function stableSlug(target: object): string {
    let slug = slugCache.get(target);
    if (slug == null) {
        slug = getUniqueId();
        slugCache.set(target, slug);
    }
    return slug;
}

export function adoptStateSlug(source: object, target: Parent): void {
    const existing = slugCache.get(source);
    if (existing != null && !slugCache.has(target)) {
        slugCache.set(target, existing);
    }
}

function buildTocItem(
    muya: Muya,
    blockName: 'atx-heading' | 'setext-heading',
    text: string,
    lvl: number,
    slugTarget: object,
): ITocItem {
    const source = blockName === 'setext-heading'
        ? text.trim()
        : text.replace(/^\s*#{1,6}\s+/, '').trim();

    // Show and slug the heading by its rendered text — inline markdown
    // (`**bold**`, `[label](url)`, images) stripped to what a reader sees —
    // instead of the raw source (#4811). Slugging the same plain text keeps
    // `githubSlug` in step with the anchor id the HTML export injects from
    // `heading.textContent` (state/markdownToHtml.ts).
    const { superSubScript, footnote } = muya.options;
    const content = tokensToPlainText(
        tokenizer(source, {
            hasBeginRules: false,
            options: { superSubScript, footnote },
        }),
    ).trim();

    return {
        content,
        lvl,
        slug: stableSlug(slugTarget),
        githubSlug: generateGithubSlug(content),
    };
}

export function getTOC(muya: Muya): ITocItem[] {
    const { scrollPage } = muya.editor;
    if (!scrollPage)
        return [];

    const items: ITocItem[] = [];

    for (const node of scrollPage.children.iterator()) {
        const { blockName } = node;
        if (blockName !== 'atx-heading' && blockName !== 'setext-heading')
            continue;

        const block = node as IHeadingBlock;
        const head = block.children.head as Content | null;
        let text = head?.text;
        let lvl = block.meta.level;
        if (text == null) {
            const state = scrollPage.getTopLevelBlockState(block) as IAtxHeadingState | ISetextHeadingState;
            text = state?.text ?? '';
            lvl = state?.meta?.level ?? lvl;
        }

        items.push(buildTocItem(muya, blockName, text, lvl, block));
    }

    // Include headings from not-yet-mounted segmented-render tail states so
    // the outline is complete immediately on file open rather than truncated
    // to the initial synchronous chunk.
    const pendingStates = scrollPage.getPendingStates();
    for (const state of pendingStates) {
        if (state.name !== 'atx-heading' && state.name !== 'setext-heading')
            continue;

        const headingState = state as IAtxHeadingState | ISetextHeadingState;
        items.push(
            buildTocItem(
                muya,
                headingState.name,
                headingState.text ?? '',
                headingState.meta.level,
                headingState,
            ),
        );
    }

    return items;
}
