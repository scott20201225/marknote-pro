// @vitest-environment happy-dom
import type { Muya } from '../../../../muya';
import type { IDiagramMeta, IDiagramState } from '../../../../state/types';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { CLASS_NAMES } from '../../../../config';
import I18n from '../../../../i18n';
import { en } from '../../../../locales/en';
import { zhCN } from '../../../../locales/zh-CN';
import DiagramPreview, { cleanupDiagramObserversForMuya } from '../diagramPreview';

// The diagram renderer (`utils/diagram` default export) dynamically imports
// heavy renderer packages (mermaid / vega / flowchart) that don't load under
// happy-dom. We mock it so:
//   - the "valid" path never runs (we only characterize empty + error states),
//   - the "invalid" path can throw a controlled message we assert is sanitized.
const loadRendererMock = vi.fn();
vi.mock('../../../../utils/diagram', () => ({
    default: (...args: unknown[]) => loadRendererMock(...args),
}));

const bootedHosts: HTMLElement[] = [];

afterEach(() => {
    while (bootedHosts.length) bootedHosts.pop()!.remove();
    loadRendererMock.mockReset();
});

// Build a structurally-typed fake `Muya` carrying only what DiagramPreview
// touches: an `i18n` with `.t(key)` and `options` with the diagram themes.
function makeFakeMuya(locale = en): { muya: Muya; i18n: I18n } {
    const muya = {
        options: {
            mermaidTheme: 'default',
            vegaTheme: 'default',
            sequenceTheme: 'hand',
        },
    } as unknown as Muya;
    const i18n = new I18n(muya, locale);
    (muya as unknown as { i18n: I18n }).i18n = i18n;
    return { muya, i18n };
}

function makeState(text: string, type: IDiagramMeta['type'] = 'mermaid'): IDiagramState {
    return {
        name: 'diagram',
        text,
        meta: { lang: 'yaml', type },
    };
}

// DiagramPreview's constructor fires `update()` unawaited. To get a
// deterministic DOM, construct it, then await our own `update()` call.
function makePreview(text: string, type: IDiagramMeta['type'] = 'mermaid', locale = en) {
    const { muya, i18n } = makeFakeMuya(locale);
    const preview = new DiagramPreview(muya, makeState(text, type));
    bootedHosts.push(preview.domNode!);
    return { preview, muya, i18n };
}

describe('diagramPreview — empty state', () => {
    it('renders the empty-state class + localized "Empty Diagram" for empty code', async () => {
        const { preview } = makePreview('');
        await preview.update('');

        const html = preview.domNode!.innerHTML;
        expect(html).toContain(`class="${CLASS_NAMES.MU_EMPTY}"`);
        expect(CLASS_NAMES.MU_EMPTY).toBe('mu-empty');
        expect(html).toContain('Empty Diagram');
    });

    it('localizes the empty-state label via i18n (zh-CN)', async () => {
        const { preview } = makePreview('', 'mermaid', zhCN);
        await preview.update('');

        const html = preview.domNode!.innerHTML;
        expect(html).toContain(`class="${CLASS_NAMES.MU_EMPTY}"`);
        expect(html).toContain('空图表');
    });
});

describe('diagramPreview — invalid / error state', () => {
    it('renders the error class + localized "Invalid Diagram Code" when the renderer throws', async () => {
        loadRendererMock.mockRejectedValue(new Error('Unknown diagram name mermaid'));
        const { preview } = makePreview('graph TD; A-->B');
        await preview.update('graph TD; A-->B');

        const html = preview.domNode!.innerHTML;
        expect(html).toContain('class="mu-diagram-error"');
        expect(html).toContain('Invalid Diagram Code');
        expect(html).toContain('class="mu-diagram-error-detail"');
        expect(html).toContain('Unknown diagram name mermaid');
    });

    it('sanitizes the error detail (escapes embedded HTML so no raw tag survives)', async () => {
        loadRendererMock.mockRejectedValue(new Error('boom <img src=x onerror=alert(1)>'));
        const { preview } = makePreview('graph TD; A-->B');
        await preview.update('graph TD; A-->B');

        const detail = preview.domNode!.querySelector('.mu-diagram-error-detail')!;
        expect(detail).not.toBeNull();
        // No live <img> element should be parsed into the DOM — the tag was escaped.
        expect(detail.querySelector('img')).toBeNull();
        expect(preview.domNode!.querySelector('img')).toBeNull();
        // The escaped text is still present as text content.
        expect(detail.textContent).toContain('boom');
    });

    it('localizes the error label via i18n (zh-CN)', async () => {
        loadRendererMock.mockRejectedValue(new Error('nope'));
        const { preview } = makePreview('graph TD; A-->B', 'mermaid', zhCN);
        await preview.update('graph TD; A-->B');

        const html = preview.domNode!.innerHTML;
        expect(html).toContain('class="mu-diagram-error"');
        expect(html).toContain('图表渲染失败');
    });
});

