import type { VNode } from 'snabbdom';
import type Format from '../../block/base/format';
import type { IRenderCursor } from '../../selection/types';
import type { H, HTMLTagToken, ImageToken, ISyntaxRenderOptions, Token } from '../types';
import type Renderer from './index';
import { BLOCK_TYPE6, CLASS_NAMES } from '../../config';
import { snakeToCamel } from '../../utils';
import sanitize, { isValidAttribute } from '../../utils/dompurify';

function renderHtmlTagChildren(
    renderer: Renderer,
    h: H,
    cursor: IRenderCursor,
    block: Format,
    token: HTMLTagToken,
): VNode[] | '' {
    const { tag, children } = token;

    return Array.isArray(children) && children.length && tag !== 'ruby' // important
        ? children.reduce((acc: VNode[], to: Token) => {
                // The original passed a `className` field here too, but
                // receivers read `outerClass` — so the field was
                // silently dropped under the previous `as any` cast.
                // Preserve that runtime behavior: don't propagate it.
                const chunk = renderer.dispatch(snakeToCamel(to.type), {
                    h,
                    cursor,
                    block,
                    token: to,
                });

                return Array.isArray(chunk) ? [...acc, ...chunk] : [...acc, chunk];
            }, [])
        : '';
}

function buildRawHtmlTag(
    token: HTMLTagToken,
    tagClassName: string,
    openContent: (string | VNode)[],
    closeContent: (string | VNode)[] | '',
    anchor: VNode[] | '',
    h: H,
): VNode[] {
    const { tag, attrs } = token;
    const { start, end } = token.range;

    const normalizedTag = tag.toLowerCase();
    // if  tag is a block level element, use a inline element `span` to instead.
    // Because we can not nest a block level element in span element(line is span element)
    // we also recommend user not use block level element in paragraph. use block element in html block.
    // Use code !sanitize(`<${tag}>`) to filter some malicious tags. for example: <embed>.
    let selector
        = BLOCK_TYPE6.includes(normalizedTag) || !sanitize(`<${normalizedTag}>`)
            ? 'span'
            : normalizedTag;
    selector += `.${CLASS_NAMES.MU_INLINE_RULE}.${CLASS_NAMES.MU_RAW_HTML}`;
    const data = {
        attrs: {} as Record<string, string>,
        dataset: {
            start: String(start),
            end: String(end),
            raw: token.raw,
        },
    };

    // Disable spell checking for these tags
    if (tag === 'code' || tag === 'kbd')
        Object.assign(data.attrs, { spellcheck: 'false' });

    // Not in the selector: its parser truncates an id at `.`, `/` or a space (#5419).
    if (attrs.id)
        data.attrs.id = attrs.id;

    if (attrs.class && /\S/.test(attrs.class)) {
        const classNames = attrs.class.split(/\s+/);

        for (const className of classNames)
            selector += `.${className}`;
    }

    for (const attr of Object.keys(attrs)) {
        if (attr !== 'id' && attr !== 'class') {
            const attrData = attrs[attr];
            if (attrData && isValidAttribute(tag, attr, attrData))
                data.attrs[attr] = attrData;
        }
    }

    return [
        h(
            `span.${tagClassName}.${CLASS_NAMES.MU_OUTPUT_REMOVE}`,
            {
                attrs: {
                    spellcheck: 'false',
                },
            },
            openContent,
        ),
        h(`${selector}`, data, anchor),
        h(
            `span.${tagClassName}.${CLASS_NAMES.MU_OUTPUT_REMOVE}`,
            {
                attrs: {
                    spellcheck: 'false',
                },
            },
            closeContent,
        ),
    ];
}

export default function htmlTag(
    this: Renderer,
    {
        h,
        cursor,
        block,
        token,
        outerClass,
    }: ISyntaxRenderOptions & { token: HTMLTagToken },
) {
    const { tag, openTag, closeTag, children } = token;

    const normalizedTag = tag.toLowerCase();
    const className = children?.length
        ? this.getClassName(outerClass, block, token, cursor)
        : CLASS_NAMES.MU_GRAY;
    const tagClassName
        = className === CLASS_NAMES.MU_HIDE ? className : CLASS_NAMES.MU_HTML_TAG;
    const { start, end } = token.range;
    const openContent = this.highlight(
        h,
        block,
        start,
        start + openTag.length,
        token,
    );
    const closeContent = closeTag
        ? this.highlight(h, block, end - closeTag.length, end, token)
        : '';

    const anchor = renderHtmlTagChildren(this, h, cursor, block, token);

    switch (normalizedTag) {
    // Handle html img.
        case 'img': {
            // `<img>` html_tag tokens and markdown image tokens overlap on the
            // fields `image()` actually reads (`raw`, `range`, `attrs.src/alt/
            // title/width/height/'data-align'`), but their static shapes
            // diverge — HTMLTagToken.attrs is `Record<string, string | null>`,
            // ImageToken.attrs is the strict `{ src; title; alt }`. Routing
            // html `<img>` through `image()` is a deliberate runtime contract;
            // express the structural pun in one place.
            // eslint-disable-next-line no-restricted-syntax
            return this.image({ h, cursor, block, token: token as unknown as ImageToken, outerClass });
        }

        case 'br': {
            const anchorOffset = cursor.anchor?.offset ?? cursor.start?.offset;
            const focusOffset = cursor.focus?.offset ?? cursor.end?.offset;
            const isSameBlock = !cursor.block || cursor.block === block;
            const isStrictlyInside = isSameBlock
                && anchorOffset != null
                && focusOffset != null
                && anchorOffset === focusOffset
                && anchorOffset > start
                && anchorOffset < end;
            const markerClass = outerClass
                || (isStrictlyInside || token.highlights?.length
                    ? CLASS_NAMES.MU_GRAY
                    : CLASS_NAMES.MU_HIDE);
            const markerVNode = h(
                `span.${markerClass}.${CLASS_NAMES.MU_REMOVE}.${CLASS_NAMES.MU_HTML_TAG}`,
                {
                    attrs: {
                        spellcheck: 'false',
                    },
                    dataset: {
                        tag: 'br',
                    },
                },
                openContent,
            );
            const nodes = [markerVNode, h('br')];
            // A single trailing <br> inside a block container leaves no empty line
            // box for the caret; append a sentinel <br> when the tag ends the block.
            if (end === block.text.length)
                nodes.push(h('br', { attrs: { 'data-line-end': 'true' } }));

            return nodes;
        }

        default:
            // handle void html tag
            if (!closeTag) {
                return [h(`span.${CLASS_NAMES.MU_HTML_TAG}`, openContent)];
            }
            else if (normalizedTag === 'ruby') {
                return this.htmlRuby({
                    h,
                    cursor,
                    block,
                    token,
                    outerClass,
                });
            }
            else {
                return buildRawHtmlTag(
                    token,
                    tagClassName,
                    openContent,
                    closeContent,
                    anchor,
                    h,
                );
            }
    }
}
