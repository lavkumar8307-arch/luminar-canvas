// src/canvas/ViewportEngine.ts
//
// Multi-page vertical document compositor (base / scene / overlay) with:
// - PDFium + Mozilla PDF.js (`pdfjs-dist` v5+) dual-engine PDF page rendering
//   (renders all text, embedded raster pictures, vector graphics & fonts)
// - Continuous vertical multi-page scrolling & Ctrl+Wheel zooming
// - Distinct brush rendering (fountain, pencil, marker, cursive, monoline)
// - Live inline Text (`T`), Code (`K`), LaTeX (`M`), Node (`N`), Connector (`C`), Frame (`F`), Shape (`S`)
// - 3-mode freehand shape recognition (`manual` / `assisted` / `intelligent`)
// - Eraser, Select/Move, Pan interactions, and full multi-page PDF / PNG export

import RBush from "rbush";
import { invoke } from "@tauri-apps/api/core";
import { getDocument, GlobalWorkerOptions } from "pdfjs-dist";
import pdfjsWorkerUrl from "pdfjs-dist/build/pdf.worker.min.mjs?url";
import { getBrowserPdf, isTauri } from "../utils/browserPlatform";
import {
  useLuminarStore,
  type AnnotationNodePayload,
  type CodePayload,
  type ConnectorPayload,
  type DocumentManifest,
  type FramePayload,
  type ImagePayload,
  type InkPayload,
  type InkPoint,
  type LatexPayload,
  type PageNode,
  type SceneObject,
  type TextPayload,
  type Transform2D,
  type ViewportCamera,
} from "../state/store";
import { toolMachine } from "../state/toolMachine";

GlobalWorkerOptions.workerSrc = pdfjsWorkerUrl;

// ============================================================================
// PUBLIC TYPES
// ============================================================================

export interface SpatialItem {
  minX: number;
  minY: number;
  maxX: number;
  maxY: number;
  objectId: string;
}

export interface RenderLayers {
  base?: boolean;
  scene?: boolean;
  overlay?: boolean;
}

export interface OverlayView {
  camera: ViewportCamera;
  dpr: number;
  width: number;
  height: number;
  engine: ViewportEngine;
}

export type OverlayPainter = (ctx: CanvasRenderingContext2D, view: OverlayView) => void;

export interface ViewportEngineOptions {
  wheelMode?: "zoom" | "pan";
  assetUrlResolver?: (assetHash: string) => string | null;
}

export interface Box {
  minX: number;
  minY: number;
  maxX: number;
  maxY: number;
}

interface Vec {
  x: number;
  y: number;
}

interface PageLayoutRect {
  pageId: string;
  page: PageNode;
  x: number;
  y: number;
  width: number;
  height: number;
}

interface CachedImage {
  img: HTMLImageElement;
  ready: boolean;
  failed: boolean;
}

interface PdfJsPageLike {
  getViewport: (params: { scale: number }) => { width: number; height: number };
  render: (params: Record<string, unknown>) => { promise: Promise<void> };
  cleanup?: () => void;
}

interface PdfJsDocumentLike {
  getPage: (pageNumber: number) => Promise<PdfJsPageLike>;
  destroy?: () => Promise<void> | void;
  cleanup?: () => Promise<void> | void;
}

interface ActiveInkStroke {
  pointerId: number;
  pageId: string;
  tool: "pen" | "highlighter";
  color: string;
  baseWidthPt: number;
  opacity: number;
  styleMode: InkPayload["styleMode"];
  realisticInk: boolean;
  brushPresetId: string;
  stabilization: number;
  points: InkPoint[];
  lastTimestamp: number;
  filteredX: number;
  filteredY: number;
}

interface ActiveShapeDraft {
  pointerId: number;
  pageId: string;
  shapeKind: string;
  startWorldX: number;
  startWorldY: number;
  curWorldX: number;
  curWorldY: number;
  strokeColor: string;
  fillColor: string;
  strokeWidthPt: number;
}

interface ActiveConnectorDraft {
  pointerId: number;
  sourceObjectId: string;
  sourceAnchorUV: { u: number; v: number };
  startWorldX: number;
  startWorldY: number;
  curWorldX: number;
  curWorldY: number;
  strokeColor: string;
}

interface ActiveFrameDraft {
  pointerId: number;
  pageId: string;
  startWorldX: number;
  startWorldY: number;
  curWorldX: number;
  curWorldY: number;
}

interface ActiveDragState {
  pointerId: number;
  mode: "pan" | "move" | "erase";
  lastScreenX: number;
  lastScreenY: number;
  lastWorldX: number;
  lastWorldY: number;
  movedObjectSnapshots: Map<string, SceneObject>;
}

// ============================================================================
// CONSTANTS & PURE HELPERS
// ============================================================================

const MIN_ZOOM = 0.15;
const MAX_ZOOM = 8.0;
const PAGE_GAP_PT = 28;
const MAX_PDF_CACHE = 96;
const MAX_INFLIGHT_PDF = 3;
const PDF_RETRY_MS = 3000;
const MAX_IMAGE_CACHE = 256;
const MAX_TEXT_CACHE = 512;
const SELECTION_COLOR = "#3b82f6";

const clamp = (v: number, lo: number, hi: number): number => Math.min(hi, Math.max(lo, v));
const clamp01 = (v: number): number => (Number.isFinite(v) ? clamp(v, 0, 1) : 1);
const effScale = (v: number): number => (Number.isFinite(v) && v !== 0 ? Math.abs(v) : 1);

function hashString(s: string): string {
  let h = 0x811c9dc5;
  for (let i = 0; i < s.length; i++) {
    h ^= s.charCodeAt(i);
    h = Math.imul(h, 16777619);
  }
  return (h >>> 0).toString(36) + s.length.toString(36);
}

function isTransparent(color: string | undefined | null): boolean {
  return !color || color === "transparent" || color === "none";
}

function isRawPdfBytes(bytes: Uint8Array): boolean {
  const limit = Math.min(16, bytes.length - 4);
  for (let i = 0; i <= limit; i++) {
    if (
      bytes[i] === 0x25 &&
      bytes[i + 1] === 0x50 &&
      bytes[i + 2] === 0x44 &&
      bytes[i + 3] === 0x46
    ) {
      return true;
    }
  }
  return false;
}

function roundedRect(
  ctx: CanvasRenderingContext2D,
  x: number,
  y: number,
  w: number,
  h: number,
  r: number,
): void {
  const rr = Math.max(0, Math.min(r, Math.abs(w) / 2, Math.abs(h) / 2));
  ctx.beginPath();
  ctx.moveTo(x + rr, y);
  ctx.arcTo(x + w, y, x + w, y + h, rr);
  ctx.arcTo(x + w, y + h, x, y + h, rr);
  ctx.arcTo(x, y + h, x, y, rr);
  ctx.arcTo(x, y, x + w, y, rr);
  ctx.closePath();
}

function buildShapeSvg(
  shapeKind: string,
  w: number,
  h: number,
  stroke: string,
  fill: string,
  strokeWidth: number,
  angleDeg = 0,
): string {
  const sw = Math.max(1.5, strokeWidth);
  const pad = sw + 2;
  const iw = Math.max(4, w - pad * 2);
  const ih = Math.max(4, h - pad * 2);
  const fillVal = isTransparent(fill) ? "none" : fill;

  switch (shapeKind) {
    case "circle":
    case "ellipse":
    case "oval":
      return `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 ${w} ${h}"><ellipse cx="${w / 2}" cy="${h / 2}" rx="${iw / 2}" ry="${ih / 2}" fill="${fillVal}" stroke="${stroke}" stroke-width="${sw}" /></svg>`;
    case "line": {
      const rad = (angleDeg * Math.PI) / 180;
      const len = Math.max(16, Math.hypot(w, h) - pad * 2);
      const cx = w / 2;
      const cy = h / 2;
      const x1 = cx - (Math.cos(rad) * len) / 2;
      const y1 = cy - (Math.sin(rad) * len) / 2;
      const x2 = cx + (Math.cos(rad) * len) / 2;
      const y2 = cy + (Math.sin(rad) * len) / 2;
      return `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 ${w} ${h}"><line x1="${x1}" y1="${y1}" x2="${x2}" y2="${y2}" stroke="${stroke}" stroke-width="${sw}" stroke-linecap="round" /></svg>`;
    }
    case "arrow": {
      const rad = (angleDeg * Math.PI) / 180;
      const len = Math.max(24, Math.hypot(w, h) - pad * 2);
      const head = Math.min(16, Math.max(10, sw * 4));
      const cx = w / 2;
      const cy = h / 2;
      const cos = Math.cos(rad);
      const sin = Math.sin(rad);
      const x1 = cx - (cos * len) / 2;
      const y1 = cy - (sin * len) / 2;
      const x2 = cx + (cos * len) / 2;
      const y2 = cy + (sin * len) / 2;
      const bx = x2 - cos * head;
      const by = y2 - sin * head;
      const px = -sin * (head * 0.55);
      const py = cos * (head * 0.55);
      return `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 ${w} ${h}"><line x1="${x1}" y1="${y1}" x2="${bx}" y2="${by}" stroke="${stroke}" stroke-width="${sw}" stroke-linecap="round" /><polygon points="${x2},${y2} ${bx + px},${by + py} ${bx - px},${by - py}" fill="${stroke}" /></svg>`;
    }
    case "triangle":
      return `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 ${w} ${h}"><polygon points="${w / 2},${pad} ${w - pad},${h - pad} ${pad},${h - pad}" fill="${fillVal}" stroke="${stroke}" stroke-width="${sw}" stroke-linejoin="round" /></svg>`;
    case "diamond":
      return `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 ${w} ${h}"><polygon points="${w / 2},${pad} ${w - pad},${h / 2} ${w / 2},${h - pad} ${pad},${h / 2}" fill="${fillVal}" stroke="${stroke}" stroke-width="${sw}" stroke-linejoin="round" /></svg>`;
    case "square":
    case "rectangle":
    default:
      return `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 ${w} ${h}"><rect x="${pad}" y="${pad}" width="${iw}" height="${ih}" rx="6" fill="${fillVal}" stroke="${stroke}" stroke-width="${sw}" /></svg>`;
  }
}

interface RecognizedShape {
  kind: "line" | "arrow" | "triangle" | "square" | "rectangle" | "circle" | "oval" | "diamond";
  x: number;
  y: number;
  w: number;
  h: number;
  angleDeg?: number;
}

function recognizeFreehandShape(
  pts: InkPoint[],
  mode: "assisted" | "intelligent",
): RecognizedShape | null {
  if (pts.length < 8) return null;
  let minX = Infinity;
  let minY = Infinity;
  let maxX = -Infinity;
  let maxY = -Infinity;
  let pathLen = 0;

  for (let i = 0; i < pts.length; i++) {
    const p = pts[i]!;
    if (p.x < minX) minX = p.x;
    if (p.y < minY) minY = p.y;
    if (p.x > maxX) maxX = p.x;
    if (p.y > maxY) maxY = p.y;
    if (i > 0) {
      pathLen += Math.hypot(p.x - pts[i - 1]!.x, p.y - pts[i - 1]!.y);
    }
  }

  let w = maxX - minX;
  let h = maxY - minY;
  const diag = Math.hypot(w, h);
  if (diag < 24) return null;

  const first = pts[0]!;
  const last = pts[pts.length - 1]!;
  const endDist = Math.hypot(last.x - first.x, last.y - first.y);

  if (endDist > diag * 0.65) {
    const splitIdx = Math.floor(pts.length * 0.72);
    const shaftEnd = pts[splitIdx]!;
    const shaftDist = Math.hypot(shaftEnd.x - first.x, shaftEnd.y - first.y);
    let shaftLen = 0;
    for (let i = 1; i <= splitIdx; i++) {
      shaftLen += Math.hypot(pts[i]!.x - pts[i - 1]!.x, pts[i]!.y - pts[i - 1]!.y);
    }
    const tailLen = pathLen - shaftLen;

    if (shaftDist > 28 && shaftLen / shaftDist < 1.1 && tailLen > 10 && tailLen < shaftDist * 0.65) {
      let angleDeg = (Math.atan2(shaftEnd.y - first.y, shaftEnd.x - first.x) * 180) / Math.PI;
      if (mode === "intelligent") {
        angleDeg = Math.round(angleDeg / 15) * 15;
      }
      const boxW = Math.max(28, Math.abs(shaftEnd.x - first.x) + 24);
      const boxH = Math.max(28, Math.abs(shaftEnd.y - first.y) + 24);
      const cx = (first.x + shaftEnd.x) / 2;
      const cy = (first.y + shaftEnd.y) / 2;
      return { kind: "arrow", x: cx - boxW / 2, y: cy - boxH / 2, w: boxW, h: boxH, angleDeg };
    }

    if (endDist > 26 && pathLen / endDist < 1.1) {
      let angleDeg = (Math.atan2(last.y - first.y, last.x - first.x) * 180) / Math.PI;
      if (mode === "intelligent") {
        angleDeg = Math.round(angleDeg / 15) * 15;
      }
      const boxW = Math.max(20, w + 16);
      const boxH = Math.max(20, h + 16);
      const cx = (first.x + last.x) / 2;
      const cy = (first.y + last.y) / 2;
      return { kind: "line", x: cx - boxW / 2, y: cy - boxH / 2, w: boxW, h: boxH, angleDeg };
    }
  }

  if (endDist > diag * 0.28 || w < 20 || h < 20) return null;

  const cx = (minX + maxX) / 2;
  const cy = (minY + maxY) / 2;
  const rx = w / 2;
  const ry = h / 2;

  let ellipseErr = 0;
  let rectErr = 0;
  let diamondErr = 0;
  let topWidthSum = 0;
  let topCount = 0;
  let botWidthSum = 0;
  let botCount = 0;

  for (const p of pts) {
    const nx = (p.x - cx) / rx;
    const ny = (p.y - cy) / ry;
    ellipseErr += Math.abs(Math.hypot(nx, ny) - 1);
    rectErr += Math.min(Math.abs(Math.abs(nx) - 1), Math.abs(Math.abs(ny) - 1));
    diamondErr += Math.abs(Math.abs(nx) + Math.abs(ny) - 1);

    if (ny < -0.35) {
      topWidthSum += Math.abs(nx);
      topCount++;
    } else if (ny > 0.35) {
      botWidthSum += Math.abs(nx);
      botCount++;
    }
  }
  ellipseErr /= pts.length;
  rectErr /= pts.length;
  diamondErr /= pts.length;

  const avgTopW = topCount > 0 ? topWidthSum / topCount : 0.5;
  const avgBotW = botCount > 0 ? botWidthSum / botCount : 0.5;

  if (avgTopW < 0.36 && avgBotW > 0.62 && rectErr > 0.14) {
    if (mode === "intelligent") {
      w = Math.round(w / 10) * 10;
      h = Math.round(h / 10) * 10;
    }
    return { kind: "triangle", x: cx - w / 2, y: cy - h / 2, w, h };
  }

  if (diamondErr < 0.14 && diamondErr < ellipseErr && diamondErr < rectErr) {
    if (mode === "intelligent" && Math.abs(w - h) / Math.max(w, h) < 0.2) {
      const side = Math.round(((w + h) / 2) / 10) * 10;
      w = side;
      h = side;
    }
    return { kind: "diamond", x: cx - w / 2, y: cy - h / 2, w, h };
  }

  if (ellipseErr < 0.16 && ellipseErr <= rectErr) {
    const aspect = Math.min(w, h) / Math.max(w, h);
    const isCircle = aspect > (mode === "intelligent" ? 0.78 : 0.85);
    if (isCircle) {
      const d = mode === "intelligent" ? Math.round(((w + h) / 2) / 10) * 10 : (w + h) / 2;
      return { kind: "circle", x: cx - d / 2, y: cy - d / 2, w: d, h: d };
    }
    return { kind: "oval", x: cx - w / 2, y: cy - h / 2, w, h };
  }

  if (rectErr < 0.17) {
    const aspect = Math.min(w, h) / Math.max(w, h);
    const isSquare = aspect > (mode === "intelligent" ? 0.78 : 0.85);
    if (isSquare) {
      const side = mode === "intelligent" ? Math.round(((w + h) / 2) / 10) * 10 : (w + h) / 2;
      return { kind: "square", x: cx - side / 2, y: cy - side / 2, w: side, h: side };
    }
    if (mode === "intelligent") {
      w = Math.round(w / 10) * 10;
      h = Math.round(h / 10) * 10;
    }
    return { kind: "rectangle", x: cx - w / 2, y: cy - h / 2, w, h };
  }

  return null;
}

