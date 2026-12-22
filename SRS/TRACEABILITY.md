# Luminar Canvas — Requirements Traceability Matrix (RTM)
**Document 3: Bidirectional Requirements-to-Architecture & Verification Mapping (Baseline 1.0)**

This matrix guarantees **100% coverage** of every functional (`FR-*`), non-functional (`NFR-*`), interface (`IR-*`), and acceptance (`AT-*`) requirement defined in `SRS.md` across the 4 architectural rings and all 32 files in the Luminar Canvas project blueprint.

---

## 1. Functional Requirements Traceability (`FR-*`)

| Domain | SRS Requirement IDs | Ring | Primary Blueprint File(s) | Acceptance Test(s) |
| :--- | :--- | :--- | :--- | :--- |
| **3.1 Document Management** | `FR-DOC-001` to `FR-DOC-008` | Ring 1 | `src-tauri/src/core/document.rs`<br>`src-tauri/src/core/storage.rs`<br>`src-tauri/src/core/history.rs`<br>`src-tauri/src/ipc/commands.rs` | `AT-001`, `AT-015`, `AT-018`, `AT-019` |
| **3.2 PDF Editing & Tiles** | `FR-PDF-001` to `FR-PDF-017` | Ring 1 & 3 | `src-tauri/src/engines/pdf_engine.rs`<br>`src-tauri/src/core/document.rs`<br>`src/canvas/ViewportEngine.ts` | `AT-002`, `AT-011`, `AT-015` |
| **3.3 Layer-Based Editing** | `FR-LYR-001` to `FR-LYR-009` | Ring 1 & 2 | `src-tauri/src/core/document.rs`<br>`src/state/store.ts`<br>`src/components/LayerPanel.tsx` | `AT-002`, `AT-004` |
| **3.4 Canvas & Object Manipulation** | `FR-CAN-001` to `FR-CAN-014` | Ring 2 | `src/canvas/ViewportEngine.ts`<br>`src/canvas/SelectionManager.ts`<br>`src/state/toolMachine.ts`<br>`src/components/ContextualToolbar.tsx` | `AT-003`, `AT-011` |
| **3.5 Code & Jupyter Integration** | `FR-CODE-001` to `FR-CODE-020` | Ring 2 & 3 | `src-tauri/src/engines/notebook_engine.rs`<br>`src/components/CodeCellWidget.tsx`<br>`src-tauri/src/ai_sandbox/supervisor.rs` | `AT-005`, `AT-006`, `AT-007` |
| **3.6 LaTeX Studio (Inline & Full)** | `FR-LTX-001` to `FR-LTX-027` | Ring 2 & 3 | `src-tauri/src/engines/latex_engine.rs`<br>`src/components/LatexStudioModal.tsx`<br>`src/canvas/ViewportEngine.ts` | `AT-008`, `AT-009`, `AT-010`, `AT-011` |
| **3.7 Handwriting & Realistic Ink** | `FR-INK-001` to `FR-INK-015` | Ring 2 | `src/canvas/InkRenderer.ts`<br>`src/state/toolMachine.ts`<br>`src/assets/presets/default_presets.json` | `AT-012` |
| **3.8 Handwriting Capture & Synthesis** | `FR-HWR-001` to `FR-HWR-012` | Ring 4 | `src-tauri/src/ai_sandbox/handwriting.rs`<br>`src-tauri/src/ai_sandbox/supervisor.rs` | `AT-012`, `AT-016`, `AT-017` |
| **3.9 Drawing & Shape Correction** | `FR-DRW-001` to `FR-DRW-015` | Ring 2 & 4 | `src/canvas/InkRenderer.ts`<br>`src-tauri/src/ai_sandbox/shape_assist.rs`<br>`src/state/toolMachine.ts` | `AT-012`, `AT-017` |
| **3.10 Image & Vector Graphics** | `FR-IMG-001` to `FR-IMG-013` | Ring 2 & 3 | `src-tauri/src/engines/vector_engine.rs`<br>`src/canvas/ViewportEngine.ts`<br>`src/assets/presets/default_presets.json` | `AT-013` |
| **3.11 Smart Connectors & Nodes** | `FR-CON-001` to `FR-CON-016` | Ring 2 | `src/canvas/ConnectorEngine.ts`<br>`src/canvas/SelectionManager.ts`<br>`src-tauri/src/core/document.rs` | `AT-007`, `AT-014` |
| **3.12 Creative Tools & Assets** | `FR-CRT-001` to `FR-CRT-009` | Ring 1 & 2 | `src-tauri/src/core/storage.rs`<br>`src/assets/presets/default_presets.json`<br>`src/components/ContextualToolbar.tsx` | `AT-001`, `AT-013` |
| **3.13 Optional AI & Intelligent Objects** | `FR-AI-001` to `FR-AI-016` | Ring 4 | `src-tauri/src/ai_sandbox/supervisor.rs`<br>`src-tauri/src/ai_sandbox/handwriting.rs`<br>`src-tauri/src/ai_sandbox/shape_assist.rs` | `AT-016`, `AT-017`, `AT-018` |
| **3.14 Local Storage & Recovery** | `FR-STO-001` to `FR-STO-010` | Ring 1 | `src-tauri/src/core/storage.rs`<br>`src-tauri/src/core/history.rs`<br>`src-tauri/src/main.rs` | `AT-001`, `AT-018`, `AT-019` |
| **3.15 Import & Export Codecs** | `FR-IO-001` to `FR-IO-014` | Ring 1 & 3 | `src-tauri/src/engines/pdf_engine.rs`<br>`src-tauri/src/engines/notebook_engine.rs`<br>`src-tauri/src/engines/latex_engine.rs`<br>`src-tauri/src/engines/vector_engine.rs` | `AT-002`, `AT-005`, `AT-010`, `AT-013`, `AT-015` |

