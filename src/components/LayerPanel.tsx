import { useCallback, useMemo, useRef, useState } from "react";
import {
  Eye,
  EyeOff,
  Lock,
  Unlock,
  Plus,
  Trash2,
  ChevronUp,
  ChevronDown,
  Layers,
  Pencil,
  Check,
  X,
  FileText,
  FilePlus2,
  GripVertical,
} from "lucide-react";

import {
  useLuminarStore,
  type LayerNode,
  type PageNode,
} from "../state/store";

// ============================================================
// TYPES
// ============================================================

interface LayerItemProps {
  layer: LayerNode;
  index: number;
  totalLayers: number;
  isActive: boolean;
  onSelect: () => void;
  onVisibilityToggle: () => void;
  onLockToggle: () => void;
  onOpacityPreview: (opacity: number) => void;
  onOpacityCommit: (opacity: number) => void;
  onRename: (name: string) => void;
  onMoveUp: () => void;
  onMoveDown: () => void;
  onDelete: () => void;
}

interface LayerActionButtonProps {
  icon: typeof Eye;
  label: string;
  onClick: (event: React.MouseEvent<HTMLButtonElement>) => void;
  disabled?: boolean;
  danger?: boolean;
}

// ============================================================
// SMALL COMPONENTS
// ============================================================

