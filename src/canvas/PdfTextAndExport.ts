// src/canvas/PdfTextAndExport.ts
import { PDFDocument } from "pdf-lib";
import type {
  DocumentManifest,
  PageNode,
  SceneObject,
} from "../state/store";

export interface PdfTextSpan {
  str: string;
  /** Coordinates in PDF page points (top-left origin) */
  x: number;
  y: number;
  width: number;
  height: number;
}

export interface TextSelectionResult {
  pageId: string;
  text: string;
  /** Merged per-line highlight rectangles in page-local points */
  lineRects: Array<{ x: number; y: number; width: number; height: number }>;
}

/**
 * Extracts positioned text spans in top-left PDF page coordinates (points)
 * from a PDF.js page object (`page.getTextContent()`).
 */
export async function extractPdfPageTextSpans(
  pdfJsPage: {
    getViewport: (params: { scale: number }) => {
      width: number;
      height: number;
      transform: number[];
    };
    getTextContent: () => Promise<{
      items: Array<{
        str?: string;
        transform?: number[];
        width?: number;
        height?: number;
      }>;
    }>;
  },
): Promise<PdfTextSpan[]> {
  const viewport = pdfJsPage.getViewport({ scale: 1 });
  const textContent = await pdfJsPage.getTextContent();
  const spans: PdfTextSpan[] = [];

  // Multiply two 2D affine matrices [a, b, c, d, e, f]
  const mul = (m1: number[], m2: number[]): number[] => [
    m1[0]! * m2[0]! + m1[2]! * m2[1]!,
    m1[1]! * m2[0]! + m1[3]! * m2[1]!,
    m1[0]! * m2[2]! + m1[2]! * m2[3]!,
    m1[1]! * m2[2]! + m1[3]! * m2[3]!,
    m1[0]! * m2[4]! + m1[2]! * m2[5]! + m1[4]!,
    m1[1]! * m2[4]! + m1[3]! * m2[5]! + m1[5]!,
  ];

  for (const item of textContent.items) {
    if (!item.str || !item.str.trim() || !item.transform) continue;
    const tx = mul(viewport.transform, item.transform);
    const fontHeight = Math.hypot(tx[2]!, tx[3]!) || Math.abs(item.height ?? 12);
    const width = Math.max(2, (item.width ?? item.str.length * fontHeight * 0.5));
    const x = tx[4]!;
    // tx[5] is baseline in top-left viewport coordinates; shift up by ascent (~0.82 * height)
    const y = tx[5]! - fontHeight * 0.82;

    spans.push({
      str: item.str,
      x,
      y,
      width,
      height: fontHeight * 1.12,
    });
  }

  return spans;
}

/**
 * Given a drag start and current point in page-local coordinates,
 * selects all PDF text spans intersecting the reading-order selection range
 * and merges adjacent spans on the same line into clean highlight rectangles.
 */
export function selectPdfTextRange(
  pageId: string,
  spans: PdfTextSpan[],
  startLocal: { x: number; y: number },
  endLocal: { x: number; y: number },
): TextSelectionResult | null {
  if (spans.length === 0) return null;

  const minX = Math.min(startLocal.x, endLocal.x);
  const maxX = Math.max(startLocal.x, endLocal.x);
  const minY = Math.min(startLocal.y, endLocal.y);
  const maxY = Math.max(startLocal.y, endLocal.y);

  // Check if drag is single-line horizontal or multi-line reading selection
  const isSingleLine = Math.abs(endLocal.y - startLocal.y) < 18;

  const picked = spans.filter((s) => {
    const cy = s.y + s.height / 2;
    const cx = s.x + s.width / 2;
    if (isSingleLine) {
      return (
        cy >= minY - 6 &&
        cy <= maxY + 6 &&
        s.x + s.width >= minX &&
        s.x <= maxX
      );
    }
    // Multi-line selection: include lines between startY and endY
    const topFirst = startLocal.y <= endLocal.y ? startLocal : endLocal;
    const botLast = startLocal.y <= endLocal.y ? endLocal : startLocal;

    if (s.y + s.height < topFirst.y - 2 || s.y > botLast.y + 4) return false;
    // First line: only spans to the right of topFirst.x
    if (Math.abs(cy - topFirst.y) < s.height * 0.75 && s.x + s.width < topFirst.x) {
      return false;
    }
    // Last line: only spans to the left of botLast.x
    if (Math.abs(cy - botLast.y) < s.height * 0.75 && cx > botLast.x) {
      return false;
    }
    return true;
  });

  if (picked.length === 0) return null;

  // Sort in reading order (top-to-bottom, left-to-right)
  picked.sort((a, b) => {
    if (Math.abs(a.y - b.y) > Math.min(a.height, b.height) * 0.5) {
      return a.y - b.y;
    }
    return a.x - b.x;
  });

  const text = picked.map((s) => s.str).join(" ").replace(/\s+/g, " ").trim();

  // Merge spans on the same horizontal baseline into unified highlight boxes
  const lineRects: Array<{ x: number; y: number; width: number; height: number }> = [];
  for (const s of picked) {
    const prev = lineRects[lineRects.length - 1];
    if (
      prev &&
      Math.abs(prev.y - s.y) < Math.max(prev.height, s.height) * 0.45 &&
      s.x <= prev.x + prev.width + 14
    ) {
      const right = Math.max(prev.x + prev.width, s.x + s.width);
      const bottom = Math.max(prev.y + prev.height, s.y + s.height);
      prev.x = Math.min(prev.x, s.x);
      prev.y = Math.min(prev.y, s.y);
      prev.width = right - prev.x;
      prev.height = bottom - prev.y;
    } else {
      lineRects.push({ x: s.x, y: s.y, width: s.width, height: s.height });
    }
  }

  return { pageId, text, lineRects };
}

/**
 * Renders every page in `manifest` at `exportScale` (default 2x = 144 DPI, 3x = 216 DPI)
 * by asking `renderPageToCanvas` to draw both the PDF/paper base and all scene objects,
 * then builds a valid multi-page PDF Uint8Array using `pdf-lib`.
 */
export async function exportManifestToPdfBytes(
  manifest: DocumentManifest,
  renderPageToCanvas: (
    page: PageNode,
    scale: number,
  ) => Promise<HTMLCanvasElement>,
  exportScale = 2,
): Promise<Uint8Array> {
  const pdfDoc = await PDFDocument.create();

  for (const pageId of manifest.pageOrder) {
    const page = manifest.pages[pageId];
    if (!page) continue;

    const pageCanvas = await renderPageToCanvas(page, exportScale);
    const pngDataUrl = pageCanvas.toDataURL("image/png");
    const pngBytes = await fetch(pngDataUrl).then((r) => r.arrayBuffer());
    const embeddedPng = await pdfDoc.embedPng(pngBytes);

    const pdfPage = pdfDoc.addPage([page.widthPt, page.heightPt]);
    pdfPage.drawImage(embeddedPng, {
      x: 0,
      y: 0,
      width: page.widthPt,
      height: page.heightPt,
    });
  }

  return pdfDoc.save();
}

/**
 * Triggers a browser / Tauri WebView file download for exported bytes.
 */
export function downloadBinaryFile(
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
  setTimeout(() => URL.revokeObjectURL(url), 5000);
}

