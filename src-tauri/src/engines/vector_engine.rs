// src-tauri/src/engines/vector_engine.rs
//
// Ring 3: Raster-to-vector tracer and SVG sanitizer.
// May import `core::*`. MUST NOT import from `ai_sandbox`.

use std::collections::HashMap;
use std::fmt::Write as _;

use image::imageops::FilterType;
use kurbo::{BezPath, Point, Vec2};
use serde::{Deserialize, Serialize};

use crate::core::storage::AssetStore;

const MAX_TRACE_DIMENSION: u32 = 2048;
const MAX_SVG_INPUT_BYTES: usize = 16 * 1024 * 1024;
const MIN_CONTOUR_AREA_PX: f64 = 2.0;
const SVG_NS: &str = "http://www.w3.org/2000/svg";
const XLINK_NS: &str = "http://www.w3.org/1999/xlink";
const XML_NS: &str = "http://www.w3.org/XML/1998/namespace";

// ============================================================================
// IPC-FACING TYPES
// ============================================================================

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", default)]
pub struct VectorTraceParams {
    pub threshold: u8,
    pub simplify_tolerance: f64,
}

impl Default for VectorTraceParams {
    fn default() -> Self {
        Self {
            threshold: 128,
            simplify_tolerance: 1.0,
        }
    }
}

#[derive(Debug, Default)]
pub struct VectorEngine;

impl VectorEngine {
    pub fn new() -> Self {
        Self
    }

    /// Loads an asset from `AssetStore`, traces it, and returns a sanitized SVG string.
    pub async fn trace_asset_to_svg(
        &self,
        asset_hash: &str,
        params: &VectorTraceParams,
        assets: &AssetStore,
    ) -> Result<String, String> {
        let bytes = assets
            .get(asset_hash)
            .ok_or_else(|| format!("Asset not found: {asset_hash}"))?
            .to_vec();

        let threshold = params.threshold;
        let tolerance = params.simplify_tolerance;

        tokio::task::spawn_blocking(move || {
            let svg = trace_raster_to_svg(&bytes, threshold, tolerance)?;
            sanitize_svg(&svg)
        })
        .await
        .map_err(|e| format!("Vector trace task failed: {e}"))?
    }
}

// ============================================================================
// RASTER -> VECTOR TRACING
// ============================================================================

type Vertex = (i32, i32);

pub fn trace_raster_to_svg(
    image_bytes: &[u8],
    threshold: u8,
    simplify_tolerance: f64,
) -> Result<String, String> {
    if !simplify_tolerance.is_finite() || simplify_tolerance < 0.0 {
        return Err("simplify_tolerance must be a finite, non-negative number".to_string());
    }

    let decoded =
        image::load_from_memory(image_bytes).map_err(|e| format!("Image decode failed: {e}"))?;
    let (orig_w, orig_h) = (decoded.width(), decoded.height());
    if orig_w == 0 || orig_h == 0 {
        return Err("Image has zero dimensions".to_string());
    }

    // Composite onto white so transparent pixels never trace as ink, then convert to luma.
    let rgba = decoded.to_rgba8();
    let mut gray = image::GrayImage::new(orig_w, orig_h);
    for (x, y, px) in rgba.enumerate_pixels() {
        let [r, g, b, a] = px.0;
        let luma = 0.299 * r as f32 + 0.587 * g as f32 + 0.114 * b as f32;
        let alpha = a as f32 / 255.0;
        let v = luma * alpha + 255.0 * (1.0 - alpha);
        gray.put_pixel(x, y, image::Luma([v.round().clamp(0.0, 255.0) as u8]));
    }

    // Bound the working resolution; coordinates are scaled back to the original space.
    let (gray, scale) = if orig_w.max(orig_h) > MAX_TRACE_DIMENSION {
        let s = MAX_TRACE_DIMENSION as f64 / orig_w.max(orig_h) as f64;
        let nw = ((orig_w as f64 * s).round() as u32).max(1);
        let nh = ((orig_h as f64 * s).round() as u32).max(1);
        let resized = image::imageops::resize(&gray, nw, nh, FilterType::Triangle);
        (resized, orig_w as f64 / nw as f64)
    } else {
        (gray, 1.0)
    };

    let (w, h) = (gray.width() as i32, gray.height() as i32);
    let dark = |x: i32, y: i32| -> bool {
        x >= 0 && y >= 0 && x < w && y < h && gray.get_pixel(x as u32, y as u32).0[0] < threshold
    };

    let loops = extract_boundary_loops(w, h, &dark);

    let mut path = BezPath::new();
    for lp in loops {
        let compact = drop_collinear(&lp);
        if compact.len() < 3 {
            continue;
        }
        let scaled: Vec<Point> = compact
            .iter()
            .map(|&(x, y)| Point::new(x as f64 * scale, y as f64 * scale))
            .collect();
        if polygon_area(&scaled).abs() < MIN_CONTOUR_AREA_PX * scale * scale {
            continue;
        }
        let simplified = simplify_closed(&scaled, simplify_tolerance);
        if simplified.len() < 3 {
            continue;
        }
        append_smooth_closed(&mut path, &simplified);
    }

    let mut svg = String::new();
    let _ = write!(
        svg,
        "<svg xmlns=\"{SVG_NS}\" viewBox=\"0 0 {orig_w} {orig_h}\">"
    );
    if !path.elements().is_empty() {
        let _ = write!(
            svg,
            "<path d=\"{}\" fill=\"#111827\" fill-rule=\"evenodd\"/>",
            path.to_svg()
        );
    }
    svg.push_str("</svg>");
    Ok(svg)
}

