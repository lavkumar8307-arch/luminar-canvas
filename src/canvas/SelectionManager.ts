// src/canvas/SelectionManager.ts
//
// Ring 2: multi-object selection, transform handles and smart snapping.
// Imports only from `../state/store`, `../state/toolMachine` and (type-only) `./ViewportEngine`.
//
// DESIGN NOTES AND ASSUMPTIONS:
// 1. Call `attach(viewport)` once. It sets `viewport.drawDefaultSelection = false` and registers
//    `renderOverlay` as an overlay painter. `renderOverlay` expects a context already in world space
//    (1 unit = 1 pt), which is what ViewportEngine's overlay painters receive.
// 2. Live preview: during a drag, the transformed objects are written straight into the store's
//    manifest with `setState`, with no IPC. On pointer-up, one `UpdateObject` patch per changed object
//    is sent through `applyPatch`, with `before` taken from the pre-drag snapshot. `CommandPatch` has no
//    batch variant, so a multi-object drag takes one undo step per object.
// 3. Ink is drawn from absolute points and ignores its transform, so ink is transformed by mapping its
//    points, and its transform is rewritten as the new bounding box.
// 4. Connectors follow their endpoints and are never transformed directly. Locked objects, locked or
//    hidden layers and protected base layers are never transformed. Children of a selected frame
//    move, scale and rotate with it.
// 5. Group resize with mixed rotations is exact at multiples of 90 degrees and interpolated between them.
// 6. Marquee selection uses `viewport.queryVisibleObjects` (R-Tree backed), so it covers the visible viewport.
// 7. Guide `axis: "x"` is a vertical line at x = position. `axis: "y"` is a horizontal line at y = position.
// 8. Shift during a resize forces uniform scaling. Shift during a rotate snaps to 15 degrees.
//    Shift on pointer-down toggles selection membership.
// 9. Call `cancel()` on Escape to restore the pre-drag state.

import {
  useLuminarStore,
  type DocumentManifest,
  type SceneObject,
  type Transform2D,
  type UUID,
} from "../state/store";
import { toolMachine } from "./../state/toolMachine";
import type { ViewportEngine } from "./ViewportEngine";

// ============================================================================
// PUBLIC TYPES
// ============================================================================

export type HandlePosition = "nw" | "n" | "ne" | "e" | "se" | "s" | "sw" | "w" | "rotate";

export type InteractionMode = "idle" | "marquee" | "move" | "resize" | "rotate";

export interface Guide {
  axis: "x" | "y";
  position: number;
}

interface Vec {
  x: number;
  y: number;
}

interface Box {
  minX: number;
  minY: number;
  maxX: number;
  maxY: number;
}

interface Frame {
  cx: number;
  cy: number;
  w: number;
  h: number;
  rotDeg: number;
}

interface Op {
  map: (p: Vec) => Vec;
  sx: number;
  sy: number;
  dRotDeg: number;
}

// ============================================================================
// CONSTANTS & HELPERS
// ============================================================================

const SNAP_THRESHOLD_PT = 6;
const GUIDE_COLOR = "#EC4899";
const SELECTION_COLOR = "#3b82f6";
const HANDLE_SIZE_PX = 8;
const HANDLE_HIT_PX = 12;
const ROTATE_STEM_PX = 26;
const ROTATE_RADIUS_PX = 5;
const MIN_SIZE_PT = 1;
const MARQUEE_MIN_PX = 3;
const ROTATE_SNAP_DEG = 15;

const HANDLE_DIRS: Record<Exclude<HandlePosition, "rotate">, { hx: number; hy: number }> = {
  nw: { hx: -1, hy: -1 },
  n: { hx: 0, hy: -1 },
  ne: { hx: 1, hy: -1 },
  e: { hx: 1, hy: 0 },
  se: { hx: 1, hy: 1 },
  s: { hx: 0, hy: 1 },
  sw: { hx: -1, hy: 1 },
  w: { hx: -1, hy: 0 },
};

const RESIZE_HANDLES = Object.keys(HANDLE_DIRS) as Array<Exclude<HandlePosition, "rotate">>;
const CORNER_HANDLES: HandlePosition[] = ["nw", "ne", "se", "sw"];

const effScale = (v: number): number => (Number.isFinite(v) && v !== 0 ? Math.abs(v) : 1);

function rotateVec(v: Vec, deg: number): Vec {
  const r = (deg * Math.PI) / 180;
  const c = Math.cos(r);
  const s = Math.sin(r);
  return { x: v.x * c - v.y * s, y: v.x * s + v.y * c };
}

function normDeg(d: number): number {
  return ((((d + 180) % 360) + 360) % 360) - 180;
}

