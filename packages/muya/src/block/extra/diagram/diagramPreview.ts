import type { Muya } from '../../../muya';
import type { IDiagramState, TState } from '../../../state/types';
import { fromEvent } from 'rxjs';
import { CLASS_NAMES, PREVIEW_DOMPURIFY_CONFIG } from '../../../config';
import { sanitize } from '../../../utils';
import loadRenderer from '../../../utils/diagram';
import logger from '../../../utils/logger';
import Parent from '../../base/parent';
import { DIAGRAM_ICONS } from './diagramIcons';

const debug = logger('diagramPreview:');

// Give a fixed-size `<svg>` (one with `width`/`height` px attributes but no
// `viewBox`) a viewBox derived from those dimensions, so `max-width: 100%`
// scales it down to fit instead of clipping it. Returns true once applied.
function addViewBox(target: HTMLElement): boolean {
    const svg = target.querySelector('svg');
    if (!svg || svg.getAttribute('viewBox'))
        return !!svg;
    const width = Number.parseFloat(svg.getAttribute('width') ?? '');
    const height = Number.parseFloat(svg.getAttribute('height') ?? '');
    if (width > 0 && height > 0) {
        svg.setAttribute('viewBox', `0 0 ${width} ${height}`);
        return true;
    }
    return false;
}

// `drawSVG` (js-sequence-diagrams / flowchart.js) renders the `<svg>`
// asynchronously — it's drawn from a theme callback after its font loads — so
// the element and its `width`/`height` attributes aren't there synchronously.
// Try once, then observe `target` until the sized `<svg>` appears.
function ensureViewBox(target: HTMLElement): void {
    if (addViewBox(target))
        return;
    const observer = new MutationObserver(() => {
        if (addViewBox(target))
            observer.disconnect();
    });
    observer.observe(target, {
        childList: true,
        subtree: true,
        attributes: true,
        attributeFilter: ['width', 'height'],
    });
    // Safety net so the observer can't leak if the svg never renders.
    setTimeout(() => observer.disconnect(), 5000);
}

const DARK_MARKER_VALUES = new Set([
    '#444',
    '#444444',
    '#333',
    '#333333',
    '#000',
    '#000000',
    'black',
]);
const DARK_FALLBACK_STROKE = '#d3d3d3';

const escapeSvgSelectorId = (id: string): string => {
    if (typeof CSS !== 'undefined' && typeof CSS.escape === 'function')
        return CSS.escape(id);

    return id.replace(/([^\w-])/g, '\\$1');
};

/**
 * Normalize Mermaid SVG elements that retain dark colors under `theme: 'dark'`
 * (e.g. sequence stick-arrow markers, C4 `#444444` relations/boundaries,
 * mindmap `#0b0000` edges, radar curves, sankey multiply blend, and pie borders).
 */
function applyMermaidDarkSvgFix(target: HTMLElement): void {
    const svg = target.querySelector('svg');
    if (!svg)
        return;

    svg.querySelectorAll('defs marker path, defs marker polygon').forEach((el) => {
        const stroke = (el.getAttribute('stroke') ?? '').trim().toLowerCase();
        const fill = (el.getAttribute('fill') ?? '').trim().toLowerCase();
        if (DARK_MARKER_VALUES.has(stroke))
            el.setAttribute('stroke', DARK_FALLBACK_STROKE);
        if (DARK_MARKER_VALUES.has(fill))
            el.setAttribute('fill', DARK_FALLBACK_STROKE);
    });

    svg.querySelectorAll('path[stroke], line[stroke], rect[stroke], polyline[stroke], polygon[stroke], circle[stroke]').forEach((el) => {
        const stroke = (el.getAttribute('stroke') ?? '').trim().toLowerCase();
        if (stroke === '#444' || stroke === '#444444')
            el.setAttribute('stroke', DARK_FALLBACK_STROKE);
    });

    svg.querySelectorAll('text[fill], tspan[fill]').forEach((el) => {
        const fill = (el.getAttribute('fill') ?? '').trim().toLowerCase();
        if (fill === '#444' || fill === '#444444')
            el.setAttribute('fill', DARK_FALLBACK_STROKE);
    });

    const id = svg.getAttribute('id');
    const scope = id ? `#${escapeSvgSelectorId(id)} ` : '';
    const styleEl = document.createElementNS('http://www.w3.org/2000/svg', 'style');
    styleEl.setAttribute('data-muya-dark-fix', 'true');
    styleEl.textContent = [
        `${scope}path.edge[class*="section-edge-"] { stroke: #9aa5ce; }`,
        `${scope}path.edge.section-edge--1 { stroke: #9aa5ce; }`,
        `${scope}path.edge.section-edge-0 { stroke: #7aa2f7; }`,
        `${scope}path.edge.section-edge-1 { stroke: #bb9af7; }`,
        `${scope}path.edge.section-edge-2 { stroke: #7dcfff; }`,
        `${scope}path.edge.section-edge-3 { stroke: #e0af68; }`,
        `${scope}path.edge.section-edge-4 { stroke: #f7768e; }`,
        `${scope}path.edge.section-edge-5 { stroke: #9ece6a; }`,
        `${scope}.radarCurve-0 { color: #7aa2f7; fill: #7aa2f7; stroke: #7aa2f7; }`,
        `${scope}.radarLegendBox-0 { fill: #7aa2f7; stroke: #7aa2f7; }`,
        `${scope}.radarCurve-1 { color: #9ece6a; fill: #9ece6a; stroke: #9ece6a; }`,
        `${scope}.radarLegendBox-1 { fill: #9ece6a; stroke: #9ece6a; }`,
        `${scope}.radarCurve-2 { color: #bb9af7; fill: #bb9af7; stroke: #bb9af7; }`,
        `${scope}.radarLegendBox-2 { fill: #bb9af7; stroke: #bb9af7; }`,
        `${scope}.radarCurve-3 { color: #e0af68; fill: #e0af68; stroke: #e0af68; }`,
        `${scope}.radarLegendBox-3 { fill: #e0af68; stroke: #e0af68; }`,
        `${scope}.link { mix-blend-mode: normal; }`,
        `${scope}.pieCircle, ${scope}.pieOuterCircle { stroke: #94a3b8; }`,
    ].join('\n');
    svg.appendChild(styleEl);
}

