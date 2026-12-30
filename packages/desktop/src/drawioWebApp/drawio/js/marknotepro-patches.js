/*
 * MarkNotePro integration compatibility patches.
 *
 * This file is deliberately loaded outside app.min.js. It keeps the local
 * editor usable while the upstream compressed extension bundle is refreshed.
 */
(function () {
	function getMarkNoteProThemeColors() {
		if (typeof urlParams === 'undefined' || urlParams.marknoteproThemeColors == null) return null;

		try {
			var colors = JSON.parse(decodeURIComponent(urlParams.marknoteproThemeColors));
			return colors != null && typeof colors === 'object' ? colors : null;
		}
		catch (e) {
			return null;
		}
	}

	function getMarkNoteProThemeColor(colors, name, fallback) {
		var value = colors != null ? colors[name] : null;

		// Theme values originate from MarkNotePro's computed CSS variables. Keep
		// the embedded editor defensive when a handcrafted file URL is opened.
		return (typeof value === 'string' && value.length < 160 && !/[<>{};]/.test(value)) ? value : fallback;
	}

	function clampChannel(v) {
		return Math.max(0, Math.min(255, Math.round(v)));
	}

	function toHexColor(c) {
		var h = function (v) {
			var s = clampChannel(v).toString(16);
			return s.length < 2 ? '0' + s : s;
		};
		return '#' + h(c.r) + h(c.g) + h(c.b);
	}

	function parseRgbColor(str, fallback) {
		if (typeof str !== 'string') return fallback;
		var s = str.trim();
		var hexMatch = /^#([0-9a-fA-F]{3,8})$/.exec(s);
		if (hexMatch) {
			var hex = hexMatch[1];
			if (hex.length === 3 || hex.length === 4) {
				hex = hex.charAt(0) + hex.charAt(0) + hex.charAt(1) + hex.charAt(1) + hex.charAt(2) + hex.charAt(2);
			}
			return {
				r: parseInt(hex.substring(0, 2), 16),
				g: parseInt(hex.substring(2, 4), 16),
				b: parseInt(hex.substring(4, 6), 16)
			};
		}
		var rgbMatch = /^rgba?\(\s*([0-9.]+)\s*,\s*([0-9.]+)\s*,\s*([0-9.]+)/i.exec(s);
		if (rgbMatch) {
			return {
				r: clampChannel(parseFloat(rgbMatch[1])),
				g: clampChannel(parseFloat(rgbMatch[2])),
				b: clampChannel(parseFloat(rgbMatch[3]))
			};
		}
		return fallback;
	}

	function mixRgbColor(c1, c2, weight) {
		return {
			r: c1.r * (1 - weight) + c2.r * weight,
			g: c1.g * (1 - weight) + c2.g * weight,
			b: c1.b * (1 - weight) + c2.b * weight
		};
	}

	var currentFrosted = (typeof urlParams !== 'undefined' && urlParams.marknoteproFrosted === '1');
	var latestGraph = null;

	function toRgbaColor(rgb, alpha) {
		if (alpha >= 0.999) return toHexColor(rgb);
		return 'rgba(' + clampChannel(rgb.r) + ',' + clampChannel(rgb.g) + ',' + clampChannel(rgb.b) + ',' + alpha + ')';
	}

	function applyMarkNoteProTheme(graph) {
		if (graph != null) latestGraph = graph;
		var colors = getMarkNoteProThemeColors();
		if (colors == null) return;

		var isDark = (typeof urlParams !== 'undefined' && urlParams.dark === '1') ||
			(typeof Editor !== 'undefined' && typeof Editor.isDarkMode === 'function' && Editor.isDarkMode());

		var panel = getMarkNoteProThemeColor(colors, 'sideBarBgColor', '#f1f3f4');
		var toolbar = getMarkNoteProThemeColor(colors, 'itemBgColor', panel);
		var workspace = getMarkNoteProThemeColor(colors, 'editorBgColor', '#ffffff');
		var dialog = getMarkNoteProThemeColor(colors, 'floatBgColor', toolbar);
		var field = getMarkNoteProThemeColor(colors, 'inputBgColor', dialog);
		var text = getMarkNoteProThemeColor(colors, 'editorColor', '#3f3f3f');
		var border = getMarkNoteProThemeColor(colors, 'tableBorderColor', '#dadada');
		var hover = getMarkNoteProThemeColor(colors, 'floatHoverColor', '#e2e2e2');
		var selected = getMarkNoteProThemeColor(colors, 'themeColor20', hover);
		var selectedHover = getMarkNoteProThemeColor(colors, 'themeColor30', selected);
		var accent = getMarkNoteProThemeColor(colors, 'themeColor', '#0071e3');

		var workspaceRgb = parseRgbColor(workspace, isDark ? { r: 30, g: 30, b: 34 } : { r: 255, g: 255, b: 255 });
		var panelRgb = parseRgbColor(panel, isDark ? { r: 24, g: 24, b: 28 } : { r: 241, g: 243, b: 244 });
		var toolbarRgb = parseRgbColor(toolbar, panelRgb);
		var dialogRgb = parseRgbColor(dialog, panelRgb);
		var textRgb = parseRgbColor(text, isDark ? { r: 220, g: 223, b: 230 } : { r: 63, g: 63, b: 63 });
		var borderRgb = parseRgbColor(border, mixRgbColor(workspaceRgb, textRgb, isDark ? 0.22 : 0.16));

		var pageBgHex = toHexColor(workspaceRgb);
		var surroundBgHex = toHexColor(panelRgb);
		var pageBgCss = currentFrosted ? toRgbaColor(workspaceRgb, 0.78) : pageBgHex;
		var pageLayerCss = currentFrosted ? toRgbaColor(workspaceRgb, 0.22) : pageBgHex;
		var surroundBgCss = currentFrosted ? toRgbaColor(panelRgb, 0.74) : surroundBgHex;
		var panelCss = currentFrosted ? toRgbaColor(panelRgb, 0.76) : panel;
		var toolbarCss = currentFrosted ? toRgbaColor(toolbarRgb, 0.72) : toolbar;
		var dialogFrostedCss = currentFrosted ? toRgbaColor(dialogRgb, 0.80) : dialog;
		var backdropPopupCss = currentFrosted ? 'backdrop-filter:blur(22px) saturate(1.5) !important;-webkit-backdrop-filter:blur(22px) saturate(1.5) !important;' : 'backdrop-filter:none !important;-webkit-backdrop-filter:none !important;';
		var backdropTooltipCss = currentFrosted ? 'backdrop-filter:blur(18px) saturate(1.4) !important;-webkit-backdrop-filter:blur(18px) saturate(1.4) !important;' : 'backdrop-filter:none !important;-webkit-backdrop-filter:none !important;';
		var backdropDialogCss = currentFrosted ? 'backdrop-filter:blur(24px) saturate(1.5) !important;-webkit-backdrop-filter:blur(24px) saturate(1.5) !important;' : 'backdrop-filter:none !important;-webkit-backdrop-filter:none !important;';
		var pageBorderHex = toHexColor(borderRgb);
		var gridHex = toHexColor(
			mixRgbColor(
				workspaceRgb,
				isDark ? { r: 255, g: 255, b: 255 } : { r: 0, g: 0, b: 0 },
				isDark ? 0.16 : 0.10
			)
		);

		var style = document.getElementById('marknotepro-theme-variables');

		if (style == null) {
			style = document.createElement('style');
			style.id = 'marknotepro-theme-variables';
			document.head.appendChild(style);
		}

		// Draw.io resolves its UI through light-dark() pairs. Both values receive
		// the MarkNotePro palette; the regular dark-mode flag still controls its
		// dark-specific icons, grid behaviour and dialog variants.
		var rootBgCss = currentFrosted ? 'transparent' : pageBgHex;
		var diagramGpuCss = currentFrosted
			? '.geDiagramContainer svg{transform:translateZ(0);-webkit-transform:translateZ(0);backface-visibility:hidden;-webkit-backface-visibility:hidden;will-change:transform;}'
			: '';
		style.textContent =
			'html,body,body.geEditor{background:' + rootBgCss + ' !important;}' +
			diagramGpuCss +
			':root{' +
			'--ge-panel-color:' + panelCss + ';--ge-dark-panel-color:' + panelCss + ';' +
			'--toolbar-color:' + toolbarCss + ';--dark-toolbar-color:' + toolbarCss + ';' +
			'--workspace-color:' + surroundBgCss + ';--dark-workspace-color:' + surroundBgCss + ';' +
			'--dark-color:' + pageBgCss + ';--ge-dark-color:' + pageBgCss + ';' +
			'--dialog-color:' + dialogFrostedCss + ';--dark-dialog-color:' + dialogFrostedCss + ';' +
			'--field-color:' + field + ';--dark-field-color:' + field + ';' +
			'--card-color:' + toolbar + ';--dark-card-color:' + toolbar + ';' +
			'--soft-color:' + hover + ';--dark-soft-color:' + hover + ';' +
			'--soft-hover-color:' + hover + ';--dark-soft-hover-color:' + hover + ';' +
			'--text-color:' + text + ';--dark-text-color:' + text + ';' +
			'--strong-text-color:' + text + ';--dark-strong-text-color:' + text + ';' +
			'--secondary-text-color:' + text + ';--dark-secondary-text-color:' + text + ';' +
			'--border-color:' + border + ';--dark-border-color:' + border + ';' +
			'--field-border-color:' + border + ';--dark-field-border-color:' + border + ';' +
			'--strong-border-color:' + border + ';--dark-strong-border-color:' + border + ';' +
			'--highlight-color:' + hover + ';--dark-highlight-color:' + hover + ';' +
			'--scrollbar-color:' + hover + ';--dark-scrollbar-color:' + hover + ';' +
			'--primary-color:' + selected + ';--primary-hover-color:' + selectedHover + ';' +
			'--accent-color:' + selected + ';--dark-accent-color:' + selected + ';' +
			'--accent-hover-color:' + selectedHover + ';--dark-active-accent-color:' + selectedHover + ';' +
			'--accent-text-color:' + accent + ';--dark-accent-text-color:' + accent + ';' +
			'--focus-color:' + accent + ';--dark-focus-color:' + accent + ';' +
		'}' +
		'.geDiagramContainer{background-color:' + surroundBgCss + ' !important;}' +
		'.geBackgroundPage{border-color:' + pageBorderHex + ' !important;background-color:' + pageLayerCss + ' !important;box-shadow:0 2px 10px rgba(0,0,0,0.18) !important;}' +
		'.geRuler{background:' + panelCss + ' !important;}' +
		'.geToolbarContainer,.geSidebarContainer,.geFormatContainer,.geTabContainer{background-color:' + panelCss + ' !important;}' +
		'html body div.mxPopupMenu,div.mxPopupMenu,.geToolbarMenu,.geMenubarMenu,div.geColorPicker{background:' + dialogFrostedCss + ' !important;' + backdropPopupCss + 'border:1px solid ' + border + ' !important;border-radius:10px !important;padding:5px !important;box-shadow:0 12px 32px rgba(0,0,0,0.24) !important;}' +
		'html body div.mxTooltip,.geEditor div.mxTooltip,.geEditor .geHint{background:' + dialogFrostedCss + ' !important;' + backdropTooltipCss + 'border:1px solid ' + border + ' !important;border-radius:8px !important;color:' + text + ' !important;box-shadow:0 8px 24px rgba(0,0,0,0.2) !important;}' +
		'table.mxPopupMenu tr.mxPopupMenuItem td,.geMenubarMenu a,.geToolbarMenu a{border-radius:6px !important;}' +
		'table.mxPopupMenu tr.mxPopupMenuItemHover,.geMenubarMenu a:hover,.geToolbarMenu a:hover{background-color:' + hover + ' !important;border-radius:6px !important;}' +
		'.geSidebarContainer .geSidebar .geTitle,.geSidebarContainer .geItem{border-radius:6px !important;}' +
		'div.geDialog,div.mxWindow{background:' + dialogFrostedCss + ' !important;' + backdropDialogCss + 'border:1px solid ' + border + ' !important;border-radius:12px !important;box-shadow:0 18px 48px rgba(0,0,0,0.28) !important;color:' + text + ' !important;}' +
		'div.mxWindowTitle{background:transparent !important;border-bottom:1px solid ' + border + ' !important;color:' + text + ' !important;}' +
		'.geBtn,.geColorBtn,.geDialog button,.mxWindow button,.geSidebarContainer button,.geFormatContainer button,.geFormatContainer select{border-radius:8px !important;}' +
		'.geDialog input,.geDialog select,.geDialog textarea,.mxWindow input,.mxWindow select,.mxWindow textarea,.geSidebarContainer input,.geFormatContainer input{border-radius:8px !important;}';

		var lightPageHex = '#ffffff';
		var lightBorderHex = '#dadada';
		var lightGridHex = '#e6e6e6';
		var lightDarkPageBg = isDark
			? 'light-dark(' + lightPageHex + ', ' + pageBgHex + ')'
			: 'light-dark(' + pageBgHex + ', #1e1e1e)';
		var lightDarkPageBorder = isDark
			? 'light-dark(' + lightBorderHex + ', ' + pageBorderHex + ')'
			: 'light-dark(' + pageBorderHex + ', #3a3a3a)';
		var lightDarkGrid = isDark
			? 'light-dark(' + lightGridHex + ', ' + gridHex + ')'
			: 'light-dark(' + gridHex + ', #2c2c2c)';

		if (typeof Editor !== 'undefined') {
			Editor.pageBackgroundColor = isDark ? lightPageHex : pageBgHex;
			Editor.darkColor = isDark ? pageBgHex : '#1e1e1e';
			Editor.darkPageBackgroundColor = isDark ? pageBgHex : '#1e1e1e';
		}

		if (typeof Graph !== 'undefined' && Graph.prototype != null) {
			Graph.prototype.defaultPageBackgroundColor =
				(typeof urlParams !== 'undefined' && urlParams.embedInline === '1')
					? 'transparent'
					: lightDarkPageBg;
			Graph.prototype.defaultPageBorderColor = lightDarkPageBorder;
			Graph.prototype.shapeBackgroundColor = lightDarkPageBg;
			Graph.prototype.diagramBackgroundColor = surroundBgHex;
		}

		if (typeof mxGraphView !== 'undefined' && mxGraphView.prototype != null) {
			mxGraphView.prototype.defaultGridColor = gridHex;
			mxGraphView.prototype.defaultDarkGridColor = gridHex;
			mxGraphView.prototype.gridColor = lightDarkGrid;
		}

		if (typeof mxSettings !== 'undefined' && mxSettings.settings != null) {
			mxSettings.settings.gridColor = gridHex;
			mxSettings.settings.darkGridColor = gridHex;
		}

		if (graph != null) {
			graph.defaultPageBackgroundColor =
				(typeof urlParams !== 'undefined' && urlParams.embedInline === '1')
					? 'transparent'
					: lightDarkPageBg;
			graph.defaultPageBorderColor = lightDarkPageBorder;
			graph.shapeBackgroundColor = lightDarkPageBg;
			graph.diagramBackgroundColor = surroundBgHex;
			if (graph.view != null) {
				graph.view.defaultGridColor = gridHex;
				graph.view.defaultDarkGridColor = gridHex;
				graph.view.gridColor = lightDarkGrid;
				if (typeof graph.view.validateBackground === 'function') {
					graph.view.validateBackground();
				}
			}
		}
	}

	function applyPatches() {
		if (typeof EditorUi === 'undefined' || EditorUi.prototype == null) {
			window.setTimeout(applyPatches, 0);
			return;
		}

		if (EditorUi.prototype.getSelectedLayoutContainer == null &&
			typeof EditorUi.prototype.getSelectedLayoutContainers === 'function') {
			EditorUi.prototype.getSelectedLayoutContainer = function () {
				var containers = this.getSelectedLayoutContainers();
				return containers.length > 0 ? containers[0] : null;
			};
		}

		var createToolbar = EditorUi.prototype.createToolbar;
		if (createToolbar == null || createToolbar.marknoteproPatched) return;
		var createUi = EditorUi.prototype.createUi;
		var installSettings = EditorUi.prototype.installSettings;
		applyMarkNoteProTheme();

		if (installSettings != null && !installSettings.marknoteproThemePatched) {
			function installSettingsWithMarkNoteProTheme() {
				var result = installSettings.apply(this, arguments);
				applyMarkNoteProTheme(this.editor != null ? this.editor.graph : null);
				return result;
			}

			installSettingsWithMarkNoteProTheme.marknoteproThemePatched = true;
			EditorUi.prototype.installSettings = installSettingsWithMarkNoteProTheme;
		}

		if (createUi != null && !createUi.marknoteproMenubarPatched) {
			function createUiWithoutMenubar() {
				var result = createUi.apply(this, arguments);

				// The menu instances stay alive for toolbar shortcuts, but the complete
				// native menu bar (including its filename area) is not rendered.
				if (this.menubarContainer != null) {
					this.menubarContainer.style.display = 'none';
				}

				patchEditorUiSave(this);

				return result;
			}

			createUiWithoutMenubar.marknoteproMenubarPatched = true;
			EditorUi.prototype.createUi = createUiWithoutMenubar;
		}

		function patchEditorUiSave(ui) {
			if (ui == null || ui.actions == null) return;
			var graph = ui.editor != null ? ui.editor.graph : null;
			if (graph != null) {
				graph.editorUi = ui;
			}
			if (typeof window !== 'undefined') {
				window.editorUi = ui;
			}

			var saveAction = ui.actions.get('save');
			if (saveAction != null && !saveAction.marknoteproSeamlessPatched) {
				saveAction.funct = function (exit) {
					var graph = ui.editor != null ? ui.editor.graph : null;

					if (exit === true) {
						// User requested tab close / exit: stop editing to finalize cell value
						if (graph != null && graph.isEditing()) {
							graph.stopEditing();
						}
					} else if (graph != null) {
						// Auto-save or non-exit save (Cmd+S / Ctrl+S):
						// Seamless operation - DO NOT stop editing or disrupt text selection / cursor!
						var cellEditor = graph.cellEditor;
						if (graph.isEditing() && cellEditor != null && cellEditor.editingCell != null) {
							var state = graph.view.getState(cellEditor.editingCell);
							if (state != null && typeof cellEditor.getCurrentValue === 'function') {
								var currentVal = cellEditor.getCurrentValue(state);
								if (currentVal != null) {
									var cell = cellEditor.editingCell;
									if (cell.value != null && typeof cell.value === 'object') {
										var labelAttr = (typeof Graph !== 'undefined' && Graph.translateDiagram &&
											Graph.diagramLanguage != null && cell.value.hasAttribute('label_' + Graph.diagramLanguage))
											? ('label_' + Graph.diagramLanguage) : 'label';
										cell.value.setAttribute(labelAttr, currentVal);
									} else {
										cell.value = currentVal;
									}
								}
							}
						}
					}

					// Snapshot selection & active element before serializing XML
					var savedRanges = null;
					var cellEditor = graph != null ? graph.cellEditor : null;
					if (exit !== true && graph != null && graph.isEditing() && cellEditor != null && typeof cellEditor.saveSelection === 'function') {
						try {
							savedRanges = cellEditor.saveSelection();
						} catch (e) {}
					}
					var selectedCells = null;
					if (exit !== true && graph != null && !graph.isEditing() && typeof graph.getSelectionCells === 'function') {
						try {
							selectedCells = graph.getSelectionCells();
						} catch (e) {}
					}
					var activeEl = document.activeElement;

					// Generate XML data
					var data = (typeof urlParams !== 'undefined' && urlParams['pages'] != '0' ||
						(ui.pages != null && ui.pages.length > 1))
						? ui.getFileData(true)
						: mxUtils.getXml(ui.editor.getGraphXml());

					if (typeof urlParams !== 'undefined' && urlParams['proto'] == 'json') {
						var msg = ui.createLoadMessage('save');
						msg.xml = data;

					if (exit === true && (urlParams['saveAndExit'] == '1' || urlParams['publishClose'] == '1')) {
							msg.exit = true;
						}

						data = JSON.stringify(msg);
					}

					var parent = ui.embedMessageSource || window.opener || window.parent;
					if (parent != null) {
						parent.postMessage(data, '*');
					}

					if (typeof urlParams !== 'undefined' && urlParams['modified'] != '0' && urlParams['keepmodified'] != '1') {
						ui.editor.modified = false;
						ui.clearStatus();
					}

					// Restore cursor, text selection, or workspace selection
					if (exit !== true && graph != null && graph.isEditing() && cellEditor != null) {
						if (savedRanges != null && typeof cellEditor.restoreSelection === 'function') {
							try {
								cellEditor.restoreSelection(savedRanges);
							} catch (e) {}
						}
						if (cellEditor.textarea != null && document.activeElement !== cellEditor.textarea) {
							try {
								cellEditor.textarea.focus();
							} catch (e) {}
						}
					} else if (exit !== true && graph != null && !graph.isEditing() && selectedCells != null && selectedCells.length > 0) {
						try {
							var currentSel = graph.getSelectionCells();
							if (!currentSel || currentSel.length !== selectedCells.length) {
								graph.setSelectionCells(selectedCells);
							}
						} catch (e) {}
						if (activeEl != null && document.activeElement !== activeEl && typeof activeEl.focus === 'function') {
							try {
								activeEl.focus();
							} catch (e) {}
						}
					}
				};
				saveAction.marknoteproSeamlessPatched = true;
			}
		}

		function createToolbarWithDefaultEdgeIcons(container) {
			var toolbar = createToolbar.call(this, container);
			var graph = this.editor != null ? this.editor.graph : null;

			if (graph == null) return toolbar;
			applyMarkNoteProTheme(graph);
			patchEditorUiSave(this);

			if (this.actions != null && this.actions.get('marknoteproExportPng') == null) {
				var ui = this;
				var emitExport = function(format, filename, data, mime) {
					var parent = ui.embedMessageSource || window.opener || window.parent;
					var message = ui.createLoadMessage('export');
					message.format = format;
					message.filename = filename;
					message.data = data;
					message.mime = mime;
					message.xml = ui.getFileData(true);
					parent.postMessage(JSON.stringify(message), '*');
				};
				var exportImage = function(format, transparent) {
					ui.exportImage(1, transparent, true, false, false, 0, true, false, format);
				};
				var baseName = function() { return ui.getBaseFilename(true); };

				var getPreviewSvgXml = function() {
					var dark = (typeof urlParams !== 'undefined' && urlParams.dark === '1') ||
						(typeof Editor !== 'undefined' && typeof Editor.isDarkMode === 'function' && Editor.isDarkMode());
					var bg = (graph.background != null && graph.background !== mxConstants.NONE)
						? graph.background
						: (typeof Editor !== 'undefined' && typeof Editor.getDefaultPageBackgroundColor === 'function'
							? Editor.getDefaultPageBackgroundColor()
							: (dark ? '#1e1e1e' : '#ffffff'));
					var svgTheme = dark ? 'dark' : 'light';
					return mxUtils.getXml(
						graph.getSvg(bg, 1, 16, null, null, null, null, null, null, graph.shadowVisible, null, svgTheme)
					);
				};

				this.actions.addAction('marknoteproExportPng', function() { exportImage('png', true); });
				this.actions.addAction('marknoteproExportJpeg', function() { exportImage('jpeg', false); });
				this.actions.addAction('marknoteproExportWebp', function() { exportImage('webp', false); });
				this.actions.addAction('marknoteproExportGif', function() { ui.showAnimatedGifExportDialog(); });
				this.actions.addAction('marknoteproExportSvg', function() {
					var dark = (typeof urlParams !== 'undefined' && urlParams.dark === '1') ||
						(typeof Editor !== 'undefined' && typeof Editor.isDarkMode === 'function' && Editor.isDarkMode());
					emitExport('svg', baseName() + '.svg', Graph.xmlDeclaration + '\n' + Graph.svgDoctype + '\n' +
						mxUtils.getXml(graph.getSvg(null, 1, 0, null, null, null, null, null, null, graph.shadowVisible, null, dark ? 'dark' : 'light')), 'image/svg+xml');
				});
				this.actions.addAction('marknoteproExportPdf', function() {
					emitExport('pdf', baseName() + '.pdf', mxUtils.getXml(graph.getSvg('#ffffff', 1, 0, null, null, null, null, null, null, false, null, 'light')), 'image/svg+xml');
				});
				this.actions.addAction('marknoteproExportHtml', function() {
					emitExport('html', baseName() + '.html', ui.getHtml2(ui.getFileData(true), graph, baseName()), 'text/html');
				});
				this.actions.addAction('marknoteproExportXml', function() {
					emitExport('xml', baseName() + '.xml', Graph.xmlDeclaration + '\n' + ui.getFileData(true), 'text/xml');
				});
				this.actions.addAction('marknoteproExportDrawio', function() {
					emitExport('drawio', baseName() + '.drawio', ui.getFileData(true), 'application/vnd.jgraph.mxfile');
				});
				this.actions.addAction('marknoteproPrint', function() {
					var parent = ui.embedMessageSource || window.opener || window.parent;
					parent.postMessage(JSON.stringify({event: 'print', data: mxUtils.getXml(graph.getSvg('#ffffff', 1, 0, null, null, null, null, null, null, false, null, 'light'))}), '*');
				});
				this.actions.addAction('marknoteproPreview', function() {
					var parent = ui.embedMessageSource || window.opener || window.parent;
					parent.postMessage(JSON.stringify({event: 'preview', data: getPreviewSvgXml()}), '*');
				});
				this.actions.addAction('marknoteproPresentation', function() {
					// The stock presentation action opens a separate Draw.io page and
					// expects its opener to expose an EditorUi instance. That contract
					// does not exist inside MarkNotePro's BrowserView host.
					var parent = ui.embedMessageSource || window.opener || window.parent;
					parent.postMessage(JSON.stringify({event: 'presentation', data: getPreviewSvgXml()}), '*');
				});
			}

			// Keep the stock side-panel button and add a separate entry for Draw.io's
			// complete View menu. Draw.io remains responsible for enabled states and
			// localization inside that menu.
			if (toolbar.container != null && toolbar.marknoteproViewMenu == null &&
				this.menus != null && this.menus.get('view') != null) {
				var oldViewMenu = toolbar.container.firstElementChild;
				var oldViewSeparator = oldViewMenu != null ? oldViewMenu.nextElementSibling : null;
				var viewIcon = 'data:image/svg+xml;base64,' +
					'PHN2ZyB4bWxucz0iaHR0cDovL3d3dy53My5vcmcvMjAwMC9zdmciIHZpZXdCb3g9IjAgMCAyNCAyNCIgZmlsbD0ibm9uZSIgc3Ryb2tlPSIjMDAwMDAwIiBzdHJva2Utd2lkdGg9IjIiIHN0cm9rZS1saW5lY2FwPSJyb3VuZCIgc3Ryb2tlLWxpbmVqb2luPSJyb3VuZCI+PHBhdGggZD0iTTIgMTJzMy41LTcgMTAtNyAxMCA3IDEwIDctMy41IDctMTAgNy0xMC03LTEwLTdaIi8+PGNpcmNsZSBjeD0iMTIiIGN5PSIxMiIgcj0iMyIvPjwvc3ZnPg==';
				var viewMenu = toolbar.addMenu(this.menus.get('view'), null, viewIcon);

				viewMenu.className += ' marknotepro-view-menu';
				viewMenu.setAttribute('data-marknotepro-menu', 'view');
				viewMenu.setAttribute('title', mxResources.get('view'));
				toolbar.container.insertBefore(viewMenu, oldViewSeparator);
				toolbar.marknoteproViewMenu = viewMenu;

				this.dependsOnLanguage(mxUtils.bind(this, function () {
					viewMenu.setAttribute('title', mxResources.get('view'));
				}));
			}

			if (toolbar.container != null && toolbar.marknoteproEditMenu == null &&
				toolbar.marknoteproViewMenu != null && this.menus != null &&
				this.menus.get('edit') != null) {
				var editIcon = 'data:image/svg+xml;base64,' +
					'PHN2ZyB4bWxucz0iaHR0cDovL3d3dy53My5vcmcvMjAwMC9zdmciIHZpZXdCb3g9IjAgMCAyNCAyNCIgZmlsbD0ibm9uZSIgc3Ryb2tlPSIjMDAwMDAwIiBzdHJva2Utd2lkdGg9IjIiIHN0cm9rZS1saW5lY2FwPSJyb3VuZCIgc3Ryb2tlLWxpbmVqb2luPSJyb3VuZCI+PHBhdGggZD0iTTEyIDIwaDkiLz48cGF0aCBkPSJNMTYuNSAzLjVhMi4xMjEgMi4xMjEgMCAwIDEgMyAzTDcgMTlsLTQgMSAxLTRaIi8+PC9zdmc+';
				var editMenu = toolbar.addMenu(this.menus.get('edit'), null, editIcon);

				editMenu.className += ' marknotepro-edit-menu';
				editMenu.setAttribute('data-marknotepro-menu', 'edit');
				editMenu.setAttribute('title', mxResources.get('edit'));
				toolbar.container.insertBefore(editMenu, toolbar.marknoteproViewMenu);
				toolbar.marknoteproEditMenu = editMenu;

				this.dependsOnLanguage(mxUtils.bind(this, function () {
					editMenu.setAttribute('title', mxResources.get('edit'));
				}));
			}

			if (toolbar.container != null && toolbar.marknoteproArrangeMenu == null &&
				toolbar.marknoteproViewMenu != null && this.menus != null &&
				this.menus.get('arrange') != null) {
				var arrangeIcon = 'data:image/svg+xml;base64,' +
					'PHN2ZyB4bWxucz0iaHR0cDovL3d3dy53My5vcmcvMjAwMC9zdmciIHZpZXdCb3g9IjAgMCAyNCAyNCIgZmlsbD0ibm9uZSIgc3Ryb2tlPSIjMDAwMDAwIiBzdHJva2Utd2lkdGg9IjIiIHN0cm9rZS1saW5lY2FwPSJyb3VuZCIgc3Ryb2tlLWxpbmVqb2luPSJyb3VuZCI+PHJlY3QgeD0iMyIgeT0iMyIgd2lkdGg9IjYiIGhlaWdodD0iNiIvPjxyZWN0IHg9IjE1IiB5PSIzIiB3aWR0aD0iNiIgaGVpZ2h0PSI2Ii8+PHJlY3QgeD0iMyIgeT0iMTUiIHdpZHRoPSI2IiBoZWlnaHQ9IjYiLz48cmVjdCB4PSIxNSIgeT0iMTUiIHdpZHRoPSI2IiBoZWlnaHQ9IjYiLz48L3N2Zz4=';
				var arrangeMenu = toolbar.addMenu(this.menus.get('arrange'), null, arrangeIcon);
				var followingElement = toolbar.marknoteproViewMenu.nextElementSibling;

				arrangeMenu.className += ' marknotepro-arrange-menu';
				arrangeMenu.setAttribute('data-marknotepro-menu', 'arrange');
				arrangeMenu.setAttribute('title', mxResources.get('arrange'));
				toolbar.container.insertBefore(arrangeMenu, followingElement);
				toolbar.marknoteproArrangeMenu = arrangeMenu;

				this.dependsOnLanguage(mxUtils.bind(this, function () {
					arrangeMenu.setAttribute('title', mxResources.get('arrange'));
				}));
			}

			if (toolbar.container != null && toolbar.marknoteproPageSetup == null &&
				toolbar.marknoteproArrangeMenu != null && this.actions != null &&
				this.actions.get('pageSetup') != null) {
				var pageSetupIcon = 'data:image/svg+xml;base64,' +
					'PHN2ZyB4bWxucz0iaHR0cDovL3d3dy53My5vcmcvMjAwMC9zdmciIHZpZXdCb3g9IjAgMCAyNCAyNCIgZmlsbD0ibm9uZSIgc3Ryb2tlPSIjMDAwMDAwIiBzdHJva2Utd2lkdGg9IjIiIHN0cm9rZS1saW5lY2FwPSJyb3VuZCIgc3Ryb2tlLWxpbmVqb2luPSJyb3VuZCI+PHJlY3QgeD0iNCIgeT0iMyIgd2lkdGg9IjE2IiBoZWlnaHQ9IjE4IiByeD0iMiIvPjxwYXRoIGQ9Ik04IDNoMXYySDh6Ii8+PHBhdGggZD0iTTggOGg4TTggMTJoOE04IDE2aDgiLz48L3N2Zz4=';
				var pageSetup = toolbar.addItem(pageSetupIcon, 'pageSetup');
				var followingElement = toolbar.marknoteproArrangeMenu.nextElementSibling;

				pageSetup.className += ' marknotepro-page-setup';
				pageSetup.setAttribute('data-marknotepro-menu', 'pageSetup');
				toolbar.container.insertBefore(pageSetup, followingElement);
				toolbar.marknoteproPageSetup = pageSetup;
			}

			if (toolbar.container != null && toolbar.marknoteproPresentation == null &&
				this.actions != null && this.actions.get('marknoteproPresentation') != null) {
				var presentationIcon = 'data:image/svg+xml;base64,' +
					'PHN2ZyB4bWxucz0iaHR0cDovL3d3dy53My5vcmcvMjAwMC9zdmciIHZpZXdCb3g9IjAgMCAyNCAyNCIgZmlsbD0ibm9uZSIgc3Ryb2tlPSIjMDAwMDAwIiBzdHJva2Utd2lkdGg9IjIiIHN0cm9rZS1saW5lY2FwPSJyb3VuZCIgc3Ryb2tlLWxpbmVqb2luPSJyb3VuZCI+PHJlY3QgeD0iMyIgeT0iNCIgd2lkdGg9IjE4IiBoZWlnaHQ9IjEyIiByeD0iMiIvPjxwYXRoIGQ9Ik04IDIwaDgiLz48cGF0aCBkPSJNMTIgMTZ2NCIvPjxwYXRoIGQ9Im0xMCA3LTQgMy00LTN6Ii8+PC9zdmc+';
				var presentation = toolbar.addItem(presentationIcon, 'marknoteproPresentation');
				presentation.className += ' marknotepro-presentation';
				presentation.setAttribute('title', mxResources.get('presentationMode'));
				var presentationBefore = toolbar.marknoteproPageSetup.nextElementSibling;
				toolbar.container.insertBefore(presentation, presentationBefore);
				toolbar.marknoteproPresentation = presentation;
			}

			if (toolbar.edgeStyleMenu != null) {
				toolbar.edgeStyleMenu.style.backgroundImage = 'url(' +
					this.getImageForEdgeStyle(graph.currentEdgeStyle) + ')';
			}

			if (toolbar.edgeShapeMenu != null) {
				toolbar.edgeShapeMenu.style.backgroundImage = 'url(' +
					this.getImageForEdgeShape(graph.currentEdgeStyle) + ')';
			}

			return toolbar;
		}

		createToolbarWithDefaultEdgeIcons.marknoteproPatched = true;
		EditorUi.prototype.createToolbar = createToolbarWithDefaultEdgeIcons;

		if (typeof EditorUi !== 'undefined' && EditorUi.prototype != null &&
			EditorUi.prototype.save != null && !EditorUi.prototype.save.marknoteproSeamlessPatched) {
			var origEditorUiSave = EditorUi.prototype.save;
			EditorUi.prototype.save = function (name) {
				if (typeof urlParams !== 'undefined' && urlParams['embed'] == '1') {
					if (this.actions != null && this.actions.get('save') != null) {
						this.actions.get('save').funct(false);
						return;
					}
				}
				return origEditorUiSave.apply(this, arguments);
			};
			EditorUi.prototype.save.marknoteproSeamlessPatched = true;
		}

		if (typeof App !== 'undefined' && App.prototype != null &&
			App.prototype.save != null && !App.prototype.save.marknoteproSeamlessPatched) {
			var origAppSave = App.prototype.save;
			App.prototype.save = function (name, done) {
				if (typeof urlParams !== 'undefined' && urlParams['embed'] == '1') {
					if (this.actions != null && this.actions.get('save') != null) {
						this.actions.get('save').funct(false);
						if (typeof done === 'function') done();
						return;
					}
				}
				return origAppSave.apply(this, arguments);
			};
			App.prototype.save.marknoteproSeamlessPatched = true;
		}

		if (typeof App !== 'undefined' && App.prototype != null &&
			App.prototype.saveFile != null && !App.prototype.saveFile.marknoteproSeamlessPatched) {
			var origAppSaveFile = App.prototype.saveFile;
			App.prototype.saveFile = function (forceDialog, success) {
				if (typeof urlParams !== 'undefined' && urlParams['embed'] == '1') {
					if (this.actions != null && this.actions.get('save') != null) {
						this.actions.get('save').funct(false);
						if (typeof success === 'function') success();
						return;
					}
				}
				return origAppSaveFile.apply(this, arguments);
			};
			App.prototype.saveFile.marknoteproSeamlessPatched = true;
		}

		if (typeof mxCellEditor !== 'undefined' && mxCellEditor.prototype != null) {
			var origStartEditing = mxCellEditor.prototype.startEditing;
			if (origStartEditing != null && !origStartEditing.marknoteproSeamlessPatched) {
				mxCellEditor.prototype.startEditing = function (cell, trigger) {
					origStartEditing.apply(this, arguments);

					if (this.textarea != null && !this.textarea.marknoteproInputBound) {
						var self = this;
						var inputTimer = null;

						var notifyInputAutosave = function () {
							if (inputTimer != null) {
								clearTimeout(inputTimer);
							}
							inputTimer = setTimeout(function () {
								inputTimer = null;
								if (self.editingCell == null || self.graph == null || self.graph.view == null) return;
								var state = self.graph.view.getState(self.editingCell);
								if (state == null || typeof self.getCurrentValue !== 'function') return;

								var currentVal = self.getCurrentValue(state);
								if (currentVal == null) return;

								var c = self.editingCell;
								if (c.value != null && typeof c.value === 'object') {
									var labelAttr = (typeof Graph !== 'undefined' && Graph.translateDiagram &&
										Graph.diagramLanguage != null && c.value.hasAttribute('label_' + Graph.diagramLanguage))
										? ('label_' + Graph.diagramLanguage) : 'label';
									c.value.setAttribute(labelAttr, currentVal);
								} else {
									c.value = currentVal;
								}

								var ui = self.graph.editorUi || (typeof window !== 'undefined' ? window.editorUi : null);
								if (ui != null && typeof ui.getFileData === 'function') {
									var data = ui.getFileData(true);
									var msg = ui.createLoadMessage('autosave');
									msg.xml = data;
									var parent = ui.embedMessageSource || window.opener || window.parent;
									if (parent != null) {
										parent.postMessage(JSON.stringify(msg), '*');
									}
								}
							}, 600);
						};

						this.textarea.addEventListener('input', notifyInputAutosave);
						this.textarea.marknoteproInputBound = true;
					}
				};
				mxCellEditor.prototype.startEditing.marknoteproSeamlessPatched = true;
			}
		}
	}

	applyPatches();
	window.addEventListener('message', function (event) {
		var message = event && event.data;
		if (typeof message === 'string') {
			try { message = JSON.parse(message); } catch (e) { return; }
		}
		if (message && message.action === 'marknotepro-frosted') {
			currentFrosted = message.frosted === true;
			applyMarkNoteProTheme(latestGraph);
		}
	});
})();
