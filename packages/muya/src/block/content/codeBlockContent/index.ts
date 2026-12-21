import type { Muya } from '../../../muya';
import type { IRenderCursor } from '../../../selection/types';
import type {
    CodeContentState,
    ICodeBlockState,
    IDiagramState,
    IFrontmatterState,
} from '../../../state/types';
import type Code from '../../commonMark/codeBlock/code';
import type HTMLPreview from '../../commonMark/html/htmlPreview';
import { CLASS_NAMES, EVENT_KEYS, HTML_TAGS, VOID_HTML_TAGS } from '../../../config';
import {
    adjustOffset,
    escapeHTML,
    firstWordOfInfo,
    getDeletionCaretOffset,
    isKeyboardEvent,
    normalizeUnicodeOffset,
    normalizeUnicodeText,
} from '../../../utils';
import { computeLineCount, repositionLineNumberSpans, syncLineNumbersSpans } from '../../../utils/codeBlockLineNumbers';
import { getHighlightHtml, MARKER_HASH } from '../../../utils/highlightHTML';
import prism, { loadedLanguages, transformAliasToOrigin, walkTokens } from '../../../utils/prism/index';
import Content from '../../base/content';
import { ScrollPage } from '../../scrollPage';

function checkAutoIndent(text: string, offset: number) {
    const pairStr = text.substring(offset - 1, offset + 1);

    return /^(?:\{\}|\[\]|\(\)|><)$/.test(pairStr);
}

function getIndentSpace(text: string, offset: number) {
    const lineStart = text.lastIndexOf('\n', offset - 1) + 1;
    let lineEnd = text.indexOf('\n', lineStart);
    if (lineEnd === -1)
        lineEnd = text.length;
    const match = /^(\s*)\S/.exec(text.slice(lineStart, lineEnd));

    return match ? match[1] : '';
}

/**
 * parseSelector
 * div#id.className => {tag: 'div', id: 'id', className: 'className', isVoid: false}
 */