/// Crack-following boundary extraction: emits a directed edge along every side of a dark pixel
/// that borders a light pixel, then chains edges into closed loops (outer contours and holes).
fn extract_boundary_loops<F: Fn(i32, i32) -> bool>(w: i32, h: i32, dark: &F) -> Vec<Vec<Vertex>> {
    let mut edges: HashMap<Vertex, Vec<Vertex>> = HashMap::new();
    for y in 0..h {
        for x in 0..w {
            if !dark(x, y) {
                continue;
            }
            if !dark(x, y - 1) {
                edges.entry((x, y)).or_default().push((x + 1, y));
            }
            if !dark(x + 1, y) {
                edges.entry((x + 1, y)).or_default().push((x + 1, y + 1));
            }
            if !dark(x, y + 1) {
                edges.entry((x + 1, y + 1)).or_default().push((x, y + 1));
            }
            if !dark(x - 1, y) {
                edges.entry((x, y + 1)).or_default().push((x, y));
            }
        }
    }

    let mut starts: Vec<Vertex> = edges.keys().copied().collect();
    starts.sort_unstable();

    let mut loops = Vec::new();
    for start in starts {
        while edges.get(&start).is_some_and(|v| !v.is_empty()) {
            let mut lp = Vec::new();
            let mut cur = start;
            loop {
                let next = match edges.get_mut(&cur).and_then(|v| v.pop()) {
                    Some(n) => n,
                    None => break,
                };
                lp.push(cur);
                cur = next;
                if cur == start {
                    break;
                }
            }
            if lp.len() >= 4 {
                loops.push(lp);
            }
        }
    }
    loops
}

fn drop_collinear(lp: &[Vertex]) -> Vec<Vertex> {
    let n = lp.len();
    if n < 3 {
        return lp.to_vec();
    }
    let mut out = Vec::with_capacity(n / 2);
    for i in 0..n {
        let prev = lp[(i + n - 1) % n];
        let cur = lp[i];
        let next = lp[(i + 1) % n];
        let cross = (cur.0 - prev.0) as i64 * (next.1 - cur.1) as i64
            - (cur.1 - prev.1) as i64 * (next.0 - cur.0) as i64;
        if cross != 0 {
            out.push(cur);
        }
    }
    out
}

fn polygon_area(pts: &[Point]) -> f64 {
    let n = pts.len();
    let mut sum = 0.0;
    for i in 0..n {
        let a = pts[i];
        let b = pts[(i + 1) % n];
        sum += a.x * b.y - b.x * a.y;
    }
    sum * 0.5
}

// ============================================================================
// RAMER-DOUGLAS-PEUCKER
// ============================================================================

fn point_segment_distance(p: Point, a: Point, b: Point) -> f64 {
    let ab = b - a;
    let len_sq = ab.hypot2();
    if len_sq <= f64::EPSILON {
        return (p - a).hypot();
    }
    let t = ((p - a).dot(ab) / len_sq).clamp(0.0, 1.0);
    let proj = a + ab * t;
    (p - proj).hypot()
}

