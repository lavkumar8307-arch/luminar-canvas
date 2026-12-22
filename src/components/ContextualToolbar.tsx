import {
  useCallback,
  useEffect,
  useMemo,
  useSyncExternalStore,
  useState,
} from "react";
import { invoke } from "@tauri-apps/api/core";
import { open, save } from "@tauri-apps/plugin-dialog";
import { isTauri, pickBrowserFile } from "../utils/browserPlatform";
import {
  Activity,
  ArrowDownToLine,
  ArrowRight,
  ArrowUpToLine,
  Check,
  Circle,
  Code2,
  Copy,
  Diamond,
  Download,
  Eraser,
  FilePlus2,
  FileText,
  FileUp,
  Frame,
  Highlighter,
  Layers,
  Lock,
  LockOpen,
  Maximize2,
  Minus,
  MousePointer2,
  Move,
  Palette,
  PanelRight,
  Pen,
  RectangleHorizontal,
  Redo2,
  RotateCcw,
  Save,
  Settings,
  Shapes,
  Slash,
  Sparkles,
  Square,
  StickyNote,
  Trash2,
  Triangle,
  Type,
  Undo2,
  Workflow,
  X,
  ZoomIn,
  ZoomOut,
} from "lucide-react";

import {
  useLuminarStore,
  type DocumentManifest,
  type SceneObject,
  type CommandPatch,
} from "../state/store";

import {
  toolMachine,
  type ToolId,
  type InkStyleMode,
  type ShapeAssistMode,
  type BrushConfig,
  type ConnectorConfig,
} from "../state/toolMachine";

import type * as React from "react";

// ============================================================
// TYPES
// ============================================================

type ToolIcon = React.ComponentType<{
  size?: number;
  strokeWidth?: number;
  className?: string;
}>;

interface ToolDefinition {
  id: ToolId;
  label: string;
  description: string;
  shortcut?: string;
  icon: ToolIcon;
}

interface ColorSwatchProps {
  color: string;
  selected: boolean;
  onClick: () => void;
}

interface ToolButtonProps {
  tool: ToolDefinition;
  active: boolean;
  onClick: () => void;
}

interface SliderControlProps {
  label: string;
  value: number;
  min: number;
  max: number;
  step?: number;
  suffix?: string;
  onChange: (value: number) => void;
}

type ShapeKindOption =
  | "rectangle"
  | "square"
  | "circle"
  | "oval"
  | "triangle"
  | "diamond"
  | "arrow"
  | "line";

// ============================================================
// CONSTANTS
// ============================================================

const TOOLS: ToolDefinition[] = [
  {
    id: "select",
    label: "Select",
    description: "Select, move & resize objects",
    shortcut: "V",
    icon: MousePointer2,
  },
  {
    id: "pen",
    label: "Pen",
    description: "Freehand pressure-sensitive pen",
    shortcut: "P",
    icon: Pen,
  },
  {
    id: "highlighter",
    label: "Highlighter",
    description: "Translucent marker for annotations",
    shortcut: "H",
    icon: Highlighter,
  },
  {
    id: "eraser",
    label: "Eraser",
    description: "Erase strokes or ink points",
    shortcut: "E",
    icon: Eraser,
  },
  {
    id: "text",
    label: "Text",
    description: "Insert rich text or markdown block",
    shortcut: "T",
    icon: Type,
  },
  {
    id: "code",
    label: "Code",
    description: "Insert executable Python/JS/C++ code cell",
    shortcut: "K",
    icon: Code2,
  },
  {
    id: "latex",
    label: "LaTeX",
    description: "Open LaTeX equation & math studio",
    shortcut: "M",
    icon: SigmaIcon,
  },
  {
    id: "shape",
    label: "Shape",
    description: "Draw geometric or AI-assisted shapes",
    shortcut: "S",
    icon: Shapes,
  },
  {
    id: "connector",
    label: "Connector",
    description: "Drag between objects to connect with smart arrows",
    shortcut: "C",
    icon: Workflow,
  },
  {
    id: "node",
    label: "Node",
    description: "Add macOS / ComfyUI / Lo-Fi annotation note card",
    shortcut: "N",
    icon: StickyNote,
  },
  {
    id: "frame",
    label: "Frame",
    description: "Drag around items to group inside a named frame",
    shortcut: "F",
    icon: Frame,
  },
  {
    id: "pan",
    label: "Pan",
    description: "Pan & navigate across canvas (Space)",
    icon: Move,
  },
];

const SHAPE_KINDS: {
  value: ShapeKindOption;
  label: string;
  icon: ToolIcon;
}[] = [
  { value: "rectangle", label: "Rectangle", icon: RectangleHorizontal },
  { value: "square", label: "Square", icon: Square },
  { value: "circle", label: "Circle", icon: Circle },
  { value: "oval", label: "Oval", icon: OvalIcon },
  { value: "triangle", label: "Triangle", icon: Triangle },
  { value: "diamond", label: "Diamond", icon: Diamond },
  { value: "arrow", label: "Arrow", icon: ArrowRight },
  { value: "line", label: "Line", icon: Minus },
];

const COLORS = [
  "#17191F",
  "#FFFFFF",
  "#E5484D",
  "#F59E0B",
  "#F5C542",
  "#35A875",
  "#20B8AA",
  "#3182CE",
  "#5265D9",
  "#8855CC",
  "#D65A9E",
  "#777F8C",
];

const ZOOM_PRESETS = [0.5, 1, 1.5, 2];
const FONT_SCALE_PRESETS = [85, 100, 115, 130, 150];

const STYLE_MODES: {
  value: InkStyleMode;
  label: string;
}[] = [
  { value: "monoline", label: "Monoline" },
  { value: "cursive", label: "Cursive" },
  { value: "fountain", label: "Fountain" },
  { value: "marker", label: "Marker" },
  { value: "pencil", label: "Pencil" },
];

const SHAPE_MODES: {
  value: ShapeAssistMode;
  label: string;
  hint: string;
}[] = [
  { value: "manual", label: "Manual", hint: "Pure freehand ink — no auto-shape snap" },
  { value: "assisted", label: "Assisted", hint: "Auto-converts drawn shapes into clean geometry" },
  { value: "intelligent", label: "Intelligent", hint: "Auto-converts shapes & snaps angles/proportions" },
];

const CONNECTOR_ROUTING: ConnectorConfig["routing"][] = [
  "straight",
  "bezier",
  "orthogonal",
];

const CONNECTOR_MARKERS: ConnectorConfig["endMarker"][] = [
  "none",
  "arrow",
  "dot",
  "diamond",
];

