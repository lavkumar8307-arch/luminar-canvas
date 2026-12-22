# Luminar Canvas — Software Design Description & Architecture Contract
**Document 2: System Architecture & IPC Specification (Baseline 1.0)**

This document defines the exact runtime architecture, module boundaries, cross-language data contracts (Rust ↔ TypeScript), closed-loop fault recovery protocols, and binary/JSON schemas governing all 32 files in the Luminar Canvas blueprint.

---

## 1. Architectural Overview: The Four-Ring Model

Luminar Canvas strictly isolates responsibilities across four concentric rings. Inner rings have **zero compile-time or runtime dependencies** on outer rings.

```text
┌─────────────────────────────────────────────────────────────────────────┐
│ RING 4: Sandboxed Intelligence & Execution (src-tauri/src/ai_sandbox/)  │
│  supervisor.rs │ handwriting.rs │ shape_assist.rs │ optional Python     │
├─────────────────────────────────────────────────────────────────────────┤
│ RING 3: Specialized Content Engines (src-tauri/src/engines/)            │
│  pdf_engine.rs │ latex_engine.rs │ vector_engine.rs │ notebook_engine.rs│
├─────────────────────────────────────────────────────────────────────────┤
│ RING 2: 120 FPS Canvas & Contextual UI (src/)                           │
│  ViewportEngine │ InkRenderer │ ConnectorEngine │ SelectionManager │ UI │
├─────────────────────────────────────────────────────────────────────────┤
│ RING 1: Immutable Document Core (src-tauri/src/core/ + ipc/)            │
│  document.rs │ history.rs (WAL) │ storage.rs (.luminar) │ commands.rs   │
└─────────────────────────────────────────────────────────────────────────┘