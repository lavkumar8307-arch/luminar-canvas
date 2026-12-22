import { create } from "zustand";
import { invoke } from "@tauri-apps/api/core";
import { open } from "@tauri-apps/plugin-dialog";
import {
  createEmptyManifest,
  downloadBrowserFile,
  importPdfBytesIntoManifest,
  isTauri,
  pickBrowserFile,
} from "../utils/browserPlatform";

// ============================================================================
// CANONICAL SCENE GRAPH & IPC TYPES (Synced 1:1 with SRS/ARCHITECTURE.md)
// ============================================================================

export type UUID = string;

export interface AssetMeta {
  hash: string;
  originalName: string;
  mimeType: string;
  byteLength: number;
}

export interface DocumentManifest {
  id: UUID;
  title: string;
  schemaVersion: "1.0.0";
  createdAt: string;
  updatedAt: string;
  pageOrder: UUID[];
  pages: Record<UUID, PageNode>;
  layers: Record<UUID, LayerNode>;
  objects: Record<UUID, SceneObject>;
  assetHashes: Record<string, AssetMeta>;
}

export interface PageNode {
  id: UUID;
  index: number;
  widthPt: number;
  heightPt: number;
  orientation: "portrait" | "landscape";
  backgroundColor: string;
  basePdfAssetHash?: string;
  basePdfPageIndex?: number;
  layerOrder: UUID[];
}

export interface LayerNode {
  id: UUID;
  pageId: UUID;
  name: string;
  zIndex: number;
  visible: boolean;
  locked: boolean;
  opacity: number;
  isProtectedBase: boolean;
  objectOrder: UUID[];
}

export interface Transform2D {
  x: number;
  y: number;
  width: number;
  height: number;
  rotationDeg: number;
  scaleX: number;
  scaleY: number;
  aspectLocked: boolean;
}

export interface BaseSceneObject {
  id: UUID;
  pageId: UUID;
  layerId: UUID;
  transform: Transform2D;
  visible: boolean;
  locked: boolean;
  opacity: number;
  zIndex: number;
  errorState?: string;
}

export interface TextPayload {
  content: string;
  format: "plain" | "markdown" | "html";
  fontFamily: string;
  fontSizePt: number;
  color: string;
  backgroundColor: string;
  paddingPt: number;
}

export interface CodeOutputItem {
  outputType: "stream" | "display_data" | "execute_result" | "error";
  mimeType: "text/plain" | "text/html" | "image/png" | "image/svg+xml";
  data: string;
}

export interface CodePayload {
  source: string;
  language: string;
  origin: "ipynb" | "file" | "manual";
  showLineNumbers: boolean;
  executionCount?: number | null;
  outputs: CodeOutputItem[];
}

export interface LatexPayload {
  mode: "inline" | "document";
  rawLatex: string;
  compiledSvg: string;
  foregroundColor: string;
  backgroundColor: string;
  paddingPt: number;
  frameEnabled: boolean;
  frameColor: string;
  frameThicknessPt: number;
  frameCornerRadiusPt: number;
}

export interface ImagePayload {
  assetHash: string;
  mimeType: "image/png" | "image/jpeg" | "image/webp";
  cropRect?: { x: number; y: number; w: number; h: number };
  brightness: number;
  contrast: number;
  flipX: boolean;
  flipY: boolean;
}

export interface SvgPayload {
  rawSvg: string;
  sourceAssetHash?: string;
  fillOverride?: string;
  strokeOverride?: string;
}

export interface InkPoint {
  x: number;
  y: number;
  pressure: number;
  tiltX: number;
  tiltY: number;
  dtMs: number;
}

export interface InkPayload {
  brushPresetId: string;
  styleMode: "monoline" | "cursive" | "fountain" | "marker" | "pencil";
  color: string;
  baseWidthPt: number;
  realisticInk: boolean;
  points: InkPoint[];
  synthesizedFromProfile?: string;
}

