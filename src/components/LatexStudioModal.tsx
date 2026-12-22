import React, { useCallback, useEffect, useMemo, useState } from "react";
import { invoke } from "@tauri-apps/api/core";
import katex from "katex";
import "katex/dist/katex.min.css";
import {
  X,
  Plus,
  Minus,
  Check,
  Code2,
  FileText,
  Sparkles,
  Loader2,
  AlertCircle,
  Braces,
  Sigma,
  Palette,
  Frame,
  Eye,
  EyeOff,
  RotateCcw,
} from "lucide-react";

import { useLuminarStore } from "../state/store";
import type {
  CommandPatch,
  LatexPayload,
  SceneObject,
  UUID,
} from "../state/store";

import presets from "../assets/presets/default_presets.json";

type LatexMode = "inline" | "document";

interface LatexPreset {
  id?: string;
  name?: string;
  label?: string;
  description?: string;
  mode?: LatexMode;
  foregroundColor?: string;
  backgroundColor?: string;
  paddingPt?: number;
  frameEnabled?: boolean;
  frameColor?: string;
  frameThicknessPt?: number;
  frameCornerRadiusPt?: number;
}

interface LatexStudioPresetCollection {
  latex?: LatexPreset[];
  latexPresets?: LatexPreset[];
  [key: string]: unknown;
}

interface CompileOptions {
  foregroundColor: string;
  backgroundColor: string;
  paddingPt: number;
  frameEnabled: boolean;
  frameColor: string;
  frameThicknessPt: number;
  frameCornerRadiusPt: number;
}

const presetCollection = presets as LatexStudioPresetCollection;

const latexPresets: LatexPreset[] =
  presetCollection.latex ??
  presetCollection.latexPresets ??
  [];

const SYMBOL_GROUPS = [
  {
    label: "Structures",
    items: [
      { label: "Fraction", value: "\\frac{}{}" },
      { label: "Integral", value: "\\int_{}^{}" },
      { label: "Summation", value: "\\sum_{}^{}" },
      { label: "Matrix", value: "\\begin{pmatrix}\n  & \\\\\n  &\n\\end{pmatrix}" },
    ],
  },
  {
    label: "Operators",
    items: [
      { label: "ℝ", value: "\\mathbb{R}" },
      { label: "∇", value: "\\nabla" },
      { label: "∂", value: "\\partial" },
      { label: "∞", value: "\\infty" },
      { label: "√", value: "\\sqrt{}" },
      { label: "lim", value: "\\lim_{x \\to }" },
    ],
  },
  {
    label: "Greek",
    items: [
      { label: "α", value: "\\alpha" },
      { label: "β", value: "\\beta" },
      { label: "γ", value: "\\gamma" },
      { label: "δ", value: "\\delta" },
      { label: "ε", value: "\\epsilon" },
      { label: "θ", value: "\\theta" },
      { label: "λ", value: "\\lambda" },
      { label: "μ", value: "\\mu" },
      { label: "π", value: "\\pi" },
      { label: "σ", value: "\\sigma" },
      { label: "φ", value: "\\phi" },
      { label: "ω", value: "\\omega" },
    ],
  },
];

const DEFAULT_INLINE_SOURCE = String.raw`x = \frac{-b \pm \sqrt{b^2 - 4ac}}{2a}`;

const DEFAULT_DOCUMENT_SOURCE = String.raw`\begin{aligned}
\nabla \cdot \mathbf{E} &= \frac{\rho}{\varepsilon_0} \\
\nabla \cdot \mathbf{B} &= 0 \\
\nabla \times \mathbf{E} &= -\frac{\partial \mathbf{B}}{\partial t} \\
\nabla \times \mathbf{B} &= \mu_0 \mathbf{J} + \mu_0 \varepsilon_0 \frac{\partial \mathbf{E}}{\partial t}
\end{aligned}`;

const DEFAULT_OPTIONS: CompileOptions = {
  foregroundColor: "#0f172a",
  backgroundColor: "transparent",
  paddingPt: 8,
  frameEnabled: false,
  frameColor: "#64748b",
  frameThicknessPt: 1,
  frameCornerRadiusPt: 6,
};

const labelClass =
  "mb-1.5 block text-[11px] font-semibold uppercase tracking-wider text-slate-500";

function clamp(value: number, min: number, max: number): number {
  return Math.min(max, Math.max(min, Number.isFinite(value) ? value : min));
}

function getLatexPayload(object: SceneObject): LatexPayload | null {
  if (object.kind !== "latex") return null;
  return object.payload as LatexPayload;
}

/**
 * Collects active KaTeX CSS rules from document stylesheets so an SVG
 * `<foreignObject>` renders identically on an HTML5 `<canvas>` image.
 */
