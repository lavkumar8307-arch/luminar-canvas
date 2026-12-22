// src-tauri/src/ai_sandbox/handwriting.rs
//
// Ring 4: offline `.lumfont` handwriting synthesis. Pure Rust, no network or ML runtime.
// Imports only from `core::*`.
//
// Coordinates: `origin_x`/`origin_y` is the top-left of the text block in page points (y grows down).
// The first baseline sits at `origin_y + 0.8 * font_size_pt`.
// One `InkPayload` is emitted per pen stroke, because `InkPoint` has no pen-up marker.

use std::f64::consts::TAU;

use serde::{Deserialize, Serialize};

use crate::core::document::{InkPayload, InkPoint, InkStyleMode};

const MAX_LINE_WIDTH_PT: f64 = 480.0;
const LINE_HEIGHT_EM: f64 = 1.4;
const SPACE_WIDTH_EM: f64 = 0.3;
/// One glyph-grid unit in ems (cap height = 8 units = 0.72 em).
const UNIT_EM: f64 = 0.09;
const BASELINE_EM: f64 = 0.8;
const MAX_TEXT_CHARS: usize = 20_000;
const SAMPLE_STEP_UNITS: f64 = 0.35;
const CATMULL_SUBDIVISIONS: usize = 8;
const POINT_DT_MS: f64 = 8.0;
const DEFAULT_SYNTH_FONT_PT: f64 = 18.0;
const DEFAULT_SYNTH_COLOR: &str = "#0f172a";

// ============================================================================
// PROFILES
// ============================================================================

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct LumFontProfile {
    pub id: String,
    pub slant_deg: f64,
    pub baseline_jitter_pt: f64,
    pub stroke_width_pt: f64,
    /// Multiplier on the gap between letters (1.0 = default).
    pub letter_spacing: f64,
}

impl LumFontProfile {
    pub fn builtin() -> Vec<LumFontProfile> {
        vec![
            LumFontProfile {
                id: "student-neat".to_string(),
                slant_deg: 6.0,
                baseline_jitter_pt: 0.35,
                stroke_width_pt: 1.6,
                letter_spacing: 1.0,
            },
            LumFontProfile {
                id: "cursive-flow".to_string(),
                slant_deg: 18.0,
                baseline_jitter_pt: 0.5,
                stroke_width_pt: 1.4,
                letter_spacing: 0.82,
            },
            LumFontProfile {
                id: "architect-print".to_string(),
                slant_deg: 0.0,
                baseline_jitter_pt: 0.1,
                stroke_width_pt: 1.2,
                letter_spacing: 1.12,
            },
        ]
    }

    /// Resolves by id, falling back to `"student-neat"`.
    pub fn resolve(profile_id: &str) -> LumFontProfile {
        let all = Self::builtin();
        all.iter()
            .find(|p| p.id == profile_id)
            .cloned()
            .unwrap_or_else(|| all[0].clone())
    }

    fn style_mode(&self) -> InkStyleMode {
        match self.id.as_str() {
            "cursive-flow" => InkStyleMode::Cursive,
            _ => InkStyleMode::Monoline,
        }
    }
}

// ============================================================================
// DETERMINISTIC PRNG (splitmix64)
// ============================================================================

struct SplitMix64 {
    state: u64,
}

impl SplitMix64 {
    fn new(seed: u64) -> Self {
        Self { state: seed }
    }

    fn next_u64(&mut self) -> u64 {
        self.state = self.state.wrapping_add(0x9E37_79B9_7F4A_7C15);
        let mut z = self.state;
        z = (z ^ (z >> 30)).wrapping_mul(0xBF58_476D_1CE4_E5B9);
        z = (z ^ (z >> 27)).wrapping_mul(0x94D0_49BB_1331_11EB);
        z ^ (z >> 31)
    }

    /// Uniform in [0, 1).
    fn next_f64(&mut self) -> f64 {
        (self.next_u64() >> 11) as f64 / (1u64 << 53) as f64
    }

    /// Uniform in [-1, 1).
    fn signed(&mut self) -> f64 {
        self.next_f64() * 2.0 - 1.0
    }
}

/// FNV-1a over `(text, profile_id)` with a separator byte, then avalanche via splitmix.
fn seed_from(text: &str, profile_id: &str) -> u64 {
    let mut h: u64 = 0xCBF2_9CE4_8422_2325;
    for b in text.bytes().chain(std::iter::once(0xFFu8)).chain(profile_id.bytes()) {
        h ^= b as u64;
        h = h.wrapping_mul(0x0000_0100_0000_01B3);
    }
    SplitMix64::new(h).next_u64()
}

