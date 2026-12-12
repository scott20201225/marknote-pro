// @vitest-environment happy-dom
import type { Muya } from '../../../../muya';
import type { IDiagramMeta, IDiagramState } from '../../../../state/types';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { CLASS_NAMES } from '../../../../config';
import I18n from '../../../../i18n';
import { en } from '../../../../locales/en';
import { zhCN } from '../../../../locales/zh-CN';
import DiagramPreview from '../diagramPreview';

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