export interface AnnotationNodePayload {
  title?: string;
  bodyMarkdown: string;
  badgeNumber?: number;
  backgroundColor: string;
  borderColor: string;
  anchoredToObjectId?: UUID;
}

export interface ConnectorPayload {
  sourceObjectId: UUID;
  targetObjectId: UUID;
  sourceAnchorUV: { u: number; v: number };
  targetAnchorUV: { u: number; v: number };
  routing: "straight" | "bezier" | "orthogonal";
  controlPoint1?: { x: number; y: number };
  controlPoint2?: { x: number; y: number };
  strokeColor: string;
  strokeWidthPt: number;
  dashed: boolean;
  startMarker: "none" | "arrow" | "dot" | "diamond";
  endMarker: "none" | "arrow" | "dot" | "diamond";
  label?: string;
}

export interface FramePayload {
  title: string;
  borderColor: string;
  backgroundColor: string;
  childObjectIds: UUID[];
}

export interface IntelligentObjectPayload {
  modelId: string;
  frozen: boolean;
  stateJson: string;
  visualSvg: string;
}

export type SceneObject = BaseSceneObject &
  (
    | { kind: "text"; payload: TextPayload }
    | { kind: "code"; payload: CodePayload }
    | { kind: "latex"; payload: LatexPayload }
    | { kind: "image"; payload: ImagePayload }
    | { kind: "svg"; payload: SvgPayload }
    | { kind: "ink"; payload: InkPayload }
    | { kind: "node"; payload: AnnotationNodePayload }
    | { kind: "connector"; payload: ConnectorPayload }
    | { kind: "frame"; payload: FramePayload }
    | { kind: "ai_obj"; payload: IntelligentObjectPayload }
  );

export type CommandPatch =
  | { type: "AddObject"; object: SceneObject }
  | { type: "UpdateObject"; objectId: UUID; before: SceneObject; after: SceneObject }
  | { type: "DeleteObject"; object: SceneObject }
  | { type: "AddLayer"; layer: LayerNode }
  | { type: "UpdateLayer"; layerId: UUID; before: LayerNode; after: LayerNode }
  | { type: "ReorderLayers"; pageId: UUID; beforeOrder: UUID[]; afterOrder: UUID[] };

export interface PatchAck {
  revision: number;
  canUndo: boolean;
  canRedo: boolean;
}

export interface ViewportCamera {
  panX: number;
  panY: number;
  zoom: number; // 0.1 to 16.0 (10% - 1600%)
}

// ============================================================================
// ZUSTAND STORE & TYPED IPC ACTIONS
// ============================================================================

const initialFontScale = (() => {
  const saved = Number(localStorage.getItem("luminar.uiFontScale") ?? "100");
  const clamped = Number.isFinite(saved) ? Math.min(150, Math.max(85, Math.round(saved))) : 100;
  if (typeof document !== "undefined") {
    document.documentElement.style.fontSize = `${(16 * clamped) / 100}px`;
  }
  return clamped;
})();

export interface LuminarStore {
  manifest: DocumentManifest | null;
  filePath: string | null;
  dirty: boolean;
  revision: number;
  canUndo: boolean;
  canRedo: boolean;

  activePageId: UUID | null;
  activeLayerId: UUID | null;
  selectedObjectIds: UUID[];
  camera: ViewportCamera;

  zenMode: boolean;
  layerPanelOpen: boolean;
  latexModalOpen: boolean;
  editingLatexObjectId: UUID | null;
  settingsModalOpen: boolean;
  uiFontScale: number; // percentage: 85 to 150 (default 100)
  toastMessage: string | null;
  exportPdfHandler: (() => Promise<void>) | null;