function transformBox(t: Transform2D): Box {
  const w = t.width * effScale(t.scaleX);
  const h = t.height * effScale(t.scaleY);
  const cx = t.x + t.width / 2;
  const cy = t.y + t.height / 2;
  const rad = (t.rotationDeg * Math.PI) / 180;
  const cos = Math.abs(Math.cos(rad));
  const sin = Math.abs(Math.sin(rad));
  const ex = (w * cos + h * sin) / 2;
  const ey = (w * sin + h * cos) / 2;
  return { minX: cx - ex, minY: cy - ey, maxX: cx + ex, maxY: cy + ey };
}

function pointsBox(points: Array<{ x: number; y: number }>, pad: number): Box | null {
  if (points.length === 0) return null;
  let minX = Infinity;
  let minY = Infinity;
  let maxX = -Infinity;
  let maxY = -Infinity;
  for (const p of points) {
    if (p.x < minX) minX = p.x;
    if (p.y < minY) minY = p.y;
    if (p.x > maxX) maxX = p.x;
    if (p.y > maxY) maxY = p.y;
  }
  return { minX: minX - pad, minY: minY - pad, maxX: maxX + pad, maxY: maxY + pad };
}

function unionBoxes(boxes: Box[]): Box | null {
  if (boxes.length === 0) return null;
  const out = { ...boxes[0]! };
  for (let i = 1; i < boxes.length; i++) {
    const b = boxes[i]!;
    out.minX = Math.min(out.minX, b.minX);
    out.minY = Math.min(out.minY, b.minY);
    out.maxX = Math.max(out.maxX, b.maxX);
    out.maxY = Math.max(out.maxY, b.maxY);
  }
  return out;
}

function boxesIntersect(a: Box, b: Box): boolean {
  return a.minX <= b.maxX && a.maxX >= b.minX && a.minY <= b.maxY && a.maxY >= b.minY;
}

/** Best snap of any of `values` onto any of `targets` within the threshold. */
function snapEdges(
  values: number[],
  targets: number[],
  threshold: number,
): { adj: number; guides: number[] } | null {
  let bestAdj = 0;
  let bestDist = Infinity;
  for (const v of values) {
    for (const t of targets) {
      const d = Math.abs(t - v);
      if (d < bestDist) {
        bestDist = d;
        bestAdj = t - v;
      }
    }
  }
  if (bestDist > threshold) return null;

  const guides = new Set<number>();
  for (const v of values) {
    for (const t of targets) {
      if (Math.abs(t - (v + bestAdj)) < 0.01) guides.add(t);
    }
  }
  return { adj: bestAdj, guides: [...guides] };
}

function snapScalar(v: number, targets: number[], threshold: number): { value: number; guide: number | null } {
  let best = v;
  let bestDist = Infinity;
  for (const t of targets) {
    const d = Math.abs(t - v);
    if (d < bestDist) {
      bestDist = d;
      best = t;
    }
  }
  return bestDist <= threshold ? { value: best, guide: best } : { value: v, guide: null };
}

// ============================================================================
// SELECTION MANAGER
// ============================================================================

export class SelectionManager {
  // ---- Interaction state (spec) ----
  public mode: InteractionMode = "idle";
  public activeHandle: HandlePosition | null = null;
  public startWorld: Vec = { x: 0, y: 0 };
  public currentWorld: Vec = { x: 0, y: 0 };
  public initialTransforms: Record<string, Transform2D> = {};
  public activeGuides: Guide[] = [];

  // ---- Internal drag state ----
  private viewport: ViewportEngine | null = null;
  private detachPainter: (() => void) | null = null;

  private frame: Frame | null = null;
  private dragBox: Box | null = null;
  private targetIds: UUID[] = [];
  private initialObjects: Record<string, SceneObject> = {};
  private lastPreview: Record<string, SceneObject> = {};
  private aspectLocked = false;
  private baseSelection: UUID[] = [];
  private snapTargets: { xs: number[]; ys: number[] } | null = null;
  private changed = false;

  // --------------------------------------------------------------------------
  // Lifecycle
  // --------------------------------------------------------------------------

  /** Wires this manager into a ViewportEngine. Returns a detach function. */
  public attach(viewport: ViewportEngine): () => void {
    this.detach();
    this.viewport = viewport;
    viewport.drawDefaultSelection = false;
    const remove = viewport.addOverlayPainter((ctx, view) => {
      const { manifest, selectedObjectIds } = useLuminarStore.getState();
      if (!manifest) return;
      this.renderOverlay(ctx, manifest, selectedObjectIds, view.camera.zoom);
    });
    this.detachPainter = () => {
      remove();
      viewport.drawDefaultSelection = true;
    };
    return () => this.detach();
  }

