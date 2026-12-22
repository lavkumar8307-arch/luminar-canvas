//! Ring 3: Non-destructive PDF importer, renderer (PDFium + lopdf fallback),
//! and native vector PDF exporter.
//! May import `core::*`. MUST NOT import from `ai_sandbox`.

use std::fs;
use std::path::Path;

use image::codecs::png::PngEncoder;
use image::{ExtendedColorType, ImageEncoder};
use lopdf::content::{Content, Operation};
use lopdf::{dictionary, Document as LoDocument, Object, ObjectId, Stream};
use pdfium_render::prelude::{PdfRenderConfig, Pdfium};
use uuid::Uuid;

use crate::core::document::{
    AssetMeta, DocumentState, InkPoint, LayerNode, Orientation, PageNode, SceneObject, UUID,
};
use crate::core::storage::AssetStore;

/// Alias matching the name expected by `ipc::commands`.
pub type PdfRenderEngine = PdfEngine;

#[derive(Debug, Default)]
pub struct PdfEngine;

impl PdfEngine {
    pub fn new() -> Self {
        Self
    }

    // ------------------------------------------------------------------------
    // Import (works with PDFium OR pure-Rust lopdf when pdfium.dll is absent)
    // ------------------------------------------------------------------------

    /// Ingests a PDF as an immutable asset and appends (or inserts) one
    /// `PageNode` per PDF page, each with a protected base layer and an
    /// editable annotation layer. Returns the IDs of the new pages.
    pub fn import_pdf(
        &self,
        pdf_path: &Path,
        doc: &mut DocumentState,
        assets: &mut AssetStore,
        insert_at_page: Option<usize>,
    ) -> Result<Vec<UUID>, String> {
        let bytes = fs::read(pdf_path).map_err(|e| format!("failed to read PDF: {e}"))?;
        let file_name = pdf_path
            .file_name()
            .map(|n| n.to_string_lossy().into_owned())
            .unwrap_or_else(|| "document.pdf".to_string());

        let meta = assets.ingest_bytes(&bytes, &file_name, "application/pdf");
        let hash = meta.hash;

        doc.manifest
            .asset_hashes
            .entry(hash.clone())
            .or_insert_with(|| AssetMeta {
                hash: hash.clone(),
                original_name: file_name.clone(),
                mime_type: "application/pdf".to_string(),
                byte_length: bytes.len() as u64,
            });

        // Extract exact (width_pt, height_pt) per page using PDFium if present,
        // otherwise fall back seamlessly to pure-Rust `lopdf`.
        let page_dimensions = extract_pdf_page_dimensions(&bytes)?;
        let mut new_page_ids: Vec<UUID> = Vec::with_capacity(page_dimensions.len());

        for (idx, (width_pt, height_pt)) in page_dimensions.into_iter().enumerate() {
            let page_id = new_id();
            let base_layer_id = new_id();
            let annot_layer_id = new_id();

            let base_layer = LayerNode {
                id: base_layer_id.clone(),
                page_id: page_id.clone(),
                name: "PDF Base".to_string(),
                z_index: 0,
                visible: true,
                locked: true,
                opacity: 1.0,
                is_protected_base: true,
                object_order: Vec::new(),
            };
            let annot_layer = LayerNode {
                id: annot_layer_id.clone(),
                page_id: page_id.clone(),
                name: "Annotations".to_string(),
                z_index: 1,
                visible: true,
                locked: false,
                opacity: 1.0,
                is_protected_base: false,
                object_order: Vec::new(),
            };
            let page_node = PageNode {
                id: page_id.clone(),
                index: 0, // re-indexed below
                width_pt,
                height_pt,
                orientation: Orientation::for_dimensions(width_pt, height_pt),
                background_color: "#FFFFFF".to_string(),
                base_pdf_asset_hash: Some(hash.clone()),
                base_pdf_page_index: Some(idx as u32),
                layer_order: vec![base_layer_id, annot_layer_id],
            };

            doc.manifest.layers.insert(base_layer.id.clone(), base_layer);
            doc.manifest.layers.insert(annot_layer.id.clone(), annot_layer);
            doc.manifest.pages.insert(page_id.clone(), page_node);
            new_page_ids.push(page_id);
        }

        let len = doc.manifest.page_order.len();
        let insert_idx = insert_at_page.unwrap_or(len).min(len);
        for (offset, page_id) in new_page_ids.iter().enumerate() {
            doc.manifest.page_order.insert(insert_idx + offset, page_id.clone());
        }

        for (index, page_id) in doc.manifest.page_order.iter().enumerate() {
            if let Some(page) = doc.manifest.pages.get_mut(page_id) {
                page.index = index as u32;
            }
        }

        doc.dirty = true;
        doc.manifest.updated_at = chrono::Utc::now().to_rfc3339();
        Ok(new_page_ids)
    }