// ============================================================
// TOOL MACHINE SUBSCRIPTION
// ============================================================

function subscribeToolMachine(callback: () => void): () => void {
  return toolMachine.subscribe(() => callback());
}

function getToolSnapshot() {
  return toolMachine.getSnapshot();
}

function useToolMachine() {
  return useSyncExternalStore(
    subscribeToolMachine,
    getToolSnapshot,
    getToolSnapshot,
  );
}

// ============================================================
// SMALL COMPONENTS
// ============================================================

function SigmaIcon({
  size = 18,
}: {
  size?: number;
  strokeWidth?: number;
}) {
  return (
    <span
      style={{
        width: size,
        height: size,
        display: "inline-flex",
        alignItems: "center",
        justifyContent: "center",
        fontFamily: "Georgia, serif",
        fontSize: size * 0.95,
        fontWeight: 600,
        lineHeight: 1,
      }}
    >
      ∑
    </span>
  );
}

function OvalIcon({
  size = 15,
  strokeWidth = 1.9,
}: {
  size?: number;
  strokeWidth?: number;
}) {
  return (
    <svg
      width={size}
      height={size}
      viewBox="0 0 24 24"
      fill="none"
      stroke="currentColor"
      strokeWidth={strokeWidth}
      strokeLinecap="round"
      strokeLinejoin="round"
    >
      <ellipse cx="12" cy="12" rx="9" ry="5.5" />
    </svg>
  );
}

function Divider() {
  return (
    <div
      className="h-6 w-px shrink-0"
      style={{ background: "var(--border-subtle)" }}
    />
  );
}

function ColorSwatch({
  color,
  selected,
  onClick,
}: ColorSwatchProps) {
  return (
    <button
      type="button"
      onClick={onClick}
      title={`Color ${color}`}
      aria-label={`Select color ${color}`}
      className="relative h-5 w-5 shrink-0 rounded-full transition-transform hover:scale-110"
      style={{
        backgroundColor: color,
        border:
          color.toUpperCase() === "#FFFFFF"
            ? "1px solid var(--border-subtle)"
            : "1px solid rgba(255,255,255,0.12)",
        outline: selected
          ? "2px solid var(--accent-primary)"
          : "none",
        outlineOffset: 2,
      }}
    >
      {selected && (
        <Check
          size={11}
          strokeWidth={3}
          className="absolute inset-0 m-auto"
          style={{
            color:
              color.toUpperCase() === "#FFFFFF" ||
              color.toUpperCase() === "#F5C542"
                ? "#17191F"
                : "#FFFFFF",
          }}
        />
      )}
    </button>
  );
}

function ToolButton({
  tool,
  active,
  onClick,
}: ToolButtonProps) {
  const Icon = tool.icon;
  const fullTooltip = tool.shortcut
    ? `${tool.label} (${tool.shortcut}) — ${tool.description}`
    : `${tool.label} — ${tool.description}`;

  return (
    <button
      type="button"
      onClick={onClick}
      title={fullTooltip}
      aria-label={fullTooltip}
      aria-pressed={active}
      className="group relative flex h-10 w-10 shrink-0 items-center justify-center rounded-xl transition-all duration-150 hover:bg-white/10"
      style={{
        background: active
          ? "var(--accent-muted)"
          : "transparent",
        color: active
          ? "var(--accent-primary)"
          : "var(--text-secondary)",
        boxShadow: active
          ? "inset 0 0 0 1px var(--accent-primary)"
          : "none",
      }}
    >
      <Icon size={19} strokeWidth={active ? 2.2 : 1.8} />

      <span
        role="tooltip"
        className="pointer-events-none absolute -top-10 left-1/2 z-[250] -translate-x-1/2 whitespace-nowrap rounded-lg border px-2.5 py-1 text-xs font-medium opacity-0 shadow-lg transition-opacity duration-100 group-hover:opacity-100"
        style={{
          background: "var(--bg-elevated)",
          borderColor: "var(--border-subtle)",
          color: "var(--text-primary)",
        }}
      >
        {tool.label}
        {tool.shortcut ? ` (${tool.shortcut})` : ""}
      </span>
    </button>
  );
}

function SliderControl({
  label,
  value,
  min,
  max,
  step = 0.1,
  suffix = "",
  onChange,
}: SliderControlProps) {
  return (
    <div className="flex min-w-[8rem] items-center gap-2">
      <span
        className="whitespace-nowrap text-xs"
        style={{ color: "var(--text-secondary)" }}
      >
        {label}
      </span>

      <input
        type="range"
        min={min}
        max={max}
        step={step}
        value={value}
        onChange={(event) =>
          onChange(Number(event.target.value))
        }
        aria-label={label}
        className="h-1 w-20 cursor-pointer appearance-none rounded-full accent-[var(--accent-primary)]"
        style={{
          background: "var(--border-subtle)",
        }}
      />

      <span
        className="min-w-[2.25rem] text-right font-mono text-xs"
        style={{ color: "var(--text-secondary)" }}
      >
        {Number(value.toFixed(2))}
        {suffix}
      </span>
    </div>
  );
}

function SelectControl({
  value,
  options,
  onChange,
  label,
}: {
  value: string;
  options: string[];
  onChange: (value: string) => void;
  label: string;
}) {
  return (
    <select
      aria-label={label}
      title={label}
      value={value}
      onChange={(event) => onChange(event.target.value)}
      className="h-8 max-w-[8rem] rounded-lg border px-2 text-xs outline-none"
      style={{
        background: "var(--bg-elevated)",
        borderColor: "var(--border-subtle)",
        color: "var(--text-primary)",
      }}
    >
      {options.map((option) => (
        <option key={option} value={option}>
          {option.charAt(0).toUpperCase() + option.slice(1)}
        </option>
      ))}
    </select>
  );
}

function ActionButton({
  icon: Icon,
  label,
  onClick,
  disabled = false,
  active = false,
  danger = false,
  tooltipPlacement = "bottom",
}: {
  icon: typeof Save;
  label: string;
  onClick: () => void;
  disabled?: boolean;
  active?: boolean;
  danger?: boolean;
  tooltipPlacement?: "top" | "bottom";
}) {
  return (
    <button
      type="button"
      title={label}
      aria-label={label}
      disabled={disabled}
      onClick={onClick}
      className="group relative flex h-8 w-8 items-center justify-center rounded-lg transition-colors hover:bg-white/10 disabled:cursor-not-allowed disabled:opacity-30"
      style={{
        background: active
          ? "var(--accent-muted)"
          : "transparent",
        color: danger
          ? "#EF6464"
          : active
            ? "var(--accent-primary)"
            : "var(--text-secondary)",
      }}
    >
      <Icon size={15} strokeWidth={1.9} />

      <span
        role="tooltip"
        className={`pointer-events-none absolute left-1/2 z-[250] -translate-x-1/2 whitespace-nowrap rounded-lg border px-2.5 py-1 text-xs font-medium opacity-0 shadow-lg transition-opacity duration-100 group-hover:opacity-100 ${
          tooltipPlacement === "top" ? "-top-9" : "top-9"
        }`}
        style={{
          background: "var(--bg-elevated)",
          borderColor: "var(--border-subtle)",
          color: "var(--text-primary)",
        }}
      >
        {label}
      </span>
    </button>
  );
}

