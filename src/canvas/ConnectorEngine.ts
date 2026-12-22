// src/canvas/ConnectorEngine.ts
// Ring 2: Dynamic smart connectors (FR-CON-001–006).
// Imports strictly from ../state/store and ../state/toolMachine.

import type { ConnectorPayload, SceneObject, Transform2D, UUID } from "../state/store";
import { toolMachine } from "../state/toolMachine";
import type { ConnectorConfig } from "../state/toolMachine";

// ============================================================================
// TYPES
// ============================================================================

export interface Point2D {
  x: number;
  y: number;
}

export interface AnchorUV {
  u: number;
  v: number;
}

export interface MagneticAnchorHit {
  objectId: string;
  uv: AnchorUV;
  worldPoint: Point2D;
}

export interface ConnectorRoute {
  start: Point2D;
  end: Point2D;
  path2d: Path2D;
  /** Tangent direction (radians) at the end, pointing out of the path. */
  endAngleRad: number;
  /** Tangent direction (radians) at the start, pointing out of the path. */
  startAngleRad: number;
  midpoint: Point2D;
}

export interface CreateConnectorParams {
  pageId: UUID;
  layerId: UUID;
  sourceObjectId: UUID;
  targetObjectId: UUID;
  sourceAnchorUV: AnchorUV;
  targetAnchorUV: AnchorUV;
  config?: Partial<ConnectorConfig>;
  label?: string;
  zIndex?: number;
  /** When provided, the transform bounding box is computed from the resolved route. */
  objects?: Record<string, SceneObject>;
}

const DEFAULT_SNAP_RADIUS_PT = 14;
const EPS = 1e-6;

export const CANONICAL_PORTS: readonly AnchorUV[] = [
  { u: 0.5, v: 0 }, // top
  { u: 1, v: 0.5 }, // right
  { u: 0.5, v: 1 }, // bottom
  { u: 0, v: 0.5 }, // left
  { u: 0.5, v: 0.5 }, // center
];

// ============================================================================
// ANCHOR & MAGNETIC SNAP MATH
// ============================================================================

/** World-space position of a normalized (u, v) anchor on a rotated object. */
export function resolveAnchorWorld(transform: Transform2D, uv: AnchorUV): Point2D {
  const { x, y, width, height, rotationDeg } = transform;
  const cx = x + width / 2;
  const cy = y + height / 2;
  const px = x + uv.u * width;
  const py = y + uv.v * height;
  const rad = (rotationDeg * Math.PI) / 180;
  const cos = Math.cos(rad);
  const sin = Math.sin(rad);
  const dx = px - cx;
  const dy = py - cy;
  return { x: cx + dx * cos - dy * sin, y: cy + dx * sin + dy * cos };
}

/** Snaps to the nearest canonical port of any candidate within `snapRadiusPt`. */
export function findMagneticAnchor(
  worldX: number,
  worldY: number,
  candidates: SceneObject[],
  snapRadiusPt: number = DEFAULT_SNAP_RADIUS_PT,
): MagneticAnchorHit | null {
  let best: MagneticAnchorHit | null = null;
  let bestDist = snapRadiusPt;

  for (const obj of candidates) {
    if (obj.kind === "connector" || !obj.visible) continue;
    for (const port of CANONICAL_PORTS) {
      const wp = resolveAnchorWorld(obj.transform, port);
      const d = Math.hypot(wp.x - worldX, wp.y - worldY);
      if (d <= bestDist) {
        bestDist = d;
        best = { objectId: obj.id, uv: { u: port.u, v: port.v }, worldPoint: wp };
      }
    }
  }
  return best;
}

// ============================================================================
// GEOMETRY HELPERS
// ============================================================================

function normalize(dx: number, dy: number, fallback: Point2D): Point2D {
  const len = Math.hypot(dx, dy);
  if (len < EPS) return fallback;
  return { x: dx / len, y: dy / len };
}

function rotateVec(v: Point2D, deg: number): Point2D {
  const rad = (deg * Math.PI) / 180;
  const cos = Math.cos(rad);
  const sin = Math.sin(rad);
  return { x: v.x * cos - v.y * sin, y: v.x * sin + v.y * cos };
}