// ============================================================================
// GLYPH TABLE
// Grid: baseline y=0, x-height y=5, cap/ascender y=8, descender y=-3. Strokes are
// (smooth, control points); smooth strokes are interpolated with Catmull-Rom splines.
// ============================================================================

type Stroke = (bool, &'static [(f64, f64)]);

macro_rules! l {
    ($(($x:expr, $y:expr)),+ $(,)?) => { (false, &[$(($x, $y)),+]) };
}
macro_rules! c {
    ($(($x:expr, $y:expr)),+ $(,)?) => { (true, &[$(($x, $y)),+]) };
}
macro_rules! sk {
    ($($s:expr),+ $(,)?) => {{
        const S: &[Stroke] = &[$($s),+];
        S
    }};
}

/// Returns `(glyph width in grid units, strokes)`.
fn glyph(ch: char) -> (f64, &'static [Stroke]) {
    match ch {
        // ---------------- UPPERCASE ----------------
        'A' => (4.0, sk![l![(0.0, 0.0), (2.0, 8.0), (4.0, 0.0)], l![(0.8, 3.0), (3.2, 3.0)]]),
        'B' => (4.0, sk![
            l![(0.0, 0.0), (0.0, 8.0)],
            c![(0.0, 8.0), (2.5, 8.0), (3.5, 7.0), (3.5, 5.8), (2.5, 4.3), (0.0, 4.3)],
            c![(0.0, 4.3), (2.8, 4.3), (4.0, 3.2), (4.0, 1.8), (2.8, 0.2), (0.0, 0.0)]
        ]),
        'C' => (4.0, sk![c![(4.0, 6.5), (3.0, 7.8), (1.5, 8.0), (0.4, 6.5), (0.0, 4.0), (0.4, 1.5), (1.5, 0.0), (3.0, 0.2), (4.0, 1.5)]]),
        'D' => (4.0, sk![
            l![(0.0, 0.0), (0.0, 8.0)],
            c![(0.0, 8.0), (2.5, 8.0), (4.0, 6.0), (4.0, 2.0), (2.5, 0.0), (0.0, 0.0)]
        ]),
        'E' => (4.0, sk![l![(4.0, 8.0), (0.0, 8.0), (0.0, 0.0), (4.0, 0.0)], l![(0.0, 4.0), (3.0, 4.0)]]),
        'F' => (4.0, sk![l![(4.0, 8.0), (0.0, 8.0), (0.0, 0.0)], l![(0.0, 4.0), (3.0, 4.0)]]),
        'G' => (4.0, sk![
            c![(4.0, 6.5), (3.0, 7.8), (1.5, 8.0), (0.4, 6.5), (0.0, 4.0), (0.4, 1.5), (1.5, 0.0), (3.2, 0.3), (4.0, 2.0), (4.0, 3.8)],
            l![(4.0, 3.8), (2.2, 3.8)]
        ]),
        'H' => (4.0, sk![l![(0.0, 0.0), (0.0, 8.0)], l![(4.0, 0.0), (4.0, 8.0)], l![(0.0, 4.0), (4.0, 4.0)]]),
        'I' => (4.0, sk![l![(1.0, 8.0), (3.0, 8.0)], l![(2.0, 8.0), (2.0, 0.0)], l![(1.0, 0.0), (3.0, 0.0)]]),
        'J' => (4.0, sk![c![(3.5, 8.0), (3.5, 2.0), (3.0, 0.5), (1.8, 0.0), (0.6, 0.8), (0.2, 2.0)]]),
        'K' => (4.0, sk![l![(0.0, 0.0), (0.0, 8.0)], l![(4.0, 8.0), (0.0, 3.5)], l![(1.2, 4.6), (4.0, 0.0)]]),
        'L' => (4.0, sk![l![(0.0, 8.0), (0.0, 0.0), (4.0, 0.0)]]),
        'M' => (4.5, sk![l![(0.0, 0.0), (0.0, 8.0), (2.25, 3.5), (4.5, 8.0), (4.5, 0.0)]]),
        'N' => (4.0, sk![l![(0.0, 0.0), (0.0, 8.0), (4.0, 0.0), (4.0, 8.0)]]),
        'O' => (4.0, sk![c![(2.0, 8.0), (0.6, 7.0), (0.0, 4.0), (0.6, 1.0), (2.0, 0.0), (3.4, 1.0), (4.0, 4.0), (3.4, 7.0), (2.0, 8.0)]]),
        'P' => (4.0, sk![
            l![(0.0, 0.0), (0.0, 8.0)],
            c![(0.0, 8.0), (2.6, 8.0), (3.8, 7.0), (3.8, 5.5), (2.6, 4.0), (0.0, 4.0)]
        ]),
        'Q' => (4.0, sk![
            c![(2.0, 8.0), (0.6, 7.0), (0.0, 4.0), (0.6, 1.0), (2.0, 0.0), (3.4, 1.0), (4.0, 4.0), (3.4, 7.0), (2.0, 8.0)],
            l![(2.5, 2.0), (4.0, -0.5)]
        ]),
        'R' => (4.0, sk![
            l![(0.0, 0.0), (0.0, 8.0)],
            c![(0.0, 8.0), (2.6, 8.0), (3.8, 7.0), (3.8, 5.5), (2.6, 4.0), (0.0, 4.0)],
            l![(1.8, 4.0), (4.0, 0.0)]
        ]),
        'S' => (4.0, sk![c![(3.6, 7.0), (2.6, 8.0), (1.0, 7.8), (0.4, 6.5), (1.0, 5.0), (3.0, 3.8), (3.8, 2.5), (3.2, 0.8), (1.8, 0.0), (0.6, 0.5), (0.2, 1.6)]]),
        'T' => (4.0, sk![l![(0.0, 8.0), (4.0, 8.0)], l![(2.0, 8.0), (2.0, 0.0)]]),
        'U' => (4.0, sk![c![(0.0, 8.0), (0.0, 2.5), (0.6, 0.6), (2.0, 0.0), (3.4, 0.6), (4.0, 2.5), (4.0, 8.0)]]),
        'V' => (4.0, sk![l![(0.0, 8.0), (2.0, 0.0), (4.0, 8.0)]]),
        'W' => (6.0, sk![l![(0.0, 8.0), (1.5, 0.0), (3.0, 6.0), (4.5, 0.0), (6.0, 8.0)]]),
        'X' => (4.0, sk![l![(0.0, 8.0), (4.0, 0.0)], l![(4.0, 8.0), (0.0, 0.0)]]),
        'Y' => (4.0, sk![l![(0.0, 8.0), (2.0, 4.0), (4.0, 8.0)], l![(2.0, 4.0), (2.0, 0.0)]]),
        'Z' => (4.0, sk![l![(0.0, 8.0), (4.0, 8.0), (0.0, 0.0), (4.0, 0.0)]]),

        // ---------------- LOWERCASE ----------------
        'a' => (3.8, sk![
            c![(3.5, 3.8), (2.6, 4.9), (1.2, 4.8), (0.3, 3.4), (0.3, 1.5), (1.2, 0.1), (2.6, 0.4), (3.5, 1.6)],
            l![(3.6, 5.0), (3.6, 0.0)]
        ]),
        'b' => (3.8, sk![
            l![(0.0, 8.0), (0.0, 0.0)],
            c![(0.0, 3.5), (1.0, 4.8), (2.5, 5.0), (3.6, 3.5), (3.6, 1.5), (2.5, 0.1), (1.0, 0.2), (0.0, 1.5)]
        ]),
        'c' => (3.8, sk![c![(3.6, 4.2), (2.6, 5.0), (1.2, 4.8), (0.3, 3.4), (0.3, 1.6), (1.2, 0.2), (2.6, 0.0), (3.6, 0.9)]]),
        'd' => (3.8, sk![
            l![(3.6, 8.0), (3.6, 0.0)],
            c![(3.6, 3.5), (2.6, 4.8), (1.2, 5.0), (0.3, 3.5), (0.3, 1.5), (1.2, 0.1), (2.6, 0.2), (3.6, 1.5)]
        ]),
        'e' => (3.8, sk![c![(0.3, 2.5), (3.6, 2.7), (3.5, 4.0), (2.5, 5.0), (1.2, 4.8), (0.3, 3.4), (0.3, 1.5), (1.2, 0.1), (2.6, 0.1), (3.5, 1.0)]]),
        'f' => (3.4, sk![
            c![(3.4, 7.4), (2.6, 8.0), (1.6, 7.5), (1.4, 6.0), (1.4, 0.0)],
            l![(0.0, 5.0), (3.0, 5.0)]
        ]),
        'g' => (3.8, sk![
            c![(3.5, 3.8), (2.6, 4.9), (1.2, 4.8), (0.3, 3.4), (0.3, 1.5), (1.2, 0.1), (2.6, 0.4), (3.5, 1.6)],
            c![(3.6, 5.0), (3.6, -1.2), (2.8, -2.7), (1.4, -3.0), (0.4, -2.4)]
        ]),
        'h' => (3.8, sk![
            l![(0.0, 8.0), (0.0, 0.0)],
            c![(0.0, 3.3), (1.0, 4.7), (2.4, 5.0), (3.4, 4.0), (3.5, 2.5), (3.5, 0.0)]
        ]),
        'i' => (2.0, sk![l![(1.0, 5.0), (1.0, 0.0)], l![(1.0, 7.0), (1.3, 7.1)]]),
        'j' => (2.4, sk![c![(1.4, 5.0), (1.4, -1.5), (1.0, -2.7), (0.0, -3.0)], l![(1.4, 7.0), (1.7, 7.1)]]),
        'k' => (3.8, sk![l![(0.0, 8.0), (0.0, 0.0)], l![(3.4, 5.0), (0.0, 2.0)], l![(1.0, 2.8), (3.6, 0.0)]]),
        'l' => (2.0, sk![l![(1.0, 8.0), (1.0, 0.0)]]),
        'm' => (6.0, sk![
            l![(0.0, 5.0), (0.0, 0.0)],
            c![(0.0, 3.6), (0.9, 4.8), (2.1, 5.0), (3.0, 4.0), (3.0, 0.0)],
            c![(3.0, 3.6), (3.9, 4.8), (5.1, 5.0), (6.0, 4.0), (6.0, 0.0)]
        ]),
        'n' => (3.8, sk![
            l![(0.0, 5.0), (0.0, 0.0)],
            c![(0.0, 3.4), (1.0, 4.8), (2.4, 5.0), (3.4, 4.0), (3.5, 0.0)]
        ]),
        'o' => (3.8, sk![c![(1.8, 5.0), (0.5, 4.0), (0.2, 2.5), (0.5, 1.0), (1.8, 0.0), (3.1, 1.0), (3.4, 2.5), (3.1, 4.0), (1.8, 5.0)]]),
        'p' => (3.8, sk![
            l![(0.0, 5.0), (0.0, -3.0)],
            c![(0.0, 3.5), (1.0, 4.8), (2.5, 5.0), (3.6, 3.5), (3.6, 1.5), (2.5, 0.1), (1.0, 0.2), (0.0, 1.5)]
        ]),
        'q' => (3.8, sk![
            l![(3.6, 5.0), (3.6, -3.0)],
            c![(3.6, 3.5), (2.6, 4.8), (1.2, 5.0), (0.3, 3.5), (0.3, 1.5), (1.2, 0.1), (2.6, 0.2), (3.6, 1.5)]
        ]),
        'r' => (3.2, sk![
            l![(0.0, 5.0), (0.0, 0.0)],
            c![(0.0, 3.0), (0.8, 4.5), (2.0, 5.0), (3.0, 4.6)]
        ]),
        's' => (3.6, sk![c![(3.2, 4.1), (2.3, 5.0), (1.0, 4.9), (0.4, 3.9), (1.2, 2.9), (2.5, 2.2), (3.3, 1.2), (2.6, 0.2), (1.2, 0.0), (0.2, 0.9)]]),
        't' => (3.2, sk![
            c![(1.2, 7.0), (1.2, 1.2), (1.7, 0.2), (3.0, 0.2)],
            l![(0.0, 5.0), (3.0, 5.0)]
        ]),
        'u' => (3.8, sk![
            c![(0.0, 5.0), (0.0, 1.8), (0.8, 0.2), (2.0, 0.0), (3.4, 1.2)],
            l![(3.5, 5.0), (3.5, 0.0)]
        ]),
        'v' => (3.6, sk![l![(0.0, 5.0), (1.8, 0.0), (3.6, 5.0)]]),
        'w' => (5.6, sk![l![(0.0, 5.0), (1.4, 0.0), (2.8, 4.0), (4.2, 0.0), (5.6, 5.0)]]),
        'x' => (3.6, sk![l![(0.0, 5.0), (3.6, 0.0)], l![(3.6, 5.0), (0.0, 0.0)]]),
        'y' => (3.6, sk![l![(0.0, 5.0), (1.8, 0.2)], l![(3.6, 5.0), (1.6, -1.6), (0.8, -2.8), (0.0, -3.0)]]),
        'z' => (3.6, sk![l![(0.0, 5.0), (3.6, 5.0), (0.0, 0.0), (3.6, 0.0)]]),

        // ---------------- DIGITS ----------------
        '0' => (4.0, sk![c![(2.0, 7.5), (0.6, 6.5), (0.2, 3.75), (0.6, 1.0), (2.0, 0.0), (3.4, 1.0), (3.8, 3.75), (3.4, 6.5), (2.0, 7.5)]]),
        '1' => (4.0, sk![l![(0.8, 6.0), (2.0, 7.5), (2.0, 0.0)], l![(0.8, 0.0), (3.2, 0.0)]]),
        '2' => (4.0, sk![
            c![(0.3, 6.0), (1.0, 7.3), (2.3, 7.5), (3.5, 6.5), (3.4, 5.0), (2.4, 3.6), (0.2, 0.0)],
            l![(0.2, 0.0), (3.8, 0.0)]
        ]),
        '3' => (4.0, sk![
            c![(0.3, 6.5), (1.5, 7.5), (3.0, 7.2), (3.4, 5.8), (2.6, 4.4), (1.4, 4.0)],
            c![(1.4, 4.0), (3.0, 3.8), (3.8, 2.5), (3.4, 0.9), (2.0, 0.0), (0.6, 0.3), (0.1, 1.4)]
        ]),
        '4' => (4.0, sk![l![(3.0, 0.0), (3.0, 7.5), (0.0, 2.2), (4.0, 2.2)]]),
        '5' => (4.0, sk![
            l![(3.6, 7.5), (0.7, 7.5), (0.4, 4.2)],
            c![(0.4, 4.2), (1.8, 4.8), (3.2, 4.2), (3.8, 2.6), (3.3, 0.8), (2.0, 0.0), (0.6, 0.3), (0.1, 1.3)]
        ]),
        '6' => (4.0, sk![c![(3.3, 7.2), (2.0, 7.5), (0.8, 6.4), (0.2, 4.0), (0.2, 1.8), (1.0, 0.2), (2.2, 0.0), (3.4, 1.0), (3.6, 2.6), (2.8, 3.8), (1.5, 4.0), (0.4, 3.2)]]),
        '7' => (4.0, sk![l![(0.0, 7.5), (3.8, 7.5), (1.5, 0.0)]]),
        '8' => (4.0, sk![
            c![(2.0, 4.0), (0.8, 4.8), (0.6, 6.3), (1.4, 7.4), (2.4, 7.4), (3.2, 6.3), (3.0, 4.8), (2.0, 4.0)],
            c![(2.0, 4.0), (0.6, 3.2), (0.2, 1.6), (1.0, 0.3), (2.0, 0.0), (3.0, 0.3), (3.8, 1.6), (3.4, 3.2), (2.0, 4.0)]
        ]),
        '9' => (4.0, sk![c![(3.6, 4.8), (2.8, 3.6), (1.5, 3.5), (0.4, 4.6), (0.5, 6.5), (1.8, 7.5), (3.0, 7.0), (3.6, 5.5), (3.6, 3.0), (3.0, 1.0), (2.0, 0.0), (0.6, 0.2)]]),

        // ---------------- PUNCTUATION ----------------
        '!' => (2.0, sk![l![(1.0, 8.0), (1.0, 2.5)], l![(1.0, 0.0), (1.3, 0.1)]]),
        '"' => (2.6, sk![l![(0.6, 8.0), (0.6, 6.0)], l![(2.0, 8.0), (2.0, 6.0)]]),
        '#' => (4.0, sk![l![(1.0, 0.0), (1.8, 7.5)], l![(2.6, 0.0), (3.4, 7.5)], l![(0.0, 2.5), (4.0, 2.5)], l![(0.0, 5.0), (4.0, 5.0)]]),
        '$' => (4.0, sk![
            l![(2.0, -0.5), (2.0, 8.3)],
            c![(3.4, 6.4), (2.5, 7.3), (1.0, 7.1), (0.5, 5.9), (1.2, 4.5), (2.6, 3.6), (3.4, 2.3), (2.8, 1.0), (1.5, 0.6), (0.4, 1.3)]
        ]),
        '%' => (4.0, sk![
            l![(3.6, 7.5), (0.4, 0.0)],
            c![(0.2, 7.0), (0.8, 7.6), (1.4, 7.0), (0.8, 6.0), (0.2, 7.0)],
            c![(2.6, 1.2), (3.2, 1.8), (3.8, 1.2), (3.2, 0.2), (2.6, 1.2)]
        ]),
        '&' => (4.0, sk![c![(3.8, 0.0), (1.0, 4.0), (0.8, 5.6), (1.6, 7.4), (2.6, 6.6), (2.4, 5.2), (0.6, 3.4), (0.1, 1.6), (1.0, 0.2), (2.4, 0.3), (3.6, 2.4)]]),
        '\'' => (1.4, sk![l![(0.6, 8.0), (0.6, 6.0)]]),
        '(' => (2.6, sk![c![(2.2, 8.5), (0.8, 6.0), (0.5, 3.0), (0.8, 0.0), (2.2, -2.0)]]),
        ')' => (2.6, sk![c![(0.4, 8.5), (1.8, 6.0), (2.1, 3.0), (1.8, 0.0), (0.4, -2.0)]]),
        '*' => (3.0, sk![l![(1.5, 7.5), (1.5, 4.5)], l![(0.2, 6.8), (2.8, 5.2)], l![(2.8, 6.8), (0.2, 5.2)]]),
        '+' => (4.0, sk![l![(2.0, 1.5), (2.0, 6.5)], l![(0.0, 4.0), (4.0, 4.0)]]),
        ',' => (2.0, sk![l![(1.2, 0.8), (1.2, 0.0), (0.4, -1.5)]]),
        '-' => (3.0, sk![l![(0.0, 3.5), (2.8, 3.5)]]),
        '.' => (1.2, sk![l![(0.5, 0.0), (0.8, 0.1)]]),
        '/' => (3.0, sk![l![(0.0, -0.5), (3.0, 8.0)]]),
        ':' => (1.2, sk![l![(0.5, 4.5), (0.8, 4.6)], l![(0.5, 0.0), (0.8, 0.1)]]),
        ';' => (2.0, sk![l![(0.8, 4.5), (1.1, 4.6)], l![(1.0, 1.0), (1.0, 0.0), (0.2, -1.3)]]),
        '<' => (3.6, sk![l![(3.4, 6.0), (0.4, 3.5), (3.4, 1.0)]]),
        '=' => (4.0, sk![l![(0.0, 5.0), (4.0, 5.0)], l![(0.0, 2.8), (4.0, 2.8)]]),
        '>' => (3.6, sk![l![(0.2, 6.0), (3.2, 3.5), (0.2, 1.0)]]),
        '?' => (3.8, sk![
            c![(0.3, 6.3), (1.0, 7.6), (2.3, 7.8), (3.4, 6.8), (3.3, 5.4), (2.0, 4.2), (1.8, 3.0), (1.8, 2.4)],
            l![(1.8, 0.0), (2.1, 0.1)]
        ]),
        '@' => (4.0, sk![c![(3.7, 2.2), (3.4, 1.2), (2.0, 0.1), (0.7, 0.8), (0.1, 3.0), (0.6, 5.8), (2.2, 6.8), (3.6, 5.7), (3.9, 3.5), (3.0, 2.3), (2.2, 2.8), (1.9, 4.0), (2.5, 4.6), (3.2, 3.9)]]),
        '[' => (2.4, sk![l![(2.0, 8.5), (0.5, 8.5), (0.5, -1.5), (2.0, -1.5)]]),
        '\\' => (3.0, sk![l![(0.0, 8.0), (3.0, -0.5)]]),
        ']' => (2.4, sk![l![(0.4, 8.5), (1.9, 8.5), (1.9, -1.5), (0.4, -1.5)]]),
        '^' => (3.2, sk![l![(0.0, 5.5), (1.6, 8.0), (3.2, 5.5)]]),
        '_' => (4.0, sk![l![(0.0, -1.5), (4.0, -1.5)]]),
        '`' => (1.6, sk![l![(0.2, 8.0), (1.2, 6.5)]]),
        '{' => (2.8, sk![l![(2.4, 8.5), (1.4, 8.2), (1.2, 6.0), (1.1, 4.8), (0.2, 4.0), (1.1, 3.2), (1.2, 2.0), (1.4, -0.2), (2.4, -1.5)]]),
        '|' => (2.0, sk![l![(1.0, 8.5), (1.0, -2.0)]]),
        '}' => (2.8, sk![l![(0.4, 8.5), (1.4, 8.2), (1.6, 6.0), (1.7, 4.8), (2.6, 4.0), (1.7, 3.2), (1.6, 2.0), (1.4, -0.2), (0.4, -1.5)]]),
        '~' => (4.0, sk![c![(0.0, 3.2), (1.0, 4.3), (2.0, 3.5), (3.0, 2.7), (4.0, 3.8)]]),

        // Unmapped printable characters render as '?'.
        _ => glyph('?'),
    }
}

// ============================================================================
// GEOMETRY HELPERS
// ============================================================================

fn catmull_rom(p0: (f64, f64), p1: (f64, f64), p2: (f64, f64), p3: (f64, f64), t: f64) -> (f64, f64) {
    let t2 = t * t;
    let t3 = t2 * t;
    let f = |a: f64, b: f64, c: f64, d: f64| {
        0.5 * ((2.0 * b)
            + (-a + c) * t
            + (2.0 * a - 5.0 * b + 4.0 * c - d) * t2
            + (-a + 3.0 * b - 3.0 * c + d) * t3)
    };
    (f(p0.0, p1.0, p2.0, p3.0), f(p0.1, p1.1, p2.1, p3.1))
}

fn expand_stroke(smooth: bool, ctrl: &[(f64, f64)]) -> Vec<(f64, f64)> {
    if !smooth || ctrl.len() < 3 {
        return ctrl.to_vec();
    }
    let n = ctrl.len();
    let mut out = Vec::with_capacity((n - 1) * CATMULL_SUBDIVISIONS + 1);
    for i in 0..n - 1 {
        let p0 = ctrl[i.saturating_sub(1)];
        let p1 = ctrl[i];
        let p2 = ctrl[i + 1];
        let p3 = ctrl[(i + 2).min(n - 1)];
        for s in 0..CATMULL_SUBDIVISIONS {
            out.push(catmull_rom(p0, p1, p2, p3, s as f64 / CATMULL_SUBDIVISIONS as f64));
        }
    }
    out.push(ctrl[n - 1]);
    out
}

/// Resamples a polyline at a uniform arc-length step (always at least 3 points).
fn resample(poly: &[(f64, f64)], step: f64) -> Vec<(f64, f64)> {
    if poly.is_empty() {
        return Vec::new();
    }
    let mut cum = Vec::with_capacity(poly.len());
    cum.push(0.0);
    for w in poly.windows(2) {
        let d = ((w[1].0 - w[0].0).powi(2) + (w[1].1 - w[0].1).powi(2)).sqrt();
        cum.push(cum.last().copied().unwrap_or(0.0) + d);
    }
    let total = cum.last().copied().unwrap_or(0.0);
    if total <= f64::EPSILON {
        return vec![poly[0]; 3];
    }

    let n = ((total / step).ceil() as usize + 1).max(3);
    let mut out = Vec::with_capacity(n);
    let mut seg = 0usize;
    for k in 0..n {
        let target = total * k as f64 / (n - 1) as f64;
        while seg + 2 < poly.len() && cum[seg + 1] < target {
            seg += 1;
        }
        let seg_len = cum[seg + 1] - cum[seg];
        let u = if seg_len <= f64::EPSILON {
            0.0
        } else {
            ((target - cum[seg]) / seg_len).clamp(0.0, 1.0)
        };
        out.push((
            poly[seg].0 + (poly[seg + 1].0 - poly[seg].0) * u,
            poly[seg].1 + (poly[seg + 1].1 - poly[seg].1) * u,
        ));
    }
    out
}

fn smoothstep(x: f64) -> f64 {
    let s = x.clamp(0.0, 1.0);
    s * s * (3.0 - 2.0 * s)
}

/// Pressure envelope 0.25 -> 0.85 -> 0.20 across the stroke.
fn pressure_taper(t: f64) -> f64 {
    const PEAK_AT: f64 = 0.3;
    if t < PEAK_AT {
        0.25 + (0.85 - 0.25) * smoothstep(t / PEAK_AT)
    } else {
        0.85 + (0.20 - 0.85) * smoothstep((t - PEAK_AT) / (1.0 - PEAK_AT))
    }
}

// ============================================================================
// SYNTHESIS
// ============================================================================

struct GlyphContext<'a> {
    profile: &'a LumFontProfile,
    unit_pt: f64,
    base_width_pt: f64,
    color: &'a str,
}