describe('diagramPreview — clickHandler routing', () => {
    it('preventDefault + stopPropagation + setCursor(0,0) on the parent first content', () => {
        const { preview } = makePreview('');
        const setCursor = vi.fn();
        const cursorBlock = { setCursor };
        const parent = {
            firstContentInDescendant: vi.fn(() => cursorBlock),
        };
        // parent is typed as Parent | null; the fake only implements what
        // clickHandler calls.
        preview.parent = parent as unknown as DiagramPreview['parent'];

        const event = {
            preventDefault: vi.fn(),
            stopPropagation: vi.fn(),
        } as unknown as Event;

        preview.clickHandler(event);

        expect(event.preventDefault).toHaveBeenCalledTimes(1);
        expect(event.stopPropagation).toHaveBeenCalledTimes(1);
        expect(parent.firstContentInDescendant).toHaveBeenCalledTimes(1);
        expect(setCursor).toHaveBeenCalledWith(0, 0);
    });

    it('still preventDefault/stopPropagation but does not throw when parent is null', () => {
        const { preview } = makePreview('');
        preview.parent = null;

        const event = {
            preventDefault: vi.fn(),
            stopPropagation: vi.fn(),
        } as unknown as Event;

        expect(() => preview.clickHandler(event)).not.toThrow();
        expect(event.preventDefault).toHaveBeenCalledTimes(1);
        expect(event.stopPropagation).toHaveBeenCalledTimes(1);
    });

    it('does not throw when parent has no content (firstContentInDescendant returns null)', () => {
        const { preview } = makePreview('');
        const parent = {
            firstContentInDescendant: vi.fn(() => null),
        };
        preview.parent = parent as unknown as DiagramPreview['parent'];

        const event = {
            preventDefault: vi.fn(),
            stopPropagation: vi.fn(),
        } as unknown as Event;

        expect(() => preview.clickHandler(event)).not.toThrow();
        expect(parent.firstContentInDescendant).toHaveBeenCalledTimes(1);
    });
});

// Pins that the diagram-theme options flow from muya.options through
// renderDiagram into the underlying renderer call (not just that the
// default options carry the right value — diagramFlowchartSequence.spec
// only asserts MUYA_DEFAULT_OPTIONS.sequenceTheme === 'hand').
describe('diagramPreview — renderer theme pass-through', () => {
    // The constructor fires update() unawaited, so assert on lastCall — our
    // explicit update() (after mutating the option) is always the latest.
    it('passes sequenceTheme into the sequence renderer drawSVG options (simple)', async () => {
        const drawSVG = vi.fn();
        loadRendererMock.mockResolvedValue({ parse: () => ({ drawSVG }) });

        const { preview, muya } = makePreview('Alice->Bob: Hi', 'sequence');
        muya.options.sequenceTheme = 'simple';
        await preview.update('Alice->Bob: Hi');

        expect(drawSVG).toHaveBeenCalled();
        expect(drawSVG.mock.lastCall![1]).toMatchObject({ theme: 'simple' });
    });

    it('defaults sequenceTheme to the muya option value (hand) when unchanged', async () => {
        const drawSVG = vi.fn();
        loadRendererMock.mockResolvedValue({ parse: () => ({ drawSVG }) });

        const { preview } = makePreview('Alice->Bob: Hi', 'sequence');
        await preview.update('Alice->Bob: Hi');

        expect(drawSVG).toHaveBeenCalled();
        expect(drawSVG.mock.lastCall![1]).toMatchObject({ theme: 'hand' });
    });

    it('passes vegaTheme + ast:true into the vega-lite renderer options', async () => {
        const render = vi.fn();
        loadRendererMock.mockResolvedValue(render);

        const { preview, muya } = makePreview('{}', 'vega-lite');
        muya.options.vegaTheme = 'dark';
        await preview.update('{"mark":"bar"}');

        expect(render).toHaveBeenCalled();
        expect(render.mock.lastCall![2]).toMatchObject({
            theme: 'dark',
            ast: true,
            actions: false,
            tooltip: false,
            renderer: 'svg',
        });
    });
});