function ToggleButton({
  active,
  onClick,
  label,
  icon: Icon,
}: {
  active: boolean;
  onClick: () => void;
  label: string;
  icon: typeof Lock;
}) {
  return (
    <button
      type="button"
      title={label}
      aria-label={label}
      aria-pressed={active}
      onClick={onClick}
      className="flex h-8 items-center gap-1.5 rounded-lg border px-2.5 text-xs transition-colors"
      style={{
        background: active
          ? "var(--accent-muted)"
          : "var(--bg-elevated)",
        borderColor: active
          ? "var(--accent-primary)"
          : "var(--border-subtle)",
        color: active
          ? "var(--accent-primary)"
          : "var(--text-secondary)",
      }}
    >
      <Icon size={13} />
      {label}
    </button>
  );
}

// ============================================================
// MAIN COMPONENT
// ============================================================

export default function ContextualToolbar() {
  const store = useLuminarStore();

  const {
    manifest,
    filePath,
    dirty,
    activePageId,
    activeLayerId,
    selectedObjectIds,
    camera,
    zenMode,
    layerPanelOpen,
    settingsModalOpen,
    uiFontScale,
    canUndo,
    canRedo,
  } = store;

  const toolState = useToolMachine();
  const activeTool = toolState.activeTool;

  const [isExporting, setIsExporting] = useState(false);
  const [showColorPicker, setShowColorPicker] = useState(false);
  const [selectedShapeKind, setSelectedShapeKind] =
    useState<ShapeKindOption>("rectangle");
  const [shapeFillColor, setShapeFillColor] = useState<string>("transparent");

  const updateShapeConfig = useCallback(
    (partial: {
      kind?: ShapeKindOption;
      strokeColor?: string;
      fillColor?: string;
      strokeWidthPt?: number;
    }) => {
      const nextKind = partial.kind ?? selectedShapeKind;
      const nextFill = partial.fillColor ?? shapeFillColor;
      if (partial.kind) setSelectedShapeKind(partial.kind);
      if (partial.fillColor !== undefined) setShapeFillColor(partial.fillColor);

      const machineAny = toolMachine as unknown as {
        updateShape?: (p: Record<string, unknown>) => void;
        state?: Record<string, unknown>;
      };
      if (typeof machineAny.updateShape === "function") {
        machineAny.updateShape({
          kind: nextKind,
          strokeColor: partial.strokeColor ?? toolState.brush.color,
          fillColor: nextFill,
          strokeWidthPt: partial.strokeWidthPt ?? Math.max(2, toolState.brush.baseWidthPt),
        });
      } else if (machineAny.state) {
        machineAny.state.shape = {
          kind: nextKind,
          strokeColor: partial.strokeColor ?? toolState.brush.color,
          fillColor: nextFill,
          strokeWidthPt: partial.strokeWidthPt ?? Math.max(2, toolState.brush.baseWidthPt),
        };
      }
      if (partial.strokeColor) {
        toolMachine.updateBrush({ color: partial.strokeColor });
      }
    },
    [selectedShapeKind, shapeFillColor, toolState.brush.baseWidthPt, toolState.brush.color],
  );

  const selectedObjects = useMemo(() => {
    if (!manifest) return [];

    return selectedObjectIds
      .map((id) => manifest.objects[id])
      .filter((object): object is SceneObject => !!object);
  }, [manifest, selectedObjectIds]);

  const activePage = activePageId
    ? manifest?.pages[activePageId]
    : undefined;

  const activeLayer = activeLayerId
    ? manifest?.layers[activeLayerId]
    : undefined;

  const activeBrush =
    activeTool === "highlighter"
      ? toolState.highlighter
      : toolState.brush;

  const activeBrushUpdater = useCallback(
    (partial: Partial<BrushConfig>) => {
      if (activeTool === "highlighter") {
        toolMachine.updateHighlighter(partial);
      } else {
        toolMachine.updateBrush(partial);
      }
    },
    [activeTool],
  );

  const zoomPercentage = Math.round(camera.zoom * 100);

  // ==========================================================
  // DOCUMENT ACTIONS
  // ==========================================================

  const handleNewDocument = useCallback(async () => {
    try {
      await store.createDocument("Untitled", 595.28, 841.89);
      store.notify("New document created");
      setTimeout(() => store.notify(null), 2000);
    } catch (error) {
      store.notify(
        `Could not create document: ${String(error)}`,
      );
    }
  }, [store]);

  const handleOpenDocument = useCallback(async () => {
    try {
      if (!isTauri()) {
        const file = await pickBrowserFile(".luminar,.json,.pdf,application/pdf");
        if (!file) return;

        if (file.name.toLowerCase().endsWith(".pdf") || file.type === "application/pdf") {
          await store.importPdfFile(file);
          return;
        }

        const text = await file.text();
        const parsed = JSON.parse(text) as DocumentManifest;
        store.loadDocumentManifest(parsed, file.name);
        store.notify("Document opened successfully");
        setTimeout(() => store.notify(null), 2000);
        return;
      }

      const path = await open({
        title: "Open Luminar Project or Import PDF",
        multiple: false,
        directory: false,
        filters: [
          {
            name: "Luminar & PDF Files",
            extensions: ["luminar", "pdf"],
          },
          {
            name: "Luminar Project",
            extensions: ["luminar"],
          },
          {
            name: "PDF Documents",
            extensions: ["pdf"],
          },
        ],
      });

      if (!path || Array.isArray(path)) return;

      if (path.toLowerCase().endsWith(".pdf")) {
        store.notify("Importing PDF...");
        const updatedManifest = await invoke<DocumentManifest>("pdf_import", {
          pdfPath: path,
          insertAtPage: null,
        });

        const firstImportedPageId =
          updatedManifest.pageOrder.find(
            (pid) => Boolean(updatedManifest.pages[pid]?.basePdfAssetHash),
          ) ??
          updatedManifest.pageOrder[updatedManifest.pageOrder.length - 1] ??
          updatedManifest.pageOrder[0] ??
          null;

        const targetPage = firstImportedPageId
          ? updatedManifest.pages[firstImportedPageId]
          : null;
        const editableLayerId =
          targetPage?.layerOrder.find(
            (lid) => !updatedManifest.layers[lid]?.isProtectedBase,
          ) ??
          targetPage?.layerOrder[0] ??
          null;

        useLuminarStore.setState({
          manifest: updatedManifest,
          activePageId: firstImportedPageId,
          activeLayerId: editableLayerId,
          selectedObjectIds: [],
          dirty: true,
        });
        store.notify("PDF imported successfully");
        setTimeout(() => store.notify(null), 2500);
        return;
      }

      await store.openDocument(path);
      store.notify("Document opened successfully");
      setTimeout(() => store.notify(null), 2000);
    } catch (error) {
      store.notify(`Could not open file: ${String(error)}`);
    }
  }, [store]);

  const handleImportPDF = useCallback(async () => {
    await store.importPdf();
  }, [store]);

  const handleSaveDocument = useCallback(async () => {
    try {
      if (!isTauri()) {
        await store.saveDocument();
        store.notify("Document saved");
        setTimeout(() => store.notify(null), 2000);
        return;
      }

      if (filePath) {
        await store.saveDocument();
      } else {
        const path = await save({
          defaultPath: `${manifest?.title || "Untitled"}.luminar`,
          filters: [
            {
              name: "Luminar Project",
              extensions: ["luminar"],
            },
          ],
        });

        if (!path) return;

        await store.saveDocument(path);
      }

      store.notify("Document saved");
      setTimeout(() => store.notify(null), 2000);
    } catch (error) {
      store.notify(`Could not save document: ${String(error)}`);
    }
  }, [filePath, manifest?.title, store]);

  const handleExportPDF = useCallback(async () => {
    if (!manifest || isExporting) return;

    try {
      if (!isTauri()) {
        setIsExporting(true);
        const exportHandler = useLuminarStore.getState().exportPdfHandler;
        if (!exportHandler) {
          throw new Error("Viewport renderer is not ready");
        }
        await exportHandler();
        setTimeout(() => store.notify(null), 2500);
        return;
      }

      const outputPath = await save({
        defaultPath: `${manifest.title || "Untitled"}.pdf`,
        filters: [
          {
            name: "PDF Document",
            extensions: ["pdf"],
          },
        ],
      });

      if (!outputPath) return;

      setIsExporting(true);

      await invoke("doc_export_pdf", {
        outputPath,
        options: {},
      });

      store.notify("PDF exported successfully");
      setTimeout(() => store.notify(null), 2500);
    } catch (error) {
      store.notify(`PDF export failed: ${String(error)}`);
    } finally {
      setIsExporting(false);
    }
  }, [manifest, isExporting, store]);

  const handleUndo = useCallback(async () => {
    try {
      await store.undo();
    } catch (error) {
      store.notify(`Undo failed: ${String(error)}`);
    }
  }, [store]);

  const handleRedo = useCallback(async () => {
    try {
      await store.redo();
    } catch (error) {
      store.notify(`Redo failed: ${String(error)}`);
    }
  }, [store]);

  // ==========================================================
  // ZOOM
  // ==========================================================

  const handleZoom = useCallback(
    (zoom: number) => {
      store.setCamera({
        zoom: Math.min(5, Math.max(0.1, zoom)),
      });
    },
    [store],
  );

  // ==========================================================
  // OBJECT MANIPULATION
  // ==========================================================

  const handleUpdateSelectedObjects = useCallback(
    async (
      updater: (object: SceneObject) => SceneObject,
    ) => {
      if (!manifest) return;

      for (const id of selectedObjectIds) {
        const object = manifest.objects[id];

        if (!object || object.locked) continue;

        const after = updater(object);

        if (after === object) continue;

        const patch: CommandPatch = {
          type: "UpdateObject",
          objectId: id,
          before: object,
          after,
        };

        await store.applyPatch(patch);
      }
    },
    [manifest, selectedObjectIds, store],
  );

  const handleOpacityChange = useCallback(
    async (opacity: number) => {
      await handleUpdateSelectedObjects((object) => ({
        ...object,
        opacity,
      }));
    },
    [handleUpdateSelectedObjects],
  );

  const handleLockToggle = useCallback(async () => {
    if (!manifest) return;

    for (const object of selectedObjects) {
      const after: SceneObject = {
        ...object,
        locked: !object.locked,
      };

      await store.applyPatch({
        type: "UpdateObject",
        objectId: object.id,
        before: object,
        after,
      });
    }
  }, [manifest, selectedObjects, store]);

  const handleDuplicate = useCallback(async () => {
    if (!manifest) return;

    const duplicates: string[] = [];

    for (const object of selectedObjects) {
      if (object.locked) continue;

      const duplicate: SceneObject = structuredClone(object);
      duplicate.id = crypto.randomUUID();
      duplicate.transform.x += 16;
      duplicate.transform.y += 16;
      duplicate.zIndex += 1;

      await store.applyPatch({
        type: "AddObject",
        object: duplicate,
      });

      duplicates.push(duplicate.id);
    }

    if (duplicates.length > 0) {
      store.selectObjects(duplicates);
      store.notify(
        `${duplicates.length} object${duplicates.length > 1 ? "s" : ""} duplicated`,
      );
    }
  }, [manifest, selectedObjects, store]);

  const handleDelete = useCallback(async () => {
    if (!manifest) return;

    const deletable = selectedObjects.filter(
      (object) => !object.locked,
    );

    for (const object of deletable) {
      await store.applyPatch({
        type: "DeleteObject",
        object,
      });
    }

    store.clearSelection();

    if (deletable.length > 0) {
      store.notify(
        `${deletable.length} object${deletable.length > 1 ? "s" : ""} deleted`,
      );
    }
  }, [manifest, selectedObjects, store]);

  const handleZOrder = useCallback(
    async (direction: "front" | "back") => {
      if (!manifest) return;

      const sorted = [...selectedObjects].sort(
        (a, b) =>
          direction === "front"
            ? a.zIndex - b.zIndex
            : b.zIndex - a.zIndex,
      );

      const maxZ = Math.max(
        0,
        ...Object.values(manifest.objects)
          .filter(
            (object) =>
              object.pageId === activePageId &&
              object.layerId === activeLayerId,
          )
          .map((object) => object.zIndex),
      );

      const minZ = Math.min(
        0,
        ...Object.values(manifest.objects)
          .filter(
            (object) =>
              object.pageId === activePageId &&
              object.layerId === activeLayerId,
          )
          .map((object) => object.zIndex),
      );

      let nextZ =
        direction === "front" ? maxZ + 1 : minZ - sorted.length;

      for (const object of sorted) {
        if (object.locked) continue;

        const after: SceneObject = {
          ...object,
          zIndex: nextZ++,
        };

        await store.applyPatch({
          type: "UpdateObject",
          objectId: object.id,
          before: object,
          after,
        });
      }
    },
    [
      manifest,
      selectedObjects,
      activePageId,
      activeLayerId,
      store,
    ],
  );

  // ==========================================================
  // KEYBOARD SHORTCUTS
  // ==========================================================

  useEffect(() => {
    const handleKeyDown = (event: KeyboardEvent) => {
      const target = event.target as HTMLElement | null;

      const isEditing =
        target instanceof HTMLInputElement ||
        target instanceof HTMLTextAreaElement ||
        target instanceof HTMLSelectElement ||
        target?.isContentEditable;

      if (isEditing) return;

      const modifier = event.ctrlKey || event.metaKey;

      if (modifier && event.key.toLowerCase() === "s") {
        event.preventDefault();
        void handleSaveDocument();
        return;
      }

      if (modifier && event.key.toLowerCase() === "z") {
        event.preventDefault();

        if (event.shiftKey) {
          void handleRedo();
        } else {
          void handleUndo();
        }

        return;
      }

      if (modifier && event.key.toLowerCase() === "y") {
        event.preventDefault();
        void handleRedo();
        return;
      }

      if (modifier && event.key.toLowerCase() === "d") {
        event.preventDefault();
        void handleDuplicate();
        return;
      }

      if (
        event.key === "Delete" ||
        event.key === "Backspace"
      ) {
        if (selectedObjectIds.length > 0) {
          event.preventDefault();
          void handleDelete();
        }

        return;
      }

      if (modifier || event.altKey) return;

      const key = event.key.toUpperCase();

      const matchingTool = TOOLS.find(
        (tool) => tool.shortcut === key,
      );

      if (matchingTool) {
        event.preventDefault();
        toolMachine.setTool(matchingTool.id);
        if (matchingTool.id === "latex") {
          store.openLatexStudio();
        }
      }

      if (event.code === "Space") {
        event.preventDefault();
        toolMachine.beginTemporaryPan();
      }

      if (key === "Z" && !event.repeat) {
        store.toggleZenMode();
      }
    };

    const handleKeyUp = (event: KeyboardEvent) => {
      if (event.code === "Space") {
        toolMachine.endTemporaryPan();
      }
    };

    window.addEventListener("keydown", handleKeyDown);
    window.addEventListener("keyup", handleKeyUp);

    return () => {
      window.removeEventListener("keydown", handleKeyDown);
      window.removeEventListener("keyup", handleKeyUp);
    };
  }, [
    handleSaveDocument,
    handleUndo,
    handleRedo,
    handleDuplicate,
    handleDelete,
    selectedObjectIds.length,
    store,
  ]);

  // ==========================================================
  // TOOL SWITCHER
  // ==========================================================

  const handleToolSelect = useCallback(
    (tool: ToolId) => {
      toolMachine.setTool(tool);

      if (tool === "latex") {
        store.openLatexStudio();
      }
    },
    [store],
  );

  // ==========================================================
  // ZEN MODE
  // ==========================================================

  if (zenMode) {
    return (
      <button
        type="button"
        title="Exit Zen mode (Z)"
        onClick={store.toggleZenMode}
        className="fixed right-4 top-4 z-[200] flex items-center gap-2 rounded-full border px-3 py-2 text-xs shadow-lg backdrop-blur-xl transition-all hover:scale-105"
        style={{
          background: "var(--bg-elevated)",
          borderColor: "var(--border-subtle)",
          color: "var(--text-secondary)",
        }}
      >
        <Maximize2 size={13} />
        Exit Zen
      </button>
    );
  }

  // ==========================================================
  // CONTEXTUAL SUB-BAR
  // ==========================================================

  const renderShapeModeSwitch = () => (
    <div
      className="flex items-center rounded-lg border p-0.5"
      style={{ borderColor: "var(--border-subtle)" }}
    >
      {SHAPE_MODES.map((mode) => (
        <button
          key={mode.value}
          type="button"
          title={`${mode.label} — ${mode.hint}`}
          onClick={() => toolMachine.setShapeAssistMode(mode.value)}
          className="rounded-md px-2.5 py-1 text-xs font-medium transition-colors"
          style={{
            background:
              toolState.shapeAssistMode === mode.value
                ? "var(--accent-muted)"
                : "transparent",
            color:
              toolState.shapeAssistMode === mode.value
                ? "var(--accent-primary)"
                : "var(--text-secondary)",
          }}
        >
          {mode.label}
        </button>
      ))}
    </div>
  );

  const renderBrushControls = () => (
    <>
      <div className="flex items-center gap-2">
        <Palette
          size={14}
          style={{ color: "var(--text-secondary)" }}
        />

        <div className="flex items-center gap-2">
          {COLORS.map((color) => (
            <ColorSwatch
              key={color}
              color={color}
              selected={
                activeBrush.color.toUpperCase() ===
                color.toUpperCase()
              }
              onClick={() =>
                activeBrushUpdater({ color })
              }
            />
          ))}
        </div>
      </div>

      <Divider />

      <SliderControl
        label="Width"
        value={activeBrush.baseWidthPt}
        min={0.2}
        max={24}
        step={0.1}
        suffix="pt"
        onChange={(value) =>
          activeBrushUpdater({ baseWidthPt: value })
        }
      />

      <Divider />

      <SelectControl
        label="Stroke style"
        value={activeBrush.styleMode}
        options={STYLE_MODES.map((mode) => mode.value)}
        onChange={(value) =>
          activeBrushUpdater({
            styleMode: value as InkStyleMode,
          })
        }
      />

      {activeTool === "pen" && (
        <>
          <Divider />
          {renderShapeModeSwitch()}
        </>
      )}

      <Divider />

      <SliderControl
        label="Stabilization"
        value={activeBrush.stabilization}
        min={0}
        max={1}
        step={0.01}
        onChange={(value) =>
          activeBrushUpdater({ stabilization: value })
        }
      />

      <Divider />

      <ToggleButton
        active={activeBrush.realisticInk}
        onClick={() =>
          activeBrushUpdater({
            realisticInk: !activeBrush.realisticInk,
          })
        }
        label="Realistic ink"
        icon={Activity}
      />

      {activeTool === "highlighter" && (
        <>
          <Divider />

          <SliderControl
            label="Opacity"
            value={activeBrush.opacity}
            min={0.05}
            max={1}
            step={0.01}
            onChange={(value) =>
              activeBrushUpdater({ opacity: value })
            }
          />
        </>
      )}
    </>
  );

  const renderEraserControls = () => (
    <>
      <Eraser
        size={15}
        style={{ color: "var(--text-secondary)" }}
      />

      <SliderControl
        label="Radius"
        value={toolState.eraserRadiusPt}
        min={1}
        max={80}
        step={1}
        suffix="pt"
        onChange={(value) =>
          toolMachine.setEraser(value, toolState.eraserMode)
        }
      />

      <Divider />

      <div
        className="flex items-center rounded-lg border p-0.5"
        style={{ borderColor: "var(--border-subtle)" }}
      >
        {(["stroke", "point"] as const).map((mode) => (
          <button
            key={mode}
            type="button"
            title={`Erase entire ${mode}`}
            onClick={() =>
              toolMachine.setEraser(
                toolState.eraserRadiusPt,
                mode,
              )
            }
            className="rounded-md px-3 py-1.5 text-xs capitalize transition-colors"
            style={{
              background:
                toolState.eraserMode === mode
                  ? "var(--accent-muted)"
                  : "transparent",
              color:
                toolState.eraserMode === mode
                  ? "var(--accent-primary)"
                  : "var(--text-secondary)",
            }}
          >
            {mode}
          </button>
        ))}
      </div>
    </>
  );

  const renderShapeControls = () => (
    <>
      {/* Shape Picker: Rectangle, Square, Circle, Oval, Triangle, Diamond, Arrow, Line */}
      <div
        className="flex items-center gap-0.5 rounded-lg border p-0.5"
        style={{ borderColor: "var(--border-subtle)" }}
      >
        {SHAPE_KINDS.map((item) => {
          const Icon = item.icon;
          const isSelected = selectedShapeKind === item.value;
          return (
            <button
              key={item.value}
              type="button"
              title={item.label}
              aria-label={item.label}
              onClick={() => updateShapeConfig({ kind: item.value })}
              className="flex h-7 w-7 items-center justify-center rounded-md transition-colors hover:bg-white/10"
              style={{
                background: isSelected ? "var(--accent-muted)" : "transparent",
                color: isSelected ? "var(--accent-primary)" : "var(--text-secondary)",
              }}
            >
              <Icon size={15} strokeWidth={2} />
            </button>
          );
        })}
      </div>

      <Divider />

      {/* Stroke Color Swatches */}
      <div className="flex items-center gap-1.5">
        <span
          className="text-xs"
          style={{ color: "var(--text-secondary)" }}
        >
          Stroke
        </span>
        {COLORS.slice(0, 8).map((color) => (
          <ColorSwatch
            key={color}
            color={color}
            selected={
              toolState.brush.color.toUpperCase() === color.toUpperCase()
            }
            onClick={() => updateShapeConfig({ strokeColor: color })}
          />
        ))}
      </div>

      <Divider />

      {/* Fill Toggle (Transparent vs Translucent Tint) */}
      <button
        type="button"
        title="Toggle translucent shape fill"
        onClick={() =>
          updateShapeConfig({
            fillColor:
              shapeFillColor === "transparent"
                ? `${toolState.brush.color}24`
                : "transparent",
          })
        }
        className="flex h-7 items-center gap-1.5 rounded-lg border px-2.5 text-xs transition-colors"
        style={{
          background:
            shapeFillColor !== "transparent"
              ? "var(--accent-muted)"
              : "var(--bg-elevated)",
          borderColor:
            shapeFillColor !== "transparent"
              ? "var(--accent-primary)"
              : "var(--border-subtle)",
          color:
            shapeFillColor !== "transparent"
              ? "var(--accent-primary)"
              : "var(--text-secondary)",
        }}
      >
        Fill: {shapeFillColor === "transparent" ? "None" : "Tint"}
      </button>

      <Divider />

      {/* 3-Mode Shape Recognition: Manual / Assisted / Intelligent */}
      {renderShapeModeSwitch()}
    </>
  );

  const renderConnectorControls = () => (
    <>
      <Workflow
        size={15}
        style={{ color: "var(--text-secondary)" }}
      />

      <span
        className="text-xs"
        style={{ color: "var(--text-secondary)" }}
      >
        Drag object to object
      </span>

      <Divider />

      <SelectControl
        label="Connector routing"
        value={toolState.connector.routing}
        options={CONNECTOR_ROUTING}
        onChange={(value) =>
          toolMachine.updateConnector({
            routing: value as ConnectorConfig["routing"],
          })
        }
      />

      <Divider />

      <ToggleButton
        active={toolState.connector.dashed}
        onClick={() =>
          toolMachine.updateConnector({
            dashed: !toolState.connector.dashed,
          })
        }
        label="Dashed"
        icon={Slash}
      />

      <Divider />

      <SelectControl
        label="Connector end marker"
        value={toolState.connector.endMarker}
        options={CONNECTOR_MARKERS}
        onChange={(value) =>
          toolMachine.updateConnector({
            endMarker:
              value as ConnectorConfig["endMarker"],
          })
        }
      />

      <Divider />

      <ColorSwatch
        color={toolState.connector.strokeColor}
        selected
        onClick={() => setShowColorPicker((value) => !value)}
      />

      {showColorPicker && (
        <div
          className="absolute bottom-12 left-4 z-[150] flex gap-2 rounded-xl border p-3 shadow-xl"
          style={{
            background: "var(--bg-elevated)",
            borderColor: "var(--border-subtle)",
          }}
        >
          {COLORS.map((color) => (
            <ColorSwatch
              key={color}
              color={color}
              selected={
                color === toolState.connector.strokeColor
              }
              onClick={() => {
                toolMachine.updateConnector({
                  strokeColor: color,
                });
                setShowColorPicker(false);
              }}
            />
          ))}
        </div>
      )}
    </>
  );

  const renderNodeOrFrameHint = () => (
    <div className="flex items-center gap-2 text-xs" style={{ color: "var(--text-secondary)" }}>
      {activeTool === "node" ? (
        <>
          <StickyNote size={14} style={{ color: "var(--accent-primary)" }} />
          <span>Click anywhere on a sheet to place a macOS / ComfyUI / Lo-Fi note card (double-click to edit)</span>
        </>
      ) : (
        <>
          <Frame size={14} style={{ color: "var(--accent-primary)" }} />
          <span>Drag a box around items on a sheet to group them inside a named Frame</span>
        </>
      )}
    </div>
  );

  const renderSelectionControls = () => {
    if (selectedObjects.length === 0) return null;

    const allLocked = selectedObjects.every(
      (object) => object.locked,
    );

    const averageOpacity =
      selectedObjects.reduce(
        (total, object) => total + object.opacity,
        0,
      ) / selectedObjects.length;

    return (
      <>
        {hasContextualControls && <Divider />}

        <span
          className="whitespace-nowrap text-xs"
          style={{ color: "var(--text-secondary)" }}
        >
          {selectedObjects.length} selected
        </span>

        <Divider />

        <SliderControl
          label="Opacity"
          value={averageOpacity}
          min={0}
          max={1}
          step={0.01}
          onChange={handleOpacityChange}
        />

        <Divider />

        <ToggleButton
          active={allLocked}
          onClick={handleLockToggle}
          label={allLocked ? "Unlock" : "Lock"}
          icon={allLocked ? LockOpen : Lock}
        />

        <Divider />

        <ActionButton
          icon={Copy}
          label="Duplicate selected (Ctrl+D)"
          tooltipPlacement="top"
          onClick={() => void handleDuplicate()}
        />

        <ActionButton
          icon={ArrowUpToLine}
          label="Bring to front"
          tooltipPlacement="top"
          onClick={() => void handleZOrder("front")}
        />

        <ActionButton
          icon={ArrowDownToLine}
          label="Send to back"
          tooltipPlacement="top"
          onClick={() => void handleZOrder("back")}
        />

        <ActionButton
          icon={Trash2}
          label="Delete selected objects (Del)"
          tooltipPlacement="top"
          onClick={() => void handleDelete()}
          danger
        />
      </>
    );
  };

  const renderContextualControls = () => {
    switch (activeTool) {
      case "pen":
      case "highlighter":
        return renderBrushControls();

      case "eraser":
        return renderEraserControls();

      case "shape":
        return renderShapeControls();

      case "connector":
        return renderConnectorControls();

      case "node":
      case "frame":
        return renderNodeOrFrameHint();

      default:
        return null;
    }
  };

  const hasContextualControls = [
    "pen",
    "highlighter",
    "eraser",
    "shape",
    "connector",
    "node",
    "frame",
  ].includes(activeTool);

  // ==========================================================
  // RENDER
  // ==========================================================

  return (
    <>
      {/* ======================================================
          TOP DOCUMENT BAR
          ====================================================== */}

      <header
        className="fixed left-0 right-0 top-0 z-[100] flex min-h-[2.875rem] items-center justify-between border-b px-3 py-1"
        style={{
          background: "var(--bg-surface)",
          borderColor: "var(--border-subtle)",
        }}
      >
        {/* LEFT: BRAND AND DOCUMENT TITLE */}

        <div className="flex min-w-0 items-center gap-3">
          <div
            className="flex h-7 w-7 shrink-0 items-center justify-center rounded-lg"
            style={{
              background:
                "linear-gradient(135deg, #7770E8, #A58CFF)",
            }}
          >
            <Sparkles size={16} color="#FFFFFF" />
          </div>

          <div className="flex min-w-0 flex-col">
            <span
              className="truncate text-xs font-semibold"
              style={{ color: "var(--text-primary)" }}
            >
              {manifest?.title || "Luminar Canvas"}
            </span>

            <span
              className="text-[0.65rem]"
              style={{ color: "var(--text-secondary)" }}
            >
              {dirty ? "Unsaved changes" : "All changes saved"}
            </span>
          </div>

          <Divider />

          <div className="flex items-center gap-0.5">
            <ActionButton
              icon={FilePlus2}
              label="New document"
              onClick={() => void handleNewDocument()}
            />

            <ActionButton
              icon={FileText}
              label="Open .luminar project or PDF"
              onClick={() => void handleOpenDocument()}
            />

            <ActionButton
              icon={FileUp}
              label="Import PDF pages into document"
              onClick={() => void handleImportPDF()}
            />

            <ActionButton
              icon={Save}
              label="Save document (Ctrl+S)"
              onClick={() => void handleSaveDocument()}
              disabled={!manifest}
              active={dirty}
            />

            <ActionButton
              icon={Download}
              label="Export document as PDF"
              onClick={() => void handleExportPDF()}
              disabled={!manifest || isExporting}
            />
          </div>

          <Divider />

          <div className="flex items-center gap-0.5">
            <ActionButton
              icon={Undo2}
              label="Undo (Ctrl+Z)"
              onClick={() => void handleUndo()}
              disabled={!canUndo}
            />

            <ActionButton
              icon={Redo2}
              label="Redo (Ctrl+Shift+Z)"
              onClick={() => void handleRedo()}
              disabled={!canRedo}
            />
          </div>
        </div>

        {/* RIGHT: ZOOM, SETTINGS AND VIEW CONTROLS */}

        <div className="flex shrink-0 items-center gap-2">
          <div className="flex items-center gap-1">
            <ActionButton
              icon={ZoomOut}
              label="Zoom out"
              onClick={() =>
                handleZoom(camera.zoom / 1.2)
              }
            />

            <select
              aria-label="Zoom percentage"
              title="Select canvas zoom level"
              value={
                ZOOM_PRESETS.includes(camera.zoom)
                  ? String(camera.zoom)
                  : "custom"
              }
              onChange={(event) => {
                if (event.target.value !== "custom") {
                  handleZoom(Number(event.target.value));
                }
              }}
              className="h-7 min-w-[4.5rem] rounded-md border px-2 text-center text-xs outline-none"
              style={{
                background: "var(--bg-elevated)",
                borderColor: "var(--border-subtle)",
                color: "var(--text-primary)",
              }}
            >
              {!ZOOM_PRESETS.includes(camera.zoom) && (
                <option value="custom">
                  {zoomPercentage}%
                </option>
              )}

              {ZOOM_PRESETS.map((zoom) => (
                <option key={zoom} value={zoom}>
                  {Math.round(zoom * 100)}%
                </option>
              ))}
            </select>

            <ActionButton
              icon={ZoomIn}
              label="Zoom in"
              onClick={() =>
                handleZoom(camera.zoom * 1.2)
              }
            />
          </div>

          <Divider />

          <ActionButton
            icon={layerPanelOpen ? PanelRight : Layers}
            label="Toggle pages & layers panel"
            active={layerPanelOpen}
            onClick={store.toggleLayerPanel}
          />

          <ActionButton
            icon={Settings}
            label="Workspace & font size settings"
            active={settingsModalOpen}
            onClick={() => store.toggleSettingsModal()}
          />

          <ActionButton
            icon={Maximize2}
            label="Enter Zen mode (Z)"
            onClick={store.toggleZenMode}
          />
        </div>
      </header>

      {/* ======================================================
          SETTINGS MODAL (GLOBAL FONT SCALING)
          ====================================================== */}

      {settingsModalOpen && (
        <div
          className="fixed inset-0 z-[300] flex items-center justify-center bg-black/50 backdrop-blur-sm"
          onClick={() => store.toggleSettingsModal(false)}
        >
          <div
            className="w-full max-w-md rounded-2xl border p-5 shadow-2xl"
            style={{
              background: "var(--bg-elevated)",
              borderColor: "var(--border-subtle)",
              color: "var(--text-primary)",
            }}
            onClick={(event) => event.stopPropagation()}
          >
            <div className="mb-4 flex items-center justify-between">
              <div className="flex items-center gap-2">
                <Settings
                  size={18}
                  style={{ color: "var(--accent-primary)" }}
                />
                <h2 className="text-base font-semibold">
                  Workspace Settings
                </h2>
              </div>

              <button
                type="button"
                title="Close settings"
                aria-label="Close settings"
                onClick={() => store.toggleSettingsModal(false)}
                className="rounded-lg p-1.5 transition-colors hover:bg-white/10"
                style={{ color: "var(--text-secondary)" }}
              >
                <X size={16} />
              </button>
            </div>

            <div className="space-y-4">
              <div>
                <div className="mb-2 flex items-center justify-between">
                  <label
                    htmlFor="ui-font-scale-slider"
                    className="text-sm font-medium"
                  >
                    Global Interface Font Size
                  </label>
                  <span
                    className="rounded-md px-2 py-0.5 font-mono text-xs font-semibold"
                    style={{
                      background: "var(--accent-muted)",
                      color: "var(--accent-primary)",
                    }}
                  >
                    {uiFontScale}%
                  </span>
                </div>

                <p
                  className="mb-3 text-xs"
                  style={{ color: "var(--text-secondary)" }}
                >
                  Scales all menus, toolbars, panels, labels, and dialogs across the entire application.
                </p>

                <input
                  id="ui-font-scale-slider"
                  type="range"
                  min={85}
                  max={150}
                  step={5}
                  value={uiFontScale}
                  onChange={(event) =>
                    store.setUiFontScale(Number(event.target.value))
                  }
                  className="h-1.5 w-full cursor-pointer appearance-none rounded-full accent-[var(--accent-primary)]"
                  style={{ background: "var(--border-subtle)" }}
                />

                <div className="mt-3 flex flex-wrap items-center gap-2">
                  {FONT_SCALE_PRESETS.map((preset) => (
                    <button
                      key={preset}
                      type="button"
                      onClick={() => store.setUiFontScale(preset)}
                      className="rounded-lg border px-2.5 py-1 text-xs font-medium transition-colors"
                      style={{
                        background:
                          uiFontScale === preset
                            ? "var(--accent-muted)"
                            : "var(--bg-surface)",
                        borderColor:
                          uiFontScale === preset
                            ? "var(--accent-primary)"
                            : "var(--border-subtle)",
                        color:
                          uiFontScale === preset
                            ? "var(--accent-primary)"
                            : "var(--text-secondary)",
                      }}
                    >
                      {preset}%
                    </button>
                  ))}

                  <button
                    type="button"
                    title="Reset font scale to 100%"
                    onClick={() => store.setUiFontScale(100)}
                    className="ml-auto flex items-center gap-1 rounded-lg border px-2.5 py-1 text-xs transition-colors hover:bg-white/5"
                    style={{
                      borderColor: "var(--border-subtle)",
                      color: "var(--text-secondary)",
                    }}
                  >
                    <RotateCcw size={12} />
                    Reset
                  </button>
                </div>
              </div>
            </div>
          </div>
        </div>
      )}

      {/* ======================================================
          BOTTOM TOOL DOCK
          ====================================================== */}

      <div
        className="gpu-layer fixed bottom-5 left-1/2 z-[100] flex -translate-x-1/2 flex-col items-center gap-2"
        style={{
          willChange: "transform, opacity",
        }}
      >
        {/* CONTEXTUAL SUB-BAR */}

        <div
          className="flex max-w-[calc(100vw-2rem)] items-center gap-3 overflow-x-auto rounded-xl border px-3 py-2 shadow-xl backdrop-blur-xl"
          style={{
            background: "var(--bg-elevated)",
            borderColor: "var(--border-subtle)",
            boxShadow: "var(--toolbar-shadow)",
            opacity:
              hasContextualControls ||
              selectedObjects.length > 0
                ? 1
                : 0,
            pointerEvents:
              hasContextualControls ||
              selectedObjects.length > 0
                ? "auto"
                : "none",
            transform:
              hasContextualControls ||
              selectedObjects.length > 0
                ? "translateY(0)"
                : "translateY(6px)",
            transition:
              "opacity 120ms ease, transform 120ms ease",
            scrollbarWidth: "none",
          }}
        >
          {renderContextualControls()}
          {renderSelectionControls()}
        </div>

        {/* PRIMARY TOOL SWITCHER */}

        <div
          className="flex items-center gap-1 rounded-2xl border p-2 shadow-2xl backdrop-blur-xl"
          style={{
            background: "var(--bg-elevated)",
            borderColor: "var(--border-subtle)",
            boxShadow: "var(--toolbar-shadow)",
          }}
        >
          {TOOLS.map((tool, index) => (
            <div key={tool.id} className="flex items-center gap-1">
              {index === 4 || index === 7 || index === 10 ? (
                <Divider />
              ) : null}

              <ToolButton
                tool={tool}
                active={activeTool === tool.id}
                onClick={() => handleToolSelect(tool.id)}
              />
            </div>
          ))}
        </div>
      </div>

      {/* ======================================================
          DOCUMENT STATUS
          ====================================================== */}

      <div
        className="fixed bottom-2 left-3 z-[80] flex items-center gap-2 text-xs"
        style={{ color: "var(--text-secondary)" }}
      >
        {activePage && (
          <span>
            Page {activePage.index + 1}
          </span>
        )}

        {activeLayer && (
          <>
            <span className="opacity-40">/</span>
            <span>{activeLayer.name}</span>
          </>
        )}

        {selectedObjects.length > 0 && (
          <>
            <span className="opacity-40">/</span>
            <span>
              {selectedObjects.length} object
              {selectedObjects.length !== 1 ? "s" : ""}
            </span>
          </>
        )}
      </div>
    </>
  );
}