  public detach(): void {
    this.detachPainter?.();
    this.detachPainter = null;
    this.viewport = null;
  }

  /** Aborts the current drag and restores the pre-drag objects. */
  public cancel(): void {
    if (this.mode !== "idle" && this.mode !== "marquee" && Object.keys(this.initialObjects).length > 0) {
      this.applyPreview(this.initialObjects);
    }
    this.resetInteraction();
    this.requestOverlay();
  }

  public get marqueeRect(): Box | null {
    if (this.mode !== "marquee") return null;
    return {
      minX: Math.min(this.startWorld.x, this.currentWorld.x),
      minY: Math.min(this.startWorld.y, this.currentWorld.y),
      maxX: Math.max(this.startWorld.x, this.currentWorld.x),
      maxY: Math.max(this.startWorld.y, this.currentWorld.y),
    };
  }

  private resetInteraction(): void {
    this.mode = "idle";
    this.activeHandle = null;
    this.activeGuides = [];
    this.initialTransforms = {};
    this.initialObjects = {};
    this.lastPreview = {};
    this.targetIds = [];
    this.frame = null;
    this.dragBox = null;
    this.snapTargets = null;
    this.changed = false;
    this.baseSelection = [];
  }

  private requestOverlay(): void {
    this.viewport?.requestRender({ overlay: true });
  }

  // --------------------------------------------------------------------------
  // Object eligibility and geometry
  // --------------------------------------------------------------------------

  private canTransform(obj: SceneObject | undefined, manifest: DocumentManifest): obj is SceneObject {
    if (!obj || obj.kind === "connector" || obj.locked || !obj.visible) return false;
    const layer = manifest.layers[obj.layerId];
    return !!layer && layer.visible && !layer.locked && !layer.isProtectedBase;
  }

  private objectBox(obj: SceneObject, manifest: DocumentManifest): Box | null {
    if (obj.kind === "ink") {
      const b = pointsBox(obj.payload.points, obj.payload.baseWidthPt / 2);
      return b ?? transformBox(obj.transform);
    }
    if (obj.kind === "connector") {
      return this.viewport ? this.viewport.getObjectBounds(obj, manifest) : null;
    }
    return transformBox(obj.transform);
  }

  /** Selection frame (oriented for a single object, axis-aligned for groups) plus eligible ids. */
  private computeSelection(
    manifest: DocumentManifest,
    ids: readonly UUID[],
  ): { frame: Frame; ids: UUID[]; box: Box } | null {
    const objs: SceneObject[] = [];
    for (const id of ids) {
      const o = manifest.objects[id];
      if (this.canTransform(o, manifest)) objs.push(o);
    }
    if (objs.length === 0) return null;

    const boxes: Box[] = [];
    for (const o of objs) {
      const b = this.objectBox(o, manifest);
      if (b) boxes.push(b);
    }
    const box = unionBoxes(boxes);
    if (!box) return null;

    const only = objs.length === 1 ? objs[0]! : null;
    if (only && only.kind !== "ink") {
      const t = only.transform;
      return {
        frame: {
          cx: t.x + t.width / 2,
          cy: t.y + t.height / 2,
          w: Math.max(MIN_SIZE_PT, t.width * effScale(t.scaleX)),
          h: Math.max(MIN_SIZE_PT, t.height * effScale(t.scaleY)),
          rotDeg: t.rotationDeg,
        },
        ids: [only.id],
        box,
      };
    }

    return {
      frame: {
        cx: (box.minX + box.maxX) / 2,
        cy: (box.minY + box.maxY) / 2,
        w: Math.max(MIN_SIZE_PT, box.maxX - box.minX),
        h: Math.max(MIN_SIZE_PT, box.maxY - box.minY),
        rotDeg: 0,
      },
      ids: objs.map((o) => o.id),
      box,
    };
  }

  private handlePositions(frame: Frame, zoom: number): Record<HandlePosition, Vec> {
    const hw = frame.w / 2;
    const hh = frame.h / 2;
    const stem = ROTATE_STEM_PX / zoom;
    const at = (lx: number, ly: number): Vec => {
      const r = rotateVec({ x: lx, y: ly }, frame.rotDeg);
      return { x: frame.cx + r.x, y: frame.cy + r.y };
    };
    return {
      nw: at(-hw, -hh),
      n: at(0, -hh),
      ne: at(hw, -hh),
      e: at(hw, 0),
      se: at(hw, hh),
      s: at(0, hh),
      sw: at(-hw, hh),
      w: at(-hw, 0),
      rotate: at(0, -hh - stem),
    };
  }

