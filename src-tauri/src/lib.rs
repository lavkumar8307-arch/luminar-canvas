// src-tauri/src/main.rs
// Native bootstrap & IPC registration (NFR-PER-001, FR-STO-007).

pub mod core;
pub mod engines;
pub mod ai_sandbox;
pub mod ipc;

use std::path::{Path, PathBuf};
use std::sync::Mutex;

use crate::ai_sandbox::supervisor::AiSandboxSupervisor;
use crate::core::document::DocumentState;
use crate::core::history::HistoryManager;
use crate::core::storage::{load_archive, AssetStore};
use crate::engines::latex_engine::LatexEngine;
use crate::engines::pdf_engine::PdfEngine;

/// Shared application state managed by Tauri across all IPC threads.
/// NOTE: never hold a `std::sync::MutexGuard` across an `.await` in commands.
pub struct AppState {
    pub doc: Mutex<DocumentState>,
    pub history: Mutex<HistoryManager>,
    pub assets: Mutex<AssetStore>,
    pub pdf_engine: PdfEngine,
    pub latex_engine: LatexEngine,
    pub ai_supervisor: AiSandboxSupervisor,
}

/// Resolves the per-user recovery directory without extra crates.
fn resolve_recovery_dir() -> PathBuf {
    let base: Option<PathBuf> = if cfg!(windows) {
        std::env::var_os("LOCALAPPDATA").map(PathBuf::from)
    } else if cfg!(target_os = "macos") {
        std::env::var_os("HOME").map(|h| PathBuf::from(h).join("Library/Application Support"))
    } else {
        std::env::var_os("XDG_DATA_HOME")
            .map(PathBuf::from)
            .filter(|p| p.is_absolute())
            .or_else(|| std::env::var_os("HOME").map(|h| PathBuf::from(h).join(".local/share")))
    };

    let dir = base
        .map(|b| b.join("luminar-canvas").join("recovery"))
        .unwrap_or_else(|| std::env::temp_dir().join("luminar-canvas").join("recovery"));

    if std::fs::create_dir_all(&dir).is_ok() {
        return dir;
    }
    let fallback = std::env::temp_dir().join("luminar-canvas").join("recovery");
    let _ = std::fs::create_dir_all(&fallback);
    fallback
}

fn has_extension(path: &Path, ext: &str) -> bool {
    path.extension()
        .and_then(|e| e.to_str())
        .map(|e| e.eq_ignore_ascii_case(ext))
        .unwrap_or(false)
}

/// Finds a file passed by the OS file association (`.luminar` or `.pdf`).
fn find_launch_file() -> Option<PathBuf> {
    std::env::args()
        .skip(1)
        .map(PathBuf::from)
        .find(|p| p.is_file() && (has_extension(p, "luminar") || has_extension(p, "pdf")))
}

fn blank_session() -> (DocumentState, AssetStore) {
    (
        DocumentState::new_blank("Untitled".into(), 595.28, 841.89),
        AssetStore::default(),
    )
}

pub fn run() {
    let recovery_dir = resolve_recovery_dir();
    let wal_path = recovery_dir.join("wal.bin");

    // A `.luminar` argument is loaded here; a `.pdf` argument starts a blank
    // session (PDF ingestion is async and is triggered by the frontend via `pdf_import`).
    let (mut doc, mut assets) = match find_launch_file() {
        Some(p) if has_extension(&p, "luminar") => match load_archive(&p) {
            Ok(loaded) => loaded,
            Err(e) => {
                eprintln!("[luminar] failed to open {}: {e}", p.display());
                blank_session()
            }
        },
        _ => blank_session(),
    };

    // Crash recovery (FR-STO-007): replay any unapplied WAL entries.
    let mut history = HistoryManager::new(wal_path.clone());
    match history.recover(&mut doc, &mut assets) {
        Ok(n) if n > 0 => eprintln!("[luminar] recovered {n} journaled operation(s) from WAL"),
        Ok(_) => {}
        Err(e) => eprintln!("[luminar] WAL recovery skipped: {e}"),
    }

    let app_state = AppState {
        doc: Mutex::new(doc),
        history: Mutex::new(history),
        assets: Mutex::new(assets),
        pdf_engine: PdfEngine::new(),
        latex_engine: LatexEngine::new(),
        ai_supervisor: AiSandboxSupervisor::new(),
    };

    tauri::Builder::default()
        .plugin(tauri_plugin_dialog::init())
        .plugin(tauri_plugin_fs::init())
        .manage(app_state)
        .invoke_handler(tauri::generate_handler![
            ipc::commands::doc_new,
            ipc::commands::doc_open,
            ipc::commands::doc_save,
            ipc::commands::doc_apply_patch,
            ipc::commands::doc_undo,
            ipc::commands::doc_redo,
            ipc::commands::pdf_import,
            ipc::commands::pdf_render_page,
            ipc::commands::doc_export_pdf,
            ipc::commands::latex_compile_inline,
            ipc::commands::latex_compile_document,
            ipc::commands::vector_trace_image,
            ipc::commands::notebook_import,
            ipc::commands::ai_synthesize_handwriting,
            ipc::commands::ai_recognize_shape,
            ipc::commands::get_recovery_status,
        ])
        .run(tauri::generate_context!())
        .expect("error while running Luminar Canvas");
}