  // Document Lifecycle Actions
  createDocument: (title?: string, widthPt?: number, heightPt?: number) => Promise<void>;
  openDocument: (path: string) => Promise<void>;
  loadDocumentManifest: (manifest: DocumentManifest, filePath?: string | null) => void;
  saveDocument: (path?: string) => Promise<void>;
  importPdf: (insertAtPage?: number) => Promise<void>;
  importPdfFile: (file: File, insertAtPage?: number) => Promise<void>;
  setExportPdfHandler: (handler: (() => Promise<void>) | null) => void;
  applyPatch: (patch: CommandPatch) => Promise<void>;
  undo: () => Promise<void>;
  redo: () => Promise<void>;

  // Selection, Layer & Camera Actions
  setActivePage: (pageId: UUID) => void;
  setActiveLayer: (layerId: UUID) => void;
  selectObjects: (ids: UUID[], append?: boolean) => void;
  clearSelection: () => void;
  setCamera: (partial: Partial<ViewportCamera>) => void;
  toggleZenMode: () => void;
  toggleLayerPanel: () => void;
  toggleSettingsModal: (open?: boolean) => void;
  setUiFontScale: (scale: number) => void;
  openLatexStudio: (objectId?: UUID | null) => void;
  closeLatexStudio: () => void;
  notify: (msg: string | null) => void;
}

const browserUndoStack: DocumentManifest[] = [];
const browserRedoStack: DocumentManifest[] = [];