  /** Handle under the world point for the current selection, or null. Useful for cursor feedback. */
  public getHandleAt(worldX: number, worldY: number): HandlePosition | null {
    const { manifest, selectedObjectIds, camera } = useLuminarStore.getState();
    if (!manifest) return null;
    const sel = this.computeSelection(manifest, selectedObjectIds);
    if (!sel) return null;
    return this.handleHit(sel.frame, { x: worldX, y: worldY }, camera.zoom);
  }

  private handleHit(frame: Frame, p: Vec, zoom: number): HandlePosition | null {
    const pos = this.handlePositions(frame, zoom);
    const reach = HANDLE_HIT_PX / 2 / zoom;
    const order: HandlePosition[] = ["rotate", ...CORNER_HANDLES, "n", "e", "s", "w"];
    for (const h of order) {
      const q = pos[h];
      if (Math.abs(p.x - q.x) <= reach && Math.abs(p.y - q.y) <= reach) return h;
    }
    return null;
  }

  public static cursorForHandle(handle: HandlePosition | null, rotationDeg = 0): string {
    if (!handle) return "default";
    if (handle === "rotate") return "grab";
    const { hx, hy } = HANDLE_DIRS[handle];
    const base = Math.atan2(hy, hx) * (180 / Math.PI) + rotationDeg;
    const idx = ((Math.round(base / 45) % 8) + 8) % 8;
    return ["ew-resize", "nwse-resize", "ns-resize", "nesw-resize", "ew-resize", "nwse-resize", "ns-resize", "nesw-resize"][idx]!;
  }

  // --------------------------------------------------------------------------
  // Pointer down
  // --------------------------------------------------------------------------

  /** Returns true when an interaction (handle drag, move or marquee) was started. */
  public onPointerDown(worldX: number, worldY: number, shiftKey: boolean, viewport: ViewportEngine): boolean {
    this.viewport = viewport;
    const store = useLuminarStore.getState();
    const { manifest, camera } = store;
    if (!manifest) return false;

    this.resetInteraction();
    this.startWorld = { x: worldX, y: worldY };
    this.currentWorld = { x: worldX, y: worldY };

    // 1. Handles of the current selection take priority.
    const current = this.computeSelection(manifest, store.selectedObjectIds);
    if (current) {
      const handle = this.handleHit(current.frame, this.startWorld, camera.zoom);
      if (handle) {
        return this.beginTransform(handle === "rotate" ? "rotate" : "resize", handle, manifest, current);
      }
    }

    // 2. Hit-test objects.
    const hit = viewport.hitTest(worldX, worldY);
    const hitLayer = hit ? manifest.layers[hit.layerId] : undefined;
    if (hit && hitLayer && !hitLayer.isProtectedBase) {
      const selected = store.selectedObjectIds;
      const already = selected.includes(hit.id);

      if (shiftKey) {
        if (already) {
          store.selectObjects(selected.filter((id) => id !== hit.id), false);
          this.requestOverlay();
          return false;
        }
        store.selectObjects([hit.id], true);
      } else if (!already) {
        store.selectObjects([hit.id], false);
      }

      const sel = this.computeSelection(manifest, useLuminarStore.getState().selectedObjectIds);
      this.requestOverlay();
      if (!sel) return false;
      return this.beginTransform("move", null, manifest, sel);
    }

    // 3. Empty canvas: start a marquee.
    this.baseSelection = shiftKey ? [...store.selectedObjectIds] : [];
    if (!shiftKey) store.clearSelection();
    this.mode = "marquee";
    this.requestOverlay();
    return true;
  }

  private beginTransform(
    mode: "move" | "resize" | "rotate",
    handle: HandlePosition | null,
    manifest: DocumentManifest,
    sel: { frame: Frame; ids: UUID[]; box: Box },
  ): boolean {
    const targets = this.collectTargets(manifest, sel.ids);
    if (targets.length === 0) return false;

    this.mode = mode;
    this.activeHandle = handle;
    this.frame = sel.frame;
    this.dragBox = sel.box;
    this.targetIds = targets;
    this.initialObjects = {};
    this.initialTransforms = {};
    this.lastPreview = {};
    this.snapTargets = null;
    this.changed = false;
    this.aspectLocked = sel.ids.some((id) => manifest.objects[id]?.transform.aspectLocked === true);

    for (const id of targets) {
      const o = manifest.objects[id]!;
      this.initialObjects[id] = structuredClone(o);
      this.initialTransforms[id] = structuredClone(o.transform);
    }
    return true;
  }

