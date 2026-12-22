# Luminar Canvas

**A high-performance, local-first creative, academic, and technical workspace built with Tauri v2, Rust, and a 120 FPS HTML5/TypeScript canvas — available as a native desktop app and on the web.**

- **Live Web Demo:** https://luminar-canvas.vercel.app

---

## Key Capabilities

* **Instant Startup & 120 FPS Canvas (`NFR-PER-001`–`003`):** Cold startup `< 400 ms` (`< 150 ms` warm) with a 3-layer hardware-accelerated canvas pipeline and R-Tree spatial culling (`rbush`).
* **Non-Destructive PDF Annotation (`FR-PDF-*`):** Imports PDFs as immutable SHA-256 assets rendered on demand via `PDFium` (`pdfium-render`), keeping all ink, text, shapes, and LaTeX on separate editable layers and exporting clean vector PDFs via `lopdf`.
* **Dual-Mode LaTeX Studio (`FR-LTX-*`):** Instant inline equation blocks (`KaTeX` + Rust SVG pipeline) and full-document compilation with customizable framing, padding, and live error diagnostics.
* **Code & Jupyter Notebook Integration (`FR-CODE-*`):** Imports `.ipynb` notebooks and source files into syntax-highlighted (`Shiki`), movable canvas cells with preserved outputs and smart connectors.
* **Realistic Ink & Smart Connectors (`FR-INK-*`, `FR-CON-*`):** W3C Pointer Events (`pointerrawupdate`) with pressure/tilt dynamics, One-Euro stroke stabilization, and dynamic Bezier/orthogonal object connectors.
* **Atomic `.luminar` Archive & Crash Recovery (`FR-STO-*`):** Single-file atomic ZIP/JSON persistence with SHA-256 asset deduplication and `wal.bin` write-ahead journaling.
* **Desktop & Browser Ready:** Runs natively via Tauri v2/Rust (`PDFium` + `lopdf`) and in any modern browser via `pdfjs-dist` and client-side PDF export (`src/utils/browserPlatform.ts`).

---

## Project Architecture (32-File Blueprint)

```text
Luminar Canvas/
├── SRS/
│   ├── SRS.md                  # Master ISO/IEC/IEEE 29148 Requirements Specification
│   ├── ARCHITECTURE.md         # Four-Ring System Design & Rust <-> TS IPC Contract
│   └── TRACEABILITY.md         # Bidirectional Requirements-to-File Matrix
├── src-tauri/
│   ├── Cargo.toml              # Rust dependencies (Rings 1, 3, and optional Ring 4)
│   ├── tauri.conf.json         # Tauri v2 window, offline CSP & Windows/Linux bundler
│   └── src/
│       ├── main.rs             # Native bootstrap, CLI open & WAL recovery trigger
│       ├── core/               # Ring 1: document.rs, history.rs, storage.rs
│       ├── engines/            # Ring 3: pdf_engine.rs, latex_engine.rs, vector_engine.rs, notebook_engine.rs
│       ├── ai_sandbox/         # Ring 4: supervisor.rs, handwriting.rs, shape_assist.rs
│       └── ipc/commands.rs     # Typed Tauri IPC command handlers
└── src/
    ├── index.html              # Instant-load HTML5 shell
    ├── styles/theme.css        # Tailwind CSS v4 theme & GPU transitions
    ├── state/                  # store.ts (Zustand + IPC) & toolMachine.ts (<1ms FSM)
    ├── canvas/                 # ViewportEngine.ts, InkRenderer.ts, ConnectorEngine.ts, SelectionManager.ts
    ├── components/             # ContextualToolbar.tsx, LayerPanel.tsx, LatexStudioModal.tsx, CodeCellWidget.tsx
    └── assets/presets/         # default_presets.json
```

---

## Prerequisites & Setup

### 1. Common Requirements (Windows & Linux)
* **Node.js** `>= 20.x` and **npm** `>= 10.x`
* **Rust Toolchain** (`rustup` stable `>= 1.85`)
* **PDFium Dynamic Library** (for `pdfium-render`):
  * **Windows (x64):** Place `pdfium.dll` in `src-tauri/` (or in your system `PATH`).
  * **Linux (x64):** Place `libpdfium.so` in `src-tauri/` (or `/usr/local/lib`).

### 2. Platform-Specific Dependencies
* **Windows 10/11 (x64):** Microsoft Visual Studio C++ Build Tools & WebView2 Runtime (pre-installed on Windows 11).
* **Linux (Ubuntu/Debian):**
  ```bash
  sudo apt update
  sudo apt install -y libwebkit2gtk-4.1-dev build-essential curl wget file \
    libxdo-dev libssl-dev libayatana-appindicator3-dev librsvg2-dev
  ```

---

## Development & Build Commands

```bash
# Install frontend dependencies
npm install

# Run web app in development mode (Vite)
npm run dev

# Build web app for production (dist/)
npm run build

# Run full desktop app in development mode (Vite + Rust Tauri v2)
npm run tauri:dev

# Typecheck frontend TypeScript
npm run typecheck

# Build production installers (.msi/.exe on Windows, .deb/.AppImage on Linux)
npm run tauri:build
```

---

## License & Privacy

Luminar Canvas operates **100% offline-first** (`NFR-SEC-001`–`007`). No telemetry, cloud sync, or external network connections are initiated by the application.