interface IRenderOptions {
    type: string;
    code: string;
    target: HTMLElement;
    vegaTheme: string;
    mermaidTheme: string;
    plantumlServer: string;
    sequenceTheme: 'hand' | 'simple';
}

async function renderDiagram({
    type,
    code,
    target,
    vegaTheme,
    mermaidTheme,
    plantumlServer,
    sequenceTheme,
}: IRenderOptions) {
    const render = await loadRenderer(type);
    const options = {};
    if (type === 'vega-lite') {
        Object.assign(options, {
            actions: false,
            tooltip: false,
            renderer: 'svg',
            theme: vegaTheme,
            ast: true,
        });
    }
    else if (type === 'sequence') {
        Object.assign(options, { theme: sequenceTheme });
    }

    if (type === 'plantuml') {
        const diagram = render.parse(code, plantumlServer);
        target.innerHTML = '';
        diagram.insertImgElement(target);
    }
    else if (type === 'vega-lite') {
        await render(target, JSON.parse(code), options);
    }
    else if (type === 'flowchart' || type === 'sequence') {
        const diagram = render.parse(code);
        target.innerHTML = '';
        diagram.drawSVG(target, options);
        // js-sequence-diagrams / flowchart.js emit an <svg> with a fixed pixel
        // width/height but NO viewBox, so the `max-width: 100%` style can only
        // clip a wide diagram, not scale it. Derive a viewBox from those pixel
        // dimensions (once the async draw completes) so it scales to fit.
        ensureViewBox(target);
    }
    else if (type === 'mermaid') {
        render.initialize({
            startOnLoad: false,
            securityLevel: 'strict',
            theme: mermaidTheme,
        });
        await render.parse(code);
        target.innerHTML = sanitize(code, PREVIEW_DOMPURIFY_CONFIG, true) as string;
        target.removeAttribute('data-processed');
        await render.run({
            nodes: [target],
        });
        if (mermaidTheme === 'dark') {
            applyMermaidDarkSvgFix(target);
        }
    }
}

class DiagramPreview extends Parent {
    private _code: string;
    private _type: string;
    private _viewerCleanup?: () => void;
    private _justDragged: boolean = false;
    static override blockName = 'diagram-preview';

    static create(muya: Muya, state: IDiagramState) {
        const diagramPreview = new DiagramPreview(muya, state);

        return diagramPreview;
    }

    override get path() {
        debug.warn('You can never call `get path` in diagramPreview');
        return [];
    }

    constructor(muya: Muya, { text, meta }: IDiagramState) {
        super(muya);
        this.tagName = 'div';
        this._code = text;
        this._type = meta.type;
        this.classList = ['mu-diagram-preview'];
        this.attributes = {
            spellcheck: 'false',
            contenteditable: 'false',
        };
        this.createDomNode();
        this._attachDOMEvents();
        this.update();
    }

