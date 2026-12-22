//! Ring 4: Geometric shape and diagram recognition from ink strokes.
//! Pure computation with no I/O. MUST NOT import from `engines`.
//!
//! Output paths are expressed in local coordinates, with the origin at the
//! top-left of `bounds`, so they can be placed with `bounds.x` and `bounds.y`.

use serde::{Deserialize, Serialize};

use crate::core::document::{InkPoint, Transform2D};

/// Cubic Bézier approximation constant for a quarter circle.
const KAPPA: f64 = 0.552_284_749_8;
/// Stroke is "closed" when its endpoints are within this fraction of the diagonal.
const CLOSURE_RATIO: f64 = 0.22;
/// Open strokes must have chord/arc-length above this to count as straight.
const STRAIGHTNESS_MIN: f64 = 0.92;
/// Fraction of trailing points inspected for arrow barbs.
const TAIL_FRACTION: f64 = 0.15;
/// Ramer-Douglas-Peucker tolerance as a fraction of the diagonal.
const RDP_EPS_RATIO: f64 = 0.06;
/// Radial coefficient of variation below which a loop is treated as round.
const RADIAL_CV_MAX: f64 = 0.13;
const CIRCLE_ASPECT_MIN: f64 = 0.82;
const CIRCLE_ASPECT_MAX: f64 = 1.22;
/// Maximum mean vertex error (fraction of diagonal) for rectangle or diamond fits.
const CORNER_FIT_MAX: f64 = 0.12;
/// Tail deviation (fraction of chord) that marks an arrow head.
const ARROW_DEVIATION_RATIO: f64 = 0.10;
/// Arrow barb length (fraction of chord).
const ARROW_HEAD_RATIO: f64 = 0.20;
const THRESHOLD_ASSISTED: f64 = 0.78;
const THRESHOLD_INTELLIGENT: f64 = 0.68;

type Pt = (f64, f64);

/// A recognized geometric shape, with a normalized SVG path and placement bounds.
#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct RecognizedShape {
    pub shape_kind: String,
    pub confidence: f64,
    pub svg_path: String,
    pub bounds: Transform2D,
}

/// Alias expected by `ipc::commands`.
pub type ShapeSuggestion = RecognizedShape;

/// Wrapper expected by `ipc::commands`. Uses the "assisted" threshold.
#[derive(Debug, Default)]
pub struct ShapeAssistEngine;

impl ShapeAssistEngine {
    pub fn recognize_stroke(&self, points: &[InkPoint]) -> Result<Option<ShapeSuggestion>, String> {
        recognize_ink_shape(points, "assisted")
    }
}

#[derive(Clone, Copy)]
struct Bbox {
    min_x: f64,
    min_y: f64,
    max_x: f64,
    max_y: f64,
}

impl Bbox {
    fn w(&self) -> f64 {
        self.max_x - self.min_x
    }
    fn h(&self) -> f64 {
        self.max_y - self.min_y
    }
    fn local(&self, p: Pt) -> Pt {
        (p.0 - self.min_x, p.1 - self.min_y)
    }
}

struct Classified {
    kind: &'static str,
    confidence: f64,
    svg_path: String,
}