function plainText(content: string, format: TextPayload["format"]): string {
  if (format === "markdown") {
    return content.replace(/^#{1,6}\s+/gm, "").replace(/(\*\*|__|`)/g, "");
  }
  if (format === "html") {
    return content
      .replace(/<br\s*\/?>/gi, "\n")
      .replace(/<\/(p|div|li|h[1-6])>/gi, "\n")
      .replace(/<[^>]*>/g, "")
      .replace(/&nbsp;/g, " ")
      .replace(/&lt;/g, "<")
      .replace(/&gt;/g, ">")
      .replace(/&amp;/g, "&");
  }
  return content;
}

function prepareSvg(raw: string, css: string): string {
  let svg = raw.trim();
  if (!/<svg\b[^>]*\sxmlns\s*=/.test(svg)) {
    svg = svg.replace(/<svg\b/, '<svg xmlns="http://www.w3.org/2000/svg"');
  }
  if (css) {
    svg = svg.replace(/<svg\b[^>]*>/, (m) => (m.endsWith("/>") ? m : `${m}<style>${css}</style>`));
  }
  return svg;
}

function pointSegmentDistance(p: Vec, a: Vec, b: Vec): number {
  const abx = b.x - a.x;
  const aby = b.y - a.y;
  const lenSq = abx * abx + aby * aby;
  if (lenSq <= Number.EPSILON) return Math.hypot(p.x - a.x, p.y - a.y);
  const t = clamp(((p.x - a.x) * abx + (p.y - a.y) * aby) / lenSq, 0, 1);
  return Math.hypot(p.x - (a.x + abx * t), p.y - (a.y + aby * t));
}

function anchorPoint(o: SceneObject, uv: { u: number; v: number }, offset: Vec): Vec {
  const t = o.transform;
  const w = t.width * effScale(t.scaleX);
  const h = t.height * effScale(t.scaleY);
  const cx = offset.x + t.x + t.width / 2;
  const cy = offset.y + t.y + t.height / 2;
  const lx = (uv.u - 0.5) * w;
  const ly = (uv.v - 0.5) * h;
  const rad = (t.rotationDeg * Math.PI) / 180;
  const cos = Math.cos(rad);
  const sin = Math.sin(rad);
  return { x: cx + lx * cos - ly * sin, y: cy + lx * sin + ly * cos };
}

function anchorDirection(uv: { u: number; v: number }, from: Vec, to: Vec): Vec {
  if (uv.u <= 0.25) return { x: -1, y: 0 };
  if (uv.u >= 0.75) return { x: 1, y: 0 };
  if (uv.v <= 0.25) return { x: 0, y: -1 };
  if (uv.v >= 0.75) return { x: 0, y: 1 };
  const dx = to.x - from.x;
  const dy = to.y - from.y;
  const len = Math.hypot(dx, dy) || 1;
  return { x: dx / len, y: dy / len };
}

function connectorPolyline(
  c: ConnectorPayload,
  manifest: DocumentManifest,
  pageOffsets: Map<string, Vec>,
): Vec[] | null {
  const src = manifest.objects[c.sourceObjectId];
  const dst = manifest.objects[c.targetObjectId];
  if (!src || !dst) return null;

  const srcOff = pageOffsets.get(src.pageId) ?? { x: 0, y: 0 };
  const dstOff = pageOffsets.get(dst.pageId) ?? { x: 0, y: 0 };
  const p0 = anchorPoint(src, c.sourceAnchorUV, srcOff);
  const p1 = anchorPoint(dst, c.targetAnchorUV, dstOff);

  switch (c.routing) {
    case "straight":
      return [p0, p1];
    case "orthogonal": {
      const midX = (p0.x + p1.x) / 2;
      return [p0, { x: midX, y: p0.y }, { x: midX, y: p1.y }, p1];
    }
    case "bezier":
    default: {
      let c1: Vec;
      let c2: Vec;
      if (c.controlPoint1 && c.controlPoint2) {
        c1 = { x: srcOff.x + c.controlPoint1.x, y: srcOff.y + c.controlPoint1.y };
        c2 = { x: dstOff.x + c.controlPoint2.x, y: dstOff.y + c.controlPoint2.y };
      } else {
        const dist = clamp(Math.hypot(p1.x - p0.x, p1.y - p0.y) * 0.4, 30, 200);
        const d0 = anchorDirection(c.sourceAnchorUV, p0, p1);
        const d1 = anchorDirection(c.targetAnchorUV, p1, p0);
        c1 = { x: p0.x + d0.x * dist, y: p0.y + d0.y * dist };
        c2 = { x: p1.x + d1.x * dist, y: p1.y + d1.y * dist };
      }
      const out: Vec[] = [];
      const steps = 32;
      for (let i = 0; i <= steps; i++) {
        const t = i / steps;
        const mt = 1 - t;
        const a = mt * mt * mt;
        const b = 3 * mt * mt * t;
        const cc = 3 * mt * t * t;
        const d = t * t * t;
        out.push({
          x: a * p0.x + b * c1.x + cc * c2.x + d * p1.x,
          y: a * p0.y + b * c1.y + cc * c2.y + d * p1.y,
        });
      }
      return out;
    }
  }
}

function rotatedBox(t: Transform2D, offset: Vec = { x: 0, y: 0 }): Box {
  const w = t.width * effScale(t.scaleX);
  const h = t.height * effScale(t.scaleY);
  const cx = offset.x + t.x + t.width / 2;
  const cy = offset.y + t.y + t.height / 2;
  const rad = (t.rotationDeg * Math.PI) / 180;
  const cos = Math.abs(Math.cos(rad));
  const sin = Math.abs(Math.sin(rad));
  const ex = (w * cos + h * sin) / 2;
  const ey = (w * sin + h * cos) / 2;
  return { minX: cx - ex, minY: cy - ey, maxX: cx + ex, maxY: cy + ey };
}

function boxOfPoints(pts: Vec[], pad: number, offset: Vec = { x: 0, y: 0 }): Box | null {
  if (pts.length === 0) return null;
  let minX = Infinity;
  let minY = Infinity;
  let maxX = -Infinity;
  let maxY = -Infinity;
  for (const p of pts) {
    const px = p.x + offset.x;
    const py = p.y + offset.y;
    if (px < minX) minX = px;
    if (py < minY) minY = py;
    if (px > maxX) maxX = px;
    if (py > maxY) maxY = py;
  }
  return { minX: minX - pad, minY: minY - pad, maxX: maxX + pad, maxY: maxY + pad };
}

// ============================================================================
// PDF EXPORT ENCODER (Builds valid multi-page PDF 1.4 from high-res JPEG pages)
// ============================================================================

function base64ToUint8Array(base64: string): Uint8Array {
  const binary = atob(base64);
  const len = binary.length;
  const bytes = new Uint8Array(len);
  for (let i = 0; i < len; i++) {
    bytes[i] = binary.charCodeAt(i);
  }
  return bytes;
}

interface ExportedPageImage {
  widthPt: number;
  heightPt: number;
  pixelWidth: number;
  pixelHeight: number;
  jpegBytes: Uint8Array;
}

function assemblePdfFromJpegPages(pages: ExportedPageImage[]): Uint8Array {
  const encoder = new TextEncoder();
  const chunks: Uint8Array[] = [];
  let offset = 0;

  const pushStr = (s: string) => {
    const b = encoder.encode(s);
    chunks.push(b);
    offset += b.byteLength;
  };

  const pushBytes = (b: Uint8Array) => {
    chunks.push(b);
    offset += b.byteLength;
  };

  const totalObjects = 2 + pages.length * 3;
  const xrefOffsets = new Array<number>(totalObjects + 1).fill(0);

  pushStr("%PDF-1.4\n%\xE2\xE3\xCF\xD3\n");

  xrefOffsets[1] = offset;
  pushStr("1 0 obj\n<< /Type /Catalog /Pages 2 0 R >>\nendobj\n");

  const kidsRefs = pages.map((_, i) => `${3 + i * 3} 0 R`).join(" ");
  xrefOffsets[2] = offset;
  pushStr(`2 0 obj\n<< /Type /Pages /Kids [ ${kidsRefs} ] /Count ${pages.length} >>\nendobj\n`);

  pages.forEach((p, i) => {
    const pageObjNum = 3 + i * 3;
    const contentObjNum = pageObjNum + 1;
    const imgObjNum = pageObjNum + 2;

    const wPt = Number(p.widthPt.toFixed(2));
    const hPt = Number(p.heightPt.toFixed(2));

    xrefOffsets[pageObjNum] = offset;
    pushStr(
      `${pageObjNum} 0 obj\n` +
        `<< /Type /Page /Parent 2 0 R ` +
        `/MediaBox [ 0 0 ${wPt} ${hPt} ] ` +
        `/Resources << /XObject << /Im0 ${imgObjNum} 0 R >> >> ` +
        `/Contents ${contentObjNum} 0 R >>\n` +
        `endobj\n`,
    );

    const streamStr = `q\n${wPt} 0 0 ${hPt} 0 0 cm\n/Im0 Do\nQ\n`;
    const streamBytes = encoder.encode(streamStr);
    xrefOffsets[contentObjNum] = offset;
    pushStr(`${contentObjNum} 0 obj\n<< /Length ${streamBytes.byteLength} >>\nstream\n`);
    pushBytes(streamBytes);
    pushStr("endstream\nendobj\n");

    xrefOffsets[imgObjNum] = offset;
    pushStr(
      `${imgObjNum} 0 obj\n` +
        `<< /Type /XObject /Subtype /Image ` +
        `/Width ${p.pixelWidth} /Height ${p.pixelHeight} ` +
        `/ColorSpace /DeviceRGB /BitsPerComponent 8 ` +
        `/Filter /DCTDecode /Length ${p.jpegBytes.byteLength} >>\n` +
        `stream\n`,
    );
    pushBytes(p.jpegBytes);
    pushStr("\nendstream\nendobj\n");
  });

  const xrefStart = offset;
  pushStr(`xref\n0 ${totalObjects + 1}\n`);
  pushStr("0000000000 65535 f \n");
  for (let i = 1; i <= totalObjects; i++) {
    const offStr = String(xrefOffsets[i]).padStart(10, "0");
    pushStr(`${offStr} 00000 n \n`);
  }

  pushStr(
    `trailer\n<< /Size ${totalObjects + 1} /Root 1 0 R >>\nstartxref\n${xrefStart}\n%%EOF\n`,
  );

  const out = new Uint8Array(offset);
  let pos = 0;
  for (const c of chunks) {
    out.set(c, pos);
    pos += c.byteLength;
  }
  return out;
}

function triggerBrowserDownload(bytes: Uint8Array, filename: string, mimeType: string): void {
  const blob = new Blob([bytes.buffer as ArrayBuffer], { type: mimeType });
  const url = URL.createObjectURL(blob);
  const a = document.createElement("a");
  a.href = url;
  a.download = filename;
  a.style.display = "none";
  document.body.appendChild(a);
  a.click();
  setTimeout(() => {
    a.remove();
    URL.revokeObjectURL(url);
  }, 1500);
}

// ============================================================================
// VIEWPORT ENGINE
// ============================================================================

export class ViewportEngine {
  public readonly container: HTMLElement;
  public readonly baseCanvas: HTMLCanvasElement;
  public readonly sceneCanvas: HTMLCanvasElement;
  public readonly overlayCanvas: HTMLCanvasElement;

  public drawDefaultSelection = true;

  private readonly baseCtx: CanvasRenderingContext2D;
  private readonly sceneCtx: CanvasRenderingContext2D;
  private readonly overlayCtx: CanvasRenderingContext2D;

  private readonly tree = new RBush<SpatialItem>();
  private readonly painters = new Set<OverlayPainter>();

  private cssWidth = 1;
  private cssHeight = 1;
  private dpr = 1;

  private pageLayouts: PageLayoutRect[] = [];
  private pageLayoutMap = new Map<string, PageLayoutRect>();
  private isSyncingPageFromScroll = false;

  private wheelMode: "zoom" | "pan";
  private assetUrlResolver: ((hash: string) => string | null) | null;

  private rafId: number | null = null;
  private pending = { base: false, scene: false, overlay: false };
  private disposed = false;

  private resizeObserver: ResizeObserver | null = null;
  private dprQuery: MediaQueryList | null = null;
  private unsubscribeStore: (() => void) | null = null;
  private unsubscribeTool: (() => void) | null = null;

  // PDF rendering caches (supports both PDFium PNGs and PDF.js documents)
  private readonly pdfBitmaps = new Map<string, ImageBitmap>();
  private readonly pdfPending = new Set<string>();
  private readonly pdfFailed = new Map<string, number>();
  private readonly pdfJsDocs = new Map<string, Promise<PdfJsDocumentLike>>();
  private pdfInflight = 0;

  private readonly images = new Map<string, CachedImage>();
  private readonly textCache = new Map<string, string[]>();

  // Interactive pointer state
  private activeStroke: ActiveInkStroke | null = null;
  private activeShapeDraft: ActiveShapeDraft | null = null;
  private activeConnectorDraft: ActiveConnectorDraft | null = null;
  private activeFrameDraft: ActiveFrameDraft | null = null;
  private activeDrag: ActiveDragState | null = null;
  private hoverWorldPos: Vec | null = null;
  private activeTextEditor: HTMLTextAreaElement | null = null;

  constructor(container: HTMLElement, options: ViewportEngineOptions = {}) {
    this.container = container;
    this.wheelMode = options.wheelMode ?? "pan";
    this.assetUrlResolver = options.assetUrlResolver ?? null;

    if (getComputedStyle(container).position === "static") {
      container.style.position = "relative";
    }
    container.style.overflow = "hidden";
    container.style.touchAction = "none";

    this.baseCanvas = this.makeCanvas();
    this.sceneCanvas = this.makeCanvas();
    this.overlayCanvas = this.makeCanvas();
    container.append(this.baseCanvas, this.sceneCanvas, this.overlayCanvas);

    const base = this.baseCanvas.getContext("2d", { alpha: true });
    const scene = this.sceneCanvas.getContext("2d", { alpha: true });
    const overlay = this.overlayCanvas.getContext("2d", { alpha: true, desynchronized: true });
    if (!base || !scene || !overlay) {
      throw new Error("ViewportEngine: 2D canvas context is unavailable");
    }
    this.baseCtx = base;
    this.sceneCtx = scene;
    this.overlayCtx = overlay;

    container.addEventListener("wheel", this.onWheel, { passive: false });
    container.addEventListener("pointerdown", this.onPointerDown);
    container.addEventListener("pointermove", this.onPointerMove);
    container.addEventListener("pointerup", this.onPointerUp);
    container.addEventListener("pointercancel", this.onPointerCancel);
    container.addEventListener("pointerleave", this.onPointerLeave);
    container.addEventListener("dblclick", this.onDoubleClick);

    this.resizeObserver = new ResizeObserver(() => this.resize());
    this.resizeObserver.observe(container);
    this.watchDpr();
    this.resize();

    this.syncLayoutAndIndex();
    this.centerDocumentInitially();

    let prevPageCount = useLuminarStore.getState().manifest?.pageOrder.length ?? 0;

    this.unsubscribeStore = useLuminarStore.subscribe((state, prev) => {
      const nextPageCount = state.manifest?.pageOrder.length ?? 0;
      if (state.manifest !== prev.manifest) {
        this.syncLayoutAndIndex();
        if (nextPageCount !== prevPageCount && nextPageCount > 0) {
          this.scrollToPage(state.activePageId ?? state.manifest!.pageOrder[0]!);
        }
        prevPageCount = nextPageCount;
        this.requestRender();
      } else if (state.activePageId !== prev.activePageId && state.activePageId) {
        if (!this.isSyncingPageFromScroll) {
          this.scrollToPage(state.activePageId);
        }
        this.requestRender({ base: true, overlay: true });
      } else if (state.camera !== prev.camera) {
        this.updateActivePageFromScroll();
        this.requestRender();
      } else if (state.selectedObjectIds !== prev.selectedObjectIds) {
        this.requestRender({ overlay: true });
      }
    });

    this.unsubscribeTool = toolMachine.subscribe((snap) => {
      this.updateCursor(snap.activeTool);
      this.requestRender({ overlay: true });
    });
    this.updateCursor(toolMachine.getSnapshot().activeTool);

    setActiveViewportEngine(this);
    this.requestRender();
  }

  // --------------------------------------------------------------------------
  // Export: Full Multi-Page PDF & Single-Page PNG
  // --------------------------------------------------------------------------

  private async fetchPdfPageBitmapForExport(
    assetHash: string,
    pageIndex: number,
    scale: number,
  ): Promise<ImageBitmap | null> {
    const cacheKey = `${assetHash}:${pageIndex}:${scale}`;
    const cached = this.pdfBitmaps.get(cacheKey);
    if (cached) return cached;

    try {
      if (!isTauri()) {
        const localBytes = getBrowserPdf(assetHash);
        if (!localBytes) return null;
        return await this.renderPdfJsPageBitmap(assetHash, localBytes, pageIndex, scale);
      }

      const res = await invoke<number[] | ArrayBuffer | Uint8Array>("pdf_render_page", {
        assetHash,
        pageIndex,
        scale,
      });

      let bytes: Uint8Array;
      if (res instanceof Uint8Array) {
        bytes = new Uint8Array(
          res.buffer.slice(res.byteOffset, res.byteOffset + res.byteLength) as ArrayBuffer,
        );
      } else if (res instanceof ArrayBuffer) {
        bytes = new Uint8Array(res);
      } else {
        bytes = Uint8Array.from(res as ArrayLike<number>);
      }

      if (isRawPdfBytes(bytes)) {
        return await this.renderPdfJsPageBitmap(assetHash, bytes, pageIndex, scale);
      }
      return await createImageBitmap(
        new Blob([bytes.buffer as ArrayBuffer], { type: "image/png" }),
      );
    } catch (err) {
      console.warn("Export PDF base page render failed:", err);
      return null;
    }
  }

  private async waitForImageReady(entry: CachedImage, timeoutMs = 2500): Promise<void> {
    if (entry.ready || entry.failed) return;
    await new Promise<void>((resolve) => {
      const timer = setTimeout(resolve, timeoutMs);
      const done = () => {
        clearTimeout(timer);
        resolve();
      };
      entry.img.addEventListener("load", done, { once: true });
      entry.img.addEventListener("error", done, { once: true });
    });
  }

  private async preloadPageAssetsForExport(
    pageId: string,
    manifest: DocumentManifest,
  ): Promise<void> {
    const waits: Promise<void>[] = [];
    for (const obj of Object.values(manifest.objects)) {
      if (obj.pageId !== pageId || !obj.visible) continue;
      if (obj.kind === "image") {
        const url = this.assetUrlResolver?.(obj.payload.assetHash) ?? null;
        if (url) {
          waits.push(this.waitForImageReady(this.getImage(`img:${obj.payload.assetHash}`, url)));
        }
      } else if (obj.kind === "svg" && obj.payload.rawSvg.trim()) {
        const p = obj.payload;
        const css = [
          p.fillOverride ? `path,circle,rect,ellipse,polygon,polyline,text{fill:${p.fillOverride} !important}` : "",
          p.strokeOverride
            ? `path,circle,rect,ellipse,polygon,polyline,line{stroke:${p.strokeOverride} !important}`
            : "",
        ].join("");
        waits.push(this.waitForImageReady(this.svgImage(p.rawSvg, css)));
      } else if (obj.kind === "latex" && obj.payload.compiledSvg.trim()) {
        waits.push(
          this.waitForImageReady(
            this.svgImage(
              obj.payload.compiledSvg,
              obj.payload.foregroundColor ? `svg{color:${obj.payload.foregroundColor}}` : "",
            ),
          ),
        );
      } else if (obj.kind === "ai_obj" && obj.payload.visualSvg) {
        waits.push(this.waitForImageReady(this.svgImage(obj.payload.visualSvg, "")));
      }
    }
    await Promise.all(waits);
  }

  private drawCodeBlockForExport(
    ctx: CanvasRenderingContext2D,
    p: CodePayload,
    w: number,
    h: number,
  ): void {
    ctx.save();
    ctx.fillStyle = "#0f172a";
    roundedRect(ctx, -w / 2, -h / 2, w, h, 8);
    ctx.fill();
    ctx.strokeStyle = "#334155";
    ctx.lineWidth = 1;
    ctx.stroke();

    roundedRect(ctx, -w / 2, -h / 2, w, h, 8);
    ctx.clip();

    ctx.fillStyle = "#1e293b";
    ctx.fillRect(-w / 2, -h / 2, w, 24);
    ctx.fillStyle = "#94a3b8";
    ctx.font = "600 10px ui-monospace, Consolas, monospace";
    ctx.textBaseline = "middle";
    ctx.fillText((p.language || "CODE").toUpperCase(), -w / 2 + 10, -h / 2 + 12);

    ctx.fillStyle = "#e2e8f0";
    ctx.font = "11px ui-monospace, Consolas, monospace";
    ctx.textBaseline = "top";
    const lines = (p.source || "").split("\n");
    let y = -h / 2 + 32;
    for (let i = 0; i < lines.length; i++) {
      if (y > h / 2 - 8) break;
      const prefix = p.showLineNumbers ? `${String(i + 1).padStart(2, " ")}  ` : "";
      ctx.fillText(`${prefix}${lines[i] ?? ""}`, -w / 2 + 10, y, w - 20);
      y += 15;
    }
    ctx.restore();
  }

  private async renderPageToOffscreenCanvas(
    pageId: string,
    manifest: DocumentManifest,
    exportScale = 2.0,
  ): Promise<HTMLCanvasElement | null> {
    const page = manifest.pages[pageId];
    const layout = this.pageLayoutMap.get(pageId);
    if (!page || !layout) return null;

    await this.preloadPageAssetsForExport(pageId, manifest);

    const canvas = document.createElement("canvas");
    canvas.width = Math.max(1, Math.round(page.widthPt * exportScale));
    canvas.height = Math.max(1, Math.round(page.heightPt * exportScale));

    const ctx = canvas.getContext("2d", { alpha: false });
    if (!ctx) return null;

    ctx.scale(exportScale, exportScale);
    ctx.imageSmoothingEnabled = true;
    ctx.imageSmoothingQuality = "high";

    // 1. Page background
    ctx.fillStyle = isTransparent(page.backgroundColor) ? "#ffffff" : page.backgroundColor;
    ctx.fillRect(0, 0, page.widthPt, page.heightPt);

    // 2. Imported PDF page base layer
    if (page.basePdfAssetHash != null && page.basePdfPageIndex != null) {
      const pdfBmp = await this.fetchPdfPageBitmapForExport(
        page.basePdfAssetHash,
        page.basePdfPageIndex,
        Math.max(2.0, exportScale),
      );
      if (pdfBmp) {
        ctx.drawImage(pdfBmp, 0, 0, page.widthPt, page.heightPt);
      }
    }

    // 3. Scene objects belonging to this page (shifted into page-local coordinates)
    const pageObjects = Object.values(manifest.objects)
      .filter((obj) => {
        if (obj.pageId !== pageId || !obj.visible) return false;
        const layer = manifest.layers[obj.layerId];
        return Boolean(layer && layer.visible);
      })
      .sort((a, b) => this.compareOrder(a, b, manifest));

    ctx.save();
    ctx.translate(-layout.x, -layout.y);
    for (const obj of pageObjects) {
      if (obj.kind === "code") {
        const layer = manifest.layers[obj.layerId];
        if (!layer) continue;
        ctx.save();
        ctx.globalAlpha = clamp01(layer.opacity) * clamp01(obj.opacity);
        const t = obj.transform;
        ctx.translate(layout.x + t.x + t.width / 2, layout.y + t.y + t.height / 2);
        ctx.rotate((t.rotationDeg * Math.PI) / 180);
        ctx.scale(t.scaleX || 1, t.scaleY || 1);
        this.drawCodeBlockForExport(ctx, obj.payload, t.width, t.height);
        ctx.restore();
      } else {
        this.drawObject(ctx, obj, manifest);
      }
    }
    ctx.restore();

    return canvas;
  }

  public async exportDocumentAsPdf(filename?: string): Promise<void> {
    const store = useLuminarStore.getState();
    const manifest = store.manifest;
    if (!manifest || manifest.pageOrder.length === 0) {
      store.notify("Nothing to export yet");
      return;
    }

    store.notify("Exporting PDF...");
    try {
      const exportedPages: ExportedPageImage[] = [];

      for (const pageId of manifest.pageOrder) {
        const page = manifest.pages[pageId];
        if (!page) continue;

        const canvas = await this.renderPageToOffscreenCanvas(pageId, manifest, 2.0);
        if (!canvas) continue;

        const dataUrl = canvas.toDataURL("image/jpeg", 0.92);
        const base64 = dataUrl.split(",")[1] ?? "";
        const jpegBytes = base64ToUint8Array(base64);

        exportedPages.push({
          widthPt: page.widthPt,
          heightPt: page.heightPt,
          pixelWidth: canvas.width,
          pixelHeight: canvas.height,
          jpegBytes,
        });
      }

      if (exportedPages.length === 0) {
        store.notify("No pages could be rendered for export");
        return;
      }

      const pdfBytes = assemblePdfFromJpegPages(exportedPages);
      const safeTitle = (manifest.title || "Luminar-Document")
        .replace(/[^a-zA-Z0-9._-]+/g, "_")
        .replace(/^_+|_+$/g, "");
      const outName = filename ?? `${safeTitle || "Luminar-Document"}.pdf`;

      triggerBrowserDownload(pdfBytes, outName, "application/pdf");
      store.notify(`Exported ${outName}`);
    } catch (err) {
      console.error("exportDocumentAsPdf failed:", err);
      store.notify(`PDF export failed: ${String(err)}`);
    }
  }

  public async exportActivePageAsPng(filename?: string): Promise<void> {
    const store = useLuminarStore.getState();
    const manifest = store.manifest;
    if (!manifest || manifest.pageOrder.length === 0) {
      store.notify("Nothing to export yet");
      return;
    }

    const targetPageId = store.activePageId ?? manifest.pageOrder[0]!;
    const page = manifest.pages[targetPageId];
    if (!page) return;

    store.notify("Exporting PNG...");
    try {
      const canvas = await this.renderPageToOffscreenCanvas(targetPageId, manifest, 2.5);
      if (!canvas) return;

      const blob = await new Promise<Blob | null>((resolve) =>
        canvas.toBlob(resolve, "image/png"),
      );
      if (!blob) return;

      const bytes = new Uint8Array(await blob.arrayBuffer());
      const safeTitle = (manifest.title || "Luminar-Page")
        .replace(/[^a-zA-Z0-9._-]+/g, "_")
        .replace(/^_+|_+$/g, "");
      const outName = filename ?? `${safeTitle}-page-${page.index + 1}.png`;

      triggerBrowserDownload(bytes, outName, "image/png");
      store.notify(`Exported ${outName}`);
    } catch (err) {
      console.error("exportActivePageAsPng failed:", err);
      store.notify(`PNG export failed: ${String(err)}`);
    }
  }

  // --------------------------------------------------------------------------
  // Multi-page layout helpers
  // --------------------------------------------------------------------------

  private rebuildPageLayouts(manifest: DocumentManifest): void {
    this.pageLayouts = [];
    this.pageLayoutMap.clear();
    let cursorY = 0;

    for (const pageId of manifest.pageOrder) {
      const page = manifest.pages[pageId];
      if (!page) continue;
      const rect: PageLayoutRect = {
        pageId,
        page,
        x: -page.widthPt / 2,
        y: cursorY,
        width: page.widthPt,
        height: page.heightPt,
      };
      this.pageLayouts.push(rect);
      this.pageLayoutMap.set(pageId, rect);
      cursorY += page.heightPt + PAGE_GAP_PT;
    }
  }

  private centerDocumentInitially(): void {
    const first = this.pageLayouts[0];
    if (!first) return;
    const cam = this.camera;
    useLuminarStore.getState().setCamera({
      panX: this.cssWidth / 2,
      panY: 64,
      zoom: cam.zoom || 1,
    });
  }

  public scrollToPage(pageId: string): void {
    const layout = this.pageLayoutMap.get(pageId);
    if (!layout) return;
    const cam = this.camera;
    useLuminarStore.getState().setCamera({
      panX: this.cssWidth / 2,
      panY: 64 - layout.y * cam.zoom,
    });
  }

  private findPageAtWorld(wx: number, wy: number): PageLayoutRect | null {
    for (const layout of this.pageLayouts) {
      if (
        wx >= layout.x &&
        wx <= layout.x + layout.width &&
        wy >= layout.y &&
        wy <= layout.y + layout.height
      ) {
        return layout;
      }
    }
    let best: PageLayoutRect | null = null;
    let bestDist = Infinity;
    for (const layout of this.pageLayouts) {
      const cy = layout.y + layout.height / 2;
      const d = Math.abs(wy - cy);
      if (d < bestDist) {
        bestDist = d;
        best = layout;
      }
    }
    return best;
  }

  private updateActivePageFromScroll(): void {
    if (this.pageLayouts.length === 0) return;
    const centerWorld = this.screenToWorld(this.cssWidth / 2, this.cssHeight / 2);
    const hit = this.findPageAtWorld(centerWorld.x, centerWorld.y);
    if (!hit) return;
    const state = useLuminarStore.getState();
    if (state.activePageId !== hit.pageId) {
      const editableLayer =
        hit.page.layerOrder.find(
          (lid) => !state.manifest?.layers[lid]?.isProtectedBase,
        ) ?? hit.page.layerOrder[0] ?? null;
      this.isSyncingPageFromScroll = true;
      useLuminarStore.setState({
        activePageId: hit.pageId,
        activeLayerId: editableLayer,
      });
      this.isSyncingPageFromScroll = false;
    }
  }

  // --------------------------------------------------------------------------
  // Setup / lifecycle
  // --------------------------------------------------------------------------

  private updateCursor(tool: string): void {
    switch (tool) {
      case "pen":
      case "highlighter":
      case "shape":
      case "connector":
      case "frame":
        this.container.style.cursor = "crosshair";
        break;
      case "eraser":
        this.container.style.cursor = "none";
        break;
      case "pan":
        this.container.style.cursor = this.activeDrag?.mode === "pan" ? "grabbing" : "grab";
        break;
      case "text":
      case "code":
      case "node":
        this.container.style.cursor = "cell";
        break;
      default:
        this.container.style.cursor = "default";
        break;
    }
  }

  private makeCanvas(): HTMLCanvasElement {
    const c = document.createElement("canvas");
    const s = c.style;
    s.position = "absolute";
    s.left = "0";
    s.top = "0";
    s.width = "100%";
    s.height = "100%";
    s.display = "block";
    s.pointerEvents = "none";
    return c;
  }

  private watchDpr(): void {
    this.dprQuery?.removeEventListener("change", this.onDprChange);
    this.dprQuery = window.matchMedia(`(resolution: ${window.devicePixelRatio}dppx)`);
    this.dprQuery.addEventListener("change", this.onDprChange);
  }

  private onDprChange = (): void => {
    this.resize();
    this.watchDpr();
  };

  private resize(): void {
    if (this.disposed) return;
    const prevW = this.cssWidth;
    const rect = this.container.getBoundingClientRect();
    this.cssWidth = Math.max(1, Math.floor(rect.width));
    this.cssHeight = Math.max(1, Math.floor(rect.height));
    this.dpr = window.devicePixelRatio || 1;
    for (const c of [this.baseCanvas, this.sceneCanvas, this.overlayCanvas]) {
      c.width = Math.max(1, Math.round(this.cssWidth * this.dpr));
      c.height = Math.max(1, Math.round(this.cssHeight * this.dpr));
    }
    if (prevW > 1 && prevW !== this.cssWidth) {
      const cam = this.camera;
      useLuminarStore.getState().setCamera({
        panX: cam.panX + (this.cssWidth - prevW) / 2,
      });
    }
    this.requestRender();
  }

  public get width(): number {
    return this.cssWidth;
  }

  public get height(): number {
    return this.cssHeight;
  }

  public getDevicePixelRatio(): number {
    return this.dpr;
  }

  public setWheelMode(mode: "zoom" | "pan"): void {
    this.wheelMode = mode;
  }

  public setAssetUrlResolver(fn: ((assetHash: string) => string | null) | null): void {
    this.assetUrlResolver = fn;
    this.requestRender({ scene: true });
  }

  public addOverlayPainter(painter: OverlayPainter): () => void {
    this.painters.add(painter);
    this.requestRender({ overlay: true });
    return () => {
      this.painters.delete(painter);
      this.requestRender({ overlay: true });
    };
  }

  public invalidateTiles(): void {
    this.closePdfBitmaps();
    this.requestRender({ base: true });
  }

  public dispose(): void {
    if (this.disposed) return;
    this.disposed = true;

    if (activeEngineInstance === this) {
      setActiveViewportEngine(null);
    }

    if (this.rafId !== null) cancelAnimationFrame(this.rafId);
    this.rafId = null;

    this.closeTextEditor(false);
    this.resizeObserver?.disconnect();
    this.resizeObserver = null;
    this.dprQuery?.removeEventListener("change", this.onDprChange);
    this.dprQuery = null;
    this.unsubscribeStore?.();
    this.unsubscribeStore = null;
    this.unsubscribeTool?.();
    this.unsubscribeTool = null;

    this.container.removeEventListener("wheel", this.onWheel);
    this.container.removeEventListener("pointerdown", this.onPointerDown);
    this.container.removeEventListener("pointermove", this.onPointerMove);
    this.container.removeEventListener("pointerup", this.onPointerUp);
    this.container.removeEventListener("pointercancel", this.onPointerCancel);
    this.container.removeEventListener("pointerleave", this.onPointerLeave);
    this.container.removeEventListener("dblclick", this.onDoubleClick);

    this.closePdfBitmaps();
    this.pdfFailed.clear();
    for (const docPromise of this.pdfJsDocs.values()) {
      void docPromise
        .then((doc) => {
          if (typeof doc.destroy === "function") return doc.destroy();
          if (typeof doc.cleanup === "function") return doc.cleanup();
        })
        .catch(() => {});
    }
    this.pdfJsDocs.clear();
    this.images.clear();
    this.textCache.clear();
    this.painters.clear();
    this.tree.clear();

    this.baseCanvas.remove();
    this.sceneCanvas.remove();
    this.overlayCanvas.remove();
  }

  private closePdfBitmaps(): void {
    for (const bmp of this.pdfBitmaps.values()) bmp.close();
    this.pdfBitmaps.clear();
  }

  // --------------------------------------------------------------------------
  // Inline Text (`T`), Code (`K`), & Node (`N`) Editors
  // --------------------------------------------------------------------------

  private openInlineTextEditor(
    pageLayout: PageLayoutRect,
    localX: number,
    localY: number,
    existingObj?: SceneObject,
  ): void {
    this.closeTextEditor(true);

    const screenPos = this.worldToScreen(
      pageLayout.x + localX,
      pageLayout.y + localY,
    );
    const cam = this.camera;

    const textarea = document.createElement("textarea");
    textarea.placeholder = "Type notes here... (Ctrl+Enter or click outside to finish)";
    textarea.value =
      existingObj && existingObj.kind === "text" ? existingObj.payload.content : "";

    const initialW = existingObj ? existingObj.transform.width : 240;
    const initialH = existingObj ? existingObj.transform.height : 64;
    const fontSizePt =
      existingObj && existingObj.kind === "text" ? existingObj.payload.fontSizePt : 14;
    const color =
      existingObj && existingObj.kind === "text" ? existingObj.payload.color : "#0f172a";

    Object.assign(textarea.style, {
      position: "absolute",
      left: `${Math.max(8, screenPos.x)}px`,
      top: `${Math.max(52, screenPos.y)}px`,
      width: `${Math.max(160, initialW * cam.zoom)}px`,
      minHeight: `${Math.max(44, initialH * cam.zoom)}px`,
      zIndex: "180",
      padding: "6px 8px",
      borderRadius: "6px",
      border: "1.5px solid #3b82f6",
      background: "rgba(255, 255, 255, 0.96)",
      color,
      fontFamily: "system-ui, -apple-system, sans-serif",
      fontSize: `${Math.max(11, fontSizePt * cam.zoom)}px`,
      lineHeight: "1.35",
      resize: "both",
      outline: "none",
      boxShadow: "0 8px 24px rgba(15, 23, 42, 0.18)",
    });

    const commit = async () => {
      if (this.activeTextEditor !== textarea) return;
      this.activeTextEditor = null;
      const text = textarea.value.trim();
      const boxW = Math.max(80, textarea.offsetWidth / this.camera.zoom);
      const boxH = Math.max(28, textarea.offsetHeight / this.camera.zoom);
      textarea.remove();

      if (!text) return;

      const store = useLuminarStore.getState();
      const manifest = store.manifest;
      if (!manifest) return;

      const targetLayerId =
        this.ensureEditableLayerForPage(pageLayout.pageId) ?? pageLayout.page.layerOrder[0];
      if (!targetLayerId) return;

      if (existingObj && existingObj.kind === "text") {
        const after: SceneObject = structuredClone(existingObj);
        if (after.kind === "text") {
          after.payload.content = text;
          after.transform.width = boxW;
          after.transform.height = boxH;
        }
        await store.applyPatch({
          type: "UpdateObject",
          objectId: existingObj.id,
          before: existingObj,
          after,
        });
        return;
      }

      const existingZ = Object.values(manifest.objects)
        .filter((o) => o.pageId === pageLayout.pageId && o.layerId === targetLayerId)
        .map((o) => o.zIndex);
      const nextZ = (existingZ.length > 0 ? Math.max(...existingZ) : 0) + 1;

      const textObj: SceneObject = {
        id: crypto.randomUUID(),
        pageId: pageLayout.pageId,
        layerId: targetLayerId,
        kind: "text",
        transform: {
          x: clamp(localX, 8, Math.max(8, pageLayout.width - boxW - 8)),
          y: clamp(localY, 8, Math.max(8, pageLayout.height - boxH - 8)),
          width: boxW,
          height: boxH,
          rotationDeg: 0,
          scaleX: 1,
          scaleY: 1,
          aspectLocked: false,
        },
        visible: true,
        locked: false,
        opacity: 1,
        zIndex: nextZ,
        payload: {
          content: text,
          format: "plain",
          fontFamily: "system-ui, -apple-system, sans-serif",
          fontSizePt,
          color,
          backgroundColor: "transparent",
          paddingPt: 4,
        },
      };

      await store.applyPatch({
        type: "AddObject",
        object: textObj,
      });
      store.selectObjects([textObj.id]);
      toolMachine.setTool("select");
    };

    textarea.addEventListener("keydown", (ev) => {
      if ((ev.ctrlKey || ev.metaKey) && ev.key === "Enter") {
        ev.preventDefault();
        void commit();
      } else if (ev.key === "Escape") {
        ev.preventDefault();
        this.closeTextEditor(false);
      }
    });

    textarea.addEventListener("blur", () => {
      void commit();
    });

    this.container.appendChild(textarea);
    this.activeTextEditor = textarea;
    requestAnimationFrame(() => textarea.focus());
  }

  private closeTextEditor(commit: boolean): void {
    if (!this.activeTextEditor) return;
    const el = this.activeTextEditor;
    if (!commit) {
      this.activeTextEditor = null;
      el.remove();
    } else {
      el.blur();
    }
  }

  private async createCodeBlockAt(
    pageLayout: PageLayoutRect,
    localX: number,
    localY: number,
  ): Promise<void> {
    const layerId = this.ensureEditableLayerForPage(pageLayout.pageId);
    if (!layerId) return;

    const store = useLuminarStore.getState();
    const manifest = store.manifest;
    if (!manifest) return;

    const existingZ = Object.values(manifest.objects)
      .filter((o) => o.pageId === pageLayout.pageId && o.layerId === layerId)
      .map((o) => o.zIndex);
    const nextZ = (existingZ.length > 0 ? Math.max(...existingZ) : 0) + 1;

    const w = 420;
    const h = 190;
    const codeObj: SceneObject = {
      id: crypto.randomUUID(),
      pageId: pageLayout.pageId,
      layerId,
      kind: "code",
      transform: {
        x: clamp(localX, 12, Math.max(12, pageLayout.width - w - 12)),
        y: clamp(localY, 12, Math.max(12, pageLayout.height - h - 12)),
        width: w,
        height: h,
        rotationDeg: 0,
        scaleX: 1,
        scaleY: 1,
        aspectLocked: false,
      },
      visible: true,
      locked: false,
      opacity: 1,
      zIndex: nextZ,
      payload: {
        language: "python",
        source: "# Write or paste code here\ndef solve(x):\n    return x * 2\n",
        origin: "manual",
        showLineNumbers: true,
        executionCount: null,
        outputs: [],
      },
    };

    await store.applyPatch({
      type: "AddObject",
      object: codeObj,
    });
    store.selectObjects([codeObj.id]);
    toolMachine.setTool("select");
  }

  private async createNodeAt(
    pageLayout: PageLayoutRect,
    localX: number,
    localY: number,
  ): Promise<void> {
    const layerId = this.ensureEditableLayerForPage(pageLayout.pageId);
    if (!layerId) return;

    const store = useLuminarStore.getState();
    const manifest = store.manifest;
    if (!manifest) return;

    const existingNodes = Object.values(manifest.objects).filter(
      (o) => o.pageId === pageLayout.pageId && o.kind === "node",
    );
    const existingZ = Object.values(manifest.objects)
      .filter((o) => o.pageId === pageLayout.pageId && o.layerId === layerId)
      .map((o) => o.zIndex);
    const nextZ = (existingZ.length > 0 ? Math.max(...existingZ) : 0) + 1;

    const w = 240;
    const h = 132;
    const nodeObj: SceneObject = {
      id: crypto.randomUUID(),
      pageId: pageLayout.pageId,
      layerId,
      kind: "node",
      transform: {
        x: clamp(localX - w / 2, 12, Math.max(12, pageLayout.width - w - 12)),
        y: clamp(localY - 20, 12, Math.max(12, pageLayout.height - h - 12)),
        width: w,
        height: h,
        rotationDeg: 0,
        scaleX: 1,
        scaleY: 1,
        aspectLocked: false,
      },
      visible: true,
      locked: false,
      opacity: 1,
      zIndex: nextZ,
      payload: {
        title: `[macos] Note #${existingNodes.length + 1}`,
        bodyMarkdown: "Double-click to edit note or switch frame style (macOS, ComfyUI, Lo-Fi, Clean).",
        badgeNumber: existingNodes.length + 1,
        backgroundColor: "#ffffff",
        borderColor: "#cbd5e1",
      },
    };

    await store.applyPatch({
      type: "AddObject",
      object: nodeObj,
    });
    store.selectObjects([nodeObj.id]);
    toolMachine.setTool("select");
    this.openNodeEditor(pageLayout, nodeObj);
  }

  private openNodeEditor(pageLayout: PageLayoutRect, nodeObj: SceneObject): void {
    if (nodeObj.kind !== "node") return;
    this.closeTextEditor(false);

    const screenPos = this.worldToScreen(
      pageLayout.x + nodeObj.transform.x,
      pageLayout.y + nodeObj.transform.y,
    );

    const rawTitle = nodeObj.payload.title ?? "";
    const styleMatch = rawTitle.match(/^\[(macos|comfy|lofi|clean)\]\s*(.*)$/i);
    const initialStyle = (styleMatch?.[1]?.toLowerCase() ?? "macos") as
      | "macos"
      | "comfy"
      | "lofi"
      | "clean";
    const cleanTitle = styleMatch ? styleMatch[2]! : rawTitle;

    const panel = document.createElement("div");
    Object.assign(panel.style, {
      position: "absolute",
      left: `${Math.max(12, Math.min(this.cssWidth - 310, screenPos.x))}px`,
      top: `${Math.max(54, Math.min(this.cssHeight - 250, screenPos.y))}px`,
      width: "296px",
      zIndex: "210",
      background: "#161b24",
      border: "1px solid rgba(148, 163, 184, 0.25)",
      borderRadius: "12px",
      padding: "12px",
      boxShadow: "0 16px 36px rgba(0, 0, 0, 0.45)",
      color: "#e2e8f0",
      fontFamily: "system-ui, -apple-system, sans-serif",
      fontSize: "12px",
    });

    panel.innerHTML = `
      <div style="display:flex;align-items:center;justify-content:space-between;margin-bottom:8px;">
        <span style="font-weight:600;color:#f8fafc;">Edit Node & Frame</span>
        <select id="lum-node-style" style="background:#0f141c;color:#cbd5e1;border:1px solid rgba(255,255,255,0.14);border-radius:6px;padding:3px 6px;font-size:11px;">
          <option value="macos">macOS Window</option>
          <option value="comfy">ComfyUI Node</option>
          <option value="lofi">Lo-Fi Wireframe</option>
          <option value="clean">Clean Card</option>
        </select>
      </div>
      <input id="lum-node-title" type="text" placeholder="Node title..." style="width:100%;box-sizing:border-box;margin-bottom:8px;background:#0f141c;color:#f8fafc;border:1px solid rgba(255,255,255,0.14);border-radius:6px;padding:6px 8px;font-size:12px;outline:none;" />
      <textarea id="lum-node-body" rows="4" placeholder="Write note about connected block..." style="width:100%;box-sizing:border-box;resize:vertical;background:#0f141c;color:#e2e8f0;border:1px solid rgba(255,255,255,0.14);border-radius:6px;padding:6px 8px;font-size:12px;line-height:1.4;outline:none;"></textarea>
      <div style="display:flex;justify-content:flex-end;gap:6px;margin-top:8px;">
        <button id="lum-node-cancel" type="button" style="background:transparent;color:#94a3b8;border:1px solid rgba(255,255,255,0.12);border-radius:6px;padding:4px 10px;font-size:11px;cursor:pointer;">Cancel</button>
        <button id="lum-node-save" type="button" style="background:#6366f1;color:#fff;border:none;border-radius:6px;padding:4px 12px;font-size:11px;font-weight:600;cursor:pointer;">Done</button>
      </div>
    `;

    const styleSelect = panel.querySelector("#lum-node-style") as HTMLSelectElement;
    const titleInput = panel.querySelector("#lum-node-title") as HTMLInputElement;
    const bodyInput = panel.querySelector("#lum-node-body") as HTMLTextAreaElement;
    const cancelBtn = panel.querySelector("#lum-node-cancel") as HTMLButtonElement;
    const saveBtn = panel.querySelector("#lum-node-save") as HTMLButtonElement;

    styleSelect.value = initialStyle;
    titleInput.value = cleanTitle;
    bodyInput.value = nodeObj.payload.bodyMarkdown;

    const cleanup = () => panel.remove();

    cancelBtn.onclick = cleanup;
    saveBtn.onclick = async () => {
      const store = useLuminarStore.getState();
      const latest = store.manifest?.objects[nodeObj.id];
      if (!latest || latest.kind !== "node") {
        cleanup();
        return;
      }
      const after: SceneObject = structuredClone(latest);
      if (after.kind === "node") {
        const chosen = styleSelect.value;
        const t = titleInput.value.trim() || "Note";
        after.payload.title = `[${chosen}] ${t}`;
        after.payload.bodyMarkdown = bodyInput.value;
        if (chosen === "comfy") {
          after.payload.backgroundColor = "#1e222d";
          after.payload.borderColor = "#475569";
        } else if (chosen === "lofi") {
          after.payload.backgroundColor = "#f8fafc";
          after.payload.borderColor = "#334155";
        } else {
          after.payload.backgroundColor = "#ffffff";
          after.payload.borderColor = "#cbd5e1";
        }
      }
      cleanup();
      await store.applyPatch({
        type: "UpdateObject",
        objectId: latest.id,
        before: latest,
        after,
      });
    };

    panel.addEventListener("pointerdown", (ev) => ev.stopPropagation());
    panel.addEventListener("keydown", (ev) => {
      if ((ev.ctrlKey || ev.metaKey) && ev.key === "Enter") {
        ev.preventDefault();
        saveBtn.click();
      } else if (ev.key === "Escape") {
        ev.preventDefault();
        cleanup();
      }
    });

    this.container.appendChild(panel);
    requestAnimationFrame(() => {
      bodyInput.focus();
      bodyInput.select();
    });
  }

  // --------------------------------------------------------------------------
  // Pointer Interaction
  // --------------------------------------------------------------------------

  private ensureEditableLayerForPage(pageId: string): string | null {
    const state = useLuminarStore.getState();
    const { manifest, activeLayerId } = state;
    if (!manifest) return null;
    const page = manifest.pages[pageId];
    if (!page) return null;

    if (activeLayerId && page.layerOrder.includes(activeLayerId)) {
      const layer = manifest.layers[activeLayerId];
      if (layer && !layer.locked && !layer.isProtectedBase) {
        return activeLayerId;
      }
    }

    const fallbackId =
      page.layerOrder.find((lid) => {
        const l = manifest.layers[lid];
        return l && !l.locked && !l.isProtectedBase;
      }) ?? page.layerOrder[0] ?? null;

    if (fallbackId) {
      useLuminarStore.setState({ activePageId: pageId, activeLayerId: fallbackId });
    }
    return fallbackId;
  }

  private onDoubleClick = (e: MouseEvent): void => {
    const world = this.clientToWorld(e.clientX, e.clientY);
    const hit = this.hitTest(world.x, world.y);
    if (!hit) return;
    const layout = this.pageLayoutMap.get(hit.pageId);
    if (hit.kind === "text" && layout) {
      this.openInlineTextEditor(layout, hit.transform.x, hit.transform.y, hit);
    } else if (hit.kind === "latex") {
      useLuminarStore.getState().openLatexStudio(hit.id);
    } else if (hit.kind === "node" && layout) {
      this.openNodeEditor(layout, hit);
    }
  };

  private onPointerDown = (e: PointerEvent): void => {
    if (this.disposed) return;
    if (this.activeTextEditor && e.target !== this.activeTextEditor) {
      this.closeTextEditor(true);
    }

    const toolSnap = toolMachine.getSnapshot();
    const isMiddleButton = e.button === 1;
    if (e.button === 2) return;

    const world = this.clientToWorld(e.clientX, e.clientY);
    this.hoverWorldPos = world;

    if (isMiddleButton || toolSnap.activeTool === "pan") {
      e.preventDefault();
      this.container.setPointerCapture(e.pointerId);
      this.activeDrag = {
        pointerId: e.pointerId,
        mode: "pan",
        lastScreenX: e.clientX,
        lastScreenY: e.clientY,
        lastWorldX: world.x,
        lastWorldY: world.y,
        movedObjectSnapshots: new Map(),
      };
      this.container.style.cursor = "grabbing";
      return;
    }

    if (e.button !== 0) return;

    if (toolSnap.activeTool === "text") {
      e.preventDefault();
      const targetPage = this.findPageAtWorld(world.x, world.y);
      if (!targetPage) return;
      const hit = this.hitTest(world.x, world.y);
      if (hit && hit.kind === "text") {
        this.openInlineTextEditor(targetPage, hit.transform.x, hit.transform.y, hit);
      } else {
        this.openInlineTextEditor(
          targetPage,
          world.x - targetPage.x,
          world.y - targetPage.y,
        );
      }
      return;
    }

    if (toolSnap.activeTool === "code") {
      e.preventDefault();
      const targetPage = this.findPageAtWorld(world.x, world.y);
      if (!targetPage) return;
      void this.createCodeBlockAt(
        targetPage,
        world.x - targetPage.x,
        world.y - targetPage.y,
      );
      return;
    }

    if (toolSnap.activeTool === "node") {
      e.preventDefault();
      const targetPage = this.findPageAtWorld(world.x, world.y);
      if (!targetPage) return;
      void this.createNodeAt(
        targetPage,
        world.x - targetPage.x,
        world.y - targetPage.y,
      );
      return;
    }

    if (toolSnap.activeTool === "connector") {
      const hit = this.hitTest(world.x, world.y, 12 / this.camera.zoom);
      if (!hit || hit.kind === "connector") {
        useLuminarStore
          .getState()
          .notify("Click & drag from a node, code cell, formula, or shape to connect it");
        return;
      }
      e.preventDefault();
      this.container.setPointerCapture(e.pointerId);
      const layout = this.pageLayoutMap.get(hit.pageId);
      const ox = layout?.x ?? 0;
      const oy = layout?.y ?? 0;
      const cx = ox + hit.transform.x + hit.transform.width / 2;
      const cy = oy + hit.transform.y + hit.transform.height / 2;
      const dx = world.x - cx;
      const dy = world.y - cy;
      const uv =
        Math.abs(dx) > Math.abs(dy)
          ? { u: dx >= 0 ? 1 : 0, v: 0.5 }
          : { u: 0.5, v: dy >= 0 ? 1 : 0 };
      const startPt = anchorPoint(hit, uv, { x: ox, y: oy });

      this.activeConnectorDraft = {
        pointerId: e.pointerId,
        sourceObjectId: hit.id,
        sourceAnchorUV: uv,
        startWorldX: startPt.x,
        startWorldY: startPt.y,
        curWorldX: world.x,
        curWorldY: world.y,
        strokeColor: toolSnap.brush.color || "#6366f1",
      };
      this.requestRender({ overlay: true });
      return;
    }

    if (toolSnap.activeTool === "frame") {
      const targetPage = this.findPageAtWorld(world.x, world.y);
      if (!targetPage) return;
      const layerId = this.ensureEditableLayerForPage(targetPage.pageId);
      if (!layerId) return;

      e.preventDefault();
      this.container.setPointerCapture(e.pointerId);
      this.activeFrameDraft = {
        pointerId: e.pointerId,
        pageId: targetPage.pageId,
        startWorldX: world.x,
        startWorldY: world.y,
        curWorldX: world.x,
        curWorldY: world.y,
      };
      this.requestRender({ overlay: true });
      return;
    }

    if (toolSnap.activeTool === "shape") {
      const targetPage = this.findPageAtWorld(world.x, world.y);
      if (!targetPage) return;
      const layerId = this.ensureEditableLayerForPage(targetPage.pageId);
      if (!layerId) return;

      e.preventDefault();
      this.container.setPointerCapture(e.pointerId);
      const shapeCfg = (
        toolSnap as unknown as {
          shape?: { kind?: string; strokeColor?: string; fillColor?: string; strokeWidthPt?: number };
        }
      ).shape;
      this.activeShapeDraft = {
        pointerId: e.pointerId,
        pageId: targetPage.pageId,
        shapeKind: shapeCfg?.kind ?? "rectangle",
        startWorldX: world.x,
        startWorldY: world.y,
        curWorldX: world.x,
        curWorldY: world.y,
        strokeColor: shapeCfg?.strokeColor ?? toolSnap.brush.color,
        fillColor: shapeCfg?.fillColor ?? "transparent",
        strokeWidthPt: shapeCfg?.strokeWidthPt ?? Math.max(2, toolSnap.brush.baseWidthPt),
      };
      this.requestRender({ overlay: true });
      return;
    }

    if (toolSnap.activeTool === "pen" || toolSnap.activeTool === "highlighter") {
      const targetPage = this.findPageAtWorld(world.x, world.y);
      if (!targetPage) return;
      const layerId = this.ensureEditableLayerForPage(targetPage.pageId);
      if (!layerId) {
        useLuminarStore.getState().notify("Unlock or add an annotation layer to draw");
        return;
      }

      e.preventDefault();
      this.container.setPointerCapture(e.pointerId);
      const cfg =
        toolSnap.activeTool === "highlighter" ? toolSnap.highlighter : toolSnap.brush;

      const pressure = e.pointerType === "pen" && e.pressure > 0 ? e.pressure : 0.5;
      this.activeStroke = {
        pointerId: e.pointerId,
        pageId: targetPage.pageId,
        tool: toolSnap.activeTool,
        color: cfg.color,
        baseWidthPt: cfg.baseWidthPt,
        opacity: cfg.opacity,
        styleMode: cfg.styleMode,
        realisticInk: cfg.realisticInk,
        brushPresetId: cfg.presetId,
        stabilization: cfg.stabilization,
        points: [
          {
            x: world.x,
            y: world.y,
            pressure,
            tiltX: e.tiltX || 0,
            tiltY: e.tiltY || 0,
            dtMs: 0,
          },
        ],
        lastTimestamp: e.timeStamp,
        filteredX: world.x,
        filteredY: world.y,
      };
      this.requestRender({ overlay: true });
      return;
    }

    if (toolSnap.activeTool === "eraser") {
      e.preventDefault();
      this.container.setPointerCapture(e.pointerId);
      this.activeDrag = {
        pointerId: e.pointerId,
        mode: "erase",
        lastScreenX: e.clientX,
        lastScreenY: e.clientY,
        lastWorldX: world.x,
        lastWorldY: world.y,
        movedObjectSnapshots: new Map(),
      };
      void this.eraseAt(world.x, world.y, toolSnap.eraserRadiusPt);
      this.requestRender({ overlay: true });
      return;
    }

    if (toolSnap.activeTool === "select") {
      const store = useLuminarStore.getState();
      const hit = this.hitTest(world.x, world.y);
      if (!hit) {
        store.clearSelection();
        return;
      }

      if (!store.selectedObjectIds.includes(hit.id)) {
        store.selectObjects([hit.id], e.shiftKey);
      }

      const manifest = useLuminarStore.getState().manifest;
      if (!manifest) return;
      const snapshots = new Map<string, SceneObject>();
      for (const id of useLuminarStore.getState().selectedObjectIds) {
        const obj = manifest.objects[id];
        if (obj && !obj.locked) {
          snapshots.set(id, structuredClone(obj));
          if (obj.kind === "frame") {
            for (const cid of obj.payload.childObjectIds) {
              const child = manifest.objects[cid];
              if (child && !child.locked && !snapshots.has(cid)) {
                snapshots.set(cid, structuredClone(child));
              }
            }
          }
        }
      }

      if (snapshots.size > 0) {
        this.container.setPointerCapture(e.pointerId);
        this.activeDrag = {
          pointerId: e.pointerId,
          mode: "move",
          lastScreenX: e.clientX,
          lastScreenY: e.clientY,
          lastWorldX: world.x,
          lastWorldY: world.y,
          movedObjectSnapshots: snapshots,
        };
      }
    }
  };

  private onPointerMove = (e: PointerEvent): void => {
    if (this.disposed) return;
    const world = this.clientToWorld(e.clientX, e.clientY);
    this.hoverWorldPos = world;

    if (this.activeConnectorDraft && this.activeConnectorDraft.pointerId === e.pointerId) {
      this.activeConnectorDraft.curWorldX = world.x;
      this.activeConnectorDraft.curWorldY = world.y;
      this.requestRender({ overlay: true });
      return;
    }

    if (this.activeFrameDraft && this.activeFrameDraft.pointerId === e.pointerId) {
      this.activeFrameDraft.curWorldX = world.x;
      this.activeFrameDraft.curWorldY = world.y;
      this.requestRender({ overlay: true });
      return;
    }

    if (this.activeShapeDraft && this.activeShapeDraft.pointerId === e.pointerId) {
      this.activeShapeDraft.curWorldX = world.x;
      this.activeShapeDraft.curWorldY = world.y;
      this.requestRender({ overlay: true });
      return;
    }

    if (this.activeStroke && this.activeStroke.pointerId === e.pointerId) {
      const events =
        typeof e.getCoalescedEvents === "function" ? e.getCoalescedEvents() : [e];

      for (const ev of events) {
        const ptWorld = this.clientToWorld(ev.clientX, ev.clientY);
        const alpha = 1 - clamp(this.activeStroke.stabilization * 0.72, 0, 0.72);
        this.activeStroke.filteredX += (ptWorld.x - this.activeStroke.filteredX) * alpha;
        this.activeStroke.filteredY += (ptWorld.y - this.activeStroke.filteredY) * alpha;

        const lastPt = this.activeStroke.points[this.activeStroke.points.length - 1];
        if (
          lastPt &&
          Math.hypot(
            this.activeStroke.filteredX - lastPt.x,
            this.activeStroke.filteredY - lastPt.y,
          ) < 0.25
        ) {
          continue;
        }

        const pressure =
          ev.pointerType === "pen" && ev.pressure > 0 ? ev.pressure : 0.5;
        const dtMs = Math.max(0, Math.round(ev.timeStamp - this.activeStroke.lastTimestamp));
        this.activeStroke.lastTimestamp = ev.timeStamp;

        this.activeStroke.points.push({
          x: this.activeStroke.filteredX,
          y: this.activeStroke.filteredY,
          pressure,
          tiltX: ev.tiltX || 0,
          tiltY: ev.tiltY || 0,
          dtMs,
        });
      }

      this.requestRender({ overlay: true });
      return;
    }

    if (this.activeDrag && this.activeDrag.pointerId === e.pointerId) {
      if (this.activeDrag.mode === "pan") {
        const dx = e.clientX - this.activeDrag.lastScreenX;
        const dy = e.clientY - this.activeDrag.lastScreenY;
        this.activeDrag.lastScreenX = e.clientX;
        this.activeDrag.lastScreenY = e.clientY;
        this.panBy(dx, dy);
        return;
      }

      if (this.activeDrag.mode === "erase") {
        const radius = toolMachine.getSnapshot().eraserRadiusPt;
        void this.eraseAt(world.x, world.y, radius);
        this.requestRender({ overlay: true });
        return;
      }

      if (this.activeDrag.mode === "move") {
        const dx = world.x - this.activeDrag.lastWorldX;
        const dy = world.y - this.activeDrag.lastWorldY;
        this.activeDrag.lastWorldX = world.x;
        this.activeDrag.lastWorldY = world.y;
        this.translateObjectsLocally(this.activeDrag.movedObjectSnapshots.keys(), dx, dy);
        return;
      }
    }

    if (toolMachine.getSnapshot().activeTool === "eraser") {
      this.requestRender({ overlay: true });
    }
  };

  private onPointerUp = (e: PointerEvent): void => {
    if (this.disposed) return;

    if (this.activeConnectorDraft && this.activeConnectorDraft.pointerId === e.pointerId) {
      const draft = this.activeConnectorDraft;
      this.activeConnectorDraft = null;
      if (this.container.hasPointerCapture(e.pointerId)) {
        this.container.releasePointerCapture(e.pointerId);
      }
      void this.commitConnectorDraft(draft);
      this.requestRender({ overlay: true });
      return;
    }

    if (this.activeFrameDraft && this.activeFrameDraft.pointerId === e.pointerId) {
      const draft = this.activeFrameDraft;
      this.activeFrameDraft = null;
      if (this.container.hasPointerCapture(e.pointerId)) {
        this.container.releasePointerCapture(e.pointerId);
      }
      void this.commitFrameDraft(draft);
      this.requestRender({ overlay: true });
      return;
    }

    if (this.activeShapeDraft && this.activeShapeDraft.pointerId === e.pointerId) {
      const draft = this.activeShapeDraft;
      this.activeShapeDraft = null;
      if (this.container.hasPointerCapture(e.pointerId)) {
        this.container.releasePointerCapture(e.pointerId);
      }
      void this.commitShapeDraft(draft);
      this.requestRender({ overlay: true });
      return;
    }

    if (this.activeStroke && this.activeStroke.pointerId === e.pointerId) {
      const stroke = this.activeStroke;
      this.activeStroke = null;
      if (this.container.hasPointerCapture(e.pointerId)) {
        this.container.releasePointerCapture(e.pointerId);
      }
      void this.commitInkStroke(stroke);
      this.requestRender({ overlay: true });
      return;
    }

    if (this.activeDrag && this.activeDrag.pointerId === e.pointerId) {
      const drag = this.activeDrag;
      this.activeDrag = null;
      if (this.container.hasPointerCapture(e.pointerId)) {
        this.container.releasePointerCapture(e.pointerId);
      }
      this.updateCursor(toolMachine.getSnapshot().activeTool);

      if (drag.mode === "move" && drag.movedObjectSnapshots.size > 0) {
        void this.commitMovedObjects(drag.movedObjectSnapshots);
      }
    }
  };

  private onPointerCancel = (e: PointerEvent): void => {
    if (this.activeConnectorDraft?.pointerId === e.pointerId) {
      this.activeConnectorDraft = null;
      this.requestRender({ overlay: true });
    }
    if (this.activeFrameDraft?.pointerId === e.pointerId) {
      this.activeFrameDraft = null;
      this.requestRender({ overlay: true });
    }
    if (this.activeShapeDraft?.pointerId === e.pointerId) {
      this.activeShapeDraft = null;
      this.requestRender({ overlay: true });
    }
    if (this.activeStroke?.pointerId === e.pointerId) {
      this.activeStroke = null;
      this.requestRender({ overlay: true });
    }
    if (this.activeDrag?.pointerId === e.pointerId) {
      this.activeDrag = null;
      this.updateCursor(toolMachine.getSnapshot().activeTool);
    }
  };

  private onPointerLeave = (): void => {
    this.hoverWorldPos = null;
    if (toolMachine.getSnapshot().activeTool === "eraser") {
      this.requestRender({ overlay: true });
    }
  };

  private async commitConnectorDraft(draft: ActiveConnectorDraft): Promise<void> {
    const store = useLuminarStore.getState();
    const manifest = store.manifest;
    if (!manifest) return;

    const target = this.hitTest(draft.curWorldX, draft.curWorldY, 16 / this.camera.zoom);
    if (!target || target.id === draft.sourceObjectId || target.kind === "connector") {
      store.notify("Release connector over another object to link them");
      return;
    }

    const src = manifest.objects[draft.sourceObjectId];
    if (!src) return;

    const targetLayout = this.pageLayoutMap.get(target.pageId);
    const ox = targetLayout?.x ?? 0;
    const oy = targetLayout?.y ?? 0;
    const cx = ox + target.transform.x + target.transform.width / 2;
    const cy = oy + target.transform.y + target.transform.height / 2;
    const dx = draft.curWorldX - cx;
    const dy = draft.curWorldY - cy;
    const targetUV =
      Math.abs(dx) > Math.abs(dy)
        ? { u: dx >= 0 ? 1 : 0, v: 0.5 }
        : { u: 0.5, v: dy >= 0 ? 1 : 0 };

    const connectorObj: SceneObject = {
      id: crypto.randomUUID(),
      pageId: src.pageId,
      layerId: src.layerId,
      kind: "connector",
      transform: {
        x: Math.min(draft.startWorldX, draft.curWorldX),
        y: Math.min(draft.startWorldY, draft.curWorldY),
        width: Math.max(12, Math.abs(draft.curWorldX - draft.startWorldX)),
        height: Math.max(12, Math.abs(draft.curWorldY - draft.startWorldY)),
        rotationDeg: 0,
        scaleX: 1,
        scaleY: 1,
        aspectLocked: false,
      },
      visible: true,
      locked: false,
      opacity: 1,
      zIndex: Date.now(),
      payload: {
        sourceObjectId: draft.sourceObjectId,
        targetObjectId: target.id,
        sourceAnchorUV: draft.sourceAnchorUV,
        targetAnchorUV: targetUV,
        routing: "bezier",
        strokeColor: "#6366f1",
        strokeWidthPt: 2,
        dashed: false,
        startMarker: "dot",
        endMarker: "arrow",
      },
    };

    await store.applyPatch({
      type: "AddObject",
      object: connectorObj,
    });
    store.selectObjects([connectorObj.id]);
    toolMachine.setTool("select");
  }

  private async commitFrameDraft(draft: ActiveFrameDraft): Promise<void> {
    const layout = this.pageLayoutMap.get(draft.pageId);
    if (!layout) return;
    const layerId = this.ensureEditableLayerForPage(draft.pageId);
    if (!layerId) return;

    const store = useLuminarStore.getState();
    const manifest = store.manifest;
    if (!manifest) return;

    const rawW = Math.abs(draft.curWorldX - draft.startWorldX);
    const rawH = Math.abs(draft.curWorldY - draft.startWorldY);
    const w = rawW < 24 ? 320 : rawW;
    const h = rawH < 24 ? 220 : rawH;
    const minWorldX = rawW < 24 ? draft.startWorldX : Math.min(draft.startWorldX, draft.curWorldX);
    const minWorldY = rawH < 24 ? draft.startWorldY : Math.min(draft.startWorldY, draft.curWorldY);

    const localX = minWorldX - layout.x;
    const localY = minWorldY - layout.y;

    const childObjectIds: string[] = [];
    for (const obj of Object.values(manifest.objects)) {
      if (obj.pageId !== draft.pageId || obj.kind === "frame" || obj.kind === "connector") continue;
      const ocx = obj.transform.x + obj.transform.width / 2;
      const ocy = obj.transform.y + obj.transform.height / 2;
      if (ocx >= localX && ocx <= localX + w && ocy >= localY && ocy <= localY + h) {
        childObjectIds.push(obj.id);
      }
    }

    const frameObj: SceneObject = {
      id: crypto.randomUUID(),
      pageId: draft.pageId,
      layerId,
      kind: "frame",
      transform: {
        x: localX,
        y: localY,
        width: w,
        height: h,
        rotationDeg: 0,
        scaleX: 1,
        scaleY: 1,
        aspectLocked: false,
      },
      visible: true,
      locked: false,
      opacity: 1,
      zIndex: 0,
      payload: {
        title: childObjectIds.length > 0 ? `Group (${childObjectIds.length} items)` : "Frame",
        borderColor: "#6366f1",
        backgroundColor: "rgba(99, 102, 241, 0.05)",
        childObjectIds,
      },
    };

    await store.applyPatch({
      type: "AddObject",
      object: frameObj,
    });
    store.selectObjects([frameObj.id]);
    toolMachine.setTool("select");
  }

  private async commitShapeDraft(draft: ActiveShapeDraft): Promise<void> {
    const layout = this.pageLayoutMap.get(draft.pageId);
    if (!layout) return;
    const layerId = this.ensureEditableLayerForPage(draft.pageId);
    if (!layerId) return;

    const store = useLuminarStore.getState();
    const manifest = store.manifest;
    if (!manifest) return;

    const rawW = Math.abs(draft.curWorldX - draft.startWorldX);
    const rawH = Math.abs(draft.curWorldY - draft.startWorldY);
    const w = rawW < 8 ? 120 : rawW;
    const h = rawH < 8 ? 80 : rawH;
    const minWorldX = rawW < 8 ? draft.startWorldX : Math.min(draft.startWorldX, draft.curWorldX);
    const minWorldY = rawH < 8 ? draft.startWorldY : Math.min(draft.startWorldY, draft.curWorldY);

    const existingZ = Object.values(manifest.objects)
      .filter((o) => o.pageId === draft.pageId && o.layerId === layerId)
      .map((o) => o.zIndex);
    const nextZ = (existingZ.length > 0 ? Math.max(...existingZ) : 0) + 1;

    const angleDeg =
      draft.shapeKind === "line" || draft.shapeKind === "arrow"
        ? (Math.atan2(draft.curWorldY - draft.startWorldY, draft.curWorldX - draft.startWorldX) * 180) /
          Math.PI
        : 0;

    const rawSvg = buildShapeSvg(
      draft.shapeKind,
      w,
      h,
      draft.strokeColor,
      draft.fillColor,
      draft.strokeWidthPt,
      angleDeg,
    );

    const svgObj: SceneObject = {
      id: crypto.randomUUID(),
      pageId: draft.pageId,
      layerId,
      kind: "svg",
      transform: {
        x: minWorldX - layout.x,
        y: minWorldY - layout.y,
        width: w,
        height: h,
        rotationDeg: 0,
        scaleX: 1,
        scaleY: 1,
        aspectLocked: false,
      },
      visible: true,
      locked: false,
      opacity: 1,
      zIndex: nextZ,
      payload: {
        rawSvg,
      },
    };

    await store.applyPatch({
      type: "AddObject",
      object: svgObj,
    });
    store.selectObjects([svgObj.id]);
    toolMachine.setTool("select");
  }

  private async commitInkStroke(stroke: ActiveInkStroke): Promise<void> {
    if (stroke.points.length === 0) return;
    const pageLayout = this.pageLayoutMap.get(stroke.pageId);
    if (!pageLayout) return;

    const layerId = this.ensureEditableLayerForPage(stroke.pageId);
    if (!layerId) return;

    const store = useLuminarStore.getState();
    const manifest = store.manifest;
    if (!manifest) return;

    const localPoints: InkPoint[] = stroke.points.map((pt) => ({
      ...pt,
      x: pt.x - pageLayout.x,
      y: pt.y - pageLayout.y,
    }));

    const existingZ = Object.values(manifest.objects)
      .filter((o) => o.pageId === stroke.pageId && o.layerId === layerId)
      .map((o) => o.zIndex);
    const nextZ = (existingZ.length > 0 ? Math.max(...existingZ) : 0) + 1;

    const assistMode = toolMachine.getSnapshot().shapeAssistMode;
    if (stroke.tool === "pen" && (assistMode === "assisted" || assistMode === "intelligent")) {
      const recognized = recognizeFreehandShape(localPoints, assistMode);
      if (recognized) {
        const rawSvg = buildShapeSvg(
          recognized.kind,
          recognized.w,
          recognized.h,
          stroke.color,
          "transparent",
          stroke.baseWidthPt,
          recognized.angleDeg ?? 0,
        );
        try {
          await store.applyPatch({
            type: "AddObject",
            object: {
              id: crypto.randomUUID(),
              pageId: stroke.pageId,
              layerId,
              kind: "svg",
              transform: {
                x: recognized.x,
                y: recognized.y,
                width: recognized.w,
                height: recognized.h,
                rotationDeg: 0,
                scaleX: 1,
                scaleY: 1,
                aspectLocked: false,
              },
              visible: true,
              locked: false,
              opacity: clamp01(stroke.opacity),
              zIndex: nextZ,
              payload: { rawSvg },
            },
          });
          return;
        } catch (err) {
          console.error("Failed to commit recognized shape:", err);
        }
      }
    }

    const box = boxOfPoints(localPoints, stroke.baseWidthPt) ?? {
      minX: localPoints[0]!.x,
      minY: localPoints[0]!.y,
      maxX: localPoints[0]!.x + 1,
      maxY: localPoints[0]!.y + 1,
    };

    const inkObj: SceneObject = {
      id: crypto.randomUUID(),
      pageId: stroke.pageId,
      layerId,
      kind: "ink",
      transform: {
        x: box.minX,
        y: box.minY,
        width: Math.max(1, box.maxX - box.minX),
        height: Math.max(1, box.maxY - box.minY),
        rotationDeg: 0,
        scaleX: 1,
        scaleY: 1,
        aspectLocked: false,
      },
      visible: true,
      locked: false,
      opacity: clamp01(stroke.opacity),
      zIndex: nextZ,
      payload: {
        brushPresetId: stroke.brushPresetId,
        styleMode: stroke.styleMode,
        color: stroke.color,
        baseWidthPt: stroke.baseWidthPt,
        realisticInk: stroke.realisticInk,
        points: localPoints,
      },
    };

    try {
      await store.applyPatch({
        type: "AddObject",
        object: inkObj,
      });
    } catch (err) {
      console.error("Failed to commit ink stroke:", err);
      store.notify(`Could not save stroke: ${String(err)}`);
    }
  }

  private async eraseAt(worldX: number, worldY: number, radiusPt: number): Promise<void> {
    const store = useLuminarStore.getState();
    const { manifest } = store;
    if (!manifest) return;

    const hits = this.tree.search({
      minX: worldX - radiusPt,
      minY: worldY - radiusPt,
      maxX: worldX + radiusPt,
      maxY: worldY + radiusPt,
    });

    const p = { x: worldX, y: worldY };
    for (const item of hits) {
      const obj = manifest.objects[item.objectId];
      if (!obj || obj.kind !== "ink" || obj.locked || !obj.visible) continue;
      const layer = manifest.layers[obj.layerId];
      if (!layer || layer.locked || !layer.visible) continue;

      if (this.pointHitsObject(obj, p, radiusPt, manifest)) {
        await store.applyPatch({
          type: "DeleteObject",
          object: obj,
        });
      }
    }
  }

  private translateObjectsLocally(ids: Iterable<string>, dx: number, dy: number): void {
    if (!dx && !dy) return;
    const state = useLuminarStore.getState();
    if (!state.manifest) return;

    const nextManifest: DocumentManifest = structuredClone(state.manifest);
    for (const id of ids) {
      const obj = nextManifest.objects[id];
      if (!obj || obj.locked) continue;
      obj.transform.x += dx;
      obj.transform.y += dy;
      if (obj.kind === "ink") {
        for (const pt of obj.payload.points) {
          pt.x += dx;
          pt.y += dy;
        }
      }
    }
    useLuminarStore.setState({ manifest: nextManifest, dirty: true });
  }

  private async commitMovedObjects(beforeMap: Map<string, SceneObject>): Promise<void> {
    const store = useLuminarStore.getState();
    const manifest = store.manifest;
    if (!manifest) return;

    for (const [id, before] of beforeMap.entries()) {
      const after = manifest.objects[id];
      if (!after) continue;
      if (
        before.transform.x === after.transform.x &&
        before.transform.y === after.transform.y
      ) {
        continue;
      }
      await store.applyPatch({
        type: "UpdateObject",
        objectId: id,
        before,
        after: structuredClone(after),
      });
    }
  }

  // --------------------------------------------------------------------------
  // Coordinates, zoom and pan
  // --------------------------------------------------------------------------

  private get camera(): ViewportCamera {
    return useLuminarStore.getState().camera;
  }

  public screenToWorld(sx: number, sy: number): { x: number; y: number } {
    const { panX, panY, zoom } = this.camera;
    return { x: (sx - panX) / zoom, y: (sy - panY) / zoom };
  }

  public worldToScreen(wx: number, wy: number): { x: number; y: number } {
    const { panX, panY, zoom } = this.camera;
    return { x: wx * zoom + panX, y: wy * zoom + panY };
  }

  public clientToWorld(clientX: number, clientY: number): { x: number; y: number } {
    const rect = this.container.getBoundingClientRect();
    return this.screenToWorld(clientX - rect.left, clientY - rect.top);
  }

  public panBy(dx: number, dy: number): void {
    if (!dx && !dy) return;
    const cam = this.camera;
    useLuminarStore.getState().setCamera({ panX: cam.panX + dx, panY: cam.panY + dy });
  }

  public handleWheel(e: WheelEvent): void {
    e.preventDefault();

    let dx = e.deltaX;
    let dy = e.deltaY;
    if (e.deltaMode === 1) {
      dx *= 16;
      dy *= 16;
    } else if (e.deltaMode === 2) {
      dx *= this.cssWidth;
      dy *= this.cssHeight;
    }

    const wantsZoom = e.ctrlKey || e.metaKey;
    if (!wantsZoom) {
      if (e.shiftKey && dx === 0) {
        this.panBy(-dy, 0);
      } else {
        this.panBy(-dx, -dy);
      }
      return;
    }

    const rect = this.container.getBoundingClientRect();
    const sx = e.clientX - rect.left;
    const sy = e.clientY - rect.top;

    const sensitivity = 0.008;
    const factor = Math.exp(-clamp(dy, -240, 240) * sensitivity);

    const cam = this.camera;
    const nextZoom = clamp(cam.zoom * factor, MIN_ZOOM, MAX_ZOOM);
    if (nextZoom === cam.zoom) return;

    const wx = (sx - cam.panX) / cam.zoom;
    const wy = (sy - cam.panY) / cam.zoom;
    useLuminarStore.getState().setCamera({
      zoom: nextZoom,
      panX: sx - wx * nextZoom,
      panY: sy - wy * nextZoom,
    });
  }

  private onWheel = (e: WheelEvent): void => this.handleWheel(e);

  // --------------------------------------------------------------------------
  // Spatial index
  // --------------------------------------------------------------------------

  private syncLayoutAndIndex(): void {
    const { manifest } = useLuminarStore.getState();
    if (manifest) {
      this.rebuildPageLayouts(manifest);
      this.rebuildSpatialIndex(manifest);
    } else {
      this.pageLayouts = [];
      this.pageLayoutMap.clear();
      this.tree.clear();
    }
  }

  public getObjectBounds(obj: SceneObject, manifest: DocumentManifest): Box | null {
    const layout = this.pageLayoutMap.get(obj.pageId);
    const offset = layout ? { x: layout.x, y: layout.y } : { x: 0, y: 0 };

    switch (obj.kind) {
      case "ink": {
        const box = boxOfPoints(obj.payload.points, obj.payload.baseWidthPt * 1.5 + 1, offset);
        return box ?? rotatedBox(obj.transform, offset);
      }
      case "connector": {
        const offsets = new Map<string, Vec>();
        for (const [pid, l] of this.pageLayoutMap.entries()) {
          offsets.set(pid, { x: l.x, y: l.y });
        }
        const poly = connectorPolyline(obj.payload, manifest, offsets);
        return poly ? boxOfPoints(poly, obj.payload.strokeWidthPt + 8) : null;
      }
      default:
        return rotatedBox(obj.transform, offset);
    }
  }

  public rebuildSpatialIndex(manifest: DocumentManifest): void {
    this.tree.clear();
    const items: SpatialItem[] = [];

    for (const obj of Object.values(manifest.objects)) {
      if (!obj.visible || !this.pageLayoutMap.has(obj.pageId)) continue;
      const layer = manifest.layers[obj.layerId];
      if (!layer || !layer.visible) continue;

      const b = this.getObjectBounds(obj, manifest);
      if (
        !b ||
        !Number.isFinite(b.minX) ||
        !Number.isFinite(b.minY) ||
        !Number.isFinite(b.maxX) ||
        !Number.isFinite(b.maxY)
      ) {
        continue;
      }
      items.push({ ...b, objectId: obj.id });
    }
    this.tree.load(items);
  }

  private compareOrder(a: SceneObject, b: SceneObject, manifest: DocumentManifest): number {
    const la = manifest.layers[a.layerId];
    const lb = manifest.layers[b.layerId];
    const dl = (la?.zIndex ?? 0) - (lb?.zIndex ?? 0);
    if (dl !== 0) return dl;
    if (a.kind === "frame" && b.kind !== "frame") return -1;
    if (b.kind === "frame" && a.kind !== "frame") return 1;
    const dz = a.zIndex - b.zIndex;
    if (dz !== 0) return dz;
    if (la && a.layerId === b.layerId) {
      return la.objectOrder.indexOf(a.id) - la.objectOrder.indexOf(b.id);
    }
    return 0;
  }

  public queryVisibleObjects(manifest: DocumentManifest): SceneObject[] {
    const { panX, panY, zoom } = this.camera;
    const viewportBox = {
      minX: -panX / zoom,
      minY: -panY / zoom,
      maxX: (this.cssWidth - panX) / zoom,
      maxY: (this.cssHeight - panY) / zoom,
    };

    const out: SceneObject[] = [];
    for (const item of this.tree.search(viewportBox)) {
      const obj = manifest.objects[item.objectId];
      if (!obj || !obj.visible) continue;
      const layer = manifest.layers[obj.layerId];
      if (!layer || !layer.visible) continue;
      out.push(obj);
    }
    out.sort((a, b) => this.compareOrder(a, b, manifest));
    return out;
  }

  public hitTest(worldX: number, worldY: number, tolerancePt?: number): SceneObject | null {
    const { manifest, camera } = useLuminarStore.getState();
    if (!manifest) return null;

    const tol = tolerancePt ?? 4 / camera.zoom;
    const hits = this.tree.search({
      minX: worldX - tol,
      minY: worldY - tol,
      maxX: worldX + tol,
      maxY: worldY + tol,
    });

    const candidates: SceneObject[] = [];
    for (const item of hits) {
      const obj = manifest.objects[item.objectId];
      if (!obj || !obj.visible) continue;
      const layer = manifest.layers[obj.layerId];
      if (!layer || !layer.visible || layer.locked) continue;
      candidates.push(obj);
    }
    candidates.sort((a, b) => this.compareOrder(b, a, manifest));

    const p = { x: worldX, y: worldY };
    for (const obj of candidates) {
      if (this.pointHitsObject(obj, p, tol, manifest)) return obj;
    }
    return null;
  }

  private pointHitsObject(obj: SceneObject, p: Vec, tol: number, manifest: DocumentManifest): boolean {
    const layout = this.pageLayoutMap.get(obj.pageId);
    const offset = layout ? { x: layout.x, y: layout.y } : { x: 0, y: 0 };

    if (obj.kind === "ink") {
      const pts = obj.payload.points;
      const reach = tol + obj.payload.baseWidthPt / 2;
      if (pts.length === 0) return this.pointInBox(obj.transform, p, tol, offset);
      if (pts.length === 1) {
        return (
          Math.hypot(p.x - (pts[0]!.x + offset.x), p.y - (pts[0]!.y + offset.y)) <= reach
        );
      }
      for (let i = 1; i < pts.length; i++) {
        const a = { x: pts[i - 1]!.x + offset.x, y: pts[i - 1]!.y + offset.y };
        const b = { x: pts[i]!.x + offset.x, y: pts[i]!.y + offset.y };
        if (pointSegmentDistance(p, a, b) <= reach) return true;
      }
      return false;
    }
    if (obj.kind === "connector") {
      const offsets = new Map<string, Vec>();
      for (const [pid, l] of this.pageLayoutMap.entries()) {
        offsets.set(pid, { x: l.x, y: l.y });
      }
      const poly = connectorPolyline(obj.payload, manifest, offsets);
      if (!poly) return false;
      const reach = tol + obj.payload.strokeWidthPt / 2;
      for (let i = 1; i < poly.length; i++) {
        if (pointSegmentDistance(p, poly[i - 1]!, poly[i]!) <= reach) return true;
      }
      return false;
    }
    return this.pointInBox(obj.transform, p, tol, offset);
  }

  private pointInBox(t: Transform2D, p: Vec, tol: number, offset: Vec): boolean {
    const w = t.width * effScale(t.scaleX);
    const h = t.height * effScale(t.scaleY);
    const cx = offset.x + t.x + t.width / 2;
    const cy = offset.y + t.y + t.height / 2;
    const rad = (-t.rotationDeg * Math.PI) / 180;
    const dx = p.x - cx;
    const dy = p.y - cy;
    const lx = dx * Math.cos(rad) - dy * Math.sin(rad);
    const ly = dx * Math.sin(rad) + dy * Math.cos(rad);
    return Math.abs(lx) <= w / 2 + tol && Math.abs(ly) <= h / 2 + tol;
  }

  // --------------------------------------------------------------------------
  // Render scheduling
  // --------------------------------------------------------------------------

  public requestRender(layers?: RenderLayers): void {
    if (this.disposed) return;
    if (!layers) {
      this.pending.base = true;
      this.pending.scene = true;
      this.pending.overlay = true;
    } else {
      if (layers.base) this.pending.base = true;
      if (layers.scene) this.pending.scene = true;
      if (layers.overlay) this.pending.overlay = true;
    }
    if (this.rafId === null) this.rafId = requestAnimationFrame(this.frame);
  }

  private frame = (): void => {
    this.rafId = null;
    if (this.disposed) return;
    const p = this.pending;
    this.pending = { base: false, scene: false, overlay: false };
    try {
      if (p.base) this.renderBase();
      if (p.scene) this.renderScene();
      if (p.overlay) this.renderOverlay();
    } catch (err) {
      console.error("ViewportEngine frame failed:", err);
    }
  };

  private applyCamera(ctx: CanvasRenderingContext2D, cam: ViewportCamera): void {
    const s = this.dpr * cam.zoom;
    ctx.setTransform(s, 0, 0, s, this.dpr * cam.panX, this.dpr * cam.panY);
  }

  private clear(ctx: CanvasRenderingContext2D, canvas: HTMLCanvasElement): void {
    ctx.setTransform(1, 0, 0, 1, 0, 0);
    ctx.clearRect(0, 0, canvas.width, canvas.height);
  }

  // --------------------------------------------------------------------------
  // Base layer: multi-page sheets & PDFium / PDF.js rendered pages
  // --------------------------------------------------------------------------

  private renderBase(): void {
    const ctx = this.baseCtx;
    this.clear(ctx, this.baseCanvas);
    if (this.pageLayouts.length === 0) return;

    const cam = this.camera;
    const { activePageId } = useLuminarStore.getState();

    this.applyCamera(ctx, cam);
    ctx.imageSmoothingEnabled = true;
    ctx.imageSmoothingQuality = "high";

    const viewMinY = -cam.panY / cam.zoom;
    const viewMaxY = (this.cssHeight - cam.panY) / cam.zoom;

    for (const layout of this.pageLayouts) {
      if (layout.y + layout.height < viewMinY - 200 || layout.y > viewMaxY + 200) {
        continue;
      }

      const { page } = layout;

      ctx.save();
      ctx.shadowColor = "rgba(15, 23, 42, 0.32)";
      ctx.shadowBlur = 22 * this.dpr;
      ctx.shadowOffsetY = 5 * this.dpr;
      ctx.fillStyle = isTransparent(page.backgroundColor) ? "#ffffff" : page.backgroundColor;
      ctx.fillRect(layout.x, layout.y, layout.width, layout.height);
      ctx.restore();

      if (layout.pageId === activePageId && this.pageLayouts.length > 1) {
        ctx.save();
        ctx.strokeStyle = "rgba(99, 102, 241, 0.55)";
        ctx.lineWidth = 1.5 / cam.zoom;
        ctx.strokeRect(layout.x, layout.y, layout.width, layout.height);
        ctx.restore();
      }

      if (page.basePdfAssetHash != null && page.basePdfPageIndex != null) {
        this.drawPdfPage(ctx, layout, page.basePdfAssetHash, page.basePdfPageIndex, cam);
      }

      ctx.save();
      ctx.fillStyle = "rgba(148, 163, 184, 0.65)";
      ctx.font = `${Math.max(10, 11 / cam.zoom)}px system-ui, sans-serif`;
      ctx.textBaseline = "bottom";
      ctx.fillText(`Page ${page.index + 1}`, layout.x, layout.y - 5 / cam.zoom);
      ctx.restore();
    }
  }

  private drawPdfPage(
    ctx: CanvasRenderingContext2D,
    layout: PageLayoutRect,
    hash: string,
    pageIndex: number,
    cam: ViewportCamera,
  ): void {
    const desiredScale = cam.zoom * this.dpr > 1.35 ? 2.5 : 1.75;
    const key = `${hash}:${pageIndex}:${desiredScale}`;
    const fallbackKey = `${hash}:${pageIndex}:${desiredScale === 2.5 ? 1.75 : 2.5}`;

    const bmp = this.pdfBitmaps.get(key) ?? this.pdfBitmaps.get(fallbackKey);
    if (bmp) {
      ctx.drawImage(bmp, layout.x, layout.y, layout.width, layout.height);
    }

    if (!this.pdfBitmaps.has(key)) {
      this.requestPdfPage(key, hash, pageIndex, desiredScale);
    }
  }

  private async renderPdfJsPageBitmap(
    assetHash: string,
    pdfBytes: Uint8Array,
    pageIndex: number,
    scale: number,
  ): Promise<ImageBitmap> {
    let docPromise = this.pdfJsDocs.get(assetHash);
    if (!docPromise) {
      const copy = new Uint8Array(pdfBytes.byteLength);
      copy.set(pdfBytes);
      const loadingTask = getDocument({
        data: copy,
        useSystemFonts: true,
      });
      docPromise = loadingTask.promise as unknown as Promise<PdfJsDocumentLike>;
      this.pdfJsDocs.set(assetHash, docPromise);
    }

    const pdfDoc = await docPromise;
    // PDF.js pages are 1-indexed
    const page = await pdfDoc.getPage(pageIndex + 1);
    const viewport = page.getViewport({ scale });

    const offscreen = document.createElement("canvas");
    offscreen.width = Math.max(1, Math.ceil(viewport.width));
    offscreen.height = Math.max(1, Math.ceil(viewport.height));

    const offCtx = offscreen.getContext("2d", { alpha: false });
    if (!offCtx) {
      throw new Error("Offscreen 2D context unavailable for PDF.js render");
    }

    offCtx.fillStyle = "#ffffff";
    offCtx.fillRect(0, 0, offscreen.width, offscreen.height);

    await page.render({
      canvasContext: offCtx,
      viewport,
      canvas: offscreen,
    }).promise;

    if (typeof page.cleanup === "function") {
      page.cleanup();
    }
    return createImageBitmap(offscreen);
  }

  private requestPdfPage(
    key: string,
    assetHash: string,
    pageIndex: number,
    scale: number,
  ): void {
    if (this.disposed || this.pdfBitmaps.has(key) || this.pdfPending.has(key)) return;
    if (this.pdfInflight >= MAX_INFLIGHT_PDF) return;
    const failedAt = this.pdfFailed.get(key);
    if (failedAt !== undefined && performance.now() - failedAt < PDF_RETRY_MS) return;

    this.pdfPending.add(key);
    this.pdfInflight++;

    const loadBytesOrBitmap = async (): Promise<ImageBitmap> => {
      if (!isTauri()) {
        const localBytes = getBrowserPdf(assetHash);
        if (!localBytes) {
          throw new Error(`Missing browser PDF bytes for asset ${assetHash}`);
        }
        return await this.renderPdfJsPageBitmap(assetHash, localBytes, pageIndex, scale);
      }

      const res = await invoke<number[] | ArrayBuffer | Uint8Array>("pdf_render_page", {
        assetHash,
        pageIndex,
        scale,
      });
      let bytes: Uint8Array;
      if (res instanceof Uint8Array) {
        bytes = new Uint8Array(
          res.buffer.slice(res.byteOffset, res.byteOffset + res.byteLength) as ArrayBuffer,
        );
      } else if (res instanceof ArrayBuffer) {
        bytes = new Uint8Array(res);
      } else {
        bytes = Uint8Array.from(res as ArrayLike<number>);
      }

      if (isRawPdfBytes(bytes)) {
        return await this.renderPdfJsPageBitmap(assetHash, bytes, pageIndex, scale);
      }
      return await createImageBitmap(
        new Blob([bytes.buffer as ArrayBuffer], { type: "image/png" }),
      );
    };

    loadBytesOrBitmap()
      .then((bmp) => {
        if (this.disposed) {
          bmp.close();
          return;
        }
        this.pdfBitmaps.set(key, bmp);
        this.pdfFailed.delete(key);
        if (this.pdfBitmaps.size > MAX_PDF_CACHE) {
          const oldest = this.pdfBitmaps.keys().next().value;
          if (oldest !== undefined) {
            this.pdfBitmaps.get(oldest)?.close();
            this.pdfBitmaps.delete(oldest);
          }
        }
      })
      .catch((err) => {
        console.warn("PDF page render failed:", err);
        this.pdfFailed.set(key, performance.now());
      })
      .finally(() => {
        this.pdfPending.delete(key);
        this.pdfInflight--;
        this.requestRender({ base: true });
      });
  }

  // --------------------------------------------------------------------------
  // Scene layer: committed objects across visible pages
  // --------------------------------------------------------------------------

  private renderScene(): void {
    const ctx = this.sceneCtx;
    this.clear(ctx, this.sceneCanvas);
    const { manifest } = useLuminarStore.getState();
    if (!manifest || this.pageLayouts.length === 0) return;

    this.applyCamera(ctx, this.camera);
    ctx.imageSmoothingEnabled = true;
    ctx.imageSmoothingQuality = "high";

    for (const obj of this.queryVisibleObjects(manifest)) {
      this.drawObject(ctx, obj, manifest);
    }
  }

  private drawObject(ctx: CanvasRenderingContext2D, obj: SceneObject, manifest: DocumentManifest): void {
    const layer = manifest.layers[obj.layerId];
    const layout = this.pageLayoutMap.get(obj.pageId);
    if (!layer || !layer.visible || !obj.visible || !layout) return;

    if (obj.kind === "code") return;

    ctx.save();
    ctx.globalAlpha = clamp01(layer.opacity) * clamp01(obj.opacity);
    ctx.translate(layout.x, layout.y);

    if (obj.kind === "ink") {
      this.drawInk(ctx, obj.payload);
    } else if (obj.kind === "connector") {
      ctx.translate(-layout.x, -layout.y);
      this.drawConnector(ctx, obj.payload, manifest);
    } else {
      const t = obj.transform;
      ctx.translate(t.x + t.width / 2, t.y + t.height / 2);
      ctx.rotate((t.rotationDeg * Math.PI) / 180);
      ctx.scale(t.scaleX || 1, t.scaleY || 1);

      const w = t.width;
      const h = t.height;
      switch (obj.kind) {
        case "text":
          this.drawText(ctx, obj.id, obj.payload, w, h);
          break;
        case "latex":
          this.drawLatex(ctx, obj.payload, w, h);
          break;
        case "image":
          this.drawImagePayload(ctx, obj.payload, w, h);
          break;
        case "svg": {
          const p = obj.payload;
          const css = [
            p.fillOverride ? `path,circle,rect,ellipse,polygon,polyline,text{fill:${p.fillOverride} !important}` : "",
            p.strokeOverride
              ? `path,circle,rect,ellipse,polygon,polyline,line{stroke:${p.strokeOverride} !important}`
              : "",
          ].join("");
          this.drawSvgString(ctx, p.rawSvg, css, w, h);
          break;
        }
        case "node":
          this.drawNode(ctx, obj.payload, w, h);
          break;
        case "frame":
          this.drawFrame(ctx, obj.payload, w, h);
          break;
        case "ai_obj":
          if (obj.payload.visualSvg) this.drawSvgString(ctx, obj.payload.visualSvg, "", w, h);
          else this.drawPlaceholder(ctx, w, h, "AI object");
          break;
      }

      if (obj.errorState) {
        ctx.setLineDash([6, 4]);
        ctx.lineWidth = 1.5;
        ctx.strokeStyle = "#ef4444";
        ctx.strokeRect(-w / 2, -h / 2, w, h);
      }
    }

    ctx.restore();
  }

  private wrapText(ctx: CanvasRenderingContext2D, text: string, maxWidth: number, cacheKey: string): string[] {
    const cached = this.textCache.get(cacheKey);
    if (cached) return cached;

    const lines: string[] = [];
    for (const paragraph of text.split("\n")) {
      if (paragraph === "") {
        lines.push("");
        continue;
      }
      let line = "";
      for (const word of paragraph.split(" ")) {
        const candidate = line ? `${line} ${word}` : word;
        if (ctx.measureText(candidate).width <= maxWidth || !line) {
          if (!line && ctx.measureText(word).width > maxWidth) {
            let chunk = "";
            for (const ch of word) {
              if (ctx.measureText(chunk + ch).width > maxWidth && chunk) {
                lines.push(chunk);
                chunk = ch;
              } else {
                chunk += ch;
              }
            }
            line = chunk;
          } else {
            line = candidate;
          }
        } else {
          lines.push(line);
          line = word;
        }
      }
      lines.push(line);
    }

    if (this.textCache.size >= MAX_TEXT_CACHE) this.textCache.clear();
    this.textCache.set(cacheKey, lines);
    return lines;
  }

  private drawText(ctx: CanvasRenderingContext2D, id: string, p: TextPayload, w: number, h: number): void {
    if (!isTransparent(p.backgroundColor)) {
      ctx.fillStyle = p.backgroundColor;
      ctx.fillRect(-w / 2, -h / 2, w, h);
    }
    const pad = p.paddingPt || 0;
    const font = `${p.fontSizePt}px ${p.fontFamily}`;
    ctx.font = font;
    ctx.textBaseline = "top";
    ctx.fillStyle = p.color;

    const plain = plainText(p.content, p.format);
    const innerW = Math.max(1, w - pad * 2);
    const lines = this.wrapText(ctx, plain, innerW, `t|${id}|${font}|${Math.round(innerW)}|${hashString(plain)}`);

    ctx.save();
    ctx.beginPath();
    ctx.rect(-w / 2, -h / 2, w, h);
    ctx.clip();
    const lineH = p.fontSizePt * 1.35;
    let y = -h / 2 + pad;
    for (const line of lines) {
      if (y > h / 2) break;
      if (line) ctx.fillText(line, -w / 2 + pad, y);
      y += lineH;
    }
    ctx.restore();
  }

  private getImage(key: string, src: string): CachedImage {
    const hit = this.images.get(key);
    if (hit) return hit;

    const entry: CachedImage = { img: new Image(), ready: false, failed: false };
    entry.img.decoding = "async";
    entry.img.onload = () => {
      entry.ready = true;
      this.requestRender({ scene: true });
    };
    entry.img.onerror = () => {
      entry.failed = true;
      this.requestRender({ scene: true });
    };
    entry.img.src = src;

    if (this.images.size >= MAX_IMAGE_CACHE) {
      const oldest = this.images.keys().next().value;
      if (oldest !== undefined) this.images.delete(oldest);
    }
    this.images.set(key, entry);
    return entry;
  }

  private svgImage(svg: string, css: string): CachedImage {
    const prepared = prepareSvg(svg, css);
    const key = `svg:${hashString(prepared)}`;
    return this.getImage(key, `data:image/svg+xml;charset=utf-8,${encodeURIComponent(prepared)}`);
  }

  private drawSvgString(ctx: CanvasRenderingContext2D, svg: string, css: string, w: number, h: number): void {
    if (!svg.trim()) {
      this.drawPlaceholder(ctx, w, h, "SVG");
      return;
    }
    const entry = this.svgImage(svg, css);
    if (entry.ready) ctx.drawImage(entry.img, -w / 2, -h / 2, w, h);
    else if (entry.failed) this.drawPlaceholder(ctx, w, h, "Invalid SVG");
  }

  private drawLatex(ctx: CanvasRenderingContext2D, p: LatexPayload, w: number, h: number): void {
    const radius = p.frameCornerRadiusPt || 0;
    if (!isTransparent(p.backgroundColor)) {
      ctx.fillStyle = p.backgroundColor;
      roundedRect(ctx, -w / 2, -h / 2, w, h, radius);
      ctx.fill();
    }

    if (!p.compiledSvg.trim()) {
      ctx.fillStyle = p.foregroundColor || "#0f172a";
      ctx.font = "13px ui-monospace, Consolas, monospace";
      ctx.textBaseline = "middle";
      ctx.fillText(p.rawLatex.slice(0, 80), -w / 2 + (p.paddingPt || 0), 0);
    } else {
      const entry = this.svgImage(p.compiledSvg, p.foregroundColor ? `svg{color:${p.foregroundColor}}` : "");
      const pad = p.paddingPt || 0;
      const iw = Math.max(1, w - pad * 2);
      const ih = Math.max(1, h - pad * 2);
      if (entry.ready) {
        const nw = entry.img.naturalWidth > 0 ? entry.img.naturalWidth : iw;
        const nh = entry.img.naturalHeight > 0 ? entry.img.naturalHeight : ih;
        const s = Math.min(iw / nw, ih / nh);
        const dw = nw * s;
        const dh = nh * s;
        ctx.drawImage(entry.img, -dw / 2, -dh / 2, dw, dh);
      } else if (entry.failed) {
        this.drawPlaceholder(ctx, w, h, "LaTeX error");
      }
    }

    if (p.frameEnabled) {
      ctx.strokeStyle = p.frameColor;
      ctx.lineWidth = p.frameThicknessPt;
      roundedRect(ctx, -w / 2, -h / 2, w, h, radius);
      ctx.stroke();
    }
  }

  private drawImagePayload(ctx: CanvasRenderingContext2D, p: ImagePayload, w: number, h: number): void {
    const url = this.assetUrlResolver?.(p.assetHash) ?? null;
    if (!url) {
      this.drawPlaceholder(ctx, w, h, "Image");
      return;
    }
    const entry = this.getImage(`img:${p.assetHash}`, url);
    if (entry.failed) {
      this.drawPlaceholder(ctx, w, h, "Image unavailable");
      return;
    }
    if (!entry.ready) return;

    ctx.save();
    ctx.scale(p.flipX ? -1 : 1, p.flipY ? -1 : 1);
    const b = p.brightness > 0 ? p.brightness : 1;
    const c = p.contrast > 0 ? p.contrast : 1;
    if (b !== 1 || c !== 1) ctx.filter = `brightness(${b}) contrast(${c})`;

    if (p.cropRect) {
      const r = p.cropRect;
      ctx.drawImage(entry.img, r.x, r.y, r.w, r.h, -w / 2, -h / 2, w, h);
    } else {
      ctx.drawImage(entry.img, -w / 2, -h / 2, w, h);
    }
    ctx.restore();
  }

  private drawPlaceholder(ctx: CanvasRenderingContext2D, w: number, h: number, label: string): void {
    ctx.fillStyle = "rgba(148, 163, 184, 0.15)";
    ctx.fillRect(-w / 2, -h / 2, w, h);
    ctx.strokeStyle = "rgba(148, 163, 184, 0.7)";
    ctx.lineWidth = 1;
    ctx.setLineDash([4, 3]);
    ctx.strokeRect(-w / 2, -h / 2, w, h);
    ctx.setLineDash([]);
    ctx.fillStyle = "#64748b";
    ctx.font = "12px system-ui, sans-serif";
    ctx.textAlign = "center";
    ctx.textBaseline = "middle";
    ctx.fillText(label, 0, 0);
    ctx.textAlign = "start";
  }

  private drawNode(ctx: CanvasRenderingContext2D, p: AnnotationNodePayload, w: number, h: number): void {
    const rawTitle = p.title ?? "";
    const styleMatch = rawTitle.match(/^\[(macos|comfy|lofi|clean)\]\s*(.*)$/i);
    const frameStyle = (styleMatch?.[1]?.toLowerCase() ?? "macos") as
      | "macos"
      | "comfy"
      | "lofi"
      | "clean";
    const displayTitle = styleMatch ? styleMatch[2]! : rawTitle;

    ctx.save();
    if (frameStyle === "comfy") {
      ctx.fillStyle = "#1e222d";
      roundedRect(ctx, -w / 2, -h / 2, w, h, 8);
      ctx.fill();
      ctx.strokeStyle = "#475569";
      ctx.lineWidth = 1.5;
      ctx.stroke();

      ctx.save();
      roundedRect(ctx, -w / 2, -h / 2, w, h, 8);
      ctx.clip();
      ctx.fillStyle = "#2b3245";
      ctx.fillRect(-w / 2, -h / 2, w, 26);
      ctx.restore();

      ctx.fillStyle = "#38bdf8";
      ctx.beginPath();
      ctx.arc(-w / 2, 0, 5, 0, Math.PI * 2);
      ctx.fill();
      ctx.fillStyle = "#a78bfa";
      ctx.beginPath();
      ctx.arc(w / 2, 0, 5, 0, Math.PI * 2);
      ctx.fill();

      ctx.fillStyle = "#f1f5f9";
      ctx.font = "600 12px system-ui, sans-serif";
      ctx.textBaseline = "middle";
      ctx.fillText(displayTitle || "Comfy Node", -w / 2 + 12, -h / 2 + 13, w - 24);
    } else if (frameStyle === "lofi") {
      ctx.fillStyle = "#f8fafc";
      ctx.fillRect(-w / 2, -h / 2, w, h);
      ctx.strokeStyle = "#334155";
      ctx.lineWidth = 1.5;
      ctx.setLineDash([5, 3]);
      ctx.strokeRect(-w / 2, -h / 2, w, h);
      ctx.setLineDash([]);
      ctx.beginPath();
      ctx.moveTo(-w / 2, -h / 2 + 24);
      ctx.lineTo(w / 2, -h / 2 + 24);
      ctx.stroke();

      ctx.fillStyle = "#334155";
      ctx.font = "600 11px ui-monospace, monospace";
      ctx.textBaseline = "middle";
      ctx.fillText(displayTitle || "WIREFRAME", -w / 2 + 10, -h / 2 + 12, w - 20);
    } else if (frameStyle === "macos") {
      ctx.shadowColor = "rgba(15, 23, 42, 0.14)";
      ctx.shadowBlur = 12;
      ctx.shadowOffsetY = 3;
      ctx.fillStyle = p.backgroundColor || "#ffffff";
      roundedRect(ctx, -w / 2, -h / 2, w, h, 10);
      ctx.fill();
      ctx.shadowColor = "transparent";
      ctx.strokeStyle = p.borderColor || "#cbd5e1";
      ctx.lineWidth = 1.25;
      ctx.stroke();

      ctx.beginPath();
      ctx.moveTo(-w / 2, -h / 2 + 26);
      ctx.lineTo(w / 2, -h / 2 + 26);
      ctx.strokeStyle = "rgba(148, 163, 184, 0.35)";
      ctx.stroke();

      const lights = ["#ff5f56", "#ffbd2e", "#27c93f"];
      lights.forEach((col, idx) => {
        ctx.fillStyle = col;
        ctx.beginPath();
        ctx.arc(-w / 2 + 14 + idx * 14, -h / 2 + 13, 4.2, 0, Math.PI * 2);
        ctx.fill();
      });

      if (displayTitle) {
        ctx.fillStyle = "#475569";
        ctx.font = "600 11px system-ui, sans-serif";
        ctx.textBaseline = "middle";
        ctx.fillText(displayTitle, -w / 2 + 60, -h / 2 + 13, w - 70);
      }
    } else {
      ctx.fillStyle = p.backgroundColor || "#ffffff";
      roundedRect(ctx, -w / 2, -h / 2, w, h, 8);
      ctx.fill();
      ctx.strokeStyle = p.borderColor || "#cbd5e1";
      ctx.lineWidth = 1.5;
      ctx.stroke();

      if (displayTitle) {
        ctx.fillStyle = "#0f172a";
        ctx.font = "600 13px system-ui, sans-serif";
        ctx.textBaseline = "top";
        ctx.fillText(displayTitle, -w / 2 + 10, -h / 2 + 8, w - 20);
      }
    }

    roundedRect(ctx, -w / 2, -h / 2, w, h, 8);
    ctx.clip();
    ctx.fillStyle = frameStyle === "comfy" ? "#cbd5e1" : "#1e293b";
    ctx.textBaseline = "top";
    ctx.font = "12px system-ui, sans-serif";
    const pad = 10;
    let y = -h / 2 + (frameStyle === "clean" && !displayTitle ? 10 : 34);
    const body = plainText(p.bodyMarkdown, "markdown");
    const innerW = Math.max(1, w - pad * 2);
    const lines = this.wrapText(ctx, body, innerW, `n|${Math.round(innerW)}|${hashString(body)}`);
    for (const line of lines) {
      if (y > h / 2 - 6) break;
      if (line) ctx.fillText(line, -w / 2 + pad, y);
      y += 17;
    }
    ctx.restore();
  }

  private drawFrame(ctx: CanvasRenderingContext2D, p: FramePayload, w: number, h: number): void {
    if (!isTransparent(p.backgroundColor)) {
      ctx.fillStyle = p.backgroundColor;
      roundedRect(ctx, -w / 2, -h / 2, w, h, 10);
      ctx.fill();
    }
    ctx.strokeStyle = p.borderColor;
    ctx.lineWidth = 1.5;
    ctx.setLineDash([6, 4]);
    roundedRect(ctx, -w / 2, -h / 2, w, h, 10);
    ctx.stroke();
    ctx.setLineDash([]);

    if (p.title) {
      ctx.fillStyle = p.borderColor;
      ctx.font = "600 12px system-ui, sans-serif";
      ctx.textBaseline = "bottom";
      ctx.fillText(p.title, -w / 2 + 4, -h / 2 - 5, w);
    }
  }

  // ---- Distinct Brush Engines ----

  private drawInk(
    ctx: CanvasRenderingContext2D,
    p: Pick<InkPayload, "points" | "color" | "baseWidthPt" | "realisticInk" | "styleMode">,
  ): void {
    const pts = p.points;
    const n = pts.length;
    if (n === 0) return;

    ctx.strokeStyle = p.color;
    ctx.fillStyle = p.color;

    if (p.styleMode === "marker") {
      ctx.lineCap = "butt";
      ctx.lineJoin = "bevel";
      ctx.lineWidth = p.baseWidthPt;
      ctx.beginPath();
      ctx.moveTo(pts[0]!.x, pts[0]!.y);
      for (let i = 1; i < n - 1; i++) {
        const a = pts[i]!;
        const b = pts[i + 1]!;
        ctx.quadraticCurveTo(a.x, a.y, (a.x + b.x) / 2, (a.y + b.y) / 2);
      }
      if (n > 1) ctx.lineTo(pts[n - 1]!.x, pts[n - 1]!.y);
      ctx.stroke();
      return;
    }

    if (p.styleMode === "pencil") {
      ctx.save();
      const baseAlpha = ctx.globalAlpha;
      const radius = Math.max(0.5, p.baseWidthPt * 0.52);

      ctx.globalAlpha = baseAlpha * 0.72;
      ctx.lineCap = "round";
      ctx.lineJoin = "round";
      ctx.lineWidth = p.baseWidthPt * 0.92;
      ctx.beginPath();
      ctx.moveTo(pts[0]!.x, pts[0]!.y);
      for (let i = 1; i < n; i++) {
        ctx.lineTo(pts[i]!.x, pts[i]!.y);
      }
      ctx.stroke();

      ctx.globalAlpha = baseAlpha * 0.85;
      for (let i = 0; i < n; i++) {
        const pt = pts[i]!;
        const seed = ((Math.round(pt.x * 13) ^ Math.round(pt.y * 29)) >>> 0) % 97;
        const ox = ((seed % 11) - 5) * 0.14 * radius;
        const oy = (((seed * 7) % 11) - 5) * 0.14 * radius;
        const dotR = Math.max(0.4, radius * (0.4 + (seed % 5) * 0.1));
        ctx.beginPath();
        ctx.arc(pt.x + ox, pt.y + oy, dotR, 0, Math.PI * 2);
        ctx.fill();
      }
      ctx.restore();
      return;
    }

    ctx.lineCap = "round";
    ctx.lineJoin = "round";

    if (n === 1) {
      ctx.beginPath();
      ctx.arc(pts[0]!.x, pts[0]!.y, p.baseWidthPt / 2, 0, Math.PI * 2);
      ctx.fill();
      return;
    }

    if (p.styleMode === "monoline") {
      ctx.lineWidth = p.baseWidthPt;
      ctx.beginPath();
      ctx.moveTo(pts[0]!.x, pts[0]!.y);
      for (let i = 1; i < n - 1; i++) {
        const a = pts[i]!;
        const b = pts[i + 1]!;
        ctx.quadraticCurveTo(a.x, a.y, (a.x + b.x) / 2, (a.y + b.y) / 2);
      }
      ctx.lineTo(pts[n - 1]!.x, pts[n - 1]!.y);
      ctx.stroke();
      return;
    }

    const nibAngleRad = Math.PI / 4;
    for (let i = 1; i < n; i++) {
      const prev = pts[i - 1]!;
      const cur = pts[i]!;
      const next = i + 1 < n ? pts[i + 1]! : null;
      const startX = i === 1 ? prev.x : (prev.x + cur.x) / 2;
      const startY = i === 1 ? prev.y : (prev.y + cur.y) / 2;
      const endX = next ? (cur.x + next.x) / 2 : cur.x;
      const endY = next ? (cur.y + next.y) / 2 : cur.y;

      const dx = cur.x - prev.x;
      const dy = cur.y - prev.y;
      const dist = Math.hypot(dx, dy) || 0.001;
      const strokeAngle = Math.atan2(dy, dx);

      let widthFactor = 1.0;
      if (p.styleMode === "fountain") {
        const nibContrast = Math.abs(Math.sin(strokeAngle - nibAngleRad));
        const speedThinning = clamp(1.18 - dist * 0.015, 0.72, 1.18);
        widthFactor = (0.32 + 1.18 * nibContrast) * speedThinning;
      } else {
        const progress = i / n;
        const taper =
          progress < 0.12
            ? 0.55 + (progress / 0.12) * 0.45
            : progress > 0.88
              ? 0.55 + ((1 - progress) / 0.12) * 0.45
              : 1.0;
        const speedFactor = clamp(1.25 - dist * 0.02, 0.65, 1.25);
        widthFactor = taper * speedFactor;
      }

      ctx.lineWidth = Math.max(0.3, p.baseWidthPt * widthFactor);
      ctx.beginPath();
      ctx.moveTo(startX, startY);
      ctx.quadraticCurveTo(cur.x, cur.y, endX, endY);
      ctx.stroke();
    }
  }

  // ---- Connectors ----

  private drawConnector(ctx: CanvasRenderingContext2D, p: ConnectorPayload, manifest: DocumentManifest): void {
    const offsets = new Map<string, Vec>();
    for (const [pid, l] of this.pageLayoutMap.entries()) {
      offsets.set(pid, { x: l.x, y: l.y });
    }
    const poly = connectorPolyline(p, manifest, offsets);
    if (!poly || poly.length < 2) return;

    ctx.strokeStyle = p.strokeColor;
    ctx.fillStyle = p.strokeColor;
    ctx.lineWidth = p.strokeWidthPt;
    ctx.lineCap = "round";
    ctx.lineJoin = "round";
    if (p.dashed) ctx.setLineDash([p.strokeWidthPt * 3, p.strokeWidthPt * 2]);

    ctx.beginPath();
    ctx.moveTo(poly[0]!.x, poly[0]!.y);
    for (let i = 1; i < poly.length; i++) ctx.lineTo(poly[i]!.x, poly[i]!.y);
    ctx.stroke();
    ctx.setLineDash([]);

    const n = poly.length;
    this.drawMarker(ctx, p.startMarker, poly[0]!, poly[Math.min(1, n - 1)]!, p.strokeWidthPt);
    this.drawMarker(ctx, p.endMarker, poly[n - 1]!, poly[Math.max(0, n - 2)]!, p.strokeWidthPt);

    if (p.label) {
      const mid = poly[Math.floor(n / 2)]!;
      ctx.font = "12px system-ui, sans-serif";
      const tw = ctx.measureText(p.label).width;
      ctx.fillStyle = "rgba(255, 255, 255, 0.9)";
      ctx.fillRect(mid.x - tw / 2 - 4, mid.y - 9, tw + 8, 18);
      ctx.fillStyle = p.strokeColor;
      ctx.textAlign = "center";
      ctx.textBaseline = "middle";
      ctx.fillText(p.label, mid.x, mid.y);
      ctx.textAlign = "start";
    }
  }

  private drawMarker(
    ctx: CanvasRenderingContext2D,
    kind: ConnectorPayload["endMarker"],
    tip: Vec,
    from: Vec,
    strokeWidth: number,
  ): void {
    if (kind === "none") return;
    const angle = Math.atan2(tip.y - from.y, tip.x - from.x);
    const size = 5 + strokeWidth * 2.5;

    ctx.save();
    ctx.translate(tip.x, tip.y);
    ctx.rotate(angle);
    ctx.beginPath();
    switch (kind) {
      case "arrow":
        ctx.moveTo(0, 0);
        ctx.lineTo(-size, -size * 0.5);
        ctx.lineTo(-size, size * 0.5);
        ctx.closePath();
        break;
      case "dot":
        ctx.arc(-size * 0.35, 0, size * 0.35, 0, Math.PI * 2);
        break;
      case "diamond":
        ctx.moveTo(0, 0);
        ctx.lineTo(-size * 0.6, -size * 0.4);
        ctx.lineTo(-size * 1.2, 0);
        ctx.lineTo(-size * 0.6, size * 0.4);
        ctx.closePath();
        break;
    }
    ctx.fill();
    ctx.restore();
  }

  // --------------------------------------------------------------------------
  // Overlay layer: live stroke, drafts, eraser cursor, selection chrome
  // --------------------------------------------------------------------------

  private renderOverlay(): void {
    const ctx = this.overlayCtx;
    this.clear(ctx, this.overlayCanvas);
    const cam = this.camera;
    this.applyCamera(ctx, cam);

    if (this.activeStroke) {
      ctx.save();
      ctx.globalAlpha = clamp01(this.activeStroke.opacity);
      this.drawInk(ctx, this.activeStroke);
      ctx.restore();
    }

    if (this.activeConnectorDraft) {
      const c = this.activeConnectorDraft;
      ctx.save();
      ctx.strokeStyle = c.strokeColor;
      ctx.fillStyle = c.strokeColor;
      ctx.lineWidth = 2;
      ctx.setLineDash([5 / cam.zoom, 4 / cam.zoom]);
      ctx.beginPath();
      ctx.moveTo(c.startWorldX, c.startWorldY);
      ctx.lineTo(c.curWorldX, c.curWorldY);
      ctx.stroke();
      ctx.setLineDash([]);
      this.drawMarker(
        ctx,
        "arrow",
        { x: c.curWorldX, y: c.curWorldY },
        { x: c.startWorldX, y: c.startWorldY },
        2,
      );
      ctx.restore();
    }

    if (this.activeFrameDraft) {
      const f = this.activeFrameDraft;
      const x = Math.min(f.startWorldX, f.curWorldX);
      const y = Math.min(f.startWorldY, f.curWorldY);
      const w = Math.abs(f.curWorldX - f.startWorldX);
      const h = Math.abs(f.curWorldY - f.startWorldY);
      ctx.save();
      ctx.strokeStyle = "#6366f1";
      ctx.fillStyle = "rgba(99, 102, 241, 0.08)";
      ctx.lineWidth = 1.5 / cam.zoom;
      ctx.setLineDash([6 / cam.zoom, 4 / cam.zoom]);
      roundedRect(ctx, x, y, w, h, 10);
      ctx.fill();
      ctx.stroke();
      ctx.restore();
    }

    if (this.activeShapeDraft) {
      const d = this.activeShapeDraft;
      const x = Math.min(d.startWorldX, d.curWorldX);
      const y = Math.min(d.startWorldY, d.curWorldY);
      const w = Math.abs(d.curWorldX - d.startWorldX);
      const h = Math.abs(d.curWorldY - d.startWorldY);
      ctx.save();
      ctx.strokeStyle = d.strokeColor;
      ctx.lineWidth = d.strokeWidthPt;
      ctx.setLineDash([4 / cam.zoom, 3 / cam.zoom]);
      if (d.shapeKind === "circle" || d.shapeKind === "ellipse" || d.shapeKind === "oval") {
        ctx.beginPath();
        ctx.ellipse(x + w / 2, y + h / 2, w / 2, h / 2, 0, 0, Math.PI * 2);
        ctx.stroke();
      } else if (d.shapeKind === "line" || d.shapeKind === "arrow") {
        ctx.beginPath();
        ctx.moveTo(d.startWorldX, d.startWorldY);
        ctx.lineTo(d.curWorldX, d.curWorldY);
        ctx.stroke();
      } else {
        ctx.strokeRect(x, y, w, h);
      }
      ctx.restore();
    }

    const toolSnap = toolMachine.getSnapshot();
    if (toolSnap.activeTool === "eraser" && this.hoverWorldPos) {
      ctx.save();
      ctx.strokeStyle = "rgba(239, 68, 68, 0.85)";
      ctx.fillStyle = "rgba(239, 68, 68, 0.12)";
      ctx.lineWidth = 1.5 / cam.zoom;
      ctx.beginPath();
      ctx.arc(
        this.hoverWorldPos.x,
        this.hoverWorldPos.y,
        toolSnap.eraserRadiusPt,
        0,
        Math.PI * 2,
      );
      ctx.fill();
      ctx.stroke();
      ctx.restore();
    }

    if (this.drawDefaultSelection) this.drawSelection(ctx, cam);

    const view: OverlayView = {
      camera: cam,
      dpr: this.dpr,
      width: this.cssWidth,
      height: this.cssHeight,
      engine: this,
    };
    for (const painter of this.painters) {
      ctx.save();
      try {
        painter(ctx, view);
      } catch (err) {
        console.error("Overlay painter failed:", err);
      }
      ctx.restore();
    }
  }

  private drawSelection(ctx: CanvasRenderingContext2D, cam: ViewportCamera): void {
    const { manifest, selectedObjectIds } = useLuminarStore.getState();
    if (!manifest || selectedObjectIds.length === 0) return;

    ctx.save();
    ctx.strokeStyle = SELECTION_COLOR;
    ctx.fillStyle = "rgba(59, 130, 246, 0.08)";
    ctx.lineWidth = 1.5 / cam.zoom;

    for (const id of selectedObjectIds) {
      const obj = manifest.objects[id];
      if (!obj) continue;
      const layout = this.pageLayoutMap.get(obj.pageId);
      if (!layout) continue;

      if (obj.kind === "ink" || obj.kind === "connector") {
        const b = this.getObjectBounds(obj, manifest);
        if (!b) continue;
        ctx.setLineDash([4 / cam.zoom, 3 / cam.zoom]);
        ctx.strokeRect(b.minX, b.minY, b.maxX - b.minX, b.maxY - b.minY);
        ctx.setLineDash([]);
      } else {
        const t = obj.transform;
        const w = t.width * effScale(t.scaleX);
        const h = t.height * effScale(t.scaleY);
        ctx.save();
        ctx.translate(layout.x + t.x + t.width / 2, layout.y + t.y + t.height / 2);
        ctx.rotate((t.rotationDeg * Math.PI) / 180);
        ctx.fillRect(-w / 2, -h / 2, w, h);
        ctx.strokeRect(-w / 2, -h / 2, w, h);
        ctx.restore();
      }
    }
    ctx.restore();
  }
}

// ============================================================================
// ACTIVE VIEWPORT ENGINE REGISTRY (for TopBar / Toolbar export buttons)
// ============================================================================

let activeEngineInstance: ViewportEngine | null = null;

export function setActiveViewportEngine(engine: ViewportEngine | null): void {
  activeEngineInstance = engine;
}

export function getActiveViewportEngine(): ViewportEngine | null {
  return activeEngineInstance;
}