/** Outward unit direction of an anchor in world space. */
function outwardDirection(transform: Transform2D, uv: AnchorUV, self: Point2D, other: Point2D): Point2D {
  const lx = uv.u - 0.5;
  const ly = uv.v - 0.5;
  if (Math.abs(lx) < EPS && Math.abs(ly) < EPS) {
    return normalize(other.x - self.x, other.y - self.y, { x: 1, y: 0 });
  }
  const local: Point2D =
    Math.abs(lx) >= Math.abs(ly)
      ? { x: Math.sign(lx), y: 0 }
      : { x: 0, y: Math.sign(ly) };
  return rotateVec(local, transform.rotationDeg);
}

function snapToAxis(d: Point2D): Point2D {
  return Math.abs(d.x) >= Math.abs(d.y)
    ? { x: d.x >= 0 ? 1 : -1, y: 0 }
    : { x: 0, y: d.y >= 0 ? 1 : -1 };
}

function cubicPoint(p0: Point2D, p1: Point2D, p2: Point2D, p3: Point2D, t: number): Point2D {
  const mt = 1 - t;
  const a = mt * mt * mt;
  const b = 3 * mt * mt * t;
  const c = 3 * mt * t * t;
  const d = t * t * t;
  return {
    x: a * p0.x + b * p1.x + c * p2.x + d * p3.x,
    y: a * p0.y + b * p1.y + c * p2.y + d * p3.y,
  };
}

/** Angle of the first non-degenerate vector among the candidates (from -> to). */
function firstAngle(pairs: Array<[Point2D, Point2D]>): number {
  for (const [from, to] of pairs) {
    const dx = to.x - from.x;
    const dy = to.y - from.y;
    if (Math.hypot(dx, dy) > EPS) return Math.atan2(dy, dx);
  }
  return 0;
}

// ============================================================================
// CONNECTOR ENGINE
// ============================================================================

export class ConnectorEngine {
  computeRoutePoints(
    payload: ConnectorPayload,
    objects: Record<string, SceneObject>,
  ): ConnectorRoute | null {
    const src = objects[payload.sourceObjectId];
    const dst = objects[payload.targetObjectId];
    if (!src || !dst) return null;

    const start = resolveAnchorWorld(src.transform, payload.sourceAnchorUV);
    const end = resolveAnchorWorld(dst.transform, payload.targetAnchorUV);

    switch (payload.routing) {
      case "straight":
        return this.routeStraight(start, end);
      case "orthogonal":
        return this.routeOrthogonal(payload, src, dst, start, end);
      case "bezier":
      default:
        return this.routeBezier(payload, src, dst, start, end);
    }
  }

  private routeStraight(start: Point2D, end: Point2D): ConnectorRoute {
    const path2d = new Path2D();
    path2d.moveTo(start.x, start.y);
    path2d.lineTo(end.x, end.y);
    const forward = firstAngle([[start, end]]);
    return {
      start,
      end,
      path2d,
      endAngleRad: forward,
      startAngleRad: forward + Math.PI,
      midpoint: { x: (start.x + end.x) / 2, y: (start.y + end.y) / 2 },
    };
  }

  private routeBezier(
    payload: ConnectorPayload,
    src: SceneObject,
    dst: SceneObject,
    start: Point2D,
    end: Point2D,
  ): ConnectorRoute {
    let c1: Point2D;
    let c2: Point2D;

    if (payload.controlPoint1 && payload.controlPoint2) {
      c1 = { ...payload.controlPoint1 };
      c2 = { ...payload.controlPoint2 };
    } else {
      const dist = Math.hypot(end.x - start.x, end.y - start.y);
      const k = Math.min(220, Math.max(32, dist * 0.4));
      const ds = outwardDirection(src.transform, payload.sourceAnchorUV, start, end);
      const de = outwardDirection(dst.transform, payload.targetAnchorUV, end, start);
      c1 = { x: start.x + ds.x * k, y: start.y + ds.y * k };
      c2 = { x: end.x + de.x * k, y: end.y + de.y * k };
    }

    const path2d = new Path2D();
    path2d.moveTo(start.x, start.y);
    path2d.bezierCurveTo(c1.x, c1.y, c2.x, c2.y, end.x, end.y);

    return {
      start,
      end,
      path2d,
      endAngleRad: firstAngle([[c2, end], [c1, end], [start, end]]),
      startAngleRad: firstAngle([[c1, start], [c2, start], [end, start]]),
      midpoint: cubicPoint(start, c1, c2, end, 0.5),
    };
  }