---

## 2. Non-Functional & Interface Requirements Traceability (`NFR-*`, `IR-*`)

| Category | Requirement IDs | Enforcing Module(s) | Verification Mechanism |
| :--- | :--- | :--- | :--- |
| **Cold Startup & Frame Rate** | `NFR-PER-001`, `NFR-PER-002`, `NFR-PER-003` | `src-tauri/src/main.rs`<br>`src/index.html`<br>`src/canvas/ViewportEngine.ts`<br>`src/canvas/InkRenderer.ts` | Startup timer (< 400 ms cold / < 150 ms warm); R-Tree culling + 3-layer canvas benchmark at >= 60–120 FPS with 10k strokes. |
| **Non-Blocking Workers & Memory** | `NFR-PER-004`, `NFR-PER-005`, `NFR-PER-006`, `NFR-PER-007` | `src-tauri/src/engines/pdf_engine.rs`<br>`src-tauri/src/ai_sandbox/supervisor.rs` | Async Tokio/Rayon pools + LRU PDF tile eviction; idle RSS memory < 85 MB (`AT-017`). |
| **Atomic Saves, WAL & Watchdog** | `NFR-REL-001` to `NFR-REL-006` | `src-tauri/src/core/storage.rs`<br>`src-tauri/src/core/history.rs`<br>`src-tauri/src/ai_sandbox/supervisor.rs` | Temp-file atomic rename + CRC32 `wal.bin` replay + 2000 ms panic/timeout watchdog (`AT-018`). |
| **Usability & Contextual Chrome** | `NFR-USA-001` to `NFR-USA-006`<br>`IR-UI-001` to `IR-UI-008` | `src/state/toolMachine.ts`<br>`src/components/ContextualToolbar.tsx`<br>`src/styles/theme.css` | `< 1 ms` finite-state tool switching; unified inspector; Zen mode (`AT-003`, `AT-004`). |
| **4-Ring Modularity & Parity** | `NFR-MAI-001` to `NFR-MAI-006`<br>`NFR-POR-001` to `NFR-POR-003` | `src-tauri/Cargo.toml`<br>`src-tauri/tauri.conf.json`<br>`SRS/ARCHITECTURE.md` | Zero Ring 4 imports in `core/`; cross-platform `PathBuf` + identical `.luminar` archives on Windows & Linux (`AT-019`). |
| **Offline Privacy & CSP** | `NFR-SEC-001` to `NFR-SEC-007`<br>`NFR-RES-001` to `NFR-RES-005` | `src-tauri/tauri.conf.json`<br>`src-tauri/src/core/storage.rs`<br>`src-tauri/src/ai_sandbox/supervisor.rs` | Strict Tauri CSP blocking external sockets; SHA-256 asset deduplication; zero background AI (`AT-016`). |

---

## 3. Complete 32-File Blueprint Coverage Check