fn emit_glyph(
    ctx: &GlyphContext,
    rng: &mut SplitMix64,
    ch: char,
    pen_x: f64,
    baseline_y: f64,
    out: &mut Vec<InkPayload>,
) {
    let (_, strokes) = glyph(ch);

    let slant = ctx.profile.slant_deg + rng.signed() * 1.5;
    let shear = slant.to_radians().tan();
    let scale = 1.0 + rng.signed() * 0.03;
    let base_off = rng.signed() * ctx.profile.baseline_jitter_pt;
    let x_off = rng.signed() * 0.04 * ctx.unit_pt;
    let unit = ctx.unit_pt * scale;

    for &(smooth, ctrl) in strokes {
        let dense = expand_stroke(smooth, ctrl);
        let samples = resample(&dense, SAMPLE_STEP_UNITS);
        let n = samples.len();
        if n < 2 {
            continue;
        }

        let pressure_phase = rng.next_f64() * TAU;
        let pressure_amp = 0.03 + rng.next_f64() * 0.03;
        let wobble_phase = rng.next_f64() * TAU;
        let tilt_x0 = 22.0 + rng.signed() * 4.0;
        let tilt_y0 = 12.0 + rng.signed() * 3.0;

        let mut points = Vec::with_capacity(n);
        for (i, &(gx, gy)) in samples.iter().enumerate() {
            let t = i as f64 / (n - 1) as f64;
            let wob = (i as f64 * 0.45 + wobble_phase).sin() * 0.035;
            let (gx, gy) = (gx + wob, gy + wob * 0.6);

            let x = pen_x + x_off + (gx + gy * shear) * unit;
            let y = baseline_y + base_off - gy * unit;
            let pressure = (pressure_taper(t) + (t * 7.0 + pressure_phase).sin() * pressure_amp)
                .clamp(0.05, 1.0);

            points.push(InkPoint {
                x,
                y,
                pressure,
                tilt_x: tilt_x0 + (i as f64 * 0.3 + pressure_phase).sin() * 2.0,
                tilt_y: tilt_y0 + (i as f64 * 0.25 + wobble_phase).sin() * 1.5,
                dt_ms: POINT_DT_MS,
            });
        }

        out.push(InkPayload {
            brush_preset_id: format!("lumfont-{}", ctx.profile.id),
            style_mode: ctx.profile.style_mode(),
            color: ctx.color.to_string(),
            base_width_pt: ctx.base_width_pt,
            realistic_ink: true,
            points,
            synthesized_from_profile: Some(ctx.profile.id.clone()),
        });
    }
}