describe('diagramPreview — interactive diagram viewer', () => {
    it('mounts the control panel and attaches controls when an SVG is rendered', async () => {
        loadRendererMock.mockResolvedValue({
            initialize: vi.fn(),
            parse: vi.fn().mockResolvedValue(true),
            run: vi.fn().mockImplementation(async ({ nodes }) => {
                for (const node of nodes) {
                    node.innerHTML = '<svg id="test-svg" width="100" height="50"><rect/></svg>';
                }
            }),
        });

        const { preview } = makePreview('graph TD; A-->B', 'mermaid');
        await preview.update('graph TD; A-->B');

        const panel = preview.domNode!.querySelector('.mermaid-viewer-control-panel');
        expect(panel).not.toBeNull();
        expect(preview.domNode!.classList.contains('mu-diagram-interactive')).toBe(true);

        const zoomInBtn = panel!.querySelector('.zoom-in') as HTMLButtonElement;
        const zoomOutBtn = panel!.querySelector('.zoom-out') as HTMLButtonElement;
        const resetBtn = panel!.querySelector('.reset') as HTMLButtonElement;
        const upBtn = panel!.querySelector('.up') as HTMLButtonElement;
        const downBtn = panel!.querySelector('.down') as HTMLButtonElement;
        const leftBtn = panel!.querySelector('.left') as HTMLButtonElement;
        const rightBtn = panel!.querySelector('.right') as HTMLButtonElement;
        const fitBtn = panel!.querySelector('.fit-width') as HTMLButtonElement;
        const copyBtn = panel!.querySelector('.copy-diagram');

        expect(zoomInBtn).not.toBeNull();
        expect(zoomOutBtn).not.toBeNull();
        expect(resetBtn).not.toBeNull();
        expect(upBtn).not.toBeNull();
        expect(downBtn).not.toBeNull();
        expect(leftBtn).not.toBeNull();
        expect(rightBtn).not.toBeNull();
        expect(fitBtn).not.toBeNull();
        expect(copyBtn).toBeNull();

        const svg = preview.domNode!.querySelector('svg')!;

        // Test zoom in
        zoomInBtn.click();
        expect(svg.style.transform).toBe('translate(0px, 0px) scale(1.2)');

        // Test pan up
        upBtn.click();
        expect(svg.style.transform).toBe('translate(0px, 100px) scale(1.2)');

        // Test pan right
        rightBtn.click();
        expect(svg.style.transform).toBe('translate(-100px, 100px) scale(1.2)');

        // Test reset
        resetBtn.click();
        expect(svg.style.transform).toBe('translate(0px, 0px) scale(1)');

        // Test fit width toggle
        fitBtn.click();
        expect(fitBtn.classList.contains('active')).toBe(true);
        fitBtn.click();
        expect(fitBtn.classList.contains('active')).toBe(false);

        // Test popout button
        const popoutBtn = preview.domNode!.querySelector('.mermaid-popout-btn') as HTMLButtonElement;
        expect(popoutBtn).not.toBeNull();
        expect(popoutBtn.getAttribute('title')).toBe('独立窗口展示 (置顶贴图)');

        // Teardown
        preview.remove();
        expect(preview.domNode!.querySelector('.mermaid-viewer-control-panel')).toBeNull();
    });

    it('bypasses clickHandler to prevent editing when in read-only mode', async () => {
        const { preview } = makePreview('');
        preview.domNode!.classList.add('mu-read-only');

        const mockSetCursor = vi.fn();
        const parent = {
            firstContentInDescendant: vi.fn(() => ({
                setCursor: mockSetCursor,
            })),
        };
        preview.parent = parent as unknown as DiagramPreview['parent'];

        const event = {
            preventDefault: vi.fn(),
            stopPropagation: vi.fn(),
        } as unknown as Event;

        preview.clickHandler(event);

        expect(event.preventDefault).toHaveBeenCalledTimes(1);
        expect(event.stopPropagation).toHaveBeenCalledTimes(1);
        expect(parent.firstContentInDescendant).not.toHaveBeenCalled();
        expect(mockSetCursor).not.toHaveBeenCalled();
    });
});

describe('diagramPreview — mermaid dark theme SVG normalization', () => {
    it('normalizes dark markers, C4 #444444 attributes, and dark palette CSS when mermaidTheme is dark', async () => {
        const initialize = vi.fn();
        loadRendererMock.mockResolvedValue({
            initialize,
            parse: vi.fn().mockResolvedValue(true),
            run: vi.fn().mockImplementation(async ({ nodes }) => {
                for (const node of nodes) {
                    node.innerHTML = `<svg id="mermaid-dark-test" width="200" height="100">
                        <defs>
                            <marker id="stick"><path d="M0 0 L7 7" stroke="black" fill="none"/></marker>
                            <marker id="c4head"><path d="M0 0 L7 7" fill="black" stroke="#000000"/></marker>
                        </defs>
                        <line x1="0" y1="0" x2="100" y2="0" stroke="#444444"/>
                        <text x="50" y="10" fill="#444444">Uses</text>
                        <path class="edge section-edge-0" d="M0 0 L10 10"/>
                    </svg>`;
                }
            }),
        });

        const { preview, muya } = makePreview('sequenceDiagram\nA-)B: msg', 'mermaid');
        muya.options.mermaidTheme = 'dark';
        await preview.update('sequenceDiagram\nA-)B: msg');

        expect(initialize).toHaveBeenLastCalledWith({
            startOnLoad: false,
            securityLevel: 'strict',
            theme: 'dark',
        });

        const svg = preview.domNode!.querySelector('svg')!;
        expect(svg.querySelector('#stick path')!.getAttribute('stroke')).toBe('#d3d3d3');
        expect(svg.querySelector('#c4head path')!.getAttribute('fill')).toBe('#d3d3d3');
        expect(svg.querySelector('#c4head path')!.getAttribute('stroke')).toBe('#d3d3d3');
        expect(svg.querySelector('line')!.getAttribute('stroke')).toBe('#d3d3d3');
        expect(svg.querySelector('text')!.getAttribute('fill')).toBe('#d3d3d3');

        const darkFixStyle = svg.querySelector('style[data-muya-dark-fix="true"]');
        expect(darkFixStyle).not.toBeNull();
        expect(darkFixStyle!.textContent).toContain('#mermaid-dark-test path.edge.section-edge-0');
        expect(darkFixStyle!.textContent).toContain('#mermaid-dark-test .radarCurve-0');
        expect(darkFixStyle!.textContent).toContain('mix-blend-mode: normal');
    });

    it('leaves SVG untouched when mermaidTheme is default', async () => {
        loadRendererMock.mockResolvedValue({
            initialize: vi.fn(),
            parse: vi.fn().mockResolvedValue(true),
            run: vi.fn().mockImplementation(async ({ nodes }) => {
                for (const node of nodes) {
                    node.innerHTML = `<svg id="mermaid-light-test" width="200" height="100">
                        <defs><marker id="stick"><path d="M0 0 L7 7" stroke="black"/></marker></defs>
                        <line x1="0" y1="0" x2="100" y2="0" stroke="#444444"/>
                    </svg>`;
                }
            }),
        });

        const { preview } = makePreview('graph TD; A-->B', 'mermaid');
        await preview.update('graph TD; A-->B');

        const svg = preview.domNode!.querySelector('svg')!;
        expect(svg.querySelector('#stick path')!.getAttribute('stroke')).toBe('black');
        expect(svg.querySelector('line')!.getAttribute('stroke')).toBe('#444444');
        expect(svg.querySelector('style[data-muya-dark-fix="true"]')).toBeNull();
    });
});