  /** Selected objects plus (recursively) the children of selected frames. */
  private collectTargets(manifest: DocumentManifest, ids: readonly UUID[]): UUID[] {
    const out = new Set<UUID>();
    const visit = (id: UUID): void => {
      if (out.has(id)) return;
      const o = manifest.objects[id];
      if (!this.canTransform(o, manifest)) return;
      out.add(id);
      if (o.kind === "frame") for (const child of o.payload.childObjectIds) visit(child);
    };
    for (const id of ids) visit(id);
    return [...out];
  }

  // --------------------------------------------------------------------------
  // Pointer move
  // --------------------------------------------------------------------------

  public onPointerMove(
    worldX: number,
    worldY: number,
    shiftKey: boolean,
    manifest: DocumentManifest,
    activePageId: string,
  ): void {
    this.currentWorld = { x: worldX, y: worldY };

    switch (this.mode) {
      case "marquee":
        this.requestOverlay();
        return;
      case "move":
      case "resize":
      case "rotate":
        break;
      default:
        return;
    }
    if (!this.frame || !this.dragBox) return;

    if (!this.snapTargets && this.mode !== "rotate") {
      this.snapTargets = this.buildSnapTargets(manifest, activePageId);
    }
    this.activeGuides = [];

    let op: Op;
    if (this.mode === "move") op = this.computeMoveOp();
    else if (this.mode === "resize") op = this.computeResizeOp(shiftKey);
    else op = this.computeRotateOp(shiftKey);

    const preview: Record<string, SceneObject> = {};
    for (const id of this.targetIds) {
      const init = this.initialObjects[id];
      if (init) preview[id] = this.transformObject(init, op);
    }
    this.lastPreview = preview;
    this.changed = this.hasChanged(preview);
    this.applyPreview(preview);
    this.requestOverlay();
  }

  private hasChanged(preview: Record<string, SceneObject>): boolean {
    for (const id of this.targetIds) {
      const a = this.initialObjects[id];
      const b = preview[id];
      if (!a || !b) continue;
      const ta = a.transform;
      const tb = b.transform;
      if (
        Math.abs(ta.x - tb.x) > 1e-6 ||
        Math.abs(ta.y - tb.y) > 1e-6 ||
        Math.abs(ta.width - tb.width) > 1e-6 ||
        Math.abs(ta.height - tb.height) > 1e-6 ||
        Math.abs(ta.rotationDeg - tb.rotationDeg) > 1e-6
      ) {
        return true;
      }
    }
    return false;
  }

  private buildSnapTargets(manifest: DocumentManifest, pageId: string): { xs: number[]; ys: number[] } {
    const exclude = new Set(this.targetIds);
    const xs = new Set<number>();
    const ys = new Set<number>();

    const page = manifest.pages[pageId];
    if (page) {
      xs.add(0).add(page.widthPt / 2).add(page.widthPt);
      ys.add(0).add(page.heightPt / 2).add(page.heightPt);
    }

    for (const obj of Object.values(manifest.objects)) {
      if (obj.pageId !== pageId || exclude.has(obj.id) || !obj.visible || obj.kind === "connector") continue;
      const layer = manifest.layers[obj.layerId];
      if (!layer || !layer.visible) continue;
      const b = this.objectBox(obj, manifest);
      if (!b) continue;
      xs.add(b.minX).add((b.minX + b.maxX) / 2).add(b.maxX);
      ys.add(b.minY).add((b.minY + b.maxY) / 2).add(b.maxY);
    }
    return { xs: [...xs], ys: [...ys] };
  }

  // ---- Move -------------------------------------------------------------------

  private computeMoveOp(): Op {
    const box = this.dragBox!;
    const targets = this.snapTargets!;
    const snap = toolMachine.getSnapshot();

    let dx = this.currentWorld.x - this.startWorld.x;
    let dy = this.currentWorld.y - this.startWorld.y;

    let snappedX = false;
    let snappedY = false;

    if (snap.snapToGuides) {
      const mx = snapEdges(
        [box.minX + dx, (box.minX + box.maxX) / 2 + dx, box.maxX + dx],
        targets.xs,
        SNAP_THRESHOLD_PT,
      );
      if (mx) {
        dx += mx.adj;
        snappedX = true;
        for (const g of mx.guides) this.activeGuides.push({ axis: "x", position: g });
      }
      const my = snapEdges(
        [box.minY + dy, (box.minY + box.maxY) / 2 + dy, box.maxY + dy],
        targets.ys,
        SNAP_THRESHOLD_PT,
      );
      if (my) {
        dy += my.adj;
        snappedY = true;
        for (const g of my.guides) this.activeGuides.push({ axis: "y", position: g });
      }
    }

    if (snap.snapToGrid && snap.gridSizePt > 0) {
      const g = snap.gridSizePt;
      if (!snappedX) dx += Math.round((box.minX + dx) / g) * g - (box.minX + dx);
      if (!snappedY) dy += Math.round((box.minY + dy) / g) * g - (box.minY + dy);
    }

    return { map: (p) => ({ x: p.x + dx, y: p.y + dy }), sx: 1, sy: 1, dRotDeg: 0 };
  }