    override getState(): TState {
        debug.warn('You can never call `getState` in diagramPreview');
        return {} as TState;
    }

    private _cleanupViewer() {
        if (typeof this._viewerCleanup === 'function') {
            this._viewerCleanup();
        }
        this._viewerCleanup = undefined;
    }

    override remove(source = 'user') {
        this._cleanupViewer();
        if ((this.muya as any)?.editor?.jsonState) {
            super.remove(source);
        }
        else {
            this.domNode?.remove();
        }
        return this;
    }

    private _attachDOMEvents() {
        const clickObservable = fromEvent(this.domNode!, 'click');
        clickObservable.subscribe(this.clickHandler.bind(this));
    }

    clickHandler(event: Event) {
        event.preventDefault();
        event.stopPropagation();

        if (this._justDragged) {
            this._justDragged = false;
            return;
        }

        if (this.domNode?.closest('.mu-read-only') || (this.muya as any)?.options?.readOnly) {
            return;
        }

        if (this.parent == null)
            return;

        const cursorBlock = this.parent.firstContentInDescendant();
        cursorBlock?.setCursor(0, 0);
    }

    private _attachDiagramViewer() {
        this._cleanupViewer();

        const target = this.domNode;
        if (!target)
            return;

        const svg = target.querySelector('svg');
        if (!svg)
            return;

        target.classList.add('mu-diagram-interactive');
        svg.classList.add('mu-diagram-svg');

        let scale = 1;
        let x = 0;
        let y = 0;
        let isExpanded = false;

        const applyTransform = (smooth = false) => {
            svg.style.transition = smooth ? 'transform 0.15s ease-out' : 'none';
            svg.style.transform = `translate(${x}px, ${y}px) scale(${scale})`;
        };

        const zoom = (delta: number) => {
            scale = Math.min(Math.max(0.2, Number.parseFloat((scale + delta).toFixed(2))), 8);
            applyTransform(true);
        };

        const pan = (dx: number, dy: number) => {
            x += dx;
            y += dy;
            applyTransform(true);
        };

        const reset = () => {
            scale = 1;
            x = 0;
            y = 0;
            isExpanded = false;
            fitBtn?.classList.remove('active');
            applyTransform(true);
        };

        const panel = document.createElement('div');
        panel.className = 'mermaid-viewer-control-panel';
        panel.setAttribute('contenteditable', 'false');

        panel.addEventListener('mousedown', (e) => {
            e.stopPropagation();
        });
        panel.addEventListener('click', (e) => {
            e.stopPropagation();
            e.preventDefault();
        });

        const createBtn = (
            className: string,
            svgIcon: string,
            onClick: () => void,
            label: string,
        ) => {
            const btn = document.createElement('button');
            btn.className = `btn ${className}`;
            btn.setAttribute('type', 'button');
            btn.setAttribute('aria-label', label);
            btn.setAttribute('title', label);
            btn.innerHTML = svgIcon;
            btn.addEventListener('click', (e) => {
                e.stopPropagation();
                e.preventDefault();
                onClick();
            });
            return btn;
        };

        const fitBtn = createBtn('fit-width', DIAGRAM_ICONS.fitWidth, () => {
            isExpanded = !isExpanded;
            fitBtn.classList.toggle('active', isExpanded);
            if (isExpanded) {
                const containerWidth = target.clientWidth || 600;
                const svgRect = svg.getBoundingClientRect();
                const currentWidth = svgRect.width / scale;
                if (currentWidth > 0) {
                    scale = Math.min(Math.max(0.5, (containerWidth - 32) / currentWidth), 3);
                } else {
                    scale = 1.5;
                }
            } else {
                scale = 1;
            }
            x = 0;
            y = 0;
            applyTransform(true);
        }, '适应宽度');

        let isDockedOutside = false;
        const blockNode = (target.closest('.mu-diagram-block') as HTMLElement) || target;

        const popoutBtn = createBtn('mermaid-popout-btn', DIAGRAM_ICONS.popout, async () => {
            try {
                const svgRect = svg.getBoundingClientRect();
                const width = Math.max(300, Math.round(svgRect.width)) || 800;
                const height = Math.max(200, Math.round(svgRect.height)) || 600;

                const clone = svg.cloneNode(true) as SVGSVGElement;
                clone.setAttribute('xmlns', 'http://www.w3.org/2000/svg');
                clone.setAttribute('width', `${width}`);
                clone.setAttribute('height', `${height}`);
                clone.style.transform = '';
                clone.style.transition = '';

                if (!clone.getAttribute('viewBox') && svgRect.width > 0 && svgRect.height > 0) {
                    clone.setAttribute('viewBox', `0 0 ${width} ${height}`);
                }

                const svgString = new XMLSerializer().serializeToString(clone);
                let base64Data = '';
                try {
                    base64Data = btoa(unescape(encodeURIComponent(svgString)));
                } catch {
                    base64Data = btoa(svgString);
                }
                const svgDataUrl = `data:image/svg+xml;base64,${base64Data}`;

                const img = new Image();
                img.crossOrigin = 'anonymous';
                img.onload = () => {
                    try {
                        const scale = window.devicePixelRatio || 2;
                        const canvas = document.createElement('canvas');
                        canvas.width = width * scale;
                        canvas.height = height * scale;
                        const ctx = canvas.getContext('2d');
                        if (ctx) {
                            ctx.scale(scale, scale);
                            ctx.drawImage(img, 0, 0, width, height);
                            const pngDataUrl = canvas.toDataURL('image/png');
                            if ((window as any).electron?.ipcRenderer?.invoke) {
                                (window as any).electron.ipcRenderer.invoke('mt::pin-create', {
                                    type: 'image',
                                    content: pngDataUrl,
                                    width,
                                    height,
                                    title: 'Mermaid 图表'
                                });
                                return;
                            }
                        }
                    } catch (err) {
                        console.warn('[Mermaid Popout] Canvas rasterization failed, using svg fallback:', err);
                    }

                    if ((window as any).electron?.ipcRenderer?.invoke) {
                        (window as any).electron.ipcRenderer.invoke('mt::pin-create', {
                            type: 'image',
                            content: svgDataUrl,
                            width,
                            height,
                            title: 'Mermaid 图表'
                        });
                    }
                };
                img.onerror = (err) => {
                    console.warn('[Mermaid Popout] Image rasterization failed, using svg fallback:', err);
                    if ((window as any).electron?.ipcRenderer?.invoke) {
                        (window as any).electron.ipcRenderer.invoke('mt::pin-create', {
                            type: 'image',
                            content: svgDataUrl,
                            width,
                            height,
                            title: 'Mermaid 图表'
                        });
                    }
                };
                img.src = svgDataUrl;
            } catch (err) {
                console.error('[Mermaid Popout] Failed to pop out diagram:', err);
            }
        }, '独立窗口展示 (置顶贴图)');

        const updateDockState = () => {
            if (isDockedOutside) {
                panel.classList.add('dock-outside');
                popoutBtn.classList.add('dock-outside');
                blockNode.classList.add('has-docked-outside');
                if (panel.parentElement !== blockNode) {
                    blockNode.appendChild(panel);
                }
                if (popoutBtn.parentElement !== blockNode) {
                    blockNode.appendChild(popoutBtn);
                }
                dockBtn.innerHTML = DIAGRAM_ICONS.dockInside;
                dockBtn.setAttribute('title', '移到内部');
                dockBtn.setAttribute('aria-label', '移到内部');
            } else {
                panel.classList.remove('dock-outside');
                popoutBtn.classList.remove('dock-outside');
                blockNode.classList.remove('has-docked-outside');
                if (panel.parentElement !== target) {
                    target.appendChild(panel);
                }
                if (popoutBtn.parentElement !== target) {
                    target.appendChild(popoutBtn);
                }
                dockBtn.innerHTML = DIAGRAM_ICONS.dockOutside;
                dockBtn.setAttribute('title', '移到外部');
                dockBtn.setAttribute('aria-label', '移到外部');
            }
        };

        const dockBtn = createBtn('dock-toggle', DIAGRAM_ICONS.dockOutside, () => {
            isDockedOutside = !isDockedOutside;
            updateDockState();
        }, '移到外部');

        panel.appendChild(fitBtn);
        panel.appendChild(createBtn('up', DIAGRAM_ICONS.chevronUp, () => pan(0, 100), '向上平移'));
        panel.appendChild(createBtn('zoom-in', DIAGRAM_ICONS.zoomIn, () => zoom(0.2), '放大'));
        panel.appendChild(createBtn('left', DIAGRAM_ICONS.chevronLeft, () => pan(100, 0), '向左平移'));
        panel.appendChild(createBtn('reset', DIAGRAM_ICONS.reset, () => reset(), '重置视图'));
        panel.appendChild(createBtn('right', DIAGRAM_ICONS.chevronRight, () => pan(-100, 0), '向右平移'));
        panel.appendChild(dockBtn);
        panel.appendChild(createBtn('down', DIAGRAM_ICONS.chevronDown, () => pan(0, -100), '向下平移'));
        panel.appendChild(createBtn('zoom-out', DIAGRAM_ICONS.zoomOut, () => zoom(-0.2), '缩小'));

        const updatePanelScale = () => {
            if (!target || !panel) return;
            const w = target.clientWidth || 0;
            const h = target.clientHeight || 0;
            if (w > 0 && h > 0) {
                const availableW = Math.max(20, w - 16);
                const availableH = Math.max(20, h - 16);
                const scaleFactor = Math.min(1.0, Math.max(0.42, Math.min(availableW / 92, availableH / 92)));
                panel.style.setProperty('--panel-scale', scaleFactor.toFixed(3));
            }
        };

        updatePanelScale();
        const ro = new ResizeObserver(() => {
            updatePanelScale();
        });
        ro.observe(target);

        target.appendChild(panel);
        target.appendChild(popoutBtn);

        let isDragging = false;
        let startX = 0;
        let startY = 0;
        let initialX = 0;
        let initialY = 0;
        let hasMoved = false;

        const onMouseDown = (e: MouseEvent) => {
            if (e.button !== 0)
                return;
            if ((e.target as HTMLElement).closest('.mermaid-viewer-control-panel') || (e.target as HTMLElement).closest('.mermaid-popout-btn'))
                return;

            isDragging = true;
            hasMoved = false;
            startX = e.clientX;
            startY = e.clientY;
            initialX = x;
            initialY = y;

            target.style.cursor = 'grabbing';
            svg.style.transition = 'none';

            window.addEventListener('mousemove', onMouseMove);
            window.addEventListener('mouseup', onMouseUp);
        };

        const onMouseMove = (e: MouseEvent) => {
            if (!isDragging)
                return;
            const dx = e.clientX - startX;
            const dy = e.clientY - startY;
            if (Math.hypot(dx, dy) > 4) {
                hasMoved = true;
            }
            x = initialX + dx;
            y = initialY + dy;
            applyTransform(false);
        };

        const onMouseUp = () => {
            if (!isDragging)
                return;
            isDragging = false;
            target.style.cursor = '';
            svg.style.transition = 'transform 0.15s ease-out';
            window.removeEventListener('mousemove', onMouseMove);
            window.removeEventListener('mouseup', onMouseUp);

            if (hasMoved) {
                this._justDragged = true;
                setTimeout(() => {
                    this._justDragged = false;
                }, 100);
            }
        };

        const onWheel = (e: WheelEvent) => {
            if (e.ctrlKey || e.metaKey) {
                e.preventDefault();
                e.stopPropagation();
                const delta = e.deltaY < 0 ? 0.15 : -0.15;
                zoom(delta);
            }
        };

        target.addEventListener('mousedown', onMouseDown);
        target.addEventListener('wheel', onWheel, { passive: false });

        this._viewerCleanup = () => {
            target.removeEventListener('mousedown', onMouseDown);
            target.removeEventListener('wheel', onWheel);
            window.removeEventListener('mousemove', onMouseMove);
            window.removeEventListener('mouseup', onMouseUp);
            ro.disconnect();
            blockNode.classList.remove('has-docked-outside');
            panel.remove();
            popoutBtn.remove();
            target.classList.remove('mu-diagram-interactive', 'mu-diagram-fullwidth');
            target.style.cursor = '';
        };
    }