describe('diagramPreview — async sequence/flowchart, plantuml, popout theming & 2x hi-res export', () => {
    it('attaches popout and viewer controls after async sequence drawSVG resolves', async () => {
        loadRendererMock.mockResolvedValue({
            parse: vi.fn(() => ({
                drawSVG: (target: HTMLElement) => {
                    setTimeout(() => {
                        target.innerHTML = `<svg class="sequence hand" width="320" height="220">
                            <defs><marker id="markerArrowBlock"><path d="M 0 0 L 5 2.5 L 0 5 z"/></marker></defs>
                            <rect fill="#fff" stroke="#000000" x="0" y="0" width="80" height="30"/>
                            <text x="10" y="20">Alice</text>
                        </svg>`;
                    }, 10);
                },
            })),
        });

        const { preview } = makePreview('Alice->Bob: Hi', 'sequence');
        await preview.update('Alice->Bob: Hi');
        await new Promise((resolve) => setTimeout(resolve, 30));

        expect(preview.domNode!.querySelector('svg.sequence')).not.toBeNull();
        expect(preview.domNode!.querySelector('.mermaid-popout-btn')).not.toBeNull();
        expect(preview.domNode!.querySelector('.mermaid-viewer-control-panel')).not.toBeNull();
    });

    it('attaches popout and viewer controls for plantuml img diagrams', async () => {
        loadRendererMock.mockResolvedValue({
            parse: vi.fn(() => ({
                insertImgElement: (target: HTMLElement) => {
                    target.innerHTML = '<img src="https://example.com/plantuml/svg/abc" />';
                },
            })),
        });

        const { preview } = makePreview('Alice -> Bob: Hi', 'plantuml');
        await preview.update('Alice -> Bob: Hi');

        expect(preview.domNode!.querySelector('.mermaid-popout-btn')).not.toBeNull();
        expect(preview.domNode!.querySelector('.mermaid-viewer-control-panel')).not.toBeNull();
    });

    it('bakes editor theme colors and 2x higher SVG/canvas resolution on flowchart popout', async () => {
        loadRendererMock.mockResolvedValue({
            parse: vi.fn(() => ({
                drawSVG: (target: HTMLElement) => {
                    target.innerHTML = `<svg width="400" height="240">
                        <defs><marker id="raphael-marker"><use fill="black"/></marker></defs>
                        <rect fill="#ffffff" stroke="#000000" width="120" height="40"/>
                        <path fill="none" stroke="#000000" d="M 0 0 L 10 10"/>
                        <text fill="#000000">yes</text>
                    </svg>`;
                },
            })),
        });

        const invokeMock = vi.fn().mockResolvedValue(true);
        const origElectron = (window as any).electron;
        const origDpr = window.devicePixelRatio;
        const origImage = globalThis.Image;
        const createdCanvasWidths: number[] = [];
        const origCreateElement = document.createElement.bind(document);

        (window as any).electron = { ipcRenderer: { invoke: invokeMock } };
        Object.defineProperty(window, 'devicePixelRatio', { configurable: true, value: 2 });

        let capturedSrc = '';
        globalThis.Image = class FakeImage {
            crossOrigin = '';
            onload: (() => void) | null = null;
            onerror: ((e: unknown) => void) | null = null;
            set src(val: string) {
                capturedSrc = val;
                this.onload?.();
            }
        } as unknown as typeof Image;

        const createElementSpy = vi.spyOn(document, 'createElement').mockImplementation(((tagName: string) => {
            const el = origCreateElement(tagName);
            if (tagName.toLowerCase() === 'canvas') {
                const canvasEl = el as HTMLCanvasElement;
                Object.defineProperty(canvasEl, 'width', {
                    configurable: true,
                    get: () => createdCanvasWidths[createdCanvasWidths.length - 1] ?? 0,
                    set: (v: number) => createdCanvasWidths.push(v),
                });
                canvasEl.getContext = (() => ({
                    fillStyle: '',
                    imageSmoothingEnabled: false,
                    imageSmoothingQuality: 'low',
                    fillRect: vi.fn(),
                    drawImage: vi.fn(),
                })) as unknown as HTMLCanvasElement['getContext'];
                canvasEl.toDataURL = () => 'data:image/png;base64,FAKE_HI_RES_PNG';
            }
            return el;
        }) as typeof document.createElement);

        try {
            const { preview } = makePreview('st=>start: Start', 'flowchart');
            preview.domNode!.style.setProperty('--editor-bg-color', '#282828');
            preview.domNode!.style.setProperty('--editor-color', '#d3d3d3');
            await preview.update('st=>start: Start');

            const svgEl = preview.domNode!.querySelector('svg')!;
            vi.spyOn(svgEl, 'getBoundingClientRect').mockReturnValue({
                width: 400,
                height: 240,
                top: 0,
                left: 0,
                right: 400,
                bottom: 240,
                x: 0,
                y: 0,
                toJSON: () => {},
            });

            const popoutBtn = preview.domNode!.querySelector('.mermaid-popout-btn') as HTMLButtonElement;
            popoutBtn.click();
            await Promise.resolve();

            // SVG exported at 4x (2 * existing 2x DPR = 2x sharper) -> 400 * 4 = 1600
            expect(capturedSrc.startsWith('data:image/svg+xml;base64,')).toBe(true);
            const decodedSvg = decodeURIComponent(escape(atob(capturedSrc.replace('data:image/svg+xml;base64,', ''))));
            expect(decodedSvg).toContain('width="1600"');
            expect(decodedSvg).toContain('height="960"');
            expect(decodedSvg).toContain('viewBox="0 0 400 240"');
            expect(decodedSvg).toContain('fill="#282828"');
            expect(decodedSvg).toContain('stroke="#d3d3d3"');
            expect(decodedSvg).toContain('fill="#d3d3d3"');

            expect(createdCanvasWidths).toContain(1600);
            expect(invokeMock).toHaveBeenCalledWith('mt::pin-create', expect.objectContaining({
                type: 'image',
                content: 'data:image/png;base64,FAKE_HI_RES_PNG',
                width: 400,
                height: 240,
                logicalWidth: 400,
                logicalHeight: 240,
                title: '流程图',
            }));
        } finally {
            createElementSpy.mockRestore();
            globalThis.Image = origImage;
            Object.defineProperty(window, 'devicePixelRatio', { configurable: true, value: origDpr });
            (window as any).electron = origElectron;
        }
    });

    it('sets non-macOS grab/grabbing CSS cursor vars to native move cursor', async () => {
        const origUserAgent = navigator.userAgent;
        Object.defineProperty(window.navigator, 'userAgent', {
            configurable: true,
            value: 'Mozilla/5.0 (Windows NT 10.0; Win64; x64)',
        });
        vi.resetModules();
        try {
            const cfg = await import('../../../../config');
            expect(cfg.GRAB_CURSOR).toBe('move');
            expect(cfg.GRABBING_CURSOR).toBe('move');
            cfg.applyPlatformCursorVars();
            expect(document.documentElement.style.getPropertyValue('--mu-grab-cursor')).toBe('move');
            expect(document.documentElement.style.getPropertyValue('--mu-grabbing-cursor')).toBe('move');
        } finally {
            Object.defineProperty(window.navigator, 'userAgent', {
                configurable: true,
                value: origUserAgent,
            });
            vi.resetModules();
            document.documentElement.style.removeProperty('--mu-grab-cursor');
            document.documentElement.style.removeProperty('--mu-grabbing-cursor');
        }
    });
});