  // ---- Resize -----------------------------------------------------------------

  private computeResizeOp(shiftKey: boolean): Op {
    const f = this.frame!;
    const handle = this.activeHandle as Exclude<HandlePosition, "rotate">;
    const { hx, hy } = HANDLE_DIRS[handle];
    const snap = toolMachine.getSnapshot();
    const targets = this.snapTargets!;

    let p = { ...this.currentWorld };

    // Edge snapping is only meaningful for axis-aligned frames.
    if (Math.abs(normDeg(f.rotDeg)) < 1e-6) {
      if (hx !== 0) {
        let snapped = false;
        if (snap.snapToGuides) {
          const r = snapScalar(p.x, targets.xs, SNAP_THRESHOLD_PT);
          if (r.guide !== null) {
            p.x = r.value;
            snapped = true;
            this.activeGuides.push({ axis: "x", position: r.guide });
          }
        }
        if (!snapped && snap.snapToGrid && snap.gridSizePt > 0) {
          p.x = Math.round(p.x / snap.gridSizePt) * snap.gridSizePt;
        }
      }
      if (hy !== 0) {
        let snapped = false;
        if (snap.snapToGuides) {
          const r = snapScalar(p.y, targets.ys, SNAP_THRESHOLD_PT);
          if (r.guide !== null) {
            p.y = r.value;
            snapped = true;
            this.activeGuides.push({ axis: "y", position: r.guide });
          }
        }
        if (!snapped && snap.snapToGrid && snap.gridSizePt > 0) {
          p.y = Math.round(p.y / snap.gridSizePt) * snap.gridSizePt;
        }
      }
    }

    const l = rotateVec({ x: p.x - f.cx, y: p.y - f.cy }, -f.rotDeg);
    let nw = hx !== 0 ? hx * l.x + f.w / 2 : f.w;
    let nh = hy !== 0 ? hy * l.y + f.h / 2 : f.h;
    nw = Math.max(MIN_SIZE_PT, nw);
    nh = Math.max(MIN_SIZE_PT, nh);

    if (shiftKey || this.aspectLocked) {
      let s: number;
      if (hx !== 0 && hy !== 0) s = Math.max(nw / f.w, nh / f.h);
      else if (hx !== 0) s = nw / f.w;
      else s = nh / f.h;
      s = Math.max(s, MIN_SIZE_PT / Math.min(f.w, f.h));
      nw = f.w * s;
      nh = f.h * s;
    }

    // New box centre in the frame's old local space (the opposite edge or corner stays fixed).
    const lcx = hx === 0 ? 0 : (-hx * f.w) / 2 + (hx * nw) / 2;
    const lcy = hy === 0 ? 0 : (-hy * f.h) / 2 + (hy * nh) / 2;
    const sx = nw / f.w;
    const sy = nh / f.h;

    const map = (q: Vec): Vec => {
      const lq = rotateVec({ x: q.x - f.cx, y: q.y - f.cy }, -f.rotDeg);
      const m = rotateVec({ x: lcx + lq.x * sx, y: lcy + lq.y * sy }, f.rotDeg);
      return { x: f.cx + m.x, y: f.cy + m.y };
    };
    return { map, sx, sy, dRotDeg: 0 };
  }

  // ---- Rotate -----------------------------------------------------------------

  private computeRotateOp(shiftKey: boolean): Op {
    const f = this.frame!;
    const a0 = Math.atan2(this.startWorld.y - f.cy, this.startWorld.x - f.cx);
    const a1 = Math.atan2(this.currentWorld.y - f.cy, this.currentWorld.x - f.cx);
    let deltaDeg = ((a1 - a0) * 180) / Math.PI;

    if (shiftKey) {
      const target = Math.round((f.rotDeg + deltaDeg) / ROTATE_SNAP_DEG) * ROTATE_SNAP_DEG;
      deltaDeg = target - f.rotDeg;
    }

    const map = (q: Vec): Vec => {
      const r = rotateVec({ x: q.x - f.cx, y: q.y - f.cy }, deltaDeg);
      return { x: f.cx + r.x, y: f.cy + r.y };
    };
    return { map, sx: 1, sy: 1, dRotDeg: deltaDeg };
  }

  // ---- Applying an operation to an object ------------------------------------------