    // ------------------------------------------------------------------------
    // Rendering
    // ------------------------------------------------------------------------

    /// Renders one PDF page to PNG bytes via PDFium when `pdfium.dll` is
    /// available. If `pdfium.dll` is not present, returns `Err` so the
    /// frontend `ViewportEngine` automatically renders the raw PDF bytes via
    /// Mozilla PDF.js (`pdfjs-dist`).
    pub fn render_page_png(
        &self,
        pdf_bytes: &[u8],
        page_index: u16,
        scale: f32,
    ) -> Result<Vec<u8>, String> {
        let scale = scale.clamp(0.25, 4.0);
        let pdfium = bind_pdfium()?;
        let pdf = pdfium
            .load_pdf_from_byte_slice(pdf_bytes, None)
            .map_err(|e| format!("failed to parse PDF: {e}"))?;
        let page = pdf
            .pages()
            .get(page_index.into())
            .map_err(|e| format!("failed to access PDF page {page_index}: {e}"))?;

        let config = PdfRenderConfig::new()
            .scale_page_by_factor(scale)
            .render_form_data(true)
            .render_annotations(true);
        let bitmap = page
            .render_with_config(&config)
            .map_err(|e| format!("render failed: {e}"))?;

        let dyn_img = bitmap
            .as_image()
            .map_err(|e| format!("bitmap image conversion failed: {e}"))?;
        let rgba_img = dyn_img.to_rgba8();
        let width = rgba_img.width();
        let height = rgba_img.height();

        let mut png = Vec::new();
        PngEncoder::new(&mut png)
            .write_image(rgba_img.as_raw(), width, height, ExtendedColorType::Rgba8)
            .map_err(|e| format!("PNG encoding failed: {e}"))?;
        Ok(png)
    }

    // ------------------------------------------------------------------------
    // Vector export
    // ------------------------------------------------------------------------

    pub fn export_vector_pdf(
        &self,
        output_path: &Path,
        doc: &DocumentState,
        _assets: &AssetStore,
    ) -> Result<(), String> {
        if doc.manifest.page_order.is_empty() {
            return Err("cannot export a document with no pages".to_string());
        }

        let mut lo = LoDocument::with_version("1.5");
        let pages_id = lo.new_object_id();
        let mut kids: Vec<Object> = Vec::with_capacity(doc.manifest.page_order.len());

        for page_id in &doc.manifest.page_order {
            let page = doc
                .manifest
                .pages
                .get(page_id)
                .ok_or_else(|| format!("page {page_id} not found"))?;

            let operations = build_page_operations(doc, page)?;
            let content = Content { operations }
                .encode()
                .map_err(|e| format!("content stream encoding failed: {e}"))?;
            let content_id = lo.add_object(Stream::new(dictionary! {}, content));

            let media_box = vec![
                Object::Integer(0),
                Object::Integer(0),
                Object::Real(page.width_pt as f32),
                Object::Real(page.height_pt as f32),
            ];

            let page_id_obj = lo.add_object(dictionary! {
                "Type" => "Page",
                "Parent" => pages_id,
                "MediaBox" => media_box,
                "Contents" => content_id,
                "Resources" => dictionary! {},
            });
            kids.push(Object::Reference(page_id_obj));
        }

        let count = kids.len() as i64;
        lo.objects.insert(
            pages_id,
            Object::Dictionary(dictionary! {
                "Type" => "Pages",
                "Kids" => kids,
                "Count" => count,
            }),
        );

        let catalog_id = lo.add_object(dictionary! {
            "Type" => "Catalog",
            "Pages" => pages_id,
        });
        lo.trailer.set("Root", catalog_id);

        let mut buffer: Vec<u8> = Vec::new();
        lo.save_to(&mut buffer)
            .map_err(|e| format!("PDF serialization failed: {e}"))?;

        let tmp_path = output_path.with_extension("luminar.tmp");
        fs::write(&tmp_path, &buffer).map_err(|e| format!("failed to write temp PDF: {e}"))?;
        fs::rename(&tmp_path, output_path).map_err(|e| {
            let _ = fs::remove_file(&tmp_path);
            format!("failed to finalize PDF: {e}")
        })?;
        Ok(())
    }
}

