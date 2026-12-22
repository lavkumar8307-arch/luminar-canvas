/**
 * Ring 2: Low-latency W3C pointer ink with One-Euro stabilization.
 *
 * Coordinate conventions:
 * - Pointer events are read in canvas-local screen pixels (`offsetX` / `offsetY`).
 * - `screenToWorld` maps those to document points (pt).
 * - World to screen is `sx = wx * zoom + panX`, `sy = wy * zoom + panY`.
 *   If ViewportEngine uses a different camera convention, change `worldToScreen`.
 * - `renderInkObject` draws in world space. The caller must have applied the
 *   camera transform to `ctx` already.
 * - Stored `InkPoint` coordinates are world-space while a stroke is active.
 *   `endStroke` rewrites them relative to the object's transform origin.
 */

import type { InkPayload, InkPoint, SceneObject, Transform2D, ViewportCamera } from "../state/store";
import { useLuminarStore } from "../state/store";
import type { BrushConfig, InkStyleMode } from "../state/toolMachine";

// ============================================================================
// CONSTANTS
// ============================================================================

const MIN_DT_S = 0.001;
const MIN_POINT_DISTANCE_PT = 0.05;
/** Pointer speed (pt/s) at which simulated mouse pressure reaches its floor. */
const MAX_SIM_VELOCITY_PT_S = 1400;
/** Speed (pt/s) at which cursive strokes reach their thinnest width. */
const CURSIVE_VELOCITY_REF_PT_S = 1200;
/** Nib angle for the fountain pen (radians). */
const FOUNTAIN_NIB_RAD = -Math.PI / 6;
/** Marker chisel angle (radians). */
const MARKER_CHISEL_RAD = -Math.PI / 4;
const MIN_WIDTH_PT = 0.2;

// ============================================================================
// MATH HELPERS
// ============================================================================

function clamp(v: number, lo: number, hi: number): number {
  return Math.min(hi, Math.max(lo, v));
}

function lerp(a: number, b: number, t: number): number {
  return a + (b - a) * t;
}

/** Deterministic pseudo-random value in [0, 1). Used for stable pencil grain. */
function hash01(n: number): number {
  const x = Math.sin(n * 12.9898 + 78.233) * 43758.5453;
  return x - Math.floor(x);
}

// ============================================================================
// ONE-EURO FILTER (Casiez, Roussel & Vogel, CHI 2012)
// ============================================================================

class LowPassFilter {
  private last = 0;
  private initialized = false;

  filter(value: number, alpha: number): number {
    if (!this.initialized) {
      this.last = value;
      this.initialized = true;
      return value;
    }
    this.last = alpha * value + (1 - alpha) * this.last;
    return this.last;
  }

  get value(): number {
    return this.last;
  }

  reset(): void {
    this.initialized = false;
    this.last = 0;
  }
}

function smoothingAlpha(rateHz: number, cutoffHz: number): number {
  const tau = 1 / (2 * Math.PI * cutoffHz);
  const te = 1 / rateHz;
  return 1 / (1 + tau / te);
}

/**
 * Velocity-adaptive low-pass filter. Slow motion gets a low cutoff, so jitter
 * is removed. Fast motion raises the cutoff, so lag stays near zero.
 * Time is in seconds.
 */
export class OneEuroFilter1D {
  private readonly xFilter = new LowPassFilter();
  private readonly dxFilter = new LowPassFilter();
  private lastTime: number | null = null;

  constructor(
    public minCutoff: number,
    public beta: number,
    public dCutoff: number = 1.0,
  ) {}

  reset(): void {
    this.xFilter.reset();
    this.dxFilter.reset();
    this.lastTime = null;
  }

  filter(x: number, t: number): number {
    if (this.lastTime === null) {
      this.lastTime = t;
      this.xFilter.filter(x, 1);
      this.dxFilter.filter(0, 1);
      return x;
    }

    const dt = Math.max(t - this.lastTime, MIN_DT_S);
    this.lastTime = t;
    const rate = 1 / dt;

    const dx = (x - this.xFilter.value) * rate;
    const edx = this.dxFilter.filter(dx, smoothingAlpha(rate, this.dCutoff));
    const cutoff = this.minCutoff + this.beta * Math.abs(edx);

    return this.xFilter.filter(x, smoothingAlpha(rate, cutoff));
  }
}

export class OneEuroFilter2D {
  private readonly fx: OneEuroFilter1D;
  private readonly fy: OneEuroFilter1D;

  constructor(minCutoff: number, beta: number, dCutoff: number = 1.0) {
    this.fx = new OneEuroFilter1D(minCutoff, beta, dCutoff);
    this.fy = new OneEuroFilter1D(minCutoff, beta, dCutoff);
  }

  reset(): void {
    this.fx.reset();
    this.fy.reset();
  }

