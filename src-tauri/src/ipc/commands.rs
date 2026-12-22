// src-tauri/src/ipc/commands.rs
//
// Ring 2: Tauri IPC boundary.
// Thin deserialization -> core/engine/ai_sandbox delegation -> JSON serialization.
// NOTE: Never hold a `std::sync::MutexGuard` across an `.await`.

use std::path::PathBuf;
use tauri::State;

use crate::ai_sandbox::handwriting::HandwritingEngine;
use crate::ai_sandbox::shape_assist::{ShapeAssistEngine, ShapeSuggestion};
use crate::ai_sandbox::supervisor::SandboxHealth;
use crate::core::document::{
    CommandPatch, DocumentManifest, DocumentState, InkPoint, PatchAck, SceneObject, UUID,
};
use crate::core::history::HistoryManager;
use crate::core::storage::{load_archive, save_archive, AssetStore};
use crate::engines::latex_engine::InlineLatexOptions;
use crate::engines::notebook_engine::NotebookEngine;
use crate::engines::vector_engine::{VectorEngine, VectorTraceParams};
use crate::AppState;

#[derive(serde::Serialize)]
#[serde(rename_all = "camelCase")]
pub struct RecoveryStatus {
    pub has_pending_wal: bool,
    pub revision: u64,
    pub can_undo: bool,
    pub can_redo: bool,
    pub sandbox_health: SandboxHealth,
}

// ============================================================================
// DOCUMENT LIFECYCLE & PERSISTENCE
// ============================================================================

#[tauri::command]
pub fn doc_new(
    title: String,
    width_pt: f64,
    height_pt: f64,
    state: State<'_, AppState>,
) -> Result<DocumentManifest, String> {
    if !width_pt.is_finite() || !height_pt.is_finite() || width_pt <= 0.0 || height_pt <= 0.0 {
        return Err("Invalid page dimensions".to_string());
    }

    let new_doc = DocumentState::new_blank(title, width_pt, height_pt);
    let manifest = new_doc.manifest.clone();

    *state.doc.lock().map_err(|e| e.to_string())? = new_doc;
    *state.assets.lock().map_err(|e| e.to_string())? = AssetStore::default();
    state
        .history
        .lock()
        .map_err(|e| e.to_string())?
        .reset_session()?;

    Ok(manifest)
}

#[tauri::command]
pub fn doc_open(
    path: String,
    state: State<'_, AppState>,
) -> Result<DocumentManifest, String> {
    let archive_path = PathBuf::from(&path);
    let (mut loaded_doc, mut loaded_assets) =
        load_archive(&archive_path).map_err(|e| e.to_string())?;

    let mut history = state.history.lock().map_err(|e| e.to_string())?;
    history.reset_session()?;
    let _ = history.recover(&mut loaded_doc, &mut loaded_assets);

    let manifest = loaded_doc.manifest.clone();
    *state.doc.lock().map_err(|e| e.to_string())? = loaded_doc;
    *state.assets.lock().map_err(|e| e.to_string())? = loaded_assets;

    Ok(manifest)
}

#[tauri::command]
pub fn doc_save(
    path: String,
    state: State<'_, AppState>,
) -> Result<(), String> {
    let archive_path = PathBuf::from(&path);

    let mut doc = state.doc.lock().map_err(|e| e.to_string())?;
    let assets = state.assets.lock().map_err(|e| e.to_string())?;

    doc.file_path = Some(archive_path.clone());
    doc.manifest.updated_at = chrono::Utc::now().to_rfc3339();

    save_archive(&archive_path, &mut doc, &assets).map_err(|e| e.to_string())?;
    doc.dirty = false;

    state
        .history
        .lock()
        .map_err(|e| e.to_string())?
        .truncate_wal()?;

    Ok(())
}

// ============================================================================
// DETERMINISTIC MUTATION & UNDO/REDO
// ============================================================================

#[tauri::command]
pub fn doc_apply_patch(
    patch: CommandPatch,
    state: State<'_, AppState>,
) -> Result<PatchAck, String> {
    let mut doc = state.doc.lock().map_err(|e| e.to_string())?;
    let mut history = state.history.lock().map_err(|e| e.to_string())?;
    history.record_and_apply(&mut doc, patch)
}

#[tauri::command]
pub fn doc_undo(state: State<'_, AppState>) -> Result<PatchAck, String> {
    let mut doc = state.doc.lock().map_err(|e| e.to_string())?;
    let mut history = state.history.lock().map_err(|e| e.to_string())?;
    history.undo(&mut doc)
}

#[tauri::command]
pub fn doc_redo(state: State<'_, AppState>) -> Result<PatchAck, String> {
    let mut doc = state.doc.lock().map_err(|e| e.to_string())?;
    let mut history = state.history.lock().map_err(|e| e.to_string())?;
    history.redo(&mut doc)
}