  private routeOrthogonal(
    payload: ConnectorPayload,
    src: SceneObject,
    dst: SceneObject,
    start: Point2D,
    end: Point2D,
  ): ConnectorRoute {
    const STUB = 24;
    const ds = snapToAxis(outwardDirection(src.transform, payload.sourceAnchorUV, start, end));

    let a: Point2D;
    let b: Point2D;

    if (ds.x !== 0) {
      // Horizontal exit: H - V - H
      const forward = ds.x * (end.x - start.x);
      const midX = forward > STUB * 2 ? (start.x + end.x) / 2 : start.x + ds.x * STUB;
      a = { x: midX, y: start.y };
      b = { x: midX, y: end.y };
    } else {
      // Vertical exit: V - H - V
      const forward = ds.y * (end.y - start.y);
      const midY = forward > STUB * 2 ? (start.y + end.y) / 2 : start.y + ds.y * STUB;
      a = { x: start.x, y: midY };
      b = { x: end.x, y: midY };
    }

    const path2d = new Path2D();
    path2d.moveTo(start.x, start.y);
    path2d.lineTo(a.x, a.y);
    path2d.lineTo(b.x, b.y);
    path2d.lineTo(end.x, end.y);

    return {
      start,
      end,
      path2d,
      endAngleRad: firstAngle([[b, end], [a, end], [start, end]]),
      startAngleRad: firstAngle([[a, start], [b, start], [end, start]]),
      midpoint: { x: (a.x + b.x) / 2, y: (a.y + b.y) / 2 },
    };
  }

  // --------------------------------------------------------------------------
  // RENDERING
  // --------------------------------------------------------------------------

  renderConnector(
    ctx: CanvasRenderingContext2D,
    object: SceneObject,
    objects: Record<string, SceneObject>,
  ): void {
    if (object.kind !== "connector" || !object.visible) return;
    const payload = object.payload;
    const route = this.computeRoutePoints(payload, objects);
    if (!route) return;

    const width = Math.max(0.25, payload.strokeWidthPt);

    ctx.save();
    ctx.globalAlpha *= Math.min(1, Math.max(0, object.opacity));
    ctx.strokeStyle = payload.strokeColor;
    ctx.fillStyle = payload.strokeColor;
    ctx.lineWidth = width;
    ctx.lineCap = "round";
    ctx.lineJoin = "round";
    ctx.setLineDash(payload.dashed ? [width * 3, width * 2.5] : []);
    ctx.stroke(route.path2d);
    ctx.setLineDash([]);

    const markerSize = Math.max(8, width * 4);
    this.drawMarker(ctx, payload.startMarker, route.start, route.startAngleRad, markerSize);
    this.drawMarker(ctx, payload.endMarker, route.end, route.endAngleRad, markerSize);

    if (payload.label && payload.label.trim().length > 0) {
      this.drawLabel(ctx, payload.label.trim(), route.midpoint, payload.strokeColor);
    }
    ctx.restore();
  }

