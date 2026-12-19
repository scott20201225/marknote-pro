// utils used in selection/index.js
import { CLASS_NAMES } from '../config';
import { isElement } from '../utils';

export function isContentDOM(element: HTMLElement) {
    return (
        element
        && element.tagName === 'SPAN'
        && element.classList.contains('mu-content')
    );
}

export function findContentDOM(node: Node | null | undefined) {
    if (!node)
        return null;

    do {
        if (node instanceof HTMLElement && isContentDOM(node))
            return node;

        node = node.parentNode;
    } while (node);

    return null;
}

export function compareParagraphsOrder(paragraph1: HTMLElement, paragraph2: HTMLElement) {
    return (
        paragraph1.compareDocumentPosition(paragraph2)
        & Node.DOCUMENT_POSITION_FOLLOWING
    );
}

export function getTextContent(node: Node, blackList: string[] = []) {
    if (node.nodeType === Node.TEXT_NODE || blackList.length === 0)
        return node.textContent!;

    let text = '';
    if (
        isElement(node)
        && blackList.some(
            className => node.classList && node.classList.contains(className),
        )
    ) {
        return text;
    }

    if (node.nodeType === Node.TEXT_NODE) {
        text += node.textContent;
    }
    else if (
        isElement(node)
        && node.classList.contains(`${CLASS_NAMES.MU_INLINE_IMAGE}`)
    ) {
    // handle inline image
        const raw = node.getAttribute('data-raw');
        const imageContainer = node.querySelector(
            `.${CLASS_NAMES.MU_IMAGE_CONTAINER}`,
        );
        const hasImg = imageContainer!.querySelector('img');
        const childNodes = imageContainer!.childNodes;
        if (childNodes.length && hasImg) {
            for (const child of childNodes) {
                if (child.nodeType === Node.ELEMENT_NODE && child.nodeName === 'IMG')
                    text += raw;
                else if (child.nodeType === Node.TEXT_NODE)
                    text += child.textContent;
            }
        }
        else {
            text += raw;
        }
    }
    else {
        const childNodes = node.childNodes;

        for (const n of childNodes)
            text += getTextContent(n, blackList);
    }

    return text;
}

const OFFSET_BLACKLIST = [
    CLASS_NAMES.MU_MATH_RENDER,
    CLASS_NAMES.MU_RUBY_RENDER,
];

function getTextLengthForOffset(node: Node): number {
    if (
        isElement(node)
        && node.nodeName === 'IMG'
    ) {
        const imageWrapper = node.closest(`.${CLASS_NAMES.MU_INLINE_IMAGE}`);
        if (imageWrapper)
            return imageWrapper.getAttribute('data-raw')?.length ?? 0;
    }

    return getTextContent(node, OFFSET_BLACKLIST).length;
}

export function getOffsetOfParagraph(
    node: Node,
    paragraph: HTMLElement,
    nodeOffset?: number,
): number {
    let offset = 0;
    let current: Node | null = node;

    while (current && current !== paragraph) {
        let preSibling = current.previousSibling;
        while (preSibling) {
            offset += getTextLengthForOffset(preSibling);
            preSibling = preSibling.previousSibling;
        }

        current = current.parentNode;
    }

    if (nodeOffset == null || current !== paragraph)
        return offset;

    if (node.nodeType === Node.TEXT_NODE) {
        return offset + Math.min(Math.max(nodeOffset, 0), node.textContent?.length ?? 0);
    }

    const childCount = node.childNodes.length;
    const end = Math.min(Math.max(nodeOffset, 0), childCount);
    for (let i = 0; i < end; i++) {
        offset += getTextLengthForOffset(node.childNodes[i]);
    }

    return offset;
}

function isBrMarkerElement(node: Node): node is HTMLElement {
    return (
        isElement(node)
        && node.classList.contains(CLASS_NAMES.MU_HTML_TAG)
        && node instanceof HTMLElement
        && node.dataset.tag === 'br'
    );
}

export function getNodeAndOffset(
    node: Node,
    offset: number,
): { node: Node; offset: number } {
    if (node.nodeType === Node.TEXT_NODE) {
        return {
            node,
            offset,
        };
    }

    const childNodes = node.childNodes;
    const len = childNodes.length;
    let i;
    let count = 0;

    for (i = 0; i < len; i++) {
        const child = childNodes[i];
        const textContent = getTextContent(child, OFFSET_BLACKLIST);
        const textLength = textContent.length;
        const isBrNode = isElement(child) && child.nodeName === 'BR';
        const isBrMarker = isBrMarkerElement(child);
        const skipEndBoundary = (/^\n$/.test(textContent) || isBrMarker || isBrNode) && i !== len - 1;

        // Fix #1460 - put the cursor at the next text node or element if it can be put at the last of /^\n$/ or the next text node/element.
        if (
            skipEndBoundary
                ? count + textLength > offset
                : count + textLength >= offset
        ) {
            if (isBrNode) {
                return {
                    node,
                    offset: i,
                };
            }

            if (
                isBrMarker
                && offset === count
                && child.classList.contains(CLASS_NAMES.MU_HIDE)
            ) {
                return {
                    node,
                    offset: i,
                };
            }

            if (
                isElement(child)
                && child.classList
                && child.classList.contains(`${CLASS_NAMES.MU_INLINE_IMAGE}`)
            ) {
                const imageContainer = child.querySelector(
                    `.${CLASS_NAMES.MU_IMAGE_CONTAINER}`,
                )!;
                const hasImg = imageContainer.querySelector('img');

                if (!hasImg) {
                    return {
                        node: child,
                        offset: 0,
                    };
                }

                if (count + textLength === offset) {
                    if (child.nextElementSibling) {
                        return {
                            node: child.nextElementSibling,
                            offset: 0,
                        };
                    }
                    else {
                        return {
                            node: imageContainer,
                            offset: 1,
                        };
                    }
                }
                else if (count === offset && count === 0) {
                    return {
                        node: imageContainer,
                        offset: 0,
                    };
                }
                else {
                    return {
                        node: child,
                        offset: 0,
                    };
                }
            }
            else {
                return getNodeAndOffset(child, offset - count);
            }
        }
        else {
            count += textLength;
        }
    }

    return { node, offset };
}

export function getLegalOffset(node: Node, offset: number): number {
    if (!node || typeof offset !== 'number' || !Number.isFinite(offset) || offset < 0)
        return 0;

    const max = node.nodeType === Node.TEXT_NODE
        ? (node as Text).length
        : node.childNodes.length;

    return Math.min(offset, max);
}