// ============================================================================
// RING 3 ENGINES (PDF, LATEX, VECTOR, NOTEBOOK)
// ============================================================================

#[tauri::command]
pub fn pdf_import(
    pdf_path: String,
    insert_at_page: Option<usize>,
    state: State<'_, AppState>,
) -> Result<DocumentManifest, String> {
    let path = PathBuf::from(&pdf_path);
    let mut doc = state.doc.lock().map_err(|e| e.to_string())?;
    let mut assets = state.assets.lock().map_err(|e| e.to_string())?;

    state
        .pdf_engine
        .import_pdf(&path, &mut doc, &mut assets, insert_at_page)?;

    Ok(doc.manifest.clone())
}

#[tauri::command]
pub fn pdf_render_page(
    asset_hash: String,
    page_index: u16,
    scale: f32,
    state: State<'_, AppState>,
) -> Result<Vec<u8>, String> {
    let pdf_bytes = {
        let assets = state.assets.lock().map_err(|e| e.to_string())?;
        assets
            .get(&asset_hash)
            .ok_or_else(|| format!("PDF asset not found: {asset_hash}"))?
            .to_vec()
    };

    match state
        .pdf_engine
        .render_page_png(&pdf_bytes, page_index, scale)
    {
        Ok(png_bytes) => Ok(png_bytes),
        // If native pdfium.dll is not bundled, return the raw PDF bytes so
        // the WebView renders all text, images, and vectors via PDF.js.
        Err(_) => Ok(pdf_bytes),
    }
}

#[tauri::command]
pub fn doc_export_pdf(
    output_path: String,
    state: State<'_, AppState>,
) -> Result<(), String> {
    let path = PathBuf::from(&output_path);
    let doc = state.doc.lock().map_err(|e| e.to_string())?;
    let assets = state.assets.lock().map_err(|e| e.to_string())?;

    state.pdf_engine.export_vector_pdf(&path, &doc, &assets)
}

#[tauri::command]
pub async fn latex_compile_inline(
    latex: String,
    options: Option<InlineLatexOptions>,
    state: State<'_, AppState>,
) -> Result<String, String> {
    let opts = options.unwrap_or_default();
    state.latex_engine.compile_inline_svg(&latex, &opts).await
}

#[tauri::command]
pub async fn latex_compile_document(
    tex_source: String,
    state: State<'_, AppState>,
) -> Result<Vec<String>, String> {
    state.latex_engine.compile_full_document(&tex_source).await
}

#[tauri::command]
pub async fn vector_trace_image(
    asset_hash: String,
    params: Option<VectorTraceParams>,
    state: State<'_, AppState>,
) -> Result<String, String> {
    let trace_params = params.unwrap_or_default();
    let assets_clone = state.assets.lock().map_err(|e| e.to_string())?.clone();
    let engine = VectorEngine::new();
    engine
        .trace_asset_to_svg(&asset_hash, &trace_params, &assets_clone)
        .await
}

#[tauri::command]
pub async fn notebook_import(
    path: String,
    target_page_id: UUID,
    target_layer_id: UUID,
) -> Result<Vec<SceneObject>, String> {
    let file_path = PathBuf::from(&path);
    let engine = NotebookEngine::new();
    engine
        .parse_ipynb_to_objects(&file_path, &target_page_id, &target_layer_id)
        .await
}

// ============================================================================
// RING 4 AI SANDBOX (FAULT-ISOLATED)
// ============================================================================

#[tauri::command]
pub async fn ai_synthesize_handwriting(
    text: String,
    profile_id: String,
    state: State<'_, AppState>,
) -> Result<Vec<InkPoint>, String> {
    state.ai_supervisor.execute_sandboxed(
        "handwriting_synthesis",
        5_000,
        move || {
            let engine = HandwritingEngine::new();
            engine.synthesize_text(&text, &profile_id)
        },
    )
}

#[tauri::command]
pub async fn ai_recognize_shape(
    points: Vec<InkPoint>,
    state: State<'_, AppState>,
) -> Result<Option<ShapeSuggestion>, String> {
    state.ai_supervisor.execute_sandboxed(
        "shape_recognition",
        1_500,
        move || {
            let engine = ShapeAssistEngine::default();
            engine.recognize_stroke(&points)
        },
    )
}

#[tauri::command]
pub fn get_recovery_status(state: State<'_, AppState>) -> Result<RecoveryStatus, String> {
    let history = state.history.lock().map_err(|e| e.to_string())?;
    Ok(RecoveryStatus {
        has_pending_wal: HistoryManager::has_pending_wal(history.wal_path()),
        revision: history.revision(),
        can_undo: history.can_undo(),
        can_redo: history.can_redo(),
        sandbox_health: state.ai_supervisor.health(),
    })
}

