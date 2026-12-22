import { getDocument, GlobalWorkerOptions } from "pdfjs-dist";
import pdfjsWorkerUrl from "pdfjs-dist/build/pdf.worker.min.mjs?url";
import type { DocumentManifest, LayerNode, PageNode } from "../state/store";

GlobalWorkerOptions.workerSrc = pdfjsWorkerUrl;

export function isTauri(): boolean {
  return typeof window !== "undefined" && "__TAURI_INTERNALS__" in window;
}

const browserPdfStore = new Map<string, Uint8Array>();

export function registerBrowserPdf(assetHash: string, bytes: Uint8Array): void {
  browserPdfStore.set(assetHash, bytes);
}

export function getBrowserPdf(assetHash: string): Uint8Array | undefined {
  return browserPdfStore.get(assetHash);
}

export function pickBrowserFile(accept: string): Promise<File | null> {
  return new Promise((resolve) => {
    const input = document.createElement("input");
    input.type = "file";
    input.accept = accept;
    input.style.display = "none";

    let settled = false;
    const finish = (file: File | null) => {
      if (settled) return;
      settled = true;
      window.removeEventListener("focus", onWindowFocus);
      input.remove();
      resolve(file);
    };

    const onWindowFocus = () => {
      setTimeout(() => {
        if (!settled && (!input.files || input.files.length === 0)) {
          finish(null);
        }
      }, 300);
    };

    input.addEventListener("change", () => {
      finish(input.files?.[0] ?? null);
    });
    input.addEventListener("cancel", () => finish(null));
    window.addEventListener("focus", onWindowFocus);

    document.body.appendChild(input);
    input.click();
  });
}

export function downloadBrowserFile(
  bytes: Uint8Array,
  filename: string,
  mimeType: string,
): void {
  const blob = new Blob([bytes.buffer as ArrayBuffer], { type: mimeType });
  const url = URL.createObjectURL(blob);
  const a = document.createElement("a");
  a.href = url;
  a.download = filename;
  document.body.appendChild(a);
  a.click();
  a.remove();
  setTimeout(() => URL.revokeObjectURL(url), 1500);
}

function makeId(): string {
  return typeof crypto !== "undefined" && typeof crypto.randomUUID === "function"
    ? crypto.randomUUID()
    : `${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 10)}`;
}

export function createEmptyManifest(
  title = "Untitled Luminar",
  widthPt = 595.28,
  heightPt = 841.89,
): DocumentManifest {
  const pageId = makeId();
  const baseLayerId = makeId();
  const drawLayerId = makeId();

  const baseLayer: LayerNode = {
    id: baseLayerId,
    pageId,
    name: "Paper",
    zIndex: 0,
    visible: true,
    locked: true,
    isProtectedBase: true,
    opacity: 1,
    objectOrder: [],
  };

  const drawLayer: LayerNode = {
    id: drawLayerId,
    pageId,
    name: "Layer 1",
    zIndex: 1,
    visible: true,
    locked: false,
    isProtectedBase: false,
    opacity: 1,
    objectOrder: [],
  };

  const page: PageNode = {
    id: pageId,
    index: 0,
    widthPt,
    heightPt,
    orientation: widthPt > heightPt ? "landscape" : "portrait",
    backgroundColor: "#ffffff",
    layerOrder: [baseLayerId, drawLayerId],
  };

  const now = new Date().toISOString();
  return {
    schemaVersion: "1.0.0",
    id: makeId(),
    title,
    createdAt: now,
    updatedAt: now,
    pageOrder: [pageId],
    pages: { [pageId]: page },
    layers: {
      [baseLayerId]: baseLayer,
      [drawLayerId]: drawLayer,
    },
    objects: {},
    assetHashes: {},
  };
}

export async function importPdfBytesIntoManifest(
  current: DocumentManifest | null,
  bytes: Uint8Array,
  filename: string,
  insertAtPage?: number,
): Promise<{ manifest: DocumentManifest; firstImportedPageId: string | null }> {
  const baseManifest: DocumentManifest = current
    ? structuredClone(current)
    : createEmptyManifest(filename.replace(/\.pdf$/i, "") || "Imported PDF");

  const assetHash = `pdf-${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 8)}`;
  registerBrowserPdf(assetHash, bytes);

  const loadingTask = getDocument({ data: bytes.slice() });
  const pdfDoc = await loadingTask.promise;

  const newPageIds: string[] = [];
  for (let i = 0; i < pdfDoc.numPages; i++) {
    const pdfPage = await pdfDoc.getPage(i + 1);
    const vp = pdfPage.getViewport({ scale: 1.0 });

    const pageId = makeId();
    const baseLayerId = makeId();
    const drawLayerId = makeId();

    baseManifest.layers[baseLayerId] = {
      id: baseLayerId,
      pageId,
      name: "PDF Base",
      zIndex: 0,
      visible: true,
      locked: true,
      isProtectedBase: true,
      opacity: 1,
      objectOrder: [],
    };

    baseManifest.layers[drawLayerId] = {
      id: drawLayerId,
      pageId,
      name: "Annotations",
      zIndex: 1,
      visible: true,
      locked: false,
      isProtectedBase: false,
      opacity: 1,
      objectOrder: [],
    };

    const widthPt = vp.width || 595.28;
    const heightPt = vp.height || 841.89;
    baseManifest.pages[pageId] = {
      id: pageId,
      index: 0,
      widthPt,
      heightPt,
      orientation: widthPt > heightPt ? "landscape" : "portrait",
      backgroundColor: "#ffffff",
      basePdfAssetHash: assetHash,
      basePdfPageIndex: i,
      layerOrder: [baseLayerId, drawLayerId],
    };

    newPageIds.push(pageId);
  }

  baseManifest.assetHashes[assetHash] = {
    hash: assetHash,
    originalName: filename,
    mimeType: "application/pdf",
    byteLength: bytes.byteLength,
  };

  // If the document only had a single blank page with no objects, replace it
  if (
    current &&
    baseManifest.pageOrder.length === 1 &&
    Object.keys(baseManifest.objects).length === 0
  ) {
    const onlyPageId = baseManifest.pageOrder[0]!;
    const onlyPage = baseManifest.pages[onlyPageId];
    if (onlyPage && !onlyPage.basePdfAssetHash) {
      for (const lid of onlyPage.layerOrder) {
        delete baseManifest.layers[lid];
      }
      delete baseManifest.pages[onlyPageId];
      baseManifest.pageOrder = [];
    }
  }

  const insertIdx =
    typeof insertAtPage === "number"
      ? Math.max(0, Math.min(baseManifest.pageOrder.length, insertAtPage))
      : baseManifest.pageOrder.length;
  baseManifest.pageOrder.splice(insertIdx, 0, ...newPageIds);

  baseManifest.pageOrder.forEach((pid, idx) => {
    const p = baseManifest.pages[pid];
    if (p) p.index = idx;
  });
  baseManifest.updatedAt = new Date().toISOString();

  return {
    manifest: baseManifest,
    firstImportedPageId: newPageIds[0] ?? null,
  };
}
