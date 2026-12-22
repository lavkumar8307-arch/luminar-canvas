//! Ring 3: Jupyter `.ipynb` and source file importer.
//! May import `core::*`. MUST NOT import from `ai_sandbox`.
//!
//! Notes:
//! - Each cell becomes one `SceneObject`, stacked vertically from the start
//!   position. Heights are estimated from line counts, so the layout is
//!   deterministic and needs no font metrics.
//! - Rich outputs are chosen in priority order: SVG, then PNG, then HTML,
//!   then plain text. PNG data stays base64 in `CodeOutputItem.data`.

use std::fs;
use std::path::Path;

use serde_json::Value;
use uuid::Uuid;

use crate::core::document::{
    BaseSceneObject, CodeOrigin, CodeOutputItem, CodePayload, OutputMime, OutputType,
    SceneObject, TextFormat, TextPayload, Transform2D, UUID,
};

/// Fixed card width for every imported object, in points.
const CARD_WIDTH_PT: f64 = 520.0;
/// Vertical gap between stacked objects, in points.
const CELL_SPACING_PT: f64 = 16.0;
/// Estimated line height for code and output text, in points.
const CODE_LINE_PT: f64 = 14.0;
/// Estimated line height for markdown text, in points.
const TEXT_LINE_PT: f64 = 18.0;
/// Output lines charged for an embedded image, since its pixel size is unknown here.
const IMAGE_OUTPUT_LINES: f64 = 12.0;
const MIN_CODE_HEIGHT_PT: f64 = 48.0;
const MIN_TEXT_HEIGHT_PT: f64 = 32.0;

/// Default placement used by the IPC wrapper, which does not take coordinates.
const DEFAULT_START_X: f64 = 48.0;
const DEFAULT_START_Y: f64 = 48.0;

#[derive(Debug, Default)]
pub struct NotebookEngine;

impl NotebookEngine {
    pub fn new() -> Self {
        Self
    }

    /// IPC entry point matching `ipc::commands::notebook_import`.
    pub async fn parse_ipynb_to_objects(
        &self,
        path: &Path,
        page_id: &str,
        layer_id: &str,
    ) -> Result<Vec<SceneObject>, String> {
        import_notebook(path, page_id, layer_id, DEFAULT_START_X, DEFAULT_START_Y)
    }
}

/// Imports a `.ipynb` notebook or a single source file as stacked scene objects.
pub fn import_notebook(
    path: &Path,
    page_id: &str,
    layer_id: &str,
    start_x: f64,
    start_y: f64,
) -> Result<Vec<SceneObject>, String> {
    let text = fs::read_to_string(path).map_err(|e| format!("failed to read file: {e}"))?;
    let ext = path
        .extension()
        .and_then(|e| e.to_str())
        .map(|e| e.to_ascii_lowercase())
        .unwrap_or_default();

    let mut objects = match ext.as_str() {
        "ipynb" => parse_ipynb(&text, page_id, layer_id)?,
        "md" => vec![build_markdown_text(&text, page_id, layer_id)],
        other => {
            let language = language_for_extension(other)
                .ok_or_else(|| format!("unsupported file type: .{other}"))?;
            vec![build_code(
                &text,
                language,
                CodeOrigin::File,
                None,
                Vec::new(),
                page_id,
                layer_id,
            )]
        }
    };

    layout_vertically(&mut objects, start_x, start_y);
    Ok(objects)
}

// ============================================================================
// JUPYTER NOTEBOOK PARSING
// ============================================================================