export const useLuminarStore = create<LuminarStore>((set, get) => ({
  manifest: null,
  filePath: null,
  dirty: false,
  revision: 0,
  canUndo: false,
  canRedo: false,

  activePageId: null,
  activeLayerId: null,
  selectedObjectIds: [],
  camera: { panX: 48, panY: 32, zoom: 1.0 },

  zenMode: false,
  layerPanelOpen: true,
  latexModalOpen: false,
  editingLatexObjectId: null,
  settingsModalOpen: false,
  uiFontScale: initialFontScale,
  toastMessage: null,
  exportPdfHandler: null,

  setExportPdfHandler: (handler) => set({ exportPdfHandler: handler }),

  loadDocumentManifest: (manifest, filePath = null) => {
    const firstPageId = manifest.pageOrder[0] ?? null;
    const firstPage = firstPageId ? manifest.pages[firstPageId] : null;
    const editableLayerId =
      firstPage?.layerOrder.find((lid) => !manifest.layers[lid]?.isProtectedBase) ??
      firstPage?.layerOrder[0] ??
      null;

    browserUndoStack.length = 0;
    browserRedoStack.length = 0;

    set({
      manifest,
      filePath,
      dirty: false,
      revision: 0,
      canUndo: false,
      canRedo: false,
      activePageId: firstPageId,
      activeLayerId: editableLayerId,
      selectedObjectIds: [],
    });
  },

  createDocument: async (title = "Untitled Luminar", widthPt = 595.28, heightPt = 841.89) => {
    if (!isTauri()) {
      get().loadDocumentManifest(createEmptyManifest(title, widthPt, heightPt), null);
      return;
    }

    const manifest = await invoke<DocumentManifest>("doc_new", {
      title,
      widthPt,
      heightPt,
    });
    get().loadDocumentManifest(manifest, null);
  },

  openDocument: async (path: string) => {
    const manifest = await invoke<DocumentManifest>("doc_open", { path });
    get().loadDocumentManifest(manifest, path);
  },

  saveDocument: async (path?: string) => {
    if (!isTauri()) {
      const manifest = get().manifest;
      if (!manifest) return;
      const safeTitle = (manifest.title || "Untitled")
        .replace(/[^a-zA-Z0-9._-]+/g, "_")
        .replace(/^_+|_+$/g, "");
      const filename = `${safeTitle || "Untitled"}.luminar`;
      const jsonBytes = new TextEncoder().encode(JSON.stringify(manifest, null, 2));
      downloadBrowserFile(jsonBytes, filename, "application/json");
      set({ filePath: filename, dirty: false });
      return;
    }

    const target = path ?? get().filePath;
    if (!target) return;
    await invoke<void>("doc_save", { path: target });
    set({ filePath: target, dirty: false });
  },

  importPdfFile: async (file: File, insertAtPage?: number) => {
    try {
      get().notify("Importing PDF...");
      const bytes = new Uint8Array(await file.arrayBuffer());
      const { manifest, firstImportedPageId } = await importPdfBytesIntoManifest(
        get().manifest,
        bytes,
        file.name,
        insertAtPage,
      );

      const targetPageId = firstImportedPageId ?? manifest.pageOrder[0] ?? null;
      const targetPage = targetPageId ? manifest.pages[targetPageId] : null;
      const editableLayerId =
        targetPage?.layerOrder.find((lid) => !manifest.layers[lid]?.isProtectedBase) ??
        targetPage?.layerOrder[0] ??
        null;

      set({
        manifest,
        dirty: true,
        activePageId: targetPageId,
        activeLayerId: editableLayerId,
        selectedObjectIds: [],
      });
      get().notify("PDF imported successfully");
      setTimeout(() => get().notify(null), 2500);
    } catch (err) {
      const message = err instanceof Error ? err.message : String(err);
      get().notify(`PDF Import failed: ${message}`);
    }
  },

  importPdf: async (insertAtPage?: number) => {
    if (!isTauri()) {
      const file = await pickBrowserFile(".pdf,application/pdf");
      if (!file) return;
      await get().importPdfFile(file, insertAtPage);
      return;
    }

    try {
      const selected = await open({
        title: "Import PDF Document",
        multiple: false,
        filters: [{ name: "PDF Documents", extensions: ["pdf"] }],
      });
      if (!selected || Array.isArray(selected)) return;

      get().notify("Importing PDF...");
      const manifest = await invoke<DocumentManifest>("pdf_import", {
        pdfPath: selected,
        insertAtPage: insertAtPage ?? null,
      });

      const targetPageId =
        manifest.pageOrder[insertAtPage ?? manifest.pageOrder.length - 1] ??
        manifest.pageOrder[0] ??
        null;
      const targetPage = targetPageId ? manifest.pages[targetPageId] : null;
      const editableLayerId =
        targetPage?.layerOrder.find((lid) => !manifest.layers[lid]?.isProtectedBase) ??
        targetPage?.layerOrder[0] ??
        null;

      set({
        manifest,
        dirty: true,
        activePageId: targetPageId,
        activeLayerId: editableLayerId,
        selectedObjectIds: [],
      });
      get().notify("PDF imported successfully");
      setTimeout(() => get().notify(null), 2500);
    } catch (err) {
      const message = err instanceof Error ? err.message : String(err);
      get().notify(`PDF Import failed: ${message}`);
    }
  },

  applyPatch: async (patch: CommandPatch) => {
    const current = get().manifest;
    if (!current) return;

    // Optimistic local state update for <1ms UI responsiveness
    const nextManifest: DocumentManifest = structuredClone(current);
    switch (patch.type) {
      case "AddObject": {
        nextManifest.objects[patch.object.id] = patch.object;
        const layer = nextManifest.layers[patch.object.layerId];
        if (layer && !layer.objectOrder.includes(patch.object.id)) {
          layer.objectOrder.push(patch.object.id);
        }
        break;
      }
      case "UpdateObject": {
        nextManifest.objects[patch.objectId] = patch.after;
        break;
      }
      case "DeleteObject": {
        delete nextManifest.objects[patch.object.id];
        const layer = nextManifest.layers[patch.object.layerId];
        if (layer) {
          layer.objectOrder = layer.objectOrder.filter((id) => id !== patch.object.id);
        }
        break;
      }
      case "AddLayer": {
        nextManifest.layers[patch.layer.id] = patch.layer;
        const page = nextManifest.pages[patch.layer.pageId];
        if (page && !page.layerOrder.includes(patch.layer.id)) {
          page.layerOrder.push(patch.layer.id);
        }
        break;
      }
      case "UpdateLayer": {
        nextManifest.layers[patch.layerId] = patch.after;
        break;
      }
      case "ReorderLayers": {
        const page = nextManifest.pages[patch.pageId];
        if (page) page.layerOrder = [...patch.afterOrder];
        break;
      }
    }

    if (!isTauri()) {
      browserUndoStack.push(current);
      if (browserUndoStack.length > 50) browserUndoStack.shift();
      browserRedoStack.length = 0;
      set({
        manifest: nextManifest,
        dirty: true,
        revision: get().revision + 1,
        canUndo: browserUndoStack.length > 0,
        canRedo: false,
      });
      return;
    }

    set({ manifest: nextManifest, dirty: true });

    const ack = await invoke<PatchAck>("doc_apply_patch", { patch });
    set({
      revision: ack.revision,
      canUndo: ack.canUndo,
      canRedo: ack.canRedo,
    });
  },

  undo: async () => {
    if (!isTauri()) {
      const prev = browserUndoStack.pop();
      if (!prev) return;
      const cur = get().manifest;
      if (cur) browserRedoStack.push(cur);
      set({
        manifest: prev,
        revision: get().revision + 1,
        canUndo: browserUndoStack.length > 0,
        canRedo: browserRedoStack.length > 0,
        dirty: true,
        selectedObjectIds: [],
      });
      return;
    }

    const ack = await invoke<PatchAck>("doc_undo");
    set({
      revision: ack.revision,
      canUndo: ack.canUndo,
      canRedo: ack.canRedo,
      dirty: true,
      selectedObjectIds: [],
    });
  },

  redo: async () => {
    if (!isTauri()) {
      const next = browserRedoStack.pop();
      if (!next) return;
      const cur = get().manifest;
      if (cur) browserUndoStack.push(cur);
      set({
        manifest: next,
        revision: get().revision + 1,
        canUndo: browserUndoStack.length > 0,
        canRedo: browserRedoStack.length > 0,
        dirty: true,
        selectedObjectIds: [],
      });
      return;
    }

    const ack = await invoke<PatchAck>("doc_redo");
    set({
      revision: ack.revision,
      canUndo: ack.canUndo,
      canRedo: ack.canRedo,
      dirty: true,
      selectedObjectIds: [],
    });
  },

  setActivePage: (pageId) => set({ activePageId: pageId, selectedObjectIds: [] }),
  setActiveLayer: (layerId) => set({ activeLayerId: layerId }),

  selectObjects: (ids, append = false) =>
    set((state) => ({
      selectedObjectIds: append
        ? Array.from(new Set([...state.selectedObjectIds, ...ids]))
        : ids,
    })),

  clearSelection: () => set({ selectedObjectIds: [] }),

  setCamera: (partial) =>
    set((state) => ({
      camera: {
        ...state.camera,
        ...partial,
        zoom: Math.min(16.0, Math.max(0.1, partial.zoom ?? state.camera.zoom)),
      },
    })),

  toggleZenMode: () => set((state) => ({ zenMode: !state.zenMode })),
  toggleLayerPanel: () => set((state) => ({ layerPanelOpen: !state.layerPanelOpen })),
  toggleSettingsModal: (open) =>
    set((state) => ({
      settingsModalOpen: typeof open === "boolean" ? open : !state.settingsModalOpen,
    })),
  setUiFontScale: (scale) => {
    const clamped = Math.min(150, Math.max(85, Math.round(scale)));
    localStorage.setItem("luminar.uiFontScale", String(clamped));
    document.documentElement.style.fontSize = `${(16 * clamped) / 100}px`;
    set({ uiFontScale: clamped });
  },
  openLatexStudio: (objectId = null) =>
    set({ latexModalOpen: true, editingLatexObjectId: objectId }),
  closeLatexStudio: () => set({ latexModalOpen: false, editingLatexObjectId: null }),
  notify: (msg) => set({ toastMessage: msg }),
}));