Every file in the project directory maps to an active requirement set—zero orphan files exist:

1. `SRS/SRS.md` — Master ISO/IEC/IEEE 29148 Baseline 1.0
2. `SRS/ARCHITECTURE.md` — 4-Ring System Design, IPC Schema & Fault Recovery Contract
3. `SRS/TRACEABILITY.md` — Bidirectional Requirements-to-File Traceability Matrix
4. `package.json` — Frontend dependencies (`Vite`, `TypeScript`, `Tailwind`, `KaTeX`, `Shiki`, `rbush`)
5. `README.md` — Windows & Linux build, setup, and architecture guide
6. `src-tauri/Cargo.toml` — Rust crate manifest (Rings 1, 3, 4 isolated features)
7. `src-tauri/tauri.conf.json` — Tauri v2 window, CSP security, and Windows/Linux bundler config
8. `src-tauri/src/main.rs` — < 150 ms native bootstrap, CLI file open (`FR-STO-002`), WAL recovery trigger
9. `src-tauri/src/core/document.rs` — Scene graph (`DocumentManifest`, `PageNode`, `LayerNode`, `SceneObject`)
10. `src-tauri/src/core/history.rs` — Command-pattern Undo/Redo (`FR-PDF-015`) & `wal.bin` journaling (`FR-STO-005`)
11. `src-tauri/src/core/storage.rs` — Atomic `.luminar` ZIP/JSON persistence & SHA-256 asset deduplication (`NFR-RES-005`)
12. `src-tauri/src/engines/pdf_engine.rs` — `PDFium` tile rendering & `lopdf` vector export (`FR-PDF-*`, `FR-IO-010`)
13. `src-tauri/src/engines/latex_engine.rs` — Dual-mode inline SVG & full `.tex`/Typst document compilation (`FR-LTX-*`)
14. `src-tauri/src/engines/vector_engine.rs` — `vtracer` raster-to-SVG & SVG sanitization (`FR-IMG-006`, `NFR-SEC-004`)
15. `src-tauri/src/engines/notebook_engine.rs` — `.ipynb` JSON parser & structured cell extraction (`FR-CODE-*`)
16. `src-tauri/src/ai_sandbox/supervisor.rs` — Ring 4 closed-loop panic/timeout watchdog (`NFR-REL-006`, `FR-AI-016`)
17. `src-tauri/src/ai_sandbox/handwriting.rs` — Local `.lumfont` capture analysis & stroke synthesis (`FR-HWR-*`)
18. `src-tauri/src/ai_sandbox/shape_assist.rs` — Geometric shape recognition & Bezier curve fitting (`FR-DRW-*`)
19. `src-tauri/src/ipc/commands.rs` — Typed Rust ↔ TypeScript Tauri IPC command handlers
20. `src/index.html` — Instant-load HTML5 shell with 3-layer canvas mount
21. `src/styles/theme.css` — Tailwind CSS v4 + hardware-accelerated GPU UI transitions
22. `src/state/store.ts` — Reactive frontend state store & canonical TypeScript scene interfaces
23. `src/state/toolMachine.ts` — `< 1 ms` finite-state machine for instant tool & mode switching
24. `src/canvas/ViewportEngine.ts` — R-Tree spatial culling & 120 FPS multi-layer rendering loop
25. `src/canvas/InkRenderer.ts` — W3C Pointer Events (`pointerrawupdate`), One-Euro smoothing & realistic ink simulation
26. `src/canvas/ConnectorEngine.ts` — Dynamic Bezier/orthogonal smart connectors & object UV anchoring (`FR-CON-*`)
27. `src/canvas/SelectionManager.ts` — Multi-object selection, 8-point resize, rotation & magnetic alignment guides
28. `src/components/ContextualToolbar.tsx` — Context-sensitive floating toolbar (`IR-UI-002`)
29. `src/components/LayerPanel.tsx` — Interactive layer visibility, lock, opacity & z-order manager (`FR-LYR-*`)
30. `src/components/LatexStudioModal.tsx` — Dual-mode live LaTeX editor & styling inspector (`FR-LTX-*`)
31. `src/components/CodeCellWidget.tsx` — Syntax-highlighted (`Shiki`) code & `.ipynb` output block renderer
32. `src/assets/presets/default_presets.json` — Default pen brushes, callout SVGs & equation style presets (`FR-CRT-*`)