    async update(code = this._code) {
        const { i18n } = this.muya;
        if (this._code !== code)
            this._code = code;

        if (code) {
            this._cleanupViewer();
            this.domNode!.innerHTML = i18n.t('Loading...');
            const { mermaidTheme, vegaTheme, plantumlServer, sequenceTheme } = this.muya.options;
            const { _type: type } = this;

            try {
                await renderDiagram({
                    target: this.domNode!,
                    code,
                    type,
                    mermaidTheme,
                    vegaTheme,
                    plantumlServer,
                    sequenceTheme,
                });
                this._attachDiagramViewer();
            }
            catch (error) {
                this._cleanupViewer();
                const detail
                    = error instanceof Error ? error.message : String(error);
                debug.error(`render ${type} diagram failed: ${detail}`);
                this.domNode!.innerHTML = `<div class="mu-diagram-error">&lt; ${i18n.t(
                    'Invalid Diagram Code',
                )} &gt;<div class="mu-diagram-error-detail">${sanitize(
                    detail,
                    PREVIEW_DOMPURIFY_CONFIG,
                    true,
                )}</div></div>`;
            }
        }
        else {
            this._cleanupViewer();
            this.domNode!.innerHTML = `<div class="${CLASS_NAMES.MU_EMPTY}">&lt; ${i18n.t(
                'Empty Diagram',
            )} &gt;</div>`;
        }
    }
}

export default DiagramPreview;