/// Iterative RDP over an open polyline (no recursion, so long contours cannot overflow the stack).
fn rdp_open(points: &[Point], epsilon: f64) -> Vec<Point> {
    let n = points.len();
    if n < 3 || epsilon <= 0.0 {
        return points.to_vec();
    }
    let mut keep = vec![false; n];
    keep[0] = true;
    keep[n - 1] = true;

    let mut stack = vec![(0usize, n - 1)];
    while let Some((start, end)) = stack.pop() {
        if end <= start + 1 {
            continue;
        }
        let (mut max_d, mut max_i) = (0.0f64, start);
        for i in (start + 1)..end {
            let d = point_segment_distance(points[i], points[start], points[end]);
            if d > max_d {
                max_d = d;
                max_i = i;
            }
        }
        if max_d > epsilon {
            keep[max_i] = true;
            stack.push((start, max_i));
            stack.push((max_i, end));
        }
    }

    points
        .iter()
        .zip(keep)
        .filter_map(|(p, k)| k.then_some(*p))
        .collect()
}

/// Simplifies a closed loop by splitting it at the vertex farthest from the first one.
fn simplify_closed(points: &[Point], epsilon: f64) -> Vec<Point> {
    let n = points.len();
    if n <= 3 || epsilon <= 0.0 {
        return points.to_vec();
    }
    let far = (1..n)
        .max_by(|&a, &b| {
            (points[a] - points[0])
                .hypot2()
                .partial_cmp(&(points[b] - points[0]).hypot2())
                .unwrap_or(std::cmp::Ordering::Equal)
        })
        .unwrap_or(n / 2);

    let first: Vec<Point> = points[0..=far].to_vec();
    let mut second: Vec<Point> = points[far..].to_vec();
    second.push(points[0]);

    let s1 = rdp_open(&first, epsilon);
    let s2 = rdp_open(&second, epsilon);

    let mut out = s1;
    if s2.len() > 2 {
        out.extend_from_slice(&s2[1..s2.len() - 1]);
    }
    out
}

// ============================================================================
// SMOOTH CUBIC BEZIER FITTING (kurbo)
// ============================================================================

fn round2(p: Point) -> Point {
    Point::new((p.x * 100.0).round() / 100.0, (p.y * 100.0).round() / 100.0)
}

fn clamp_len(v: Vec2, max_len: f64) -> Vec2 {
    let l = v.hypot();
    if l > max_len && l > f64::EPSILON {
        v * (max_len / l)
    } else {
        v
    }
}

/// Appends one closed contour as Catmull-Rom-derived cubic segments; sharp corners get zero tangents.
fn append_smooth_closed(path: &mut BezPath, pts: &[Point]) {
    let n = pts.len();
    if n < 3 {
        return;
    }

    let tangents: Vec<Vec2> = (0..n)
        .map(|i| {
            let prev = pts[(i + n - 1) % n];
            let cur = pts[i];
            let next = pts[(i + 1) % n];
            let d_in = cur - prev;
            let d_out = next - cur;
            let (l_in, l_out) = (d_in.hypot(), d_out.hypot());
            if l_in <= f64::EPSILON || l_out <= f64::EPSILON {
                return Vec2::ZERO;
            }
            let cos_turn = d_in.dot(d_out) / (l_in * l_out);
            if cos_turn < 0.5 {
                Vec2::ZERO // corner (turn > 60 degrees): keep it sharp
            } else {
                (next - prev) / 6.0
            }
        })
        .collect();

    path.move_to(round2(pts[0]));
    for i in 0..n {
        let j = (i + 1) % n;
        let (a, b) = (pts[i], pts[j]);
        let seg_len = (b - a).hypot();
        let max_handle = seg_len / 3.0;
        let c1 = a + clamp_len(tangents[i], max_handle);
        let c2 = b - clamp_len(tangents[j], max_handle);
        path.curve_to(round2(c1), round2(c2), round2(b));
    }
    path.close_path();
}

// ============================================================================
// SVG SANITIZER (NFR-SEC-004)
// ============================================================================

const BLOCKED_ELEMENTS: &[&str] = &[
    "script",
    "foreignobject",
    "iframe",
    "object",
    "embed",
    "audio",
    "video",
    "canvas",
];

pub fn sanitize_svg(raw_svg: &str) -> Result<String, String> {
    if raw_svg.len() > MAX_SVG_INPUT_BYTES {
        return Err("SVG exceeds maximum allowed size".to_string());
    }

    // roxmltree rejects DTDs by default, which blocks entity-expansion and XXE tricks.
    let doc = roxmltree::Document::parse(raw_svg).map_err(|e| format!("Invalid SVG XML: {e}"))?;

    let root = doc.root_element();
    if root.tag_name().name() != "svg" || root.tag_name().namespace() != Some(SVG_NS) {
        return Err("Root element must be an <svg> in the SVG namespace".to_string());
    }

    let mut out = String::with_capacity(raw_svg.len());
    write_element(root, true, &mut out);
    Ok(out)
}