fn char_advance(ch: char, profile: &LumFontProfile, unit_pt: f64) -> f64 {
    let (w, _) = glyph(ch);
    (w + 1.4 * profile.letter_spacing) * unit_pt
}

fn printable(ch: char) -> Option<char> {
    if ch.is_ascii_graphic() {
        Some(ch)
    } else if ch.is_control() {
        None
    } else {
        Some('?')
    }
}

pub fn synthesize_handwriting(
    text: &str,
    profile_id: &str,
    origin_x: f64,
    origin_y: f64,
    font_size_pt: f64,
    color: &str,
) -> Result<Vec<InkPayload>, String> {
    if !font_size_pt.is_finite() || font_size_pt <= 0.0 {
        return Err("font_size_pt must be a positive, finite number".to_string());
    }
    if !origin_x.is_finite() || !origin_y.is_finite() {
        return Err("origin coordinates must be finite".to_string());
    }
    if text.chars().count() > MAX_TEXT_CHARS {
        return Err(format!("Text exceeds {MAX_TEXT_CHARS} characters"));
    }

    let profile = LumFontProfile::resolve(profile_id);
    let mut rng = SplitMix64::new(seed_from(text, profile_id));

    let unit_pt = font_size_pt * UNIT_EM;
    let line_height = font_size_pt * LINE_HEIGHT_EM;
    let space_w = font_size_pt * SPACE_WIDTH_EM;
    let ctx = GlyphContext {
        profile: &profile,
        unit_pt,
        base_width_pt: profile.stroke_width_pt * (font_size_pt / 14.0).clamp(0.5, 4.0),
        color,
    };

    let expanded = text.replace('\t', "    ").replace('\r', "");
    let mut out: Vec<InkPayload> = Vec::new();
    let mut line_index = 0usize;
    let baseline_of = |line: usize| origin_y + font_size_pt * BASELINE_EM + line as f64 * line_height;

    for raw_line in expanded.split('\n') {
        let mut x = 0.0f64;

        for (token_idx, token) in raw_line.split(' ').enumerate() {
            if token_idx > 0 {
                x += space_w;
            }
            let chars: Vec<char> = token.chars().filter_map(printable).collect();
            let word_w: f64 = chars.iter().map(|&c| char_advance(c, &profile, unit_pt)).sum();

            // Word-level wrap; overlong words fall through to character-level wrap below.
            if x > 0.0 && word_w <= MAX_LINE_WIDTH_PT && x + word_w > MAX_LINE_WIDTH_PT {
                line_index += 1;
                x = 0.0;
            }

            for &ch in &chars {
                let adv = char_advance(ch, &profile, unit_pt);
                if x > 0.0 && x + adv > MAX_LINE_WIDTH_PT {
                    line_index += 1;
                    x = 0.0;
                }
                emit_glyph(&ctx, &mut rng, ch, origin_x + x, baseline_of(line_index), &mut out);
                x += adv;
            }
        }
        line_index += 1;
    }

    Ok(out)
}

// ============================================================================
// ENGINE FACADE (used by `ipc::commands::ai_synthesize_handwriting` via the supervisor)
// ============================================================================

#[derive(Debug, Default)]
pub struct HandwritingEngine;

impl HandwritingEngine {
    pub fn new() -> Self {
        Self
    }

    /// Flattens all strokes into one point list at origin (0, 0) with an 18 pt font.
    /// Use `synthesize_handwriting` directly when pen-up boundaries or placement matter.
    pub fn synthesize_text(&self, text: &str, profile_id: &str) -> Result<Vec<InkPoint>, String> {
        let strokes = synthesize_handwriting(
            text,
            profile_id,
            0.0,
            0.0,
            DEFAULT_SYNTH_FONT_PT,
            DEFAULT_SYNTH_COLOR,
        )?;
        Ok(strokes.into_iter().flat_map(|s| s.points).collect())
    }
}