function collectKatexCss(): string {
  const chunks: string[] = [];
  for (const sheet of Array.from(document.styleSheets)) {
    try {
      for (const rule of Array.from(sheet.cssRules)) {
        if (rule.cssText.includes(".katex")) {
          chunks.push(rule.cssText);
        }
      }
    } catch {
      // Ignore cross-origin sheets if any
    }
  }
  return chunks.join("\n");
}

/**
 * Extracts math blocks from full `\documentclass` documents or returns the
 * raw expression for direct KaTeX rendering.
 */
function normalizeTexForKatex(raw: string, mode: LatexMode): string {
  let tex = raw.trim();
  if (tex.includes("\\begin{document}")) {
    const bodyMatch = tex.match(/\\begin\{document\}([\s\S]*?)\\end\{document\}/);
    if (bodyMatch?.[1]) {
      tex = bodyMatch[1]
        .replace(/\\(section|subsection|subsubsection)\*?\{([^}]*)\}/g, "\\textbf{$2} \\\\ ")
        .replace(/\\\[/g, "")
        .replace(/\\\]/g, "\\\\ ")
        .replace(/\\\(/g, "")
        .replace(/\\\)/g, "")
        .trim();
    }
  }
  if (mode === "document" && !tex.startsWith("\\begin{")) {
    return tex;
  }
  return tex;
}

/**
 * Renders LaTeX via KaTeX into a self-contained SVG with measured intrinsic
 * dimensions so ViewportEngine superimposes the exact formula onto the sheet.
 */
function buildKatexSvg(
  rawSource: string,
  mode: LatexMode,
  foregroundColor: string,
): { svg: string; width: number; height: number } | null {
  const normalized = normalizeTexForKatex(rawSource, mode);
  if (!normalized) return null;

  const html = katex.renderToString(normalized, {
    displayMode: true,
    throwOnError: false,
    strict: "ignore",
    trust: false,
    output: "html",
  });

  // Measure exact rendered box offscreen
  const probe = document.createElement("div");
  Object.assign(probe.style, {
    position: "fixed",
    left: "-9999px",
    top: "-9999px",
    visibility: "hidden",
    display: "inline-block",
    fontSize: "20px",
    lineHeight: "1.35",
    color: foregroundColor,
    padding: "4px 8px",
    whiteSpace: "nowrap",
  });
  probe.innerHTML = html;
  document.body.appendChild(probe);
  const rect = probe.getBoundingClientRect();
  probe.remove();

  const w = Math.max(64, Math.ceil(rect.width) + 12);
  const h = Math.max(36, Math.ceil(rect.height) + 10);
  const katexCss = collectKatexCss();

  const svg = `<svg xmlns="http://www.w3.org/2000/svg" width="${w}" height="${h}" viewBox="0 0 ${w} ${h}">
  <foreignObject x="0" y="0" width="${w}" height="${h}">
    <div xmlns="http://www.w3.org/1999/xhtml" style="width:${w}px;height:${h}px;display:flex;align-items:center;justify-content:center;color:${foregroundColor};font-size:20px;line-height:1.35;overflow:visible;">
      <style>${katexCss}</style>
      ${html}
    </div>
  </foreignObject>
</svg>`;

  return { svg, width: w, height: h };
}

function createLatexObject(
  pageId: UUID,
  layerId: UUID,
  payload: LatexPayload,
  size: { width: number; height: number },
  existing?: SceneObject,
): SceneObject {
  if (existing) {
    return {
      ...existing,
      kind: "latex",
      transform: {
        ...existing.transform,
        width: Math.max(64, size.width + payload.paddingPt * 2),
        height: Math.max(36, size.height + payload.paddingPt * 2),
      },
      payload,
    } as SceneObject;
  }

  return {
    id: crypto.randomUUID(),
    kind: "latex",
    pageId,
    layerId,
    transform: {
      x: 110,
      y: 120,
      width: Math.max(96, size.width + payload.paddingPt * 2),
      height: Math.max(44, size.height + payload.paddingPt * 2),
      rotationDeg: 0,
      scaleX: 1,
      scaleY: 1,
      aspectLocked: false,
    },
    visible: true,
    locked: false,
    opacity: 1,
    zIndex: Date.now(),
    payload,
  } as SceneObject;
}

function getPresetName(preset: LatexPreset, index: number): string {
  return (
    preset.name ??
    preset.label ??
    preset.id ??
    `Preset ${index + 1}`
  );
}