  filter(x: number, y: number, t: number): { x: number; y: number } {
    return { x: this.fx.filter(x, t), y: this.fy.filter(y, t) };
  }
}

/**
 * Maps `BrushConfig.stabilization` (0 = raw, 1 = heavy smoothing) onto
 * One-Euro parameters. Stabilization lowers the minimum cutoff, which reduces
 * jitter at low speed. Beta stays high enough that fast flicks keep near-zero lag.
 */
export function stabilizationToFilterParams(stabilization: number): {
  minCutoff: number;
  beta: number;
} {
  const s = clamp(stabilization, 0, 1);
  return {
    minCutoff: lerp(3.0, 0.25, s),
    beta: lerp(0.05, 0.03, s),
  };
}

// ============================================================================
// PRESSURE, WIDTH & PAINTING
// ============================================================================

/** Stroke appearance. `BrushConfig` and `InkPayload` both satisfy this shape. */
interface PaintStyle {
  styleMode: InkStyleMode;
  color: string;
  baseWidthPt: number;
  realisticInk: boolean;
  opacity: number;
}

/**
 * Returns the pointer's pressure in 0..1. Mouse input reports 0.5 (or 0) when
 * no pressure is available, so pressure is simulated from speed in that case.
 */
function resolvePressure(sample: PointerEvent, velocityPtS: number): number {
  const noPressure =
    sample.pointerType === "mouse" && (sample.pressure === 0.5 || sample.pressure === 0);
  if (noPressure) {
    return clamp(1 - velocityPtS / MAX_SIM_VELOCITY_PT_S, 0.3, 1);
  }
  return clamp(sample.pressure, 0, 1);
}

function tiltMagnitude(tiltX: number, tiltY: number): number {
  return clamp(Math.hypot(tiltX, tiltY) / 60, 0, 1);
}

/**
 * Stroke width in world points for the given style, pressure, speed, and direction.
 */
function computeWidthPt(
  style: PaintStyle,
  pressure: number,
  velocityPtS: number,
  dirRad: number,
  tilt: number,
): number {
  const base = style.baseWidthPt;
  const pf = style.realisticInk ? 0.35 + 0.65 * pressure : 1;

  let w: number;
  switch (style.styleMode) {
    case "monoline":
      w = base;
      break;
    case "cursive": {
      // High contrast: thick when slow, thin when fast.
      const vn = clamp(velocityPtS / CURSIVE_VELOCITY_REF_PT_S, 0, 1);
      w = base * (1.7 - 1.35 * vn) * pf;
      break;
    }
    case "fountain": {
      // Nib modulation: thick across the nib, thin along it, plus tilt.
      const mod = Math.abs(Math.sin(dirRad - FOUNTAIN_NIB_RAD));
      w = base * (0.35 + 1.25 * mod) * pf * (1 + 0.4 * tilt);
      break;
    }
    case "marker":
      // Flat chisel. Its width is constant and does not respond to pressure.
      w = base;
      break;
    case "pencil":
      w = base * (0.55 + 0.45 * pf);
      break;
    default:
      w = base;
  }
  return Math.max(MIN_WIDTH_PT, w);
}

/**
 * Paints one segment in the current context units. `ax`, `ay`, `bx`, `by`,
 * and `widthUnits` must all be in the same space (screen px or world pt).
 */
function paintSegment(
  ctx: CanvasRenderingContext2D,
  ax: number,
  ay: number,
  bx: number,
  by: number,
  widthUnits: number,
  style: PaintStyle,
  seed: number,
): void {
  ctx.save();
  ctx.strokeStyle = style.color;
  ctx.fillStyle = style.color;
  ctx.globalAlpha = style.opacity;

  switch (style.styleMode) {
    case "marker": {
      // Flat chisel: a parallelogram with its axis fixed at MARKER_CHISEL_RAD.
      const half = widthUnits / 2;
      const cx = Math.cos(MARKER_CHISEL_RAD) * half;
      const cy = Math.sin(MARKER_CHISEL_RAD) * half;
      ctx.beginPath();
      ctx.moveTo(ax + cx, ay + cy);
      ctx.lineTo(ax - cx, ay - cy);
      ctx.lineTo(bx - cx, by - cy);
      ctx.lineTo(bx + cx, by + cy);
      ctx.closePath();
      ctx.fill();
      break;
    }

    case "pencil": {
      ctx.lineCap = "round";
      ctx.lineJoin = "round";
      ctx.lineWidth = widthUnits * 0.9;
      ctx.beginPath();
      ctx.moveTo(ax, ay);
      ctx.lineTo(bx, by);
      ctx.stroke();

      // Grain: erase a few small specks along the segment to mimic paper tooth.
      ctx.globalCompositeOperation = "destination-out";
      const dx = bx - ax;
      const dy = by - ay;
      const len = Math.hypot(dx, dy) || 1;
      const nx = -dy / len;
      const ny = dx / len;
      const speckRadius = Math.max(0.4, widthUnits * 0.18);
      for (let k = 0; k < 3; k++) {
        const t = hash01(seed * 3 + k);
        const jitter = (hash01(seed * 7 + k) - 0.5) * widthUnits * 0.6;
        const px = lerp(ax, bx, t) + nx * jitter;
        const py = lerp(ay, by, t) + ny * jitter;
        ctx.globalAlpha = style.opacity * 0.45;
        ctx.beginPath();
        ctx.arc(px, py, speckRadius, 0, Math.PI * 2);
        ctx.fill();
      }
      ctx.globalCompositeOperation = "source-over";
      break;
    }

    default: {
      // monoline, cursive, fountain: round-capped variable-width line.
      ctx.lineCap = "round";
      ctx.lineJoin = "round";
      ctx.lineWidth = widthUnits;
      ctx.beginPath();
      ctx.moveTo(ax, ay);
      ctx.lineTo(bx, by);
      ctx.stroke();
    }
  }

  ctx.restore();
}