  private drawMarker(
    ctx: CanvasRenderingContext2D,
    kind: ConnectorPayload["startMarker"],
    at: Point2D,
    angleRad: number,
    s: number,
  ): void {
    if (kind === "none") return;
    ctx.save();
    ctx.translate(at.x, at.y);
    ctx.rotate(angleRad);
    ctx.beginPath();
    switch (kind) {
      case "arrow":
        // Tip at the anchor point, pointing along the outward tangent.
        ctx.moveTo(0, 0);
        ctx.lineTo(-s, -s * 0.5);
        ctx.lineTo(-s * 0.75, 0);
        ctx.lineTo(-s, s * 0.5);
        ctx.closePath();
        break;
      case "dot":
        ctx.arc(-s * 0.3, 0, s * 0.3, 0, Math.PI * 2);
        break;
      case "diamond":
        ctx.moveTo(0, 0);
        ctx.lineTo(-s * 0.5, -s * 0.34);
        ctx.lineTo(-s, 0);
        ctx.lineTo(-s * 0.5, s * 0.34);
        ctx.closePath();
        break;
    }
    ctx.fill();
    ctx.restore();
  }

  private drawLabel(
    ctx: CanvasRenderingContext2D,
    text: string,
    center: Point2D,
    accent: string,
  ): void {
    const fontPx = 12;
    const padX = 8;
    const padY = 4;
    ctx.save();
    ctx.font = `500 ${fontPx}px system-ui, -apple-system, "Segoe UI", sans-serif`;
    ctx.textAlign = "center";
    ctx.textBaseline = "middle";

    const textW = ctx.measureText(text).width;
    const w = textW + padX * 2;
    const h = fontPx + padY * 2;
    const x = center.x - w / 2;
    const y = center.y - h / 2;
    const r = h / 2;

    ctx.beginPath();
    ctx.moveTo(x + r, y);
    ctx.lineTo(x + w - r, y);
    ctx.arc(x + w - r, y + r, r, -Math.PI / 2, Math.PI / 2);
    ctx.lineTo(x + r, y + h);
    ctx.arc(x + r, y + r, r, Math.PI / 2, (Math.PI * 3) / 2);
    ctx.closePath();

    ctx.fillStyle = "rgba(255,255,255,0.96)";
    ctx.fill();
    ctx.lineWidth = 1;
    ctx.strokeStyle = accent;
    ctx.stroke();

    ctx.fillStyle = "#0f172a";
    ctx.fillText(text, center.x, center.y + 0.5);
    ctx.restore();
  }

  // --------------------------------------------------------------------------
  // OBJECT FACTORY
  // --------------------------------------------------------------------------

  /** Builds a valid connector SceneObject, ready for `{ type: "AddObject", object }`. */
  createConnectorObject(params: CreateConnectorParams): SceneObject {
    const cfg: ConnectorConfig = {
      ...toolMachine.getSnapshot().connector,
      ...(params.config ?? {}),
    };

    const payload: ConnectorPayload = {
      sourceObjectId: params.sourceObjectId,
      targetObjectId: params.targetObjectId,
      sourceAnchorUV: { ...params.sourceAnchorUV },
      targetAnchorUV: { ...params.targetAnchorUV },
      routing: cfg.routing,
      strokeColor: cfg.strokeColor,
      strokeWidthPt: cfg.strokeWidthPt,
      dashed: cfg.dashed,
      startMarker: cfg.startMarker,
      endMarker: cfg.endMarker,
      ...(params.label ? { label: params.label } : {}),
    };

    let x = 0;
    let y = 0;
    let width = 0;
    let height = 0;
    if (params.objects) {
      const src = params.objects[params.sourceObjectId];
      const dst = params.objects[params.targetObjectId];
      if (src && dst) {
        const a = resolveAnchorWorld(src.transform, payload.sourceAnchorUV);
        const b = resolveAnchorWorld(dst.transform, payload.targetAnchorUV);
        x = Math.min(a.x, b.x);
        y = Math.min(a.y, b.y);
        width = Math.abs(a.x - b.x);
        height = Math.abs(a.y - b.y);
      }
    }

    const object: SceneObject = {
      id: crypto.randomUUID(),
      pageId: params.pageId,
      layerId: params.layerId,
      transform: {
        x,
        y,
        width,
        height,
        rotationDeg: 0,
        scaleX: 1,
        scaleY: 1,
        aspectLocked: false,
      },
      visible: true,
      locked: false,
      opacity: 1,
      zIndex: params.zIndex ?? 0,
      kind: "connector",
      payload,
    };
    return object;
  }
}

export const connectorEngine = new ConnectorEngine();