  private transformObject(init: SceneObject, op: Op): SceneObject {
    if (init.kind === "ink" && init.payload.points.length > 0) {
      const points = init.payload.points.map((pt) => {
        const m = op.map({ x: pt.x, y: pt.y });
        return { ...pt, x: m.x, y: m.y };
      });
      const b = pointsBox(points, 0)!;
      return {
        ...init,
        transform: {
          ...init.transform,
          x: b.minX,
          y: b.minY,
          width: Math.max(MIN_SIZE_PT, b.maxX - b.minX),
          height: Math.max(MIN_SIZE_PT, b.maxY - b.minY),
          rotationDeg: 0,
          scaleX: 1,
          scaleY: 1,
        },
        payload: { ...init.payload, points },
      };
    }

    const t = init.transform;
    const c0 = { x: t.x + t.width / 2, y: t.y + t.height / 2 };
    const c1 = op.map(c0);

    // Blend scale factors by the object's rotation relative to the group frame.
    const groupRot = this.frame?.rotDeg ?? 0;
    const rel = ((t.rotationDeg - groupRot) * Math.PI) / 180;
    const ca = Math.abs(Math.cos(rel));
    const sa = Math.abs(Math.sin(rel));
    const fx = ca * op.sx + sa * op.sy;
    const fy = ca * op.sy + sa * op.sx;

    const width = Math.max(MIN_SIZE_PT, t.width * fx);
    const height = Math.max(MIN_SIZE_PT, t.height * fy);

    return {
      ...init,
      transform: {
        ...t,
        x: c1.x - width / 2,
        y: c1.y - height / 2,
        width,
        height,
        rotationDeg: normDeg(t.rotationDeg + op.dRotDeg),
      },
    };
  }

  /** Writes preview objects into the store with no IPC; the scene re-renders from the store. */
  private applyPreview(objs: Record<string, SceneObject>): void {
    useLuminarStore.setState((s) =>
      s.manifest ? { manifest: { ...s.manifest, objects: { ...s.manifest.objects, ...objs } } } : {},
    );
  }

  // --------------------------------------------------------------------------
  // Pointer up
  // --------------------------------------------------------------------------

  public async onPointerUp(manifest: DocumentManifest): Promise<void> {
    const mode = this.mode;

    if (mode === "marquee") {
      this.finishMarquee(manifest);
      this.resetInteraction();
      this.requestOverlay();
      return;
    }

    if (mode !== "move" && mode !== "resize" && mode !== "rotate") {
      this.resetInteraction();
      return;
    }

    const changed = this.changed;
    const ids = [...this.targetIds];
    const before = this.initialObjects;
    const after = this.lastPreview;

    if (!changed) {
      // Nothing moved: make sure the store holds the original objects.
      if (Object.keys(before).length > 0) this.applyPreview(before);
      this.resetInteraction();
      this.requestOverlay();
      return;
    }

    this.resetInteraction();
    this.requestOverlay();

    const store = useLuminarStore.getState();
    try {
      for (const id of ids) {
        const b = before[id];
        const a = after[id];
        if (!b || !a) continue;
        await store.applyPatch({ type: "UpdateObject", objectId: id, before: b, after: a });
      }
    } catch (err) {
      console.error("SelectionManager: failed to commit transform", err);
      store.notify("Failed to save transform");
    }
  }

  private finishMarquee(manifest: DocumentManifest): void {
    const viewport = this.viewport;
    const store = useLuminarStore.getState();
    const activePageId = store.activePageId;
    const rect = this.marqueeRect;
    if (!viewport || !activePageId || !rect) return;

    const minSize = MARQUEE_MIN_PX / store.camera.zoom;
    if (rect.maxX - rect.minX < minSize && rect.maxY - rect.minY < minSize) return; // plain click

    const hits: UUID[] = [];
    for (const obj of viewport.queryVisibleObjects(manifest, activePageId)) {
      const layer = manifest.layers[obj.layerId];
      if (!layer || layer.locked || layer.isProtectedBase) continue;
      const b = viewport.getObjectBounds(obj, manifest);
      if (b && boxesIntersect(rect, b)) hits.push(obj.id);
    }

    const merged = Array.from(new Set([...this.baseSelection, ...hits]));
    store.selectObjects(merged, false);
  }

  // --------------------------------------------------------------------------
  // Overlay rendering (context is in world space: 1 unit = 1 pt)
  // --------------------------------------------------------------------------