// ============================================================================
// ACTIVE STROKE STATE
// ============================================================================

interface ActiveStroke {
  brush: BrushConfig;
  filter: OneEuroFilter2D;
  points: InkPoint[];
  lastWorld: { x: number; y: number };
  lastTimeMs: number;
  smoothedVelocity: number;
  segmentIndex: number;
  /** Raw point bounds in world space, before padding. */
  minX: number;
  minY: number;
  maxX: number;
  maxY: number;
  /** Largest stroke width used, in world points. Used to pad the bounds. */
  maxWidthPt: number;
}

function worldToScreen(
  wx: number,
  wy: number,
  camera: ViewportCamera,
): { x: number; y: number } {
  return { x: wx * camera.zoom + camera.panX, y: wy * camera.zoom + camera.panY };
}

// ============================================================================
// INK RENDERER
// ============================================================================

export class InkRenderer {
  private active: ActiveStroke | null = null;

  get isDrawing(): boolean {
    return this.active !== null;
  }

  /**
   * Starts a stroke at a world-space point. `event` supplies the initial
   * pressure, tilt, and timestamp.
   */
  beginStroke(
    worldX: number,
    worldY: number,
    event: PointerEvent,
    brush: BrushConfig,
  ): void {
    const params = stabilizationToFilterParams(brush.stabilization);
    const filter = new OneEuroFilter2D(params.minCutoff, params.beta);
    const t = event.timeStamp / 1000;
    const f = filter.filter(worldX, worldY, t);

    const pressure = resolvePressure(event, 0);
    const first: InkPoint = {
      x: f.x,
      y: f.y,
      pressure,
      tiltX: event.tiltX ?? 0,
      tiltY: event.tiltY ?? 0,
      dtMs: 0,
    };

    this.active = {
      brush,
      filter,
      points: [first],
      lastWorld: { x: f.x, y: f.y },
      lastTimeMs: event.timeStamp,
      smoothedVelocity: 0,
      segmentIndex: 0,
      minX: f.x,
      minY: f.y,
      maxX: f.x,
      maxY: f.y,
      maxWidthPt: brush.baseWidthPt,
    };
  }

  /**
   * Consumes coalesced pointer samples and paints each new segment onto the
   * overlay context in real time. The overlay is not cleared here.
   */
  appendPointerEvent(
    event: PointerEvent,
    screenToWorld: (sx: number, sy: number) => { x: number; y: number },
    overlayCtx: CanvasRenderingContext2D,
    camera: ViewportCamera,
  ): void {
    const s = this.active;
    if (!s) return;

    const samples: PointerEvent[] =
      (event.getCoalescedEvents?.() as PointerEvent[] | undefined) ?? [event];

    for (const sample of samples) {
      const world = screenToWorld(sample.offsetX, sample.offsetY);
      const t = sample.timeStamp / 1000;
      const f = s.filter.filter(world.x, world.y, t);

      const dx = f.x - s.lastWorld.x;
      const dy = f.y - s.lastWorld.y;
      const distPt = Math.hypot(dx, dy);
      const dtMs = Math.max(0, sample.timeStamp - s.lastTimeMs);

      if (distPt < MIN_POINT_DISTANCE_PT) {
        s.lastTimeMs = sample.timeStamp;
        continue;
      }

      const rawVelocity = distPt / (Math.max(dtMs, 1) / 1000);
      s.smoothedVelocity = 0.6 * s.smoothedVelocity + 0.4 * rawVelocity;

      const pressure = resolvePressure(sample, s.smoothedVelocity);
      const tiltX = sample.tiltX ?? 0;
      const tiltY = sample.tiltY ?? 0;
      const dirRad = Math.atan2(dy, dx);
      const widthPt = computeWidthPt(
        s.brush,
        pressure,
        s.smoothedVelocity,
        dirRad,
        tiltMagnitude(tiltX, tiltY),
      );

      const a = worldToScreen(s.lastWorld.x, s.lastWorld.y, camera);
      const b = worldToScreen(f.x, f.y, camera);
      paintSegment(
        overlayCtx,
        a.x,
        a.y,
        b.x,
        b.y,
        widthPt * camera.zoom,
        s.brush,
        s.segmentIndex,
      );

      const point: InkPoint = {
        x: f.x,
        y: f.y,
        pressure,
        tiltX,
        tiltY,
        dtMs,
      };
      s.points.push(point);
      s.minX = Math.min(s.minX, f.x);
      s.minY = Math.min(s.minY, f.y);
      s.maxX = Math.max(s.maxX, f.x);
      s.maxY = Math.max(s.maxY, f.y);
      s.maxWidthPt = Math.max(s.maxWidthPt, widthPt);

      s.lastWorld = { x: f.x, y: f.y };
      s.lastTimeMs = sample.timeStamp;
      s.segmentIndex++;
    }
  }