fn parse_ipynb(text: &str, page_id: &str, layer_id: &str) -> Result<Vec<SceneObject>, String> {
    let nb: Value = serde_json::from_str(text).map_err(|e| format!("invalid notebook JSON: {e}"))?;

    let language = nb
        .pointer("/metadata/kernelspec/language")
        .and_then(Value::as_str)
        .or_else(|| nb.pointer("/metadata/language_info/name").and_then(Value::as_str))
        .unwrap_or("python")
        .to_string();

    let cells = nb
        .get("cells")
        .and_then(Value::as_array)
        .ok_or_else(|| "notebook has no 'cells' array".to_string())?;

    let mut objects = Vec::with_capacity(cells.len());
    for cell in cells {
        match cell.get("cell_type").and_then(Value::as_str) {
            Some("markdown") => {
                let source = join_text(cell.get("source"));
                objects.push(build_markdown_text(&source, page_id, layer_id));
            }
            Some("code") => {
                let source = join_text(cell.get("source"));
                let execution_count = cell.get("execution_count").and_then(Value::as_i64);
                let outputs = cell
                    .get("outputs")
                    .and_then(Value::as_array)
                    .map(|arr| arr.iter().filter_map(parse_output).collect())
                    .unwrap_or_default();
                objects.push(build_code(
                    &source,
                    &language,
                    CodeOrigin::Ipynb,
                    execution_count,
                    outputs,
                    page_id,
                    layer_id,
                ));
            }
            // "raw" cells and unknown types are skipped.
            _ => {}
        }
    }
    Ok(objects)
}

/// Maps one nbformat output entry to a `CodeOutputItem`. Returns `None` for
/// outputs that carry no displayable content.
fn parse_output(output: &Value) -> Option<CodeOutputItem> {
    match output.get("output_type").and_then(Value::as_str)? {
        "stream" => {
            let data = join_text(output.get("text"));
            Some(CodeOutputItem {
                output_type: OutputType::Stream,
                mime_type: OutputMime::TextPlain,
                data,
            })
        }
        kind @ ("display_data" | "execute_result") => {
            let data_map = output.get("data")?;
            let output_type = if kind == "display_data" {
                OutputType::DisplayData
            } else {
                OutputType::ExecuteResult
            };

            // Priority: SVG, then PNG, then HTML, then plain text.
            let picks: [(&str, OutputMime); 4] = [
                ("image/svg+xml", OutputMime::ImageSvgXml),
                ("image/png", OutputMime::ImagePng),
                ("text/html", OutputMime::TextHtml),
                ("text/plain", OutputMime::TextPlain),
            ];
            for (key, mime) in picks {
                if let Some(value) = data_map.get(key) {
                    let mut data = join_text(Some(value));
                    if mime == OutputMime::ImagePng {
                        data.retain(|c| !c.is_whitespace());
                    }
                    return Some(CodeOutputItem {
                        output_type,
                        mime_type: mime,
                        data,
                    });
                }
            }
            None
        }
        "error" => {
            let ename = output.get("ename").and_then(Value::as_str).unwrap_or("Error");
            let evalue = output.get("evalue").and_then(Value::as_str).unwrap_or("");
            let traceback = join_lines(output.get("traceback"));
            let mut data = format!("{ename}: {evalue}");
            if !traceback.is_empty() {
                data.push('\n');
                data.push_str(&strip_ansi(&traceback));
            }
            Some(CodeOutputItem {
                output_type: OutputType::Error,
                mime_type: OutputMime::TextPlain,
                data,
            })
        }
        _ => None,
    }
}

// ============================================================================
// OBJECT BUILDERS
// ============================================================================

fn build_markdown_text(content: &str, page_id: &str, layer_id: &str) -> SceneObject {
    let lines = line_count(content) as f64;
    let height = (lines * TEXT_LINE_PT + 16.0).max(MIN_TEXT_HEIGHT_PT);

    SceneObject::Text {
        base: make_base(page_id, layer_id, height),
        payload: TextPayload {
            content: content.to_string(),
            format: TextFormat::Markdown,
            font_family: "Inter, system-ui, sans-serif".to_string(),
            font_size_pt: 12.0,
            color: "#0f172a".to_string(),
            background_color: "transparent".to_string(),
            padding_pt: 8.0,
        },
    }
}