  public renderOverlay(
    ctx: CanvasRenderingContext2D,
    manifest: DocumentManifest,
    selectedIds: string[],
    zoom: number,
  ): void {
    const px = 1 / zoom;
    ctx.save();
    ctx.lineJoin = "miter";

    // Per-object outlines.
    ctx.strokeStyle = SELECTION_COLOR;
    ctx.fillStyle = "rgba(59, 130, 246, 0.06)";
    ctx.lineWidth = px;
    for (const id of selectedIds) {
      const obj = manifest.objects[id];
      if (!obj) continue;

      if (obj.kind === "ink" || obj.kind === "connector") {
        const b = this.objectBox(obj, manifest);
        if (!b) continue;
        ctx.setLineDash([4 * px, 3 * px]);
        ctx.strokeRect(b.minX, b.minY, b.maxX - b.minX, b.maxY - b.minY);
        ctx.setLineDash([]);
      } else {
        const t = obj.transform;
        const w = t.width * effScale(t.scaleX);
        const h = t.height * effScale(t.scaleY);
        ctx.save();
        ctx.translate(t.x + t.width / 2, t.y + t.height / 2);
        ctx.rotate((t.rotationDeg * Math.PI) / 180);
        ctx.fillRect(-w / 2, -h / 2, w, h);
        ctx.strokeRect(-w / 2, -h / 2, w, h);
        ctx.restore();
      }
    }

    // Selection frame and handles.
    const sel = this.computeSelection(manifest, selectedIds);
    if (sel) {
      const f = sel.frame;
      const multi = sel.ids.length > 1 || manifest.objects[sel.ids[0]!]?.kind === "ink";

      ctx.save();
      ctx.translate(f.cx, f.cy);
      ctx.rotate((f.rotDeg * Math.PI) / 180);
      ctx.strokeStyle = SELECTION_COLOR;
      ctx.lineWidth = 1.5 * px;
      if (multi) ctx.setLineDash([6 * px, 4 * px]);
      ctx.strokeRect(-f.w / 2, -f.h / 2, f.w, f.h);
      ctx.setLineDash([]);
      ctx.restore();

      const pos = this.handlePositions(f, zoom);
      const half = HANDLE_SIZE_PX / 2 / zoom;

      // Rotation stem and knob.
      ctx.strokeStyle = SELECTION_COLOR;
      ctx.lineWidth = px;
      ctx.beginPath();
      ctx.moveTo(pos.n.x, pos.n.y);
      ctx.lineTo(pos.rotate.x, pos.rotate.y);
      ctx.stroke();
      ctx.fillStyle = "#ffffff";
      ctx.lineWidth = 1.5 * px;
      ctx.beginPath();
      ctx.arc(pos.rotate.x, pos.rotate.y, ROTATE_RADIUS_PX / zoom, 0, Math.PI * 2);
      ctx.fill();
      ctx.stroke();

      // Eight resize handles as crisp squares aligned to the frame.
      for (const h of RESIZE_HANDLES) {
        const q = pos[h];
        ctx.save();
        ctx.translate(q.x, q.y);
        ctx.rotate((f.rotDeg * Math.PI) / 180);
        ctx.fillStyle = "#ffffff";
        ctx.fillRect(-half, -half, half * 2, half * 2);
        ctx.strokeStyle = SELECTION_COLOR;
        ctx.lineWidth = 1.5 * px;
        ctx.strokeRect(-half, -half, half * 2, half * 2);
        ctx.restore();
      }
    }

    // Marquee.
    const m = this.marqueeRect;
    if (m) {
      ctx.fillStyle = "rgba(59, 130, 246, 0.12)";
      ctx.strokeStyle = SELECTION_COLOR;
      ctx.lineWidth = px;
      ctx.setLineDash([4 * px, 3 * px]);
      ctx.fillRect(m.minX, m.minY, m.maxX - m.minX, m.maxY - m.minY);
      ctx.strokeRect(m.minX, m.minY, m.maxX - m.minX, m.maxY - m.minY);
      ctx.setLineDash([]);
    }

    // Smart alignment guides.
    if (this.activeGuides.length > 0) {
      const pageId = useLuminarStore.getState().activePageId;
      const page = pageId ? manifest.pages[pageId] : undefined;
      const pad = 24 * px;
      const x0 = -pad;
      const x1 = (page?.widthPt ?? 1000) + pad;
      const y0 = -pad;
      const y1 = (page?.heightPt ?? 1000) + pad;

      ctx.strokeStyle = GUIDE_COLOR;
      ctx.lineWidth = px;
      ctx.beginPath();
      for (const g of this.activeGuides) {
        if (g.axis === "x") {
          ctx.moveTo(g.position, y0);
          ctx.lineTo(g.position, y1);
        } else {
          ctx.moveTo(x0, g.position);
          ctx.lineTo(x1, g.position);
        }
      }
      ctx.stroke();
    }

    ctx.restore();
  }
}

export const selectionManager = new SelectionManager();