  /**
   * Finishes the active stroke and commits it as an `ink` object. Returns null
   * when the stroke has too few points or no stroke is active.
   */
  async endStroke(pageId: string, layerId: string): Promise<SceneObject | null> {
    const s = this.active;
    if (!s) return null;

    try {
      if (s.points.length < 2) return null;

      const pad = s.maxWidthPt / 2 + 2;
      const originX = s.minX - pad;
      const originY = s.minY - pad;
      const transform: Transform2D = {
        x: originX,
        y: originY,
        width: s.maxX - s.minX + pad * 2,
        height: s.maxY - s.minY + pad * 2,
        rotationDeg: 0,
        scaleX: 1,
        scaleY: 1,
        aspectLocked: false,
      };

      const normalized: InkPoint[] = s.points.map((p) => ({
        ...p,
        x: p.x - originX,
        y: p.y - originY,
      }));

      const payload: InkPayload = {
        brushPresetId: s.brush.presetId,
        styleMode: s.brush.styleMode,
        color: s.brush.color,
        baseWidthPt: s.brush.baseWidthPt,
        realisticInk: s.brush.realisticInk,
        points: normalized,
      };

      const object: SceneObject = {
        id: crypto.randomUUID(),
        pageId,
        layerId,
        kind: "ink",
        transform,
        visible: true,
        locked: false,
        opacity: s.brush.opacity,
        zIndex: 0,
        payload,
      };

      await useLuminarStore.getState().applyPatch({ type: "AddObject", object });
      return object;
    } finally {
      this.active = null;
    }
  }

  /** Discards the active stroke without committing it (for example on Escape). */
  cancelStroke(): void {
    this.active = null;
  }
}

/**
 * Static renderer for committed ink. `ctx` must already have the camera
 * transform applied, so drawing happens in world space. `transform` positions
 * the points, which are stored relative to the object origin.
 */
export function renderInkObject(
  ctx: CanvasRenderingContext2D,
  payload: InkPayload,
  transform: Transform2D,
  opacity: number = 1,
): void {
  const pts = payload.points;
  if (pts.length === 0) return;

  const style: PaintStyle = {
    styleMode: payload.styleMode,
    color: payload.color,
    baseWidthPt: payload.baseWidthPt,
    realisticInk: payload.realisticInk,
    opacity,
  };

  if (pts.length === 1) {
    const p = pts[0];
    const w = computeWidthPt(style, p.pressure, 0, 0, tiltMagnitude(p.tiltX, p.tiltY));
    paintSegment(
      ctx,
      transform.x + p.x,
      transform.y + p.y,
      transform.x + p.x,
      transform.y + p.y,
      w,
      style,
      0,
    );
    return;
  }

  for (let i = 1; i < pts.length; i++) {
    const prev = pts[i - 1];
    const cur = pts[i];

    const ax = transform.x + prev.x;
    const ay = transform.y + prev.y;
    const bx = transform.x + cur.x;
    const by = transform.y + cur.y;

    const dx = cur.x - prev.x;
    const dy = cur.y - prev.y;
    const dtS = Math.max(cur.dtMs, 1) / 1000;
    const velocity = Math.hypot(dx, dy) / dtS;
    const dirRad = Math.atan2(dy, dx);

    const widthPt = computeWidthPt(
      style,
      cur.pressure,
      velocity,
      dirRad,
      tiltMagnitude(cur.tiltX, cur.tiltY),
    );

    paintSegment(ctx, ax, ay, bx, by, widthPt, style, i);
  }
}