// ============================================================================
// PAGE DIMENSION EXTRACTION (PDFium with pure-Rust lopdf fallback)
// ============================================================================

fn extract_pdf_page_dimensions(bytes: &[u8]) -> Result<Vec<(f64, f64)>, String> {
    if let Ok(pdfium) = bind_pdfium() {
        if let Ok(pdf) = pdfium.load_pdf_from_byte_slice(bytes, None) {
            let count = pdf.pages().len();
            let mut dims = Vec::with_capacity(count as usize);
            for idx in 0..count {
                let page = pdf
                    .pages()
                    .get(idx)
                    .map_err(|e| format!("failed to access PDF page {idx}: {e}"))?;
                dims.push((page.width().value as f64, page.height().value as f64));
            }
            if !dims.is_empty() {
                return Ok(dims);
            }
        }
    }

    // Pure-Rust lopdf fallback (works with zero native DLLs)
    let lo_doc =
        LoDocument::load_mem(bytes).map_err(|e| format!("failed to parse PDF with lopdf: {e}"))?;
    let pages = lo_doc.get_pages();
    if pages.is_empty() {
        return Err("PDF contains no pages".to_string());
    }

    let mut dims = Vec::with_capacity(pages.len());
    for (_page_num, page_obj_id) in pages {
        let (mut w, mut h) = resolve_lopdf_page_size(&lo_doc, page_obj_id);
        let rotate = resolve_lopdf_rotation(&lo_doc, page_obj_id).rem_euclid(360);
        if rotate == 90 || rotate == 270 {
            std::mem::swap(&mut w, &mut h);
        }
        dims.push((w, h));
    }

    Ok(dims)
}

fn resolve_lopdf_page_size(doc: &LoDocument, page_id: ObjectId) -> (f64, f64) {
    let mut current = Some(page_id);
    while let Some(id) = current {
        if let Ok(dict) = doc.get_dictionary(id) {
            for key in [b"CropBox".as_slice(), b"MediaBox".as_slice()] {
                if let Ok(obj) = dict.get(key) {
                    if let Some((w, h)) = parse_pdf_rect(doc, obj) {
                        return (w, h);
                    }
                }
            }
            current = dict.get(b"Parent").ok().and_then(|p| p.as_reference().ok());
        } else {
            break;
        }
    }
    // Default US Letter (612 x 792 pt)
    (612.0, 792.0)
}

fn resolve_lopdf_rotation(doc: &LoDocument, page_id: ObjectId) -> i64 {
    let mut current = Some(page_id);
    while let Some(id) = current {
        if let Ok(dict) = doc.get_dictionary(id) {
            if let Ok(rot) = dict.get(b"Rotate") {
                if let Ok(deg) = rot.as_i64() {
                    return deg;
                }
            }
            current = dict.get(b"Parent").ok().and_then(|p| p.as_reference().ok());
        } else {
            break;
        }
    }
    0
}

fn parse_pdf_rect(doc: &LoDocument, obj: &Object) -> Option<(f64, f64)> {
    let resolved = match obj {
        Object::Reference(id) => doc.get_object(*id).ok()?,
        other => other,
    };
    let arr = resolved.as_array().ok()?;
    if arr.len() < 4 {
        return None;
    }
    let num = |o: &Object| -> Option<f64> {
        let item = match o {
            Object::Reference(id) => doc.get_object(*id).ok()?,
            other => other,
        };
        match item {
            Object::Integer(i) => Some(*i as f64),
            Object::Real(f) => Some(*f as f64),
            _ => None,
        }
    };
    let x0 = num(&arr[0])?;
    let y0 = num(&arr[1])?;
    let x1 = num(&arr[2])?;
    let y1 = num(&arr[3])?;
    let w = (x1 - x0).abs();
    let h = (y1 - y0).abs();
    if w > 1.0 && h > 1.0 {
        Some((w, h))
    } else {
        None
    }
}

// ============================================================================
// PDFIUM BINDING
// ============================================================================

pub fn bind_pdfium() -> Result<Pdfium, String> {
    let mut candidate_paths = vec![
        Pdfium::pdfium_platform_library_name_at_path("./"),
        Pdfium::pdfium_platform_library_name_at_path("./src-tauri/"),
    ];

    if let Ok(exe_path) = std::env::current_exe() {
        if let Some(exe_dir) = exe_path.parent() {
            candidate_paths.insert(0, Pdfium::pdfium_platform_library_name_at_path(exe_dir));
        }
    }

    for path in &candidate_paths {
        if let Ok(bindings) = Pdfium::bind_to_library(path) {
            return Ok(Pdfium::new(bindings));
        }
    }

    match Pdfium::bind_to_system_library() {
        Ok(bindings) => Ok(Pdfium::new(bindings)),
        Err(e) => Err(format!("PDFium not bundled: {e}")),
    }
}