/// Recognizes a single ink stroke as a clean geometric shape.
///
/// Returns `Ok(None)` for manual mode, for strokes with fewer than four points,
/// and for strokes whose best match falls below the mode's confidence threshold.
pub fn recognize_ink_shape(
    points: &[InkPoint],
    mode: &str,
) -> Result<Option<RecognizedShape>, String> {
    if mode == "manual" || points.len() < 4 {
        return Ok(None);
    }
    let threshold = match mode {
        "assisted" => THRESHOLD_ASSISTED,
        "intelligent" => THRESHOLD_INTELLIGENT,
        other => return Err(format!("unknown shape assist mode: {other}")),
    };

    let pts: Vec<Pt> = points.iter().map(|p| (p.x, p.y)).collect();
    let bbox = bounds_of(&pts);
    let (w, h) = (bbox.w(), bbox.h());
    let diag = (w * w + h * h).sqrt();
    if diag < 1.0 {
        return Ok(None);
    }

    let arc = arc_length(&pts);
    if arc < 1e-9 {
        return Ok(None);
    }
    let d_end = dist(pts[0], pts[pts.len() - 1]);

    let classified = if d_end > CLOSURE_RATIO * diag {
        classify_open(&pts, &bbox, d_end, arc)
    } else {
        classify_closed(&pts, &bbox, d_end, diag)
    };

    let Some(c) = classified else {
        return Ok(None);
    };
    let confidence = c.confidence.clamp(0.0, 1.0);
    if confidence < threshold {
        return Ok(None);
    }

    Ok(Some(RecognizedShape {
        shape_kind: c.kind.to_string(),
        confidence,
        svg_path: c.svg_path,
        bounds: Transform2D {
            x: bbox.min_x,
            y: bbox.min_y,
            width: w,
            height: h,
            rotation_deg: 0.0,
            scale_x: 1.0,
            scale_y: 1.0,
            aspect_locked: false,
        },
    }))
}

// ============================================================================
// OPEN STROKES: LINE / ARROW
// ============================================================================

fn classify_open(pts: &[Pt], bbox: &Bbox, d_end: f64, arc: f64) -> Option<Classified> {
    let straightness = d_end / arc;
    if straightness <= STRAIGHTNESS_MIN {
        return None;
    }
    let line_conf = 0.6 + 0.4 * ((straightness - STRAIGHTNESS_MIN) / 0.08).clamp(0.0, 1.0);

    let first = pts[0];
    let last = pts[pts.len() - 1];
    let n = pts.len();
    let tail_start = ((n as f64) * (1.0 - TAIL_FRACTION)).floor() as usize;

    let max_tail_dev = pts[tail_start..]
        .iter()
        .map(|&p| signed_perp(p, first, last).abs())
        .fold(0.0_f64, f64::max);

    let s = bbox.local(first);
    let t = bbox.local(last);

    if max_tail_dev > ARROW_DEVIATION_RATIO * d_end {
        let (ux, uy) = ((t.0 - s.0) / d_end, (t.1 - s.1) / d_end);
        let head = ARROW_HEAD_RATIO * d_end;
        let back = (-ux, -uy);
        let b1 = rotate(back, 30.0);
        let b2 = rotate(back, -30.0);
        let b1 = (t.0 + b1.0 * head, t.1 + b1.1 * head);
        let b2 = (t.0 + b2.0 * head, t.1 + b2.1 * head);

        let svg_path = format!(
            "M {} {} L {} {} M {} {} L {} {} L {} {}",
            f(s.0), f(s.1), f(t.0), f(t.1),
            f(b1.0), f(b1.1), f(t.0), f(t.1), f(b2.0), f(b2.1),
        );
        return Some(Classified {
            kind: "arrow",
            confidence: line_conf * 0.95,
            svg_path,
        });
    }

    Some(Classified {
        kind: "line",
        confidence: line_conf,
        svg_path: poly_path(&[s, t], false),
    })
}

// ============================================================================
// CLOSED LOOPS: CIRCLE / ELLIPSE / TRIANGLE / DIAMOND / RECTANGLE
// ============================================================================