fn build_code(
    source: &str,
    language: &str,
    origin: CodeOrigin,
    execution_count: Option<i64>,
    outputs: Vec<CodeOutputItem>,
    page_id: &str,
    layer_id: &str,
) -> SceneObject {
    let source_lines = line_count(source) as f64;
    let output_lines: f64 = outputs.iter().map(output_line_estimate).sum();
    let output_padding = if outputs.is_empty() { 0.0 } else { 8.0 * outputs.len() as f64 };
    let height = (24.0 + (source_lines + output_lines) * CODE_LINE_PT + output_padding)
        .max(MIN_CODE_HEIGHT_PT);

    SceneObject::Code {
        base: make_base(page_id, layer_id, height),
        payload: CodePayload {
            source: source.to_string(),
            language: language.to_string(),
            origin,
            show_line_numbers: true,
            execution_count,
            outputs,
        },
    }
}

fn make_base(page_id: &str, layer_id: &str, height: f64) -> BaseSceneObject {
    BaseSceneObject {
        id: Uuid::now_v7().to_string() as UUID,
        page_id: page_id.to_string(),
        layer_id: layer_id.to_string(),
        transform: Transform2D {
            x: 0.0,
            y: 0.0,
            width: CARD_WIDTH_PT,
            height,
            rotation_deg: 0.0,
            scale_x: 1.0,
            scale_y: 1.0,
            aspect_locked: false,
        },
        visible: true,
        locked: false,
        opacity: 1.0,
        z_index: 0,
        error_state: None,
    }
}

/// Positions objects top to bottom with fixed spacing and sequential z-indices.
fn layout_vertically(objects: &mut [SceneObject], start_x: f64, start_y: f64) {
    let mut cursor_y = start_y;
    for (index, object) in objects.iter_mut().enumerate() {
        let base = object.base_mut();
        base.transform.x = start_x;
        base.transform.y = cursor_y;
        base.transform.width = CARD_WIDTH_PT;
        base.z_index = index as i32;
        cursor_y += base.transform.height + CELL_SPACING_PT;
    }
}

// ============================================================================
// HELPERS
// ============================================================================

fn language_for_extension(ext: &str) -> Option<&'static str> {
    Some(match ext {
        "py" => "python",
        "rs" => "rust",
        "ts" => "typescript",
        "tsx" => "tsx",
        "js" => "javascript",
        "cpp" => "cpp",
        "c" => "c",
        "java" => "java",
        "go" => "go",
        "txt" => "plaintext",
        _ => return None,
    })
}

/// Joins an nbformat field that may be either a string or an array of strings.
fn join_text(value: Option<&Value>) -> String {
    match value {
        Some(Value::String(s)) => s.clone(),
        Some(Value::Array(items)) => items.iter().filter_map(Value::as_str).collect(),
        _ => String::new(),
    }
}

/// Joins an array of strings with newlines, for traceback lines.
fn join_lines(value: Option<&Value>) -> String {
    match value {
        Some(Value::Array(items)) => items
            .iter()
            .filter_map(Value::as_str)
            .collect::<Vec<_>>()
            .join("\n"),
        Some(Value::String(s)) => s.clone(),
        _ => String::new(),
    }
}

fn line_count(text: &str) -> usize {
    text.lines().count().max(1)
}

fn output_line_estimate(item: &CodeOutputItem) -> f64 {
    match item.mime_type {
        OutputMime::ImagePng | OutputMime::ImageSvgXml => IMAGE_OUTPUT_LINES,
        _ => item.data.lines().count().max(1) as f64,
    }
}

/// Removes ANSI escape sequences (for example `\x1b[0;31m`) from traceback text.
/// Handles CSI sequences, which is what IPython emits.
fn strip_ansi(input: &str) -> String {
    let mut out = String::with_capacity(input.len());
    let mut chars = input.chars().peekable();

    while let Some(c) = chars.next() {
        if c == '\u{1b}' && chars.peek() == Some(&'[') {
            chars.next();
            // Consume parameter and intermediate bytes until the final byte (0x40..=0x7E).
            while let Some(&next) = chars.peek() {
                chars.next();
                if ('\u{40}'..='\u{7e}').contains(&next) {
                    break;
                }
            }
        } else {
            out.push(c);
        }
    }
    out
}