fn write_element(node: roxmltree::Node, is_root: bool, out: &mut String) {
    let name = node.tag_name().name();
    let _ = write!(out, "<{name}");

    if is_root {
        let _ = write!(out, " xmlns=\"{SVG_NS}\" xmlns:xlink=\"{XLINK_NS}\"");
    }

    for attr in node.attributes() {
        let local = attr.name();
        let qualified = match attr.namespace() {
            None => local.to_string(),
            Some(XLINK_NS) => format!("xlink:{local}"),
            Some(XML_NS) => format!("xml:{local}"),
            Some(_) => continue, // unknown namespaces are dropped
        };

        if !is_attribute_safe(local, &qualified, attr.value()) {
            continue;
        }
        let _ = write!(out, " {qualified}=\"{}\"", escape_xml(attr.value(), true));
    }

    let children: Vec<roxmltree::Node> = node.children().filter(|c| is_child_kept(*c)).collect();
    if children.is_empty() {
        out.push_str("/>");
        return;
    }

    out.push('>');
    for child in children {
        if child.is_element() {
            write_element(child, false, out);
        } else if child.is_text() {
            out.push_str(&escape_xml(child.text().unwrap_or(""), false));
        }
    }
    let _ = write!(out, "</{name}>");
}

fn is_child_kept(child: roxmltree::Node) -> bool {
    if child.is_text() {
        return true;
    }
    if !child.is_element() {
        return false; // comments and processing instructions are stripped
    }
    if child.tag_name().namespace() != Some(SVG_NS) {
        return false;
    }

    let name = child.tag_name().name();
    let lower = name.to_ascii_lowercase();
    if BLOCKED_ELEMENTS.contains(&lower.as_str()) {
        return false;
    }

    // Animation elements can rewrite href/on* attributes at runtime.
    if matches!(lower.as_str(), "set" | "animate") {
        let target = child
            .attribute("attributeName")
            .unwrap_or("")
            .to_ascii_lowercase();
        if target.contains("href") || target.starts_with("on") {
            return false;
        }
    }

    if lower == "style" {
        let css: String = child.children().filter_map(|c| c.text()).collect();
        if is_unsafe_css(&css) {
            return false;
        }
    }

    true
}

fn is_attribute_safe(local: &str, qualified: &str, value: &str) -> bool {
    let local_lower = local.to_ascii_lowercase();

    // Event handlers: onclick, onload, onerror, ...
    if local_lower.starts_with("on") {
        return false;
    }

    let value_trimmed = value.trim();
    let value_lower = value_trimmed.to_ascii_lowercase();

    if local_lower == "href" || qualified.to_ascii_lowercase().ends_with(":href") {
        let internal = value_trimmed.starts_with('#');
        let safe_data_image = value_lower.starts_with("data:image/png;base64,")
            || value_lower.starts_with("data:image/jpeg;base64,")
            || value_lower.starts_with("data:image/webp;base64,")
            || value_lower.starts_with("data:image/gif;base64,");
        return internal || safe_data_image;
    }

    if value_lower.starts_with("javascript:") || value_lower.contains("javascript:") {
        return false;
    }
    if local_lower == "style" || value_lower.contains("url(") || value_lower.contains("@import") {
        if is_unsafe_css(value) {
            return false;
        }
    }
    true
}

/// Flags CSS/attribute values that can execute script or fetch external resources.
fn is_unsafe_css(css: &str) -> bool {
    let lower = css.to_ascii_lowercase();
    if lower.contains("javascript:")
        || lower.contains("expression(")
        || lower.contains("@import")
        || lower.contains("behavior:")
        || lower.contains("-moz-binding")
    {
        return true;
    }

    let mut rest = lower.as_str();
    while let Some(pos) = rest.find("url(") {
        let after = &rest[pos + 4..];
        let arg = after.trim_start_matches(|c: char| c.is_whitespace() || c == '"' || c == '\'');
        if !arg.starts_with('#') {
            return true; // only local fragment references are allowed
        }
        rest = after;
    }
    false
}

fn escape_xml(input: &str, in_attribute: bool) -> String {
    let mut out = String::with_capacity(input.len());
    for ch in input.chars() {
        match ch {
            '&' => out.push_str("&amp;"),
            '<' => out.push_str("&lt;"),
            '>' => out.push_str("&gt;"),
            '"' if in_attribute => out.push_str("&quot;"),
            '\'' if in_attribute => out.push_str("&apos;"),
            _ => out.push(ch),
        }
    }
    out
}