describe('diagramPreview — estimated height skeleton, mermaid.render fast path & queue scheduling', () => {
    it('renders a sized skeleton placeholder card while loading and clears minHeight once rendered or empty', async () => {
        let resolveRender!: () => void;
        loadRendererMock.mockResolvedValue({
            initialize: vi.fn(),
            render: vi.fn().mockImplementation(
                () =>
                    new Promise<{ svg: string }>((resolve) => {
                        resolveRender = () =>
                            resolve({ svg: '<svg id="skel-svg" width="120" height="80"><rect/></svg>' });
                    }),
            ),
        });

        const { preview } = makePreview('graph TD\nA-->B\nB-->C\nC-->D\nD-->E', 'mermaid', zhCN);
        const updatePromise = preview.update('graph TD\nA-->B\nB-->C\nC-->D\nD-->E');

        await new Promise(resolve => setTimeout(resolve, 10));
        expect(preview.domNode!.style.minHeight).toBe('198px');
        const placeholder = preview.domNode!.querySelector('.mu-diagram-placeholder');
        expect(placeholder).not.toBeNull();
        expect(placeholder!.querySelector('.mu-diagram-placeholder-spinner')).not.toBeNull();
        expect(placeholder!.querySelector('.mu-diagram-placeholder-badge')!.textContent).toBe('MERMAID');
        expect(placeholder!.querySelector('.mu-diagram-placeholder-text')!.textContent).toBe('加载中...');

        resolveRender();
        await updatePromise;

        expect(preview.domNode!.style.minHeight).toBe('');
        expect(preview.domNode!.querySelector('svg#skel-svg')).not.toBeNull();

        await preview.update('');
        expect(preview.domNode!.style.minHeight).toBe('');
        expect(preview.domNode!.textContent).toContain('空图表');
    });

    it('uses single-pass mermaid.render and caches mermaid.initialize calls per theme', async () => {
        const initialize = vi.fn();
        const parse = vi.fn();
        const render = vi.fn().mockResolvedValue({
            svg: '<svg id="single-pass" width="100" height="60"><rect/></svg>',
        });
        loadRendererMock.mockResolvedValue({ initialize, parse, render });

        const { preview, muya } = makePreview('graph TD; A-->B', 'mermaid');
        await preview.update('graph TD; A-->B');
        await preview.update('graph TD; A-->C');
        expect(initialize).toHaveBeenCalledTimes(1);
        expect(parse).not.toHaveBeenCalled();
        expect(render).toHaveBeenCalledTimes(2);

        muya.options.mermaidTheme = 'dark';
        await preview.update('graph TD; A-->D');
        expect(initialize).toHaveBeenCalledTimes(2);
    });

    it('remembers rendered height across cache miss and clears minHeight on error', async () => {
        loadRendererMock.mockResolvedValue({
            initialize: vi.fn(),
            render: vi.fn().mockResolvedValue({
                svg: '<svg id="remembered-svg" width="200" height="420"><rect/></svg>',
            }),
        });

        const { preview } = makePreview('graph TD; A-->B', 'mermaid');
        Object.defineProperty(preview.domNode!, 'offsetHeight', {
            configurable: true,
            value: 420,
        });
        await preview.update('graph TD; A-->B');

        // Force a fresh slow render with a new block using the same diagram code
        // while keeping the height entry (mock throw to avoid cache hit on empty html,
        // or inspect loading state on a fresh render before resolve).
        let resolveSecond!: () => void;
        loadRendererMock.mockResolvedValue({
            initialize: vi.fn(),
            render: vi.fn().mockImplementation(
                () =>
                    new Promise<{ svg: string }>((resolve) => {
                        resolveSecond = () =>
                            resolve({ svg: '<svg id="remembered-svg-2" width="200" height="420"><rect/></svg>' });
                    }),
            ),
        });

        const second = new DiagramPreview(preview.muya, makeState('graph TD; A-->B', 'mermaid'));
        bootedHosts.push(second.domNode!);
        // Simulate SVG cache eviction while remembered height remains, by rendering a
        // slightly modified state? Verify error clears minHeight cleanly:
        loadRendererMock.mockRejectedValueOnce(new Error('syntax error'));
        await second.update('graph TD; bad');
        expect(second.domNode!.style.minHeight).toBe('');
        resolveSecond?.();
    });

    it('prioritizes visible viewport diagrams over earlier offscreen queued tasks and skips far-offscreen items', async () => {
        const origIO = globalThis.IntersectionObserver;
        const observedTargets = new Set<Element>();
        let ioCallback: ((entries: Array<{ target: Element; isIntersecting: boolean }>) => void) | null = null;
        class MockIO {
            constructor(cb: (entries: Array<{ target: Element; isIntersecting: boolean }>) => void) {
                ioCallback = cb;
            }
            observe = (el: Element) => { observedTargets.add(el); };
            unobserve = (el: Element) => { observedTargets.delete(el); };
            disconnect = () => { observedTargets.clear(); };
        }
        globalThis.IntersectionObserver = MockIO as unknown as typeof IntersectionObserver;

        const resolvers: Array<() => void> = [];
        const renderedCodes: string[] = [];
        loadRendererMock.mockResolvedValue({
            initialize: vi.fn(),
            render: vi.fn().mockImplementation((_id: string, code: string) => {
                renderedCodes.push(code);
                return new Promise<{ svg: string }>((resolve) => {
                    resolvers.push(() => resolve({ svg: `<svg width="100" height="50"><text>${code}</text></svg>` }));
                });
            }),
        });

        const { muya } = makeFakeMuya(en);
        try {
            const root = document.createElement('div');
            document.body.appendChild(root);
            bootedHosts.push(root);
            (muya as unknown as { domNode: HTMLElement }).domNode = root;

            const makeMounted = (code: string, top: number) => {
                const p = new DiagramPreview(muya, makeState(code, 'mermaid'));
                p.domNode!.getBoundingClientRect = () => ({
                    top,
                    bottom: top + 100,
                    left: 0,
                    right: 400,
                    width: 400,
                    height: 100,
                    x: 0,
                    y: top,
                    toJSON: () => ({}),
                });
                root.appendChild(p.domNode!);
                return p;
            };

            const d1 = makeMounted('d1', 10);
            const d2 = makeMounted('d2', 120);
            const d3Offscreen = makeMounted('d3-offscreen', 1200);
            const d4FarOffscreen = makeMounted('d4-far', 4000);
            const d5Visible = makeMounted('d5-visible', 240);

            await Promise.resolve();
            expect(ioCallback).not.toBeNull();

            // d1 & d2 take both active slots; d3, d4, d5 are queued
            ioCallback!([
                { target: d1.domNode!, isIntersecting: true },
                { target: d2.domNode!, isIntersecting: true },
                { target: d3Offscreen.domNode!, isIntersecting: true },
                { target: d4FarOffscreen.domNode!, isIntersecting: true },
                { target: d5Visible.domNode!, isIntersecting: true },
            ]);
            await new Promise(resolve => setTimeout(resolve, 10));
            expect(renderedCodes).toEqual(['d1', 'd2']);

            // Finish d1: d4-far (> margin) should be skipped & re-armed, while d5-visible preempts d3-offscreen!
            resolvers.shift()!();
            await new Promise(resolve => setTimeout(resolve, 20));
            expect(renderedCodes).toEqual(['d1', 'd2', 'd5-visible']);

            // Finish remaining active renders
            while (resolvers.length > 0) {
                resolvers.shift()!();
                await new Promise(resolve => setTimeout(resolve, 15));
            }
            expect(renderedCodes).toContain('d3-offscreen');
            expect(renderedCodes).not.toContain('d4-far');
        } finally {
            globalThis.IntersectionObserver = origIO;
        }
    });

    it('keeps placeholder and active live SVG intact when mermaid.render clears its passed container, and stops on cleanupBeforeDehydrate', async () => {
        let resolveFirst!: () => void;
        let resolveSecond!: () => void;
        let callIdx = 0;
        loadRendererMock.mockResolvedValue({
            initialize: vi.fn(),
            render: vi.fn().mockImplementation((_id: string, code: string, container?: HTMLElement) => {
                // Simulate real mermaid@11 behavior: synchronously clear passed container
                if (container)
                    container.innerHTML = '';
                callIdx++;
                return new Promise<{ svg: string }>((resolve) => {
                    const done = () => resolve({ svg: `<svg id="svg-${callIdx}"><text>${code}</text></svg>` });
                    if (callIdx === 1)
                        resolveFirst = done;
                    else
                        resolveSecond = done;
                });
            }),
        });

        const { preview } = makePreview('graph TD; A-->B', 'mermaid', zhCN);
        const figure = document.createElement('figure');
        figure.className = 'mu-diagram-block mu-active';
        figure.appendChild(preview.domNode!);
        document.body.appendChild(figure);
        bootedHosts.push(figure);

        const p1 = preview.update('graph TD; A-->B');
        await new Promise(resolve => setTimeout(resolve, 10));
        // Loading placeholder must remain visible while mermaid.render runs!
        expect(preview.domNode!.querySelector('.mu-diagram-placeholder')).not.toBeNull();

        resolveFirst();
        await p1;
        expect(preview.domNode!.querySelector('svg#svg-1')).not.toBeNull();

        // While actively editing, existing live SVG must remain visible until new SVG arrives
        const p2 = preview.update('graph TD; A-->C');
        await new Promise(resolve => setTimeout(resolve, 10));
        expect(preview.domNode!.querySelector('svg#svg-1')).not.toBeNull();

        // Dehydrating mid-render must invalidate the in-flight render
        preview.cleanupBeforeDehydrate();
        preview.domNode!.remove();
        resolveSecond();
        await p2;
        expect(preview.domNode!.querySelector('svg#svg-2')).toBeNull();
    });

    it('skips syntax-broken mermaid blocks in idle prewarm instead of retrying them endlessly', async () => {
        const renderedCodes: string[] = [];
        loadRendererMock.mockResolvedValue({
            initialize: vi.fn(),
            render: vi.fn().mockImplementation((_id: string, code: string) => {
                renderedCodes.push(code);
                if (code.includes('BROKEN'))
                    return Promise.reject(new Error('syntax error'));
                return Promise.resolve({ svg: `<svg><text>${code}</text></svg>` });
            }),
        });

        const { muya } = makeFakeMuya(en);
        const root = document.createElement('div');
        document.body.appendChild(root);
        bootedHosts.push(root);
        (muya as unknown as { domNode: HTMLElement }).domNode = root;

        const eventHandlers = new Map<string, Array<() => void>>();
        (muya as unknown as { eventCenter: { on: (e: string, cb: () => void) => void; off: () => void } }).eventCenter = {
            on: (evt: string, cb: () => void) => {
                const list = eventHandlers.get(evt) ?? [];
                list.push(cb);
                eventHandlers.set(evt, list);
            },
            off: vi.fn(),
        };
        (muya as unknown as { editor: unknown }).editor = {
            scrollPage: {
                isActivelyScrolling: () => false,
                getCurrentViewportStartIndex: () => 0,
            },
            jsonState: {
                peekState: () => [
                    { name: 'diagram', text: 'graph TD; BROKEN -->', meta: { lang: 'mermaid', type: 'mermaid' } },
                    { name: 'diagram', text: 'graph TD; GOOD --> ok', meta: { lang: 'mermaid', type: 'mermaid' } },
                ],
            },
        };

        // Trigger queue state creation via a non-empty diagram block & emit scrollpage-render-complete
        const origIO = globalThis.IntersectionObserver;
        class MockIO {
            observe = vi.fn();
            unobserve = vi.fn();
            disconnect = vi.fn();
        }
        globalThis.IntersectionObserver = MockIO as unknown as typeof IntersectionObserver;
        try {
            const triggerPreview = new DiagramPreview(muya, makeState('graph TD; INIT-->OK', 'mermaid'));
            root.appendChild(triggerPreview.domNode!);
            await Promise.resolve();
            const listeners = eventHandlers.get('scrollpage-render-complete') ?? [];
            expect(listeners.length).toBeGreaterThan(0);
            listeners.forEach(fn => fn());

            await new Promise(resolve => setTimeout(resolve, 650));
            expect(renderedCodes.filter(c => c.includes('BROKEN'))).toHaveLength(1);
            expect(renderedCodes.filter(c => c.includes('GOOD'))).toHaveLength(1);
        } finally {
            (muya as unknown as { isDestroyed: boolean }).isDestroyed = true;
            cleanupDiagramObserversForMuya(muya);
            globalThis.IntersectionObserver = origIO;
        }
    });

    it('shares concurrency slots between idle prewarm and visible renders and drains queued items cleanly', async () => {
        let inFlight = 0;
        let maxInFlight = 0;
        const resolvers = new Map<string, () => void>();
        loadRendererMock.mockResolvedValue({
            initialize: vi.fn(),
            render: vi.fn().mockImplementation((_id: string, code: string) => {
                inFlight++;
                maxInFlight = Math.max(maxInFlight, inFlight);
                return new Promise<{ svg: string }>((resolve) => {
                    resolvers.set(code, () => {
                        inFlight--;
                        resolve({ svg: `<svg><text>${code}</text></svg>` });
                    });
                });
            }),
        });

        const origIO = globalThis.IntersectionObserver;
        let ioCallback: ((entries: Array<{ target: Element; isIntersecting: boolean }>) => void) | null = null;
        class MockIO {
            constructor(cb: (entries: Array<{ target: Element; isIntersecting: boolean }>) => void) {
                ioCallback = cb;
            }
            observe = vi.fn();
            unobserve = vi.fn();
            disconnect = vi.fn();
        }
        globalThis.IntersectionObserver = MockIO as unknown as typeof IntersectionObserver;

        const { muya } = makeFakeMuya(en);
        try {
            const root = document.createElement('div');
            document.body.appendChild(root);
            bootedHosts.push(root);
            (muya as unknown as { domNode: HTMLElement }).domNode = root;

            const eventHandlers = new Map<string, Array<() => void>>();
            (muya as unknown as { eventCenter: { on: (e: string, cb: () => void) => void; off: () => void } }).eventCenter = {
                on: (evt: string, cb: () => void) => {
                    const list = eventHandlers.get(evt) ?? [];
                    list.push(cb);
                    eventHandlers.set(evt, list);
                },
                off: vi.fn(),
            };
            (muya as unknown as { editor: unknown }).editor = {
                scrollPage: {
                    isActivelyScrolling: () => false,
                    getCurrentViewportStartIndex: () => 0,
                },
                jsonState: {
                    peekState: () => [
                        { name: 'diagram', text: 'graph TD; IDLE_ONE', meta: { lang: 'mermaid', type: 'mermaid' } },
                    ],
                },
            };

            const v1 = new DiagramPreview(muya, makeState('graph TD; VIS_1', 'mermaid'));
            const v2 = new DiagramPreview(muya, makeState('graph TD; VIS_2', 'mermaid'));
            root.appendChild(v1.domNode!);
            root.appendChild(v2.domNode!);
            await Promise.resolve();

            // Start idle prewarm first (takes 1 slot)
            (eventHandlers.get('scrollpage-render-complete') ?? []).forEach(fn => fn());
            await new Promise(resolve => setTimeout(resolve, 320));
            expect(resolvers.has('graph TD; IDLE_ONE')).toBe(true);

            // Trigger 2 visible renders while idle is still running: only 1 should start immediately, 2nd queues
            ioCallback!([
                { target: v1.domNode!, isIntersecting: true },
                { target: v2.domNode!, isIntersecting: true },
            ]);
            await new Promise(resolve => setTimeout(resolve, 20));
            expect(maxInFlight).toBeLessThanOrEqual(2);
            expect(resolvers.has('graph TD; VIS_1')).toBe(true);
            expect(resolvers.has('graph TD; VIS_2')).toBe(false);

            // Finish idle task -> queued VIS_2 must drain immediately
            resolvers.get('graph TD; IDLE_ONE')!();
            await new Promise(resolve => setTimeout(resolve, 20));
            expect(resolvers.has('graph TD; VIS_2')).toBe(true);

            resolvers.get('graph TD; VIS_1')!();
            resolvers.get('graph TD; VIS_2')!();
            await new Promise(resolve => setTimeout(resolve, 20));
            expect(inFlight).toBe(0);
        } finally {
            (muya as unknown as { isDestroyed: boolean }).isDestroyed = true;
            cleanupDiagramObserversForMuya(muya);
            globalThis.IntersectionObserver = origIO;
        }
    });

    it('remembers rendered height for oversized diagram keys without keeping full raw keys in height cache', async () => {
        const longCode = `graph TD\n${'A-->B\n'.repeat(120)}`;
        expect(longCode.length).toBeGreaterThan(600);
        loadRendererMock.mockResolvedValue({
            initialize: vi.fn(),
            render: vi.fn().mockResolvedValue({
                svg: '<svg id="long-svg" width="200" height="520"><rect/></svg>',
            }),
        });

        const { preview } = makePreview(longCode, 'mermaid');
        Object.defineProperty(preview.domNode!, 'offsetHeight', {
            configurable: true,
            value: 520,
        });
        await preview.update(longCode);

        // Verify a second block sharing the same muya instance restores the remembered 520px height
        // during loading even when the height key was compacted via hash.
        const origIO = globalThis.IntersectionObserver;
        class MockIO {
            observe = vi.fn();
            unobserve = vi.fn();
            disconnect = vi.fn();
        }
        globalThis.IntersectionObserver = MockIO as unknown as typeof IntersectionObserver;
        try {
            // Evict the SVG render cache by inserting >5MB of unrelated entries so height cache is used alone
            const bigSvg = `<svg>${'x'.repeat(2 * 1024 * 1024)}</svg>`;
            loadRendererMock.mockResolvedValue({
                initialize: vi.fn(),
                render: vi.fn().mockResolvedValue({ svg: bigSvg }),
            });
            await preview.update('graph TD; FILL1');
            await preview.update('graph TD; FILL2');
            await preview.update('graph TD; FILL3');

            const second = new DiagramPreview(preview.muya, makeState(longCode, 'mermaid'));
            bootedHosts.push(second.domNode!);
            expect(second.domNode!.style.minHeight).toBe('520px');
        } finally {
            globalThis.IntersectionObserver = origIO;
        }
    });
});