// ============================================================================
// VECTOR OPERATOR GENERATION
// ============================================================================

fn build_page_operations(doc: &DocumentState, page: &PageNode) -> Result<Vec<Operation>, String> {
    let page_h = page.height_pt as f32;
    let mut ops: Vec<Operation> = Vec::new();

    for layer_id in &page.layer_order {
        let layer = match doc.manifest.layers.get(layer_id) {
            Some(layer) if layer.visible => layer,
            _ => continue,
        };

        for object_id in &layer.object_order {
            let object = match doc.manifest.objects.get(object_id) {
                Some(obj) => obj,
                None => continue,
            };
            if !object.base().visible {
                continue;
            }

            match object {
                SceneObject::Ink { payload, .. } => {
                    if payload.points.len() < 2 {
                        continue;
                    }
                    let (r, g, b) = parse_hex_rgb(&payload.color);
                    ops.push(Operation::new("q", vec![]));
                    ops.push(Operation::new("RG", vec![r.into(), g.into(), b.into()]));
                    ops.push(Operation::new("w", vec![(payload.base_width_pt as f32).into()]));
                    ops.push(Operation::new("J", vec![Object::Integer(1)]));
                    ops.push(Operation::new("j", vec![Object::Integer(1)]));
                    append_smooth_stroke(&mut ops, &payload.points, page_h);
                    ops.push(Operation::new("S", vec![]));
                    ops.push(Operation::new("Q", vec![]));
                }
                SceneObject::Frame { base, payload } => {
                    let t = &base.transform;
                    let (r, g, b) = parse_hex_rgb(&payload.border_color);
                    let x = t.x as f32;
                    let w = t.width as f32;
                    let h = t.height as f32;
                    let y = page_h - (t.y as f32) - h;
                    ops.push(Operation::new("q", vec![]));
                    ops.push(Operation::new("RG", vec![r.into(), g.into(), b.into()]));
                    ops.push(Operation::new("w", vec![1.0_f32.into()]));
                    ops.push(Operation::new(
                        "re",
                        vec![x.into(), y.into(), w.into(), h.into()],
                    ));
                    ops.push(Operation::new("S", vec![]));
                    ops.push(Operation::new("Q", vec![]));
                }
                _ => {}
            }
        }
    }

    Ok(ops)
}

fn append_smooth_stroke(ops: &mut Vec<Operation>, points: &[InkPoint], page_h: f32) {
    let pts: Vec<(f32, f32)> = points
        .iter()
        .map(|p| (p.x as f32, page_h - p.y as f32))
        .collect();
    let n = pts.len();

    ops.push(Operation::new("m", vec![pts[0].0.into(), pts[0].1.into()]));

    for i in 0..n - 1 {
        let p0 = pts[i.saturating_sub(1)];
        let p1 = pts[i];
        let p2 = pts[i + 1];
        let p3 = pts[(i + 2).min(n - 1)];

        let c1 = (p1.0 + (p2.0 - p0.0) / 6.0, p1.1 + (p2.1 - p0.1) / 6.0);
        let c2 = (p2.0 - (p3.0 - p1.0) / 6.0, p2.1 - (p3.1 - p1.1) / 6.0);

        ops.push(Operation::new(
            "c",
            vec![
                c1.0.into(),
                c1.1.into(),
                c2.0.into(),
                c2.1.into(),
                p2.0.into(),
                p2.1.into(),
            ],
        ));
    }
}

fn parse_hex_rgb(hex: &str) -> (f32, f32, f32) {
    let h = hex.trim_start_matches('#');
    if h.len() != 6 {
        return (0.0, 0.0, 0.0);
    }
    let parse = |range: std::ops::Range<usize>| -> Option<f32> {
        u8::from_str_radix(&h[range], 16).ok().map(|v| v as f32 / 255.0)
    };
    match (parse(0..2), parse(2..4), parse(4..6)) {
        (Some(r), Some(g), Some(b)) => (r, g, b),
        _ => (0.0, 0.0, 0.0),
    }
}

fn new_id() -> UUID {
    Uuid::now_v7().to_string()
}