function LayerActionButton({
  icon: Icon,
  label,
  onClick,
  disabled = false,
  danger = false,
}: LayerActionButtonProps) {
  return (
    <button
      type="button"
      title={label}
      aria-label={label}
      disabled={disabled}
      onClick={onClick}
      className="group relative flex h-7 w-7 items-center justify-center rounded-md transition-colors hover:bg-white/10 disabled:cursor-not-allowed disabled:opacity-25"
      style={{
        color: danger ? "#EF6464" : "var(--text-secondary)",
      }}
    >
      <Icon size={14} strokeWidth={1.9} />

      <span
        role="tooltip"
        className="pointer-events-none absolute -top-8 right-0 z-[250] whitespace-nowrap rounded-md border px-2 py-0.5 text-[0.68rem] font-medium opacity-0 shadow-lg transition-opacity duration-100 group-hover:opacity-100"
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

// ============================================================
// INDIVIDUAL LAYER ITEM
// ============================================================

function LayerItem({
  layer,
  index,
  totalLayers,
  isActive,
  onSelect,
  onVisibilityToggle,
  onLockToggle,
  onOpacityPreview,
  onOpacityCommit,
  onRename,
  onMoveUp,
  onMoveDown,
  onDelete,
}: LayerItemProps) {
  const [editing, setEditing] = useState(false);
  const [draftName, setDraftName] = useState(layer.name);

  const beginRename = () => {
    if (layer.isProtectedBase) return;
    setDraftName(layer.name);
    setEditing(true);
  };

  const commitRename = () => {
    const normalized = draftName.trim();
    if (normalized && normalized !== layer.name) {
      onRename(normalized);
    }
    setEditing(false);
  };

  const cancelRename = () => {
    setDraftName(layer.name);
    setEditing(false);
  };

  return (
    <div
      className="group relative rounded-xl border transition-all duration-150"
      style={{
        background: isActive
          ? "var(--accent-muted)"
          : "var(--bg-surface)",
        borderColor: isActive
          ? "var(--accent-primary)"
          : "var(--border-subtle)",
        opacity: layer.visible ? 1 : 0.65,
      }}
    >
      {/* MAIN LAYER ROW */}
      <div
        className="flex min-h-[2.85rem] cursor-pointer items-center gap-2 px-2.5"
        onClick={() => {
          if (!editing) onSelect();
        }}
      >
        <GripVertical
          size={14}
          className="shrink-0"
          style={{ color: "var(--text-secondary)", opacity: 0.45 }}
        />

        <div
          className="flex h-7 w-7 shrink-0 items-center justify-center rounded-lg"
          style={{
            background: layer.isProtectedBase
              ? "rgba(59, 130, 246, 0.14)"
              : "var(--bg-elevated)",
            color: layer.isProtectedBase
              ? "#60A5FA"
              : isActive
                ? "var(--accent-primary)"
                : "var(--text-secondary)",
          }}
        >
          {layer.isProtectedBase ? (
            <FileText size={15} />
          ) : (
            <Layers size={15} />
          )}
        </div>

        {/* NAME AND METADATA */}
        <div className="flex min-w-0 flex-1 flex-col justify-center gap-0.5">
          {editing ? (
            <div
              className="flex items-center gap-1"
              onClick={(event) => event.stopPropagation()}
            >
              <input
                autoFocus
                value={draftName}
                onChange={(event) => setDraftName(event.target.value)}
                onKeyDown={(event) => {
                  if (event.key === "Enter") commitRename();
                  if (event.key === "Escape") cancelRename();
                }}
                onBlur={commitRename}
                className="h-6 min-w-0 w-full rounded-md border px-1.5 text-xs outline-none"
                style={{
                  background: "var(--bg-elevated)",
                  borderColor: "var(--accent-primary)",
                  color: "var(--text-primary)",
                }}
              />

              <button
                type="button"
                onMouseDown={(event) => event.preventDefault()}
                onClick={commitRename}
                className="text-emerald-400"
                title="Confirm rename"
              >
                <Check size={13} />
              </button>

              <button
                type="button"
                onMouseDown={(event) => event.preventDefault()}
                onClick={cancelRename}
                style={{ color: "var(--text-secondary)" }}
                title="Cancel rename"
              >
                <X size={13} />
              </button>
            </div>
          ) : (
            <div
              className="flex min-w-0 items-center gap-1.5"
              onDoubleClick={(event) => {
                event.stopPropagation();
                beginRename();
              }}
              title={
                layer.isProtectedBase
                  ? "Imported PDF background (draw on an annotation layer above)"
                  : "Double-click to rename layer"
              }
            >
              <span
                className="truncate text-xs font-medium"
                style={{ color: "var(--text-primary)" }}
              >
                {layer.name}
              </span>

              {layer.isProtectedBase && (
                <span
                  className="shrink-0 rounded px-1.5 py-0.5 text-[0.6rem] font-semibold uppercase tracking-wide"
                  style={{
                    background: "rgba(59, 130, 246, 0.14)",
                    color: "#60A5FA",
                  }}
                >
                  PDF Base
                </span>
              )}
            </div>
          )}

          <div
            className="flex items-center gap-2 text-[0.65rem]"
            style={{ color: "var(--text-secondary)" }}
          >
            <span>
              {layer.isProtectedBase
                ? "Background sheet"
                : `${layer.objectOrder.length} ${layer.objectOrder.length === 1 ? "item" : "items"}`}
            </span>

            <span className="opacity-40">•</span>

            <span>{Math.round(layer.opacity * 100)}%</span>

            {!layer.visible && (
              <>
                <span className="opacity-40">•</span>
                <span>Hidden</span>
              </>
            )}
          </div>
        </div>

        {/* VISIBILITY */}
        <LayerActionButton
          icon={layer.visible ? Eye : EyeOff}
          label={layer.visible ? "Hide layer" : "Show layer"}
          onClick={(event) => {
            event.stopPropagation();
            onVisibilityToggle();
          }}
        />

        {/* LOCK */}
        {!layer.isProtectedBase && (
          <LayerActionButton
            icon={layer.locked ? Lock : Unlock}
            label={layer.locked ? "Unlock layer" : "Lock layer"}
            onClick={(event) => {
              event.stopPropagation();
              onLockToggle();
            }}
          />
        )}
      </div>

      {/* LAYER CONTROLS */}
      <div
        className="flex items-center justify-between gap-2 border-t px-3 py-1.5"
        style={{ borderColor: "var(--border-subtle)" }}
        onClick={(event) => event.stopPropagation()}
      >
        <div className="flex flex-1 items-center gap-2">
          <span
            className="shrink-0 text-[0.65rem]"
            style={{ color: "var(--text-secondary)" }}
          >
            Opacity
          </span>

          <input
            type="range"
            min={0}
            max={1}
            step={0.01}
            value={layer.opacity}
            onChange={(event) => onOpacityPreview(Number(event.target.value))}
            onPointerUp={(event) =>
              onOpacityCommit(Number((event.target as HTMLInputElement).value))
            }
            onKeyUp={(event) =>
              onOpacityCommit(Number((event.target as HTMLInputElement).value))
            }
            aria-label={`${layer.name} opacity`}
            className="h-1 min-w-0 flex-1 cursor-pointer appearance-none rounded-full accent-[var(--accent-primary)]"
            style={{ background: "var(--border-subtle)" }}
          />

          <span
            className="w-8 text-right font-mono text-[0.65rem]"
            style={{ color: "var(--text-secondary)" }}
          >
            {Math.round(layer.opacity * 100)}%
          </span>
        </div>

        {!layer.isProtectedBase && (
          <div className="flex items-center gap-0.5">
            <LayerActionButton
              icon={ChevronUp}
              label="Move layer up"
              disabled={index === 0}
              onClick={(event) => {
                event.stopPropagation();
                onMoveUp();
              }}
            />

            <LayerActionButton
              icon={ChevronDown}
              label="Move layer down"
              disabled={index === totalLayers - 1}
              onClick={(event) => {
                event.stopPropagation();
                onMoveDown();
              }}
            />

            <LayerActionButton
              icon={Pencil}
              label="Rename layer"
              onClick={(event) => {
                event.stopPropagation();
                beginRename();
              }}
            />

            <LayerActionButton
              icon={Trash2}
              label="Delete layer"
              danger
              onClick={(event) => {
                event.stopPropagation();
                onDelete();
              }}
            />
          </div>
        )}
      </div>

      {/* ACTIVE INDICATOR */}
      {isActive && !layer.isProtectedBase && (
        <div
          className="absolute bottom-2 left-0 top-2 w-[2.5px] rounded-r"
          style={{ background: "var(--accent-primary)" }}
        />
      )}
    </div>
  );
}

// ============================================================
// MAIN LAYER PANEL
// ============================================================

export default function LayerPanel() {
  const {
    manifest,
    activePageId,
    activeLayerId,
    layerPanelOpen,
    zenMode,
    selectedObjectIds,
    setActivePage,
    setActiveLayer,
    toggleLayerPanel,
    applyPatch,
    notify,
  } = useLuminarStore();

  const [showAddMenu, setShowAddMenu] = useState(false);
  const opacityBeforeDragRef = useRef<Record<string, LayerNode>>({});

  // ==========================================================
  // PAGE AND LAYER DATA
  // ==========================================================

  const pages = useMemo(() => {
    if (!manifest) return [];
    return manifest.pageOrder
      .map((pid) => manifest.pages[pid])
      .filter((p): p is PageNode => !!p);
  }, [manifest]);

  const activePage = useMemo(() => {
    if (!manifest || !activePageId) return null;
    return manifest.pages[activePageId] ?? null;
  }, [manifest, activePageId]);

  const orderedLayers = useMemo(() => {
    if (!manifest || !activePage) return [];
    return [...activePage.layerOrder]
      .reverse()
      .map((layerId) => manifest.layers[layerId])
      .filter(
        (layer): layer is LayerNode =>
          !!layer && layer.pageId === activePage.id,
      );
  }, [manifest, activePage]);

  // ==========================================================
  // PAGE ACTIONS
  // ==========================================================

  const handleSelectPage = useCallback(
    (page: PageNode) => {
      setActivePage(page.id);
      if (manifest) {
        const editable =
          page.layerOrder.find(
            (lid) => !manifest.layers[lid]?.isProtectedBase,
          ) ?? page.layerOrder[0];
        if (editable) setActiveLayer(editable);
      }
    },
    [manifest, setActivePage, setActiveLayer],
  );

  const handleAddBlankPage = useCallback(() => {
    if (!manifest) return;
    const refPage = activePage ?? pages[pages.length - 1];
    const widthPt = refPage?.widthPt ?? 595.28;
    const heightPt = refPage?.heightPt ?? 841.89;
    const pageId = crypto.randomUUID();
    const layerId = crypto.randomUUID();
    const nextIndex = manifest.pageOrder.length;

    const newPage: PageNode = {
      id: pageId,
      index: nextIndex,
      widthPt,
      heightPt,
      orientation: widthPt > heightPt ? "landscape" : "portrait",
      backgroundColor: "#ffffff",
      layerOrder: [layerId],
    };

    const initialLayer: LayerNode = {
      id: layerId,
      pageId,
      name: "Annotations",
      zIndex: 0,
      visible: true,
      locked: false,
      opacity: 1,
      isProtectedBase: false,
      objectOrder: [],
    };

    const nextManifest = structuredClone(manifest);
    nextManifest.pages[pageId] = newPage;
    nextManifest.layers[layerId] = initialLayer;
    nextManifest.pageOrder.push(pageId);

    useLuminarStore.setState({
      manifest: nextManifest,
      activePageId: pageId,
      activeLayerId: layerId,
      dirty: true,
    });

    notify(`Added Page ${nextIndex + 1}`);
    setTimeout(() => notify(null), 2000);
  }, [manifest, activePage, pages, notify]);

  // ==========================================================
  // UPDATE LAYER
  // ==========================================================

  const updateLayer = useCallback(
    async (layer: LayerNode, changes: Partial<LayerNode>) => {
      const after: LayerNode = { ...layer, ...changes };
      try {
        await applyPatch({
          type: "UpdateLayer",
          layerId: layer.id,
          before: layer,
          after,
        });
      } catch (error) {
        notify(`Could not update layer: ${String(error)}`);
      }
    },
    [applyPatch, notify],
  );

  const handleVisibilityToggle = useCallback(
    async (layer: LayerNode) => {
      await updateLayer(layer, { visible: !layer.visible });
    },
    [updateLayer],
  );

  const handleLockToggle = useCallback(
    async (layer: LayerNode) => {
      await updateLayer(layer, { locked: !layer.locked });
    },
    [updateLayer],
  );

// Instant 60fps local preview while dragging slider
  const handleOpacityPreview = useCallback((layer: LayerNode, opacity: number) => {
    const state = useLuminarStore.getState();
    if (!state.manifest) return;

    if (!opacityBeforeDragRef.current[layer.id]) {
      opacityBeforeDragRef.current[layer.id] = structuredClone(layer);
    }

    const clamped = Math.max(0, Math.min(1, opacity));
    const nextManifest = structuredClone(state.manifest);
    const target = nextManifest.layers[layer.id];
    if (target) {
      target.opacity = clamped;
      useLuminarStore.setState({ manifest: nextManifest, dirty: true });
    }
  }, []);

  // Commit single undo/redo patch on slider release
  const handleOpacityCommit = useCallback(
    async (layer: LayerNode, opacity: number) => {
      const before = opacityBeforeDragRef.current[layer.id] ?? layer;
      delete opacityBeforeDragRef.current[layer.id];

      const clamped = Math.max(0, Math.min(1, opacity));
      if (Math.abs(before.opacity - clamped) < 0.001) return;

      const after: LayerNode = { ...before, opacity: clamped };
      try {
        await applyPatch({
          type: "UpdateLayer",
          layerId: layer.id,
          before,
          after,
        });
      } catch (error) {
        notify(`Could not update opacity: ${String(error)}`);
      }
    },
    [applyPatch, notify],
  );

  const handleRename = useCallback(
    async (layer: LayerNode, name: string) => {
      await updateLayer(layer, { name });
      notify(`Layer renamed to "${name}"`);
      setTimeout(() => notify(null), 2000);
    },
    [updateLayer, notify],
  );

  // ==========================================================
  // REORDER LAYERS
  // ==========================================================

  const handleReorder = useCallback(
    async (layer: LayerNode, direction: "up" | "down") => {
      if (!manifest || !activePage) return;

      const beforeOrder = [...activePage.layerOrder];
      const visualOrder = [...beforeOrder].reverse();
      const visualIndex = visualOrder.indexOf(layer.id);
      if (visualIndex === -1) return;

      const targetIndex =
        direction === "up" ? visualIndex - 1 : visualIndex + 1;
      if (targetIndex < 0 || targetIndex >= visualOrder.length) return;

      const [movedLayer] = visualOrder.splice(visualIndex, 1);
      visualOrder.splice(targetIndex, 0, movedLayer);
      const afterOrder = [...visualOrder].reverse();

      try {
        await applyPatch({
          type: "ReorderLayers",
          pageId: activePage.id,
          beforeOrder,
          afterOrder,
        });
      } catch (error) {
        notify(`Could not reorder layer: ${String(error)}`);
      }
    },
    [manifest, activePage, applyPatch, notify],
  );

  // ==========================================================
  // ADD NEW LAYER
  // ==========================================================

  const handleAddLayer = useCallback(
    async (name = "Annotations") => {
      if (!manifest || !activePage) {
        notify("Create or open a document first");
        return;
      }

      const id = crypto.randomUUID();
      const maxZIndex = Math.max(
        -1,
        ...activePage.layerOrder.map(
          (layerId) => manifest.layers[layerId]?.zIndex ?? -1,
        ),
      );

      const newLayer: LayerNode = {
        id,
        pageId: activePage.id,
        name,
        zIndex: maxZIndex + 1,
        visible: true,
        locked: false,
        opacity: 1,
        isProtectedBase: false,
        objectOrder: [],
      };

      try {
        await applyPatch({
          type: "AddLayer",
          layer: newLayer,
        });

        setActiveLayer(id);
        setShowAddMenu(false);
        notify(`Added layer "${name}"`);
        setTimeout(() => notify(null), 2000);
      } catch (error) {
        notify(`Could not create layer: ${String(error)}`);
      }
    },
    [manifest, activePage, applyPatch, setActiveLayer, notify],
  );

  // ==========================================================
  // DELETE LAYER
  // ==========================================================

  const handleDeleteLayer = useCallback(
    async (layer: LayerNode) => {
      if (layer.isProtectedBase) {
        notify("The PDF background layer cannot be deleted");
        return;
      }
      notify("Layer deletion is not yet supported by the document engine");
    },
    [notify],
  );

  // ==========================================================
  // PANEL VISIBILITY
  // ==========================================================

  if (!layerPanelOpen || zenMode) {
    return null;
  }

  // ==========================================================
  // RENDER
  // ==========================================================

  return (
    <aside
      className="gpu-layer fixed bottom-4 right-4 top-[3.4rem] z-[90] flex w-[18.5rem] max-w-[calc(100vw-1.5rem)] flex-col overflow-hidden rounded-2xl border shadow-2xl backdrop-blur-xl"
      style={{
        background: "var(--bg-elevated)",
        borderColor: "var(--border-subtle)",
        boxShadow: "var(--panel-shadow)",
        animation: "luminar-panel-enter 180ms ease-out",
      }}
    >
      {/* HEADER */}
      <div
        className="flex h-[3.1rem] shrink-0 items-center justify-between border-b px-3.5"
        style={{ borderColor: "var(--border-subtle)" }}
      >
        <div className="flex items-center gap-2">
          <div
            className="flex h-7 w-7 items-center justify-center rounded-lg"
            style={{
              background: "var(--accent-muted)",
              color: "var(--accent-primary)",
            }}
          >
            <Layers size={15} />
          </div>

          <div>
            <h2
              className="text-xs font-semibold"
              style={{ color: "var(--text-primary)" }}
            >
              Pages & Layers
            </h2>
            <p
              className="text-[0.65rem]"
              style={{ color: "var(--text-secondary)" }}
            >
              {pages.length} {pages.length === 1 ? "page" : "pages"}
            </p>
          </div>
        </div>

        <div className="flex items-center gap-1">
          <button
            type="button"
            title="Add new blank page"
            aria-label="Add new blank page"
            onClick={() => void handleAddBlankPage()}
            disabled={!manifest}
            className="flex h-7 items-center gap-1 rounded-lg border px-2 text-[0.68rem] font-medium transition-colors hover:bg-white/10 disabled:opacity-30"
            style={{
              borderColor: "var(--border-subtle)",
              color: "var(--text-primary)",
            }}
          >
            <FilePlus2 size={12} />
            Page
          </button>

          <button
            type="button"
            title="Add annotation layer"
            aria-label="Add annotation layer"
            onClick={() => void handleAddLayer()}
            disabled={!activePage}
            className="flex h-7 w-7 items-center justify-center rounded-lg transition-colors hover:bg-white/10 disabled:opacity-30"
            style={{ color: "var(--accent-primary)" }}
          >
            <Plus size={15} />
          </button>

          <button
            type="button"
            title="Close panel"
            aria-label="Close panel"
            onClick={toggleLayerPanel}
            className="flex h-7 w-7 items-center justify-center rounded-lg transition-colors hover:bg-white/10"
            style={{ color: "var(--text-secondary)" }}
          >
            <X size={15} />
          </button>
        </div>
      </div>

      {/* PAGES STRIP (QUICK JUMP ACROSS MULTI-PAGE DOCUMENT) */}
      {pages.length > 0 && (
        <div
          className="border-b px-3 py-2.5"
          style={{ borderColor: "var(--border-subtle)" }}
        >
          <div className="mb-1.5 flex items-center justify-between">
            <span
              className="text-[0.65rem] font-semibold uppercase tracking-wider"
              style={{ color: "var(--text-secondary)" }}
            >
              Pages
            </span>
            <span
              className="text-[0.65rem]"
              style={{ color: "var(--text-secondary)" }}
            >
              Click to jump
            </span>
          </div>

          <div className="flex max-h-24 flex-wrap gap-1.5 overflow-y-auto">
            {pages.map((page, idx) => {
              const selected = page.id === activePageId;
              const isPdf = Boolean(page.basePdfAssetHash);
              return (
                <button
                  key={page.id}
                  type="button"
                  title={
                    isPdf
                      ? `Jump to Page ${idx + 1} (PDF)`
                      : `Jump to Page ${idx + 1} (Blank sheet)`
                  }
                  onClick={() => handleSelectPage(page)}
                  className="flex items-center gap-1 rounded-lg border px-2 py-1 text-xs font-medium transition-colors"
                  style={{
                    background: selected
                      ? "var(--accent-muted)"
                      : "var(--bg-surface)",
                    borderColor: selected
                      ? "var(--accent-primary)"
                      : "var(--border-subtle)",
                    color: selected
                      ? "var(--accent-primary)"
                      : "var(--text-secondary)",
                  }}
                >
                  {isPdf && <FileText size={11} />}
                  <span>P{idx + 1}</span>
                </button>
              );
            })}
          </div>
        </div>
      )}

      {/* ADD LAYER MENU */}
      {showAddMenu && (
        <div
          className="absolute right-3 top-[3.1rem] z-[120] w-48 rounded-xl border p-1.5 shadow-xl"
          style={{
            background: "var(--bg-elevated)",
            borderColor: "var(--border-subtle)",
          }}
        >
          {[
            "Annotations",
            "Handwriting Layer",
            "Text Layer",
            "Diagram Layer",
          ].map((name) => (
            <button
              key={name}
              type="button"
              onClick={() => void handleAddLayer(name)}
              className="flex w-full items-center gap-2 rounded-lg px-3 py-2 text-left text-xs transition-colors hover:bg-white/10"
              style={{ color: "var(--text-primary)" }}
            >
              <Plus size={13} style={{ color: "var(--accent-primary)" }} />
              {name}
            </button>
          ))}
        </div>
      )}

      {/* LAYER LIST HEADER */}
      <div className="flex shrink-0 items-center justify-between px-3.5 py-2">
        <span
          className="text-[0.65rem] font-semibold uppercase tracking-wider"
          style={{ color: "var(--text-secondary)" }}
        >
          Page {activePage ? activePage.index + 1 : 1} Layers
        </span>

        <span
          className="text-[0.65rem]"
          style={{ color: "var(--text-secondary)" }}
        >
          {orderedLayers.length} total
        </span>
      </div>

      {/* LAYER LIST */}
      <div className="luminar-scroll flex-1 space-y-2 overflow-y-auto px-3 pb-3">
        {!manifest || !activePage ? (
          <div className="flex h-full flex-col items-center justify-center gap-3 text-center">
            <Layers size={22} style={{ color: "var(--text-secondary)" }} />
            <p
              className="text-xs"
              style={{ color: "var(--text-secondary)" }}
            >
              Create or open a document to manage pages & layers.
            </p>
          </div>
        ) : orderedLayers.length === 0 ? (
          <div className="flex h-full flex-col items-center justify-center gap-3 text-center">
            <Layers size={24} style={{ color: "var(--text-secondary)" }} />
            <p
              className="text-xs"
              style={{ color: "var(--text-secondary)" }}
            >
              No layers on this page.
            </p>
            <button
              type="button"
              onClick={() => void handleAddLayer()}
              className="flex items-center gap-1.5 rounded-lg px-3 py-1.5 text-xs font-medium"
              style={{
                background: "var(--accent-muted)",
                color: "var(--accent-primary)",
              }}
            >
              <Plus size={13} />
              Add annotation layer
            </button>
          </div>
        ) : (
          orderedLayers.map((layer, index) => (
            <LayerItem
              key={layer.id}
              layer={layer}
              index={index}
              totalLayers={orderedLayers.length}
              isActive={activeLayerId === layer.id}
              onSelect={() => {
                if (layer.isProtectedBase) {
                  const editable = orderedLayers.find((l) => !l.isProtectedBase);
                  if (editable) setActiveLayer(editable.id);
                  notify("PDF background is locked — selected annotation layer above");
                  setTimeout(() => notify(null), 2200);
                } else {
                  setActiveLayer(layer.id);
                }
              }}
              onVisibilityToggle={() => void handleVisibilityToggle(layer)}
              onLockToggle={() => void handleLockToggle(layer)}
              onOpacityPreview={(opacity) =>
                handleOpacityPreview(layer, opacity)
              }
              onOpacityCommit={(opacity) =>
                void handleOpacityCommit(layer, opacity)
              }
              onRename={(name) => void handleRename(layer, name)}
              onMoveUp={() => void handleReorder(layer, "up")}
              onMoveDown={() => void handleReorder(layer, "down")}
              onDelete={() => void handleDeleteLayer(layer)}
            />
          ))
        )}
      </div>

      {/* FOOTER */}
      <div
        className="flex shrink-0 items-center justify-between border-t px-3.5 py-2.5"
        style={{ borderColor: "var(--border-subtle)" }}
      >
        <div className="flex items-center gap-2">
          <span
            className="h-1.5 w-1.5 rounded-full"
            style={{ background: "#4ADE80" }}
          />
          <span
            className="text-[0.65rem]"
            style={{ color: "var(--text-secondary)" }}
          >
            Multi-page workspace
          </span>
        </div>

        <span
          className="font-mono text-[0.65rem]"
          style={{ color: "var(--text-secondary)" }}
        >
          {selectedObjectIds.length} selected
        </span>
      </div>

      <style>
        {`
          @keyframes luminar-panel-enter {
            from {
              opacity: 0;
              transform: translate3d(12px, 0, 0);
            }
            to {
              opacity: 1;
              transform: translate3d(0, 0, 0);
            }
          }
        `}
      </style>
    </aside>
  );
}