function parseSelector(str = '') {
    const REG_EXP = /(#|\.)([^#.]+)/;
    let tag = '';
    let id = '';
    let className = '';
    let isVoid = false;
    let cap;

    for (const tagName of HTML_TAGS) {
        if (
            str.startsWith(tagName)
            && (!str[tagName.length] || /#|\./.test(str[tagName.length]))
        ) {
            tag = tagName;
            if ((VOID_HTML_TAGS as readonly string[]).includes(tagName))
                isVoid = true;

            str = str.substring(tagName.length);
        }
    }

    if (tag !== '') {
        cap = REG_EXP.exec(str);
        while (cap && str.length) {
            if (cap[1] === '#')
                id = cap[2];
            else
                className = cap[2];

            str = str.substring(cap[0].length);
            cap = REG_EXP.exec(str);
        }
    }

    return { tag, id, className, isVoid };
}

const LANG_HASH = {
    'html-block': 'html',
    'math-block': 'latex',
};

interface SharedCodeLineObserverState {
    resizeObserver: ResizeObserver | null;
    intersectionObserver: IntersectionObserver | null;
    resizeCallbacks: WeakMap<Element, () => void>;
    visibleCallbacks: WeakMap<Element, () => void>;
}

const codeLineObserverByMuya = new WeakMap<Muya, SharedCodeLineObserverState>();

const CODE_BLOCK_DEFER_HIGHLIGHT_CHARS = 8000;
const CODE_HIGHLIGHT_SLICE_BUDGET_MS = 4;

interface CodeHighlightQueueState {
    tasks: Map<object, () => void>;
    scrollStateHandler: (() => void) | null;
    rafId: number | null;
}

const codeHighlightQueueByMuya = new WeakMap<Muya, CodeHighlightQueueState>();

function isMuyaScrollingForCode(muya: Muya): boolean {
    return Boolean(muya?.editor?.scrollPage?.isActivelyScrolling?.());
}

function scheduleCodeHighlightFrame(muya: Muya, state: CodeHighlightQueueState): void {
    if (state.rafId !== null)
        return;
    const schedule = typeof requestAnimationFrame === 'function'
        ? requestAnimationFrame
        : (cb: () => void) => setTimeout(cb, 0) as unknown as number;

    state.rafId = schedule(() => {
        state.rafId = null;
        if (muya.isDestroyed || isMuyaScrollingForCode(muya))
            return;

        const start = typeof performance !== 'undefined' ? performance.now() : Date.now();
        while (state.tasks.size > 0) {
            const entry = state.tasks.entries().next().value;
            if (!entry)
                break;
            const [owner, task] = entry;
            state.tasks.delete(owner);
            try {
                task();
            }
            catch {
                // Keep remaining blocks progressing even if one highlight fails.
            }
            if (state.tasks.size > 0) {
                const elapsed = (typeof performance !== 'undefined' ? performance.now() : Date.now()) - start;
                if (elapsed >= CODE_HIGHLIGHT_SLICE_BUDGET_MS)
                    break;
            }
        }
        if (state.tasks.size > 0)
            scheduleCodeHighlightFrame(muya, state);
    });
}

function scheduleCodeHighlightWhenIdle(muya: Muya, owner: object, task: () => void): void {
    if (!isMuyaScrollingForCode(muya)) {
        task();
        return;
    }

    let state = codeHighlightQueueByMuya.get(muya);
    if (!state) {
        state = { tasks: new Map(), scrollStateHandler: null, rafId: null };
        codeHighlightQueueByMuya.set(muya, state);
    }
    state.tasks.set(owner, task);

    if (!state.scrollStateHandler && muya.eventCenter?.on) {
        const handler = () => {
            if (!isMuyaScrollingForCode(muya) && state.tasks.size > 0)
                scheduleCodeHighlightFrame(muya, state);
        };
        state.scrollStateHandler = handler;
        muya.eventCenter.on('scrollpage-scroll-state', handler);
    }
}

function cancelCodeHighlightTask(muya: Muya, owner: object): void {
    codeHighlightQueueByMuya.get(muya)?.tasks.delete(owner);
}

function getSharedCodeLineObserver(muya: Muya): SharedCodeLineObserverState {
    let state = codeLineObserverByMuya.get(muya);
    if (state)
        return state;

    const resizeCallbacks = new WeakMap<Element, () => void>();
    const visibleCallbacks = new WeakMap<Element, () => void>();

    const resizeObserver = typeof ResizeObserver !== 'undefined'
        ? new ResizeObserver((entries) => {
            for (const entry of entries) {
                resizeCallbacks.get(entry.target)?.();
            }
        })
        : null;

    const intersectionObserver = typeof IntersectionObserver !== 'undefined' && muya?.domNode
        ? new IntersectionObserver(
            (entries) => {
                for (const entry of entries) {
                    if (!entry.isIntersecting)
                        continue;
                    visibleCallbacks.get(entry.target)?.();
                }
            },
            { rootMargin: '400px 0px' },
        )
        : null;

    state = { resizeObserver, intersectionObserver, resizeCallbacks, visibleCallbacks };
    codeLineObserverByMuya.set(muya, state);
    return state;
}

export function cleanupCodeBlockObserversForMuya(muya: Muya): void {
    const state = codeLineObserverByMuya.get(muya);
    if (state) {
        state.resizeObserver?.disconnect();
        state.intersectionObserver?.disconnect();
        codeLineObserverByMuya.delete(muya);
    }
    const highlightState = codeHighlightQueueByMuya.get(muya);
    if (highlightState) {
        if (highlightState.rafId !== null && typeof cancelAnimationFrame === 'function')
            cancelAnimationFrame(highlightState.rafId);
        if (highlightState.scrollStateHandler)
            muya.eventCenter?.off?.('scrollpage-scroll-state', highlightState.scrollStateHandler);
        highlightState.tasks.clear();
        codeHighlightQueueByMuya.delete(muya);
    }
}

function hasStateMeta(
    state: CodeContentState,
): state is ICodeBlockState | IDiagramState | IFrontmatterState {
    return /code-block|diagram|frontmatter/.test(state.name);
}

class CodeBlockContent extends Content {
    private _initialLang: string;
    public override parent: Code | null = null;

    static override blockName = 'codeblock.content';

    static create(muya: Muya, state: CodeContentState) {
        const content = new CodeBlockContent(muya, state);

        return content;
    }

    // The language word for highlighting / tokenizing — the first word of the
    // code container's info string (which may carry attributes, e.g.
    // `js title="x"`). Every consumer of `_lang` wants the language, never the
    // full info string (that is read from `meta.lang` directly by the language
    // input), so derive it once here.
    private get _lang() {
        const { _codeContainer: codeContainer } = this;

        return firstWordOfInfo(codeContainer ? codeContainer.lang : this._initialLang);
    }

    /**
     * Always be the `pre` element
     */
    private get _codeContainer() {
        return this.parent?.parent;
    }

    get outContainer() {
        const { _codeContainer: codeContainer } = this;

        return /code-block|frontmatter/.test(codeContainer!.blockName)
            ? codeContainer
            : codeContainer!.parent;
    }

    // The text the preview was last rendered from. Seeded with the initial
    // text so the create-pass update() does not re-trigger a render that races
    // the preview's own one-shot render on append (async for diagrams).
    private _lastPreviewText: string;

    constructor(muya: Muya, state: CodeContentState) {
        super(muya, state.text);
        this._lastPreviewText = state.text;
        if (hasStateMeta(state))
            this._initialLang = state.meta.lang;
        else
            this._initialLang = LANG_HASH[state.name];

        this.classList = [...this.classList, 'mu-codeblock-content'];
        // Used for empty status prompts
        this.attributes.frontMatter = muya.i18n.t('Input Front Matter...');
        this.attributes.math = muya.i18n.t('Input Mathematical Formula...');
        this.createDomNode();
    }

    override getAnchor() {
        return this.outContainer;
    }

    // Some block has a preview container, like math, diagram, html, should update the preview if the text changed.
    private _updatePreviewIfHave(text: string) {
        // update() runs during the initial create pass before this block is
        // attached, when outContainer cannot resolve its parent chain.
        if (!this._codeContainer)
            return;
        // Only re-render when the text actually changed. update() is called on
        // every render pass; without this guard a diagram's create-pass render
        // and update()'s render race (DiagramPreview.update is async), leaving
        // the SVG unmounted.
        if (text === this._lastPreviewText)
            return;
        this._lastPreviewText = text;
        if (this.outContainer?.attachments?.length)
            (this.outContainer?.attachments?.head as HTMLPreview).update(text);
    }

    override update(_cursor?: IRenderCursor, highlights = []) {
        cancelCodeHighlightTask(this.muya, this);
        const { _lang: lang, text } = this;
        // transform alias to original language
        const fullLengthLang = transformAliasToOrigin([lang])[0];
        const domNode = this.domNode!;
        const code = escapeHTML(getHighlightHtml(text, highlights, true))
            .replace(new RegExp(MARKER_HASH['<'], 'g'), '<')
            .replace(new RegExp(MARKER_HASH['>'], 'g'), '>')
            .replace(new RegExp(MARKER_HASH['"'], 'g'), '"')
            .replace(new RegExp(MARKER_HASH['\''], 'g'), '\'');

        const shouldDeferHighlight = text.length >= CODE_BLOCK_DEFER_HIGHLIGHT_CHARS
            && Boolean(fullLengthLang)
            && loadedLanguages.has(fullLengthLang)
            && /\S/.test(text)
            && isMuyaScrollingForCode(this.muya)
            && this.muya.editor?.activeContentBlock !== this;
        if (shouldDeferHighlight) {
            domNode.innerHTML = code;
            this._appendTrailingBreak(domNode, text);
            this._updateLineNumbers(text);
            this._updatePreviewIfHave(text);
            scheduleCodeHighlightWhenIdle(this.muya, this, () => {
                if (
                    this.muya.isDestroyed
                    || !this.domNode?.isConnected
                    || this.muya.editor?.activeContentBlock === this
                ) {
                    return;
                }
                this.update(undefined, highlights);
            });
            return;
        }

        if (
            fullLengthLang
            && /\S/.test(code)
            && loadedLanguages.has(fullLengthLang)
        ) {
            const wrapper = document.createElement('div');
            wrapper.classList.add(`language-${fullLengthLang}`);
            wrapper.innerHTML = code;
            prism.highlightElement(wrapper, false, function (this: HTMLElement) {
                domNode.innerHTML = this.innerHTML;
            });
        }
        else {
            domNode.innerHTML = code;
        }

        this._appendTrailingBreak(domNode, text);
        this._updateLineNumbers(text);
        // Re-render the math/diagram/html preview too; undo/redo reaches this
        // block only through update(), not inputHandler (#1632).
        this._updatePreviewIfHave(text);
    }

    private _appendTrailingBreak(domNode: HTMLElement, text: string) {
        // A final newline needs an explicit line box so the caret and line
        // number for the trailing empty line have a stable visual position.
        if (text.endsWith('\n')) {
            const trailingBreak = document.createElement('span');
            trailingBreak.classList.add(CLASS_NAMES.MU_TRAILING_BREAK);
            trailingBreak.appendChild(document.createElement('br'));
            domNode.appendChild(trailingBreak);
        }
    }

    private _lastLineCount = -1;
    private _lineNumberObserved = false;
    private _lineNumberVisible = false;
    private _lineNumberRepositionQueued = false;

    private _updateLineNumbers(text: string) {
        if (!this.muya.options.codeBlockLineNumbers)
            return;
        const wrapper = this.parent?.lineNumbersWrapper;
        if (wrapper == null)
            return;
        const count = computeLineCount(text);
        if (count !== this._lastLineCount) {
            syncLineNumbersSpans(wrapper, count);
            this._lastLineCount = count;
        }
        this._observeLineNumberResize(wrapper);
    }

    private _scheduleLineNumberReposition(wrapper: HTMLElement, codeEl: HTMLElement) {
        if (this._lineNumberRepositionQueued)
            return;
        this._lineNumberRepositionQueued = true;
        const run = () => {
            this._lineNumberRepositionQueued = false;
            if (codeEl.isConnected && wrapper.isConnected)
                repositionLineNumberSpans(wrapper, codeEl);
        };
        if (typeof requestAnimationFrame === 'function')
            requestAnimationFrame(run);
        else
            run();
    }

    // Re-measure the gutter via per-Muya shared ResizeObserver / IntersectionObserver
    // so documents with hundreds of code blocks never allocate hundreds of observers
    // or trigger offscreen synchronous layout thrashing on initial open.
    private _observeLineNumberResize(wrapper: HTMLElement) {
        if (this._lineNumberObserved)
            return;
        const codeEl = this.domNode!;
        const observerState = getSharedCodeLineObserver(this.muya);
        if (!observerState.resizeObserver)
            return;

        this._lineNumberObserved = true;
        this._lineNumberVisible = observerState.intersectionObserver == null;

        observerState.resizeCallbacks.set(codeEl, () => {
            if (!codeEl.isConnected || !wrapper.isConnected) {
                this._unobserveLineNumberResize();
                return;
            }
            if (this._lineNumberVisible)
                this._scheduleLineNumberReposition(wrapper, codeEl);
        });
        observerState.resizeObserver.observe(codeEl);

        if (observerState.intersectionObserver) {
            observerState.visibleCallbacks.set(codeEl, () => {
                if (!codeEl.isConnected || !wrapper.isConnected) {
                    this._unobserveLineNumberResize();
                    return;
                }
                this._lineNumberVisible = true;
                this._scheduleLineNumberReposition(wrapper, codeEl);
            });
            observerState.intersectionObserver.observe(codeEl);
        }
    }

    private _unobserveLineNumberResize() {
        if (!this._lineNumberObserved)
            return;
        this._lineNumberObserved = false;
        const codeEl = this.domNode;
        const observerState = codeLineObserverByMuya.get(this.muya);
        if (codeEl && observerState) {
            observerState.resizeCallbacks.delete(codeEl);
            observerState.visibleCallbacks.delete(codeEl);
            observerState.resizeObserver?.unobserve(codeEl);
            observerState.intersectionObserver?.unobserve(codeEl);
        }
    }

    cleanupObservers() {
        cancelCodeHighlightTask(this.muya, this);
        this._unobserveLineNumberResize();
    }

    override remove(source = 'user') {
        this.cleanupObservers();
        return super.remove(source);
    }

    override inputHandler(event: Event): void {
        if (this.isComposed)
            return;

        const rawTextContent = this.domNode!.textContent!;
        const textContent = normalizeUnicodeText(rawTextContent);
        const { start, end } = this.getCursor()!;
        if (textContent !== rawTextContent) {
            const inputType
                = 'inputType' in event && typeof event.inputType === 'string'
                    ? event.inputType
                    : '';
            const deletionCaret = getDeletionCaretOffset(
                this.text,
                textContent,
                inputType,
            );
            if (deletionCaret != null) {
                start.offset = deletionCaret;
                end.offset = deletionCaret;
            }
            else {
                start.offset = normalizeUnicodeOffset(rawTextContent, start.offset);
                end.offset = normalizeUnicodeOffset(rawTextContent, end.offset);
            }
        }
        const { needRender, text } = this.autoPair(
            event,
            textContent,
            start,
            end,
            false,
            false,
            'codeblock.content',
        );
        this.text = text;

        this._updatePreviewIfHave(text);

        if (needRender) {
            this.setCursor(start!.offset, end!.offset, true);
        }
        else {
            // TODO: throttle render
            this.setCursor(start!.offset, end!.offset, true);
        }
    }

    override enterHandler(event: KeyboardEvent): void {
        event.preventDefault();

        // Shift + Enter to jump out of code block.
        if (event.shiftKey) {
            let cursorBlock;
            const nextContentBlock = this.nextContentInContext();
            if (nextContentBlock) {
                cursorBlock = nextContentBlock;
            }
            else {
                const newNodeState = {
                    name: 'paragraph',
                    text: '',
                };
                const newNode = ScrollPage.loadBlock(newNodeState.name).create(
                    this.muya,
                    newNodeState,
                );
                this.scrollPage?.append(newNode, 'user');
                cursorBlock = newNode.firstChild;
            }
            const offset = adjustOffset(0, cursorBlock, event);
            cursorBlock.setCursor(offset, offset, true);

            return;
        }

        const { tabSize } = this.muya.options;
        const { start } = this.getCursor()!;
        const { text } = this;
        const autoIndent = checkAutoIndent(text, start.offset);
        const indent = getIndentSpace(text, start.offset);

        this.text
            = `${text.substring(0, start.offset)
            }\n${
                autoIndent ? `${indent + ' '.repeat(tabSize)}\n` : ''
            }${indent
            }${text.substring(start.offset)}`;

        let offset = start.offset + 1 + indent.length;

        if (autoIndent)
            offset += tabSize;

        this.setCursor(offset, offset, true);
    }

    // Empty code rows have no caret geometry for the base handler to measure.
    // A newline on the caret's side proves ArrowUp/ArrowDown stays in this block.
    override arrowHandler(event: Event): void {
        if (isKeyboardEvent(event)) {
            const { start, end } = this.getCursor()!;
            if (
                (event.key === EVENT_KEYS.ArrowUp && this.text.slice(0, start.offset).includes('\n'))
                || (event.key === EVENT_KEYS.ArrowDown && this.text.slice(end.offset).includes('\n'))
            ) {
                return;
            }
        }

        super.arrowHandler(event);
    }

    override tabHandler(event: KeyboardEvent): void {
        event.preventDefault();
        const { start, end } = this.getCursor()!;
        const { _lang: lang, text } = this;
        const isMarkupCodeContent = /markup|html|xml|svg|mathml/.test(lang);

        if (isMarkupCodeContent) {
            const lastWordBeforeCursor
                = text.substring(0, start.offset).split(/\s+/).pop() ?? '';
            const { tag, isVoid, id, className }
                = parseSelector(lastWordBeforeCursor);

            if (tag) {
                const preText = text.substring(
                    0,
                    start.offset - lastWordBeforeCursor.length,
                );
                const postText = text.substring(end.offset);
                let html = `<${tag}`;
                let startOffset = 0;
                let endOffset = 0;

                switch (tag) {
                    case 'img':
                        html += ' alt="" src=""';
                        startOffset = endOffset = html.length - 1;
                        break;

                    case 'input':
                        html += ' type="text"';
                        startOffset = html.length - 5;
                        endOffset = html.length - 1;
                        break;

                    case 'a':
                        html += ' href=""';
                        startOffset = endOffset = html.length - 1;
                        break;

                    case 'link':
                        html += ' rel="stylesheet" href=""';
                        startOffset = endOffset = html.length - 1;
                        break;
                }

                if (id)
                    html += ` id="${id}"`;

                if (className)
                    html += ` class="${className}"`;

                html += '>';

                if (startOffset === 0 && endOffset === 0)
                    startOffset = endOffset = html.length;

                if (!isVoid)
                    html += `</${tag}>`;

                this.text = preText + html + postText;
                this.setCursor(
                    startOffset + preText.length,
                    endOffset + preText.length,
                    true,
                );
            }
            else {
                this.insertTab();
            }
        }
        else {
            this.insertTab();
        }
    }

    override backspaceHandler(event: KeyboardEvent): void {
        const { start, end } = this.getCursor()!;
        // If the cursor is in the first position of the code block text,
        // when backspace is pressed, this time the code block should be converted to a normal paragraph
        if (start.offset === end.offset && start.offset === 0) {
            event.preventDefault();
            const { text, muya } = this;
            const state = {
                name: 'paragraph',
                text,
            };
            const newNode = ScrollPage.loadBlock(state.name).create(muya, state);
            this.outContainer!.replaceWith(newNode);
            const cursorBlock = newNode.lastContentInDescendant();

            return cursorBlock.setCursor(0, 0, true);
        }
        // The following code should fix a certain bug:
        // when there is one newline(\n) character before cursor.
        // pressing the backspace key should work properly.(compatibility with Firefox)
        if (
            start.offset === end.offset
            && this.text[start.offset - 1] === '\n'
        ) {
            event.preventDefault();
            const { text } = this;
            this.text = text.substring(0, start.offset - 1) + text.substring(start.offset);
            this._updatePreviewIfHave(this.text);
            return this.setCursor(--start.offset, --end.offset, true);
        }
        // The following code is aimed at ensuring compatibility with Firefox.
        // If the preceding character is the end of a token or the second preceding
        // character is the end of a token, the cursor may become dislocated when
        // the backspace key is pressed in Firefox. Therefore, we need to manually
        // simulate the backspace key in order to set the cursor position correctly.
        if (start.offset === end.offset) {
            const { _lang: lang, text } = this;
            // transform alias to original language
            const fullLengthLang = transformAliasToOrigin([lang])[0];
            if (fullLengthLang && /\S/.test(text) && loadedLanguages.has(fullLengthLang)) {
                const tokens = prism.tokenize(text, prism.languages[fullLengthLang]);
                let offset = start.offset;
                let code = '';
                let needRender = false;

                walkTokens(tokens, (token) => {
                    if (offset === 1 && token.type === 'temp-text' && typeof token.content === 'string') {
                        token.content = token.content.substring(1);
                        needRender = true;
                    }
                    else if (offset === token.length && token.type !== 'temp-text' && typeof token.content === 'string') {
                        token.content = token.content.substring(0, token.length - 1);
                        needRender = true;
                    }
                    code += token.content;
                    // string and Token both has length property...
                    offset -= token.length;
                });

                if (needRender) {
                    event.preventDefault();
                    this.text = code;
                    this._updatePreviewIfHave(this.text);
                    return this.setCursor(--start.offset, --end.offset, true);
                }
            }
        }
    }

    override keyupHandler(): void {
        if (this.isComposed)
            return;

        const { anchor, focus } = this.getCursor()!;
        // TODO: @JOCS remove use this.selection directly
        const { anchor: oldAnchor, focus: oldFocus } = this.selection;

        if (
            anchor.offset !== oldAnchor?.offset
            || focus.offset !== oldFocus?.offset
        ) {
            this.setCursor(anchor.offset, focus.offset);
        }
    }
}

export default CodeBlockContent;