export default function LatexStudioModal() {
  const {
    manifest,
    activePageId,
    activeLayerId,
    latexModalOpen,
    editingLatexObjectId,
    applyPatch,
    closeLatexStudio,
    notify,
  } = useLuminarStore();

  const [mode, setMode] = useState<LatexMode>("inline");
  const [source, setSource] = useState(DEFAULT_INLINE_SOURCE);

  const [options, setOptions] = useState<CompileOptions>({
    ...DEFAULT_OPTIONS,
  });

  const [selectedPresetId, setSelectedPresetId] = useState("");
  const [compiledSvg, setCompiledSvg] = useState("");
  const [compileError, setCompileError] = useState<string | null>(null);
  const [isCompiling, setIsCompiling] = useState(false);
  const [isInserting, setIsInserting] = useState(false);
  const [showStyleControls, setShowStyleControls] = useState(true);

  const editingObject = useMemo(() => {
    if (!manifest || !editingLatexObjectId) return null;

    const object = manifest.objects[editingLatexObjectId];
    return object?.kind === "latex" ? object : null;
  }, [manifest, editingLatexObjectId]);

  const isEditing = Boolean(editingObject);

  useEffect(() => {
    if (!latexModalOpen) return;

    const payload = editingObject
      ? getLatexPayload(editingObject)
      : null;

    if (payload) {
      setMode(payload.mode);
      setSource(payload.rawLatex);
      setCompiledSvg(payload.compiledSvg ?? "");
      setOptions({
        foregroundColor: payload.foregroundColor ?? DEFAULT_OPTIONS.foregroundColor,
        backgroundColor: payload.backgroundColor ?? DEFAULT_OPTIONS.backgroundColor,
        paddingPt: payload.paddingPt ?? DEFAULT_OPTIONS.paddingPt,
        frameEnabled: payload.frameEnabled ?? DEFAULT_OPTIONS.frameEnabled,
        frameColor: payload.frameColor ?? DEFAULT_OPTIONS.frameColor,
        frameThicknessPt:
          payload.frameThicknessPt ?? DEFAULT_OPTIONS.frameThicknessPt,
        frameCornerRadiusPt:
          payload.frameCornerRadiusPt ?? DEFAULT_OPTIONS.frameCornerRadiusPt,
      });
    } else {
      setMode("inline");
      setSource(DEFAULT_INLINE_SOURCE);
      setCompiledSvg("");
      setOptions({ ...DEFAULT_OPTIONS });
    }

    setCompileError(null);
    setIsCompiling(false);
    setIsInserting(false);
    setSelectedPresetId("");
  }, [latexModalOpen, editingObject, editingLatexObjectId]);

  const livePreview = useMemo(() => {
    if (!source.trim()) {
      return {
        html: "",
        error: null as string | null,
      };
    }

    try {
      const normalized = normalizeTexForKatex(source, mode);
      const html = katex.renderToString(normalized, {
        displayMode: true,
        throwOnError: true,
        strict: "ignore",
        trust: false,
        output: "htmlAndMathml",
      });

      return { html, error: null };
    } catch (error) {
      return {
        html: "",
        error:
          error instanceof Error
            ? error.message
            : "Unable to render this LaTeX expression with KaTeX.",
      };
    }
  }, [source, mode]);

  const updateOption = useCallback(
    <K extends keyof CompileOptions>(
      key: K,
      value: CompileOptions[K],
    ) => {
      setOptions((current) => ({
        ...current,
        [key]: value,
      }));
    },
    [],
  );

  const applyPreset = useCallback(
    (preset: LatexPreset, index: number) => {
      setSelectedPresetId(
        preset.id ?? getPresetName(preset, index),
      );

      setOptions((current) => ({
        ...current,
        foregroundColor:
          preset.foregroundColor ?? current.foregroundColor,
        backgroundColor:
          preset.backgroundColor ?? current.backgroundColor,
        paddingPt: preset.paddingPt ?? current.paddingPt,
        frameEnabled:
          preset.frameEnabled ?? current.frameEnabled,
        frameColor: preset.frameColor ?? current.frameColor,
        frameThicknessPt:
          preset.frameThicknessPt ?? current.frameThicknessPt,
        frameCornerRadiusPt:
          preset.frameCornerRadiusPt ?? current.frameCornerRadiusPt,
      }));
    },
    [],
  );

  const insertSymbol = useCallback((symbol: string) => {
    const editor = document.getElementById(
      "luminar-latex-source",
    ) as HTMLTextAreaElement | null;

    if (!editor) {
      setSource((current) => current + symbol);
      return;
    }

    const start = editor.selectionStart;
    const end = editor.selectionEnd;

    setSource((current) => {
      const next =
        current.slice(0, start) +
        symbol +
        current.slice(end);

      requestAnimationFrame(() => {
        editor.focus();
        const cursor = start + symbol.length;
        editor.setSelectionRange(cursor, cursor);
      });

      return next;
    });
  }, []);

  const compileExactSvg = useCallback(async () => {
    if (!source.trim()) {
      setCompileError("Enter some LaTeX source before compiling.");
      return;
    }

    setIsCompiling(true);
    setCompileError(null);

    try {
      if (mode === "inline") {
        const result = await invoke<string>(
          "latex_compile_inline",
          {
            latex: source,
            options: {
              ...options,
            },
          },
        );

        setCompiledSvg(result);
      } else {
        const result = await invoke<string[]>(
          "latex_compile_document",
          {
            texSource: source,
          },
        );

        setCompiledSvg(
          Array.isArray(result) ? result.join("\n") : "",
        );
      }
    } catch {
      // Fallback to instant client-side KaTeX vector SVG if external TeX binary isn't installed
      const katexRendered = buildKatexSvg(source, mode, options.foregroundColor);
      if (katexRendered) {
        setCompiledSvg(katexRendered.svg);
      } else {
        setCompileError("Could not compile LaTeX formula.");
      }
    } finally {
      setIsCompiling(false);
    }
  }, [source, mode, options]);

  const handleInsert = useCallback(async () => {
    if (!manifest) {
      notify("Open or create a document before inserting LaTeX.");
      return;
    }

    if (!source.trim()) {
      setCompileError("LaTeX source cannot be empty.");
      return;
    }

    const pageId =
      editingObject?.pageId ??
      activePageId ??
      manifest.pageOrder[0];

    if (!pageId || !manifest.pages[pageId]) {
      notify("There is no active page to place the LaTeX object on.");
      return;
    }

    const page = manifest.pages[pageId];

    const layerId =
      editingObject?.layerId ??
      activeLayerId ??
      page.layerOrder.find((id) => {
        const layer = manifest.layers[id];
        return layer && !layer.locked && !layer.isProtectedBase;
      });

    if (!layerId || !manifest.layers[layerId]) {
      notify("Select an editable layer before inserting LaTeX.");
      return;
    }

    setIsInserting(true);

    try {
      // Always generate a rendered formula SVG so it superimposes directly onto the sheet
      const katexRendered = buildKatexSvg(source, mode, options.foregroundColor);
      let finalSvg = compiledSvg.trim();

      if (!finalSvg) {
        try {
          if (mode === "inline") {
            finalSvg = await invoke<string>("latex_compile_inline", {
              latex: source,
              options: { ...options },
            });
          } else {
            const pages = await invoke<string[]>("latex_compile_document", {
              texSource: source,
            });
            finalSvg = Array.isArray(pages) ? pages.join("\n") : "";
          }
        } catch {
          finalSvg = katexRendered?.svg ?? "";
        }
      }

      if (!finalSvg && katexRendered) {
        finalSvg = katexRendered.svg;
      }

      const targetSize = {
        width: katexRendered?.width ?? 280,
        height: katexRendered?.height ?? 84,
      };

      const payload: LatexPayload = {
        mode,
        rawLatex: source,
        compiledSvg: finalSvg,
        foregroundColor: options.foregroundColor,
        backgroundColor: options.backgroundColor,
        paddingPt: clamp(options.paddingPt, 0, 200),
        frameEnabled: options.frameEnabled,
        frameColor: options.frameColor,
        frameThicknessPt: clamp(
          options.frameThicknessPt,
          0,
          30,
        ),
        frameCornerRadiusPt: clamp(
          options.frameCornerRadiusPt,
          0,
          100,
        ),
      };

      if (editingObject) {
        const updatedObject = createLatexObject(
          pageId,
          layerId,
          payload,
          targetSize,
          editingObject,
        );

        const patch: CommandPatch = {
          type: "UpdateObject",
          objectId: editingObject.id,
          before: editingObject,
          after: updatedObject,
        };

        await applyPatch(patch);
        notify("LaTeX formula updated on sheet.");
      } else {
        const newObject = createLatexObject(
          pageId,
          layerId,
          payload,
          targetSize,
        );

        const patch: CommandPatch = {
          type: "AddObject",
          object: newObject,
        };

        await applyPatch(patch);
        notify("LaTeX formula superimposed onto sheet.");
      }

      closeLatexStudio();
    } catch (error) {
      notify(
        error instanceof Error
          ? `Unable to save LaTeX object: ${error.message}`
          : "Unable to save LaTeX object.",
      );
    } finally {
      setIsInserting(false);
    }
  }, [
    manifest,
    activePageId,
    activeLayerId,
    editingObject,
    mode,
    source,
    compiledSvg,
    options,
    applyPatch,
    closeLatexStudio,
    notify,
  ]);

  const handleModeChange = useCallback((nextMode: LatexMode) => {
    if (nextMode === mode) return;

    setMode(nextMode);
    setCompiledSvg("");
    setCompileError(null);

    if (nextMode === "document" && mode === "inline") {
      setSource(DEFAULT_DOCUMENT_SOURCE);
    } else if (nextMode === "inline" && mode === "document") {
      setSource(DEFAULT_INLINE_SOURCE);
    }
  }, [mode]);

  const resetStyle = useCallback(() => {
    setOptions({ ...DEFAULT_OPTIONS });
    setSelectedPresetId("");
  }, []);

  if (!latexModalOpen) return null;

  return (
    <div
      className="fixed inset-0 z-[100] flex items-center justify-center bg-black/75 p-3 backdrop-blur-sm sm:p-6"
      role="presentation"
      onMouseDown={(event) => {
        if (event.target === event.currentTarget) {
          closeLatexStudio();
        }
      }}
    >
      <section
        role="dialog"
        aria-modal="true"
        aria-labelledby="latex-studio-title"
        className="flex h-[min(900px,94vh)] w-full max-w-[1440px] flex-col overflow-hidden rounded-2xl border border-white/10 bg-[#151922] shadow-2xl shadow-black/50"
      >
        {/* Header */}
        <header className="flex shrink-0 items-center justify-between border-b border-white/10 bg-[#191e28] px-5 py-3.5">
          <div className="flex min-w-0 items-center gap-3">
            <div className="flex h-10 w-10 shrink-0 items-center justify-center rounded-xl border border-violet-400/20 bg-violet-500/10 text-violet-300">
              <Sigma size={21} />
            </div>

            <div className="min-w-0">
              <h2
                id="latex-studio-title"
                className="truncate text-sm font-semibold text-slate-100"
              >
                LaTeX Studio
              </h2>
              <p className="text-[11px] text-slate-500">
                {isEditing
                  ? "Edit existing mathematical formula"
                  : "Render and superimpose mathematical formulas directly onto your sheet"}
              </p>
            </div>
          </div>

          <div className="flex items-center gap-3">
            <div className="flex rounded-lg border border-white/10 bg-black/20 p-1">
              <button
                type="button"
                onClick={() => handleModeChange("inline")}
                className={`flex items-center gap-2 rounded-md px-3 py-1.5 text-xs font-medium transition ${
                  mode === "inline"
                    ? "bg-violet-500/20 text-violet-200 shadow-sm"
                    : "text-slate-500 hover:text-slate-200"
                }`}
              >
                <Sigma size={14} />
                Inline
              </button>

              <button
                type="button"
                onClick={() => handleModeChange("document")}
                className={`flex items-center gap-2 rounded-md px-3 py-1.5 text-xs font-medium transition ${
                  mode === "document"
                    ? "bg-violet-500/20 text-violet-200 shadow-sm"
                    : "text-slate-500 hover:text-slate-200"
                }`}
              >
                <FileText size={14} />
                Document
              </button>
            </div>

            <button
              type="button"
              onClick={closeLatexStudio}
              aria-label="Close LaTeX Studio"
              className="rounded-lg p-2 text-slate-500 transition hover:bg-white/5 hover:text-white"
            >
              <X size={19} />
            </button>
          </div>
        </header>

        {/* Main workspace */}
        <div className="grid min-h-0 flex-1 grid-cols-1 lg:grid-cols-[minmax(0,1fr)_minmax(0,1fr)]">
          {/* Source pane */}
          <div className="flex min-h-0 flex-col border-b border-white/10 lg:border-b-0 lg:border-r">
            <div className="flex shrink-0 items-center justify-between border-b border-white/10 px-4 py-3">
              <div className="flex items-center gap-2">
                <Code2 size={15} className="text-violet-300" />
                <span className="text-xs font-semibold text-slate-200">
                  LaTeX Source
                </span>
                <span className="rounded bg-white/5 px-1.5 py-0.5 text-[9px] uppercase tracking-wider text-slate-500">
                  {mode}
                </span>
              </div>

              <span className="text-[10px] text-slate-600">
                {source.length.toLocaleString()} characters
              </span>
            </div>

            {/* Symbol toolbar */}
            <div className="shrink-0 border-b border-white/10 bg-[#121720] px-3 py-2">
              <div className="flex flex-wrap items-center gap-1.5">
                {SYMBOL_GROUPS.map((group) => (
                  <div
                    key={group.label}
                    className="flex flex-wrap items-center gap-1 border-r border-white/10 pr-2 last:border-0"
                  >
                    {group.items.map((item) => (
                      <button
                        key={`${group.label}-${item.label}`}
                        type="button"
                        title={`Insert ${item.label}`}
                        onClick={() => insertSymbol(item.value)}
                        className="min-w-7 rounded-md border border-white/5 bg-white/[0.025] px-2 py-1 text-xs text-slate-300 transition hover:border-violet-400/30 hover:bg-violet-500/10 hover:text-violet-200"
                      >
                        {item.label}
                      </button>
                    ))}
                  </div>
                ))}
              </div>
            </div>

            <div className="relative min-h-0 flex-1 bg-[#10141c]">
              <textarea
                id="luminar-latex-source"
                value={source}
                onChange={(event) => {
                  setSource(event.target.value);
                  setCompiledSvg("");
                  setCompileError(null);
                }}
                spellCheck={false}
                autoCapitalize="off"
                autoCorrect="off"
                aria-label="LaTeX source editor"
                placeholder="Enter your LaTeX source..."
                className="h-full w-full resize-none bg-transparent p-5 font-mono text-[13px] leading-6 text-slate-200 outline-none selection:bg-violet-500/30 placeholder:text-slate-700"
              />
            </div>

            {/* Presets */}
            <div className="shrink-0 border-t border-white/10 bg-[#171c25] p-3">
              <div className="mb-2 flex items-center justify-between">
                <div className="flex items-center gap-2">
                  <Sparkles size={13} className="text-amber-300" />
                  <span className="text-[11px] font-semibold text-slate-300">
                    Style presets
                  </span>
                </div>

                <button
                  type="button"
                  onClick={resetStyle}
                  className="flex items-center gap-1 text-[10px] text-slate-500 transition hover:text-slate-200"
                >
                  <RotateCcw size={11} />
                  Reset
                </button>
              </div>

              {latexPresets.length > 0 ? (
                <div className="flex flex-wrap gap-1.5">
                  {latexPresets.map((preset, index) => {
                    const presetId =
                      preset.id ?? getPresetName(preset, index);

                    return (
                      <button
                        key={presetId}
                        type="button"
                        title={preset.description ?? getPresetName(preset, index)}
                        onClick={() => applyPreset(preset, index)}
                        className={`rounded-lg border px-2.5 py-1.5 text-[10px] transition ${
                          selectedPresetId === presetId
                            ? "border-violet-400/40 bg-violet-500/15 text-violet-200"
                            : "border-white/10 bg-white/[0.025] text-slate-400 hover:border-white/20 hover:text-slate-200"
                        }`}
                      >
                        {getPresetName(preset, index)}
                      </button>
                    );
                  })}
                </div>
              ) : (
                <p className="text-[10px] text-slate-600">
                  No LaTeX style presets are available.
                </p>
              )}
            </div>
          </div>

          {/* Preview pane */}
          <div className="flex min-h-0 flex-col bg-[#171c25]">
            <div className="flex shrink-0 items-center justify-between border-b border-white/10 px-4 py-3">
              <div className="flex items-center gap-2">
                <Eye size={15} className="text-emerald-300" />
                <span className="text-xs font-semibold text-slate-200">
                  Sheet Preview
                </span>
                <span className="rounded bg-emerald-500/10 px-1.5 py-0.5 text-[9px] uppercase tracking-wider text-emerald-400">
                  KaTeX Vector
                </span>
              </div>

              <button
                type="button"
                onClick={compileExactSvg}
                disabled={isCompiling || !source.trim()}
                className="flex items-center gap-2 rounded-lg border border-violet-400/20 bg-violet-500/10 px-3 py-1.5 text-[11px] font-semibold text-violet-200 transition hover:bg-violet-500/20 disabled:cursor-not-allowed disabled:opacity-40"
              >
                {isCompiling ? (
                  <Loader2 size={13} className="animate-spin" />
                ) : (
                  <Braces size={13} />
                )}
                Compile Vector SVG
              </button>
            </div>

            {compileError && (
              <div
                role="alert"
                className="mx-4 mt-3 flex shrink-0 items-start gap-2 rounded-lg border border-red-400/20 bg-red-500/10 px-3 py-2.5 text-xs text-red-200"
              >
                <AlertCircle
                  size={15}
                  className="mt-0.5 shrink-0 text-red-400"
                />
                <div className="min-w-0 flex-1">
                  <p className="font-semibold">Compilation failed</p>
                  <p className="mt-0.5 break-words text-red-200/70">
                    {compileError}
                  </p>
                </div>
                <button
                  type="button"
                  onClick={() => setCompileError(null)}
                  aria-label="Dismiss compilation error"
                  className="rounded p-0.5 text-red-300/60 hover:text-red-200"
                >
                  <X size={13} />
                </button>
              </div>
            )}

            <div className="min-h-0 flex-1 overflow-auto p-5">
              {/* Sheet preview box */}
              <div
                className="flex min-h-[220px] items-center justify-center overflow-auto rounded-xl border border-white/10 p-5 shadow-inner"
                style={{
                  backgroundColor:
                    options.backgroundColor === "transparent"
                      ? "#ffffff"
                      : options.backgroundColor,
                }}
              >
                {livePreview.html ? (
                  <div
                    className="max-w-full overflow-auto text-center"
                    style={{
                      color: options.foregroundColor,
                      padding: `${options.paddingPt}pt`,
                      border: options.frameEnabled
                        ? `${options.frameThicknessPt}pt solid ${options.frameColor}`
                        : "none",
                      borderRadius: `${options.frameCornerRadiusPt}pt`,
                    }}
                    dangerouslySetInnerHTML={{
                      __html: livePreview.html,
                    }}
                  />
                ) : (
                  <div className="max-w-sm text-center">
                    <Sigma
                      size={30}
                      className="mx-auto mb-3 text-slate-400"
                    />
                    <p className="text-xs font-medium text-slate-500">
                      {livePreview.error
                        ? "Preview unavailable"
                        : "Your mathematical formula will appear here"}
                    </p>
                    {livePreview.error && (
                      <p className="mt-2 break-words text-[11px] text-amber-600">
                        {livePreview.error}
                      </p>
                    )}
                  </div>
                )}
              </div>

              {compiledSvg && (
                <div className="mt-3 flex items-center gap-2 rounded-lg border border-emerald-400/20 bg-emerald-500/5 px-3 py-2 text-[11px] text-emerald-300">
                  <Check size={13} />
                  Vector formula ready to superimpose onto sheet.
                </div>
              )}

              {/* Styling controls */}
              <div className="mt-4 overflow-hidden rounded-xl border border-white/10 bg-[#121720]">
                <button
                  type="button"
                  onClick={() =>
                    setShowStyleControls((current) => !current)
                  }
                  className="flex w-full items-center justify-between px-4 py-3 text-left transition hover:bg-white/[0.025]"
                >
                  <span className="flex items-center gap-2 text-xs font-semibold text-slate-300">
                    <Palette size={14} className="text-violet-300" />
                    Visual styling
                  </span>
                  {showStyleControls ? (
                    <Minus size={14} className="text-slate-500" />
                  ) : (
                    <Plus size={14} className="text-slate-500" />
                  )}
                </button>

                {showStyleControls && (
                  <div className="space-y-4 border-t border-white/10 p-4">
                    <div className="grid grid-cols-2 gap-3">
                      <label>
                        <span className={labelClass}>
                          Formula Ink Color
                        </span>
                        <div className="flex items-center gap-2 rounded-lg border border-white/10 bg-[#11151d] px-2 py-1.5">
                          <input
                            type="color"
                            value={options.foregroundColor}
                            onChange={(event) =>
                              updateOption(
                                "foregroundColor",
                                event.target.value,
                              )
                            }
                            className="h-6 w-7 cursor-pointer rounded border-0 bg-transparent"
                          />
                          <span className="font-mono text-[10px] text-slate-400">
                            {options.foregroundColor}
                          </span>
                        </div>
                      </label>

                      <label>
                        <span className={labelClass}>
                          Background Color
                        </span>
                        <div className="flex items-center gap-2 rounded-lg border border-white/10 bg-[#11151d] px-2 py-1.5">
                          <input
                            type="color"
                            value={
                              options.backgroundColor === "transparent"
                                ? "#ffffff"
                                : options.backgroundColor
                            }
                            onChange={(event) =>
                              updateOption(
                                "backgroundColor",
                                event.target.value,
                              )
                            }
                            className="h-6 w-7 cursor-pointer rounded border-0 bg-transparent"
                            disabled={
                              options.backgroundColor === "transparent"
                            }
                          />
                          <span className="min-w-0 flex-1 truncate font-mono text-[10px] text-slate-400">
                            {options.backgroundColor}
                          </span>
                          <button
                            type="button"
                            title="Toggle transparent background (superimpose directly on sheet)"
                            onClick={() =>
                              updateOption(
                                "backgroundColor",
                                options.backgroundColor === "transparent"
                                  ? "#ffffff"
                                  : "transparent",
                              )
                            }
                            className={`rounded p-1 transition ${
                              options.backgroundColor === "transparent"
                                ? "bg-violet-500/20 text-violet-300"
                                : "text-slate-500 hover:text-slate-200"
                            }`}
                          >
                            <EyeOff size={13} />
                          </button>
                        </div>
                      </label>
                    </div>

                    <label className="block">
                      <div className="mb-1.5 flex items-center justify-between">
                        <span className={labelClass}>
                          Padding
                        </span>
                        <span className="font-mono text-[10px] text-slate-400">
                          {options.paddingPt} pt
                        </span>
                      </div>
                      <input
                        type="range"
                        min="0"
                        max="80"
                        step="1"
                        value={options.paddingPt}
                        onChange={(event) =>
                          updateOption(
                            "paddingPt",
                            Number(event.target.value),
                          )
                        }
                        className="w-full accent-violet-400"
                      />
                    </label>

                    <div className="border-t border-white/10 pt-3">
                      <label className="flex cursor-pointer items-center justify-between">
                        <span className="flex items-center gap-2 text-xs font-medium text-slate-300">
                          <Frame size={14} className="text-slate-400" />
                          Enable frame
                        </span>
                        <input
                          type="checkbox"
                          checked={options.frameEnabled}
                          onChange={(event) =>
                            updateOption(
                              "frameEnabled",
                              event.target.checked,
                            )
                          }
                          className="h-4 w-4 rounded border-white/20 bg-[#11151d] accent-violet-500"
                        />
                      </label>

                      {options.frameEnabled && (
                        <div className="mt-3 space-y-3">
                          <label className="block">
                            <span className={labelClass}>
                              Frame color
                            </span>
                            <div className="flex items-center gap-2 rounded-lg border border-white/10 bg-[#11151d] px-2 py-1.5">
                              <input
                                type="color"
                                value={options.frameColor}
                                onChange={(event) =>
                                  updateOption(
                                    "frameColor",
                                    event.target.value,
                                  )
                                }
                                className="h-6 w-7 cursor-pointer rounded border-0 bg-transparent"
                              />
                              <span className="font-mono text-[10px] text-slate-400">
                                {options.frameColor}
                              </span>
                            </div>
                          </label>

                          <label className="block">
                            <div className="mb-1.5 flex items-center justify-between">
                              <span className={labelClass}>
                                Border thickness
                              </span>
                              <span className="font-mono text-[10px] text-slate-400">
                                {options.frameThicknessPt} pt
                              </span>
                            </div>
                            <input
                              type="range"
                              min="0"
                              max="12"
                              step="0.5"
                              value={options.frameThicknessPt}
                              onChange={(event) =>
                                updateOption(
                                  "frameThicknessPt",
                                  Number(event.target.value),
                                )
                              }
                              className="w-full accent-violet-400"
                            />
                          </label>

                          <label className="block">
                            <div className="mb-1.5 flex items-center justify-between">
                              <span className={labelClass}>
                                Corner radius
                              </span>
                              <span className="font-mono text-[10px] text-slate-400">
                                {options.frameCornerRadiusPt} pt
                              </span>
                            </div>
                            <input
                              type="range"
                              min="0"
                              max="40"
                              step="1"
                              value={options.frameCornerRadiusPt}
                              onChange={(event) =>
                                updateOption(
                                  "frameCornerRadiusPt",
                                  Number(event.target.value),
                                )
                              }
                              className="w-full accent-violet-400"
                            />
                          </label>
                        </div>
                      )}
                    </div>
                  </div>
                )}
              </div>
            </div>
          </div>
        </div>

        {/* Footer */}
        <footer className="flex shrink-0 items-center justify-between gap-3 border-t border-white/10 bg-[#191e28] px-5 py-3">
          <div className="hidden items-center gap-2 text-[10px] text-slate-600 sm:flex">
            <span className="h-1.5 w-1.5 rounded-full bg-emerald-400" />
            Transparent vector overlay
            <span className="text-slate-700">•</span>
            Double-click on sheet to edit
          </div>

          <div className="ml-auto flex items-center gap-2">
            <button
              type="button"
              onClick={closeLatexStudio}
              disabled={isInserting}
              className="rounded-lg border border-white/10 px-4 py-2 text-xs font-medium text-slate-400 transition hover:bg-white/5 hover:text-slate-200 disabled:opacity-40"
            >
              Cancel
            </button>

            <button
              type="button"
              onClick={handleInsert}
              disabled={isInserting || !source.trim()}
              className="flex items-center gap-2 rounded-lg bg-violet-500 px-4 py-2 text-xs font-semibold text-white shadow-lg shadow-violet-950/30 transition hover:bg-violet-400 disabled:cursor-not-allowed disabled:opacity-40"
            >
              {isInserting ? (
                <Loader2 size={14} className="animate-spin" />
              ) : isEditing ? (
                <Check size={14} />
              ) : (
                <Plus size={14} />
              )}
              {isInserting
                ? "Superimposing..."
                : isEditing
                  ? "Update Formula"
                  : "Superimpose on Sheet"}
            </button>
          </div>
        </footer>
      </section>
    </div>
  );
}