fn classify_closed(pts: &[Pt], bbox: &Bbox, d_end: f64, diag: f64) -> Option<Classified> {
    let (w, h) = (bbox.w(), bbox.h());
    let closure = (1.0 - d_end / (CLOSURE_RATIO * diag)).clamp(0.0, 1.0);

    // Radial variance around the centroid
    let n = pts.len() as f64;
    let centroid = (
        pts.iter().map(|p| p.0).sum::<f64>() / n,
        pts.iter().map(|p| p.1).sum::<f64>() / n,
    );
    let radii: Vec<f64> = pts.iter().map(|&p| dist(p, centroid)).collect();
    let mean_r = radii.iter().sum::<f64>() / n;
    if mean_r < 1e-9 {
        return None;
    }
    let variance = radii.iter().map(|r| (r - mean_r).powi(2)).sum::<f64>() / n;
    let cv = variance.sqrt() / mean_r;

    if cv < RADIAL_CV_MAX {
        let aspect = if h > 1e-9 { w / h } else { f64::INFINITY };
        let kind = if (CIRCLE_ASPECT_MIN..=CIRCLE_ASPECT_MAX).contains(&aspect) {
            "circle"
        } else {
            "ellipse"
        };
        let confidence = 0.75 + 0.25 * (1.0 - cv / RADIAL_CV_MAX).clamp(0.0, 1.0);
        return Some(Classified {
            kind,
            confidence,
            svg_path: ellipse_path(w, h),
        });
    }

    // Polygon vertices via RDP on the closed loop
    let eps = RDP_EPS_RATIO * diag;
    let mut closed = pts.to_vec();
    closed.push(pts[0]);
    let simplified = rdp(&closed, eps);
    let verts: Vec<Pt> = simplified[..simplified.len() - 1].to_vec();

    match verts.len() {
        3 => {
            let local: Vec<Pt> = verts.iter().map(|&v| bbox.local(v)).collect();
            Some(Classified {
                kind: "triangle",
                confidence: 0.7 + 0.3 * closure,
                svg_path: poly_path(&local, true),
            })
        }
        4 => classify_quad(&verts, bbox, diag, closure),
        _ => None,
    }
}

fn classify_quad(verts: &[Pt], bbox: &Bbox, diag: f64, closure: f64) -> Option<Classified> {
    let cx = (bbox.min_x + bbox.max_x) / 2.0;
    let cy = (bbox.min_y + bbox.max_y) / 2.0;

    let corners = [
        (bbox.min_x, bbox.min_y),
        (bbox.max_x, bbox.min_y),
        (bbox.max_x, bbox.max_y),
        (bbox.min_x, bbox.max_y),
    ];
    let mids = [(cx, bbox.min_y), (bbox.max_x, cy), (cx, bbox.max_y), (bbox.min_x, cy)];

    let rect_err = mean_nearest_error(verts, &corners, diag);
    let diam_err = mean_nearest_error(verts, &mids, diag);

    let (kind, err, local) = if diam_err <= rect_err && diam_err <= CORNER_FIT_MAX {
        ("diamond", diam_err, mids.iter().map(|&m| bbox.local(m)).collect::<Vec<Pt>>())
    } else if rect_err <= CORNER_FIT_MAX {
        ("rectangle", rect_err, corners.iter().map(|&c| bbox.local(c)).collect::<Vec<Pt>>())
    } else {
        return None;
    };

    let fit = (1.0 - err / CORNER_FIT_MAX).clamp(0.0, 1.0);
    Some(Classified {
        kind,
        confidence: 0.6 + 0.2 * closure + 0.2 * fit,
        svg_path: poly_path(&local, true),
    })
}

fn mean_nearest_error(verts: &[Pt], targets: &[Pt], diag: f64) -> f64 {
    let total: f64 = verts
        .iter()
        .map(|&v| {
            targets
                .iter()
                .map(|&t| dist(v, t))
                .fold(f64::INFINITY, f64::min)
        })
        .sum();
    total / verts.len() as f64 / diag
}

// ============================================================================
// GEOMETRY HELPERS
// ============================================================================

fn bounds_of(pts: &[Pt]) -> Bbox {
    let mut b = Bbox {
        min_x: f64::INFINITY,
        min_y: f64::INFINITY,
        max_x: f64::NEG_INFINITY,
        max_y: f64::NEG_INFINITY,
    };
    for &(x, y) in pts {
        b.min_x = b.min_x.min(x);
        b.min_y = b.min_y.min(y);
        b.max_x = b.max_x.max(x);
        b.max_y = b.max_y.max(y);
    }
    b
}

fn dist(a: Pt, b: Pt) -> f64 {
    ((a.0 - b.0).powi(2) + (a.1 - b.1).powi(2)).sqrt()
}

fn arc_length(pts: &[Pt]) -> f64 {
    pts.windows(2).map(|w| dist(w[0], w[1])).sum()
}

/// Signed perpendicular distance from `p` to the infinite line through `a` and `b`.
fn signed_perp(p: Pt, a: Pt, b: Pt) -> f64 {
    let (dx, dy) = (b.0 - a.0, b.1 - a.1);
    let len = (dx * dx + dy * dy).sqrt();
    if len < 1e-12 {
        return dist(p, a);
    }
    ((p.0 - a.0) * dy - (p.1 - a.1) * dx) / len
}

/// Distance from `p` to the finite segment `a`-`b`.
fn segment_distance(p: Pt, a: Pt, b: Pt) -> f64 {
    let (dx, dy) = (b.0 - a.0, b.1 - a.1);
    let len2 = dx * dx + dy * dy;
    if len2 < 1e-12 {
        return dist(p, a);
    }
    let t = (((p.0 - a.0) * dx + (p.1 - a.1) * dy) / len2).clamp(0.0, 1.0);
    dist(p, (a.0 + t * dx, a.1 + t * dy))
}

/// Ramer-Douglas-Peucker simplification. Returns retained points, including endpoints.
fn rdp(pts: &[Pt], eps: f64) -> Vec<Pt> {
    if pts.len() < 3 {
        return pts.to_vec();
    }
    let first = pts[0];
    let last = pts[pts.len() - 1];

    let mut max_d = 0.0_f64;
    let mut idx = 0usize;
    for (i, &p) in pts.iter().enumerate().take(pts.len() - 1).skip(1) {
        let d = segment_distance(p, first, last);
        if d > max_d {
            max_d = d;
            idx = i;
        }
    }

    if max_d > eps {
        let mut left = rdp(&pts[..=idx], eps);
        let right = rdp(&pts[idx..], eps);
        left.pop();
        left.extend(right);
        left
    } else {
        vec![first, last]
    }
}

fn rotate(v: Pt, degrees: f64) -> Pt {
    let r = degrees.to_radians();
    let (s, c) = r.sin_cos();
    (v.0 * c - v.1 * s, v.0 * s + v.1 * c)
}

// ============================================================================
// SVG PATH GENERATION (local coordinates)
// ============================================================================

fn f(v: f64) -> String {
    format!("{:.3}", v)
}

fn poly_path(points: &[Pt], closed: bool) -> String {
    let mut out = String::new();
    for (i, &(x, y)) in points.iter().enumerate() {
        if i == 0 {
            out.push_str(&format!("M {} {}", f(x), f(y)));
        } else {
            out.push_str(&format!(" L {} {}", f(x), f(y)));
        }
    }
    if closed {
        out.push_str(" Z");
    }
    out
}

fn ellipse_path(w: f64, h: f64) -> String {
    let (cx, cy) = (w / 2.0, h / 2.0);
    let (rx, ry) = (w / 2.0, h / 2.0);
    let (kx, ky) = (KAPPA * rx, KAPPA * ry);
    format!(
        "M {} {} C {} {} {} {} {} {} C {} {} {} {} {} {} C {} {} {} {} {} {} C {} {} {} {} {} {} Z",
        f(cx), f(0.0),
        f(cx + kx), f(0.0), f(w), f(cy - ky), f(w), f(cy),
        f(w), f(cy + ky), f(cx + kx), f(h), f(cx), f(h),
        f(cx - kx), f(h), f(0.0), f(cy + ky), f(0.0), f(cy),
        f(0.0), f(cy - ky), f(cx - kx), f(0.0), f(cx), f(0.0),
    )
}

