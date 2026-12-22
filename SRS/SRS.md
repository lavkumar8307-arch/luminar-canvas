# Luminar Canvas — Software Requirements Specification (SRS)
**Document 1: Requirements Engineering (Baseline 1.0)**

Developed in accordance with **ISO/IEC/IEEE 29148** requirements engineering principles and conventional IEEE-style SRS organization. This document serves as the primary, locked requirements baseline for the Software Design Description (`ARCHITECTURE.md`), Traceability Matrix (`TRACEABILITY.md`), implementation, and verification.

---

## 1. Document Control

### Document Identification (Baseline 1.0)
| Field | Value |
| :--- | :--- |
| **Project** | Luminar Canvas |
| **Document** | Software Requirements Specification (SRS) |
| **Version** | 1.0 (Approved Baseline) |
| **Date** | 16 December 2026 |
| **Author** | Sree (`sreechakri-dev`) |
| **Status** | Approved Requirements Baseline |
| **Primary Platforms** | Desktop Application — Windows 10/11 (x64) & Linux (x64 AppImage / `.deb`) |
| **Operating Model** | Local-first, offline-capable, zero mandatory cloud dependencies |
| **Core & Systems Language** | Rust (Tauri v2 Runtime & Native Document/PDF/AI Core) |
| **Interface & Canvas Stack** | HTML5, CSS3 (Tailwind CSS), TypeScript, Hardware-Accelerated 2D/SVG Canvas |
| **Optional Compute Sidecar** | Python (Sandboxed on-demand worker for Jupyter execution & experimental AI) |
| **Reference Standard** | ISO/IEC/IEEE 29148 |

### 1.1 Purpose
This document defines the functional and non-functional requirements of **Luminar Canvas**. It establishes:
* What the application must accomplish across all creative, academic, and technical workflows.
* How users interact with its canvas, layers, tools, and contextual interfaces.
* What information and original document structures the application must preserve non-destructively.
* How its decoupled rings and modules interact with closed-loop fault isolation.
* What performance, reliability, portability, and usability properties are required.
* Which capabilities are prioritized across Phases 1 through 5.

### 1.2 Scope
Luminar Canvas is a high-speed, local-first creative and technical document environment combining:
1. Non-destructive PDF editing and document annotation.
2. A flexible, spatial-indexed, layer-based infinite/paged document canvas.
3. Pressure-sensitive handwriting, digital ink, and realistic ink simulation.
4. Code block and Jupyter Notebook (`.ipynb`) integration.
5. Dual-mode LaTeX equation and complete document rendering.
6. Image manipulation, vector graphics, and raster-to-SVG conversion.
7. Smart connectors, diagram nodes, frames, and anchored annotation objects.
8. Local personalized handwriting capture and synthesis.
9. User-controllable intelligent drawing and geometric shape refinement.
10. Optional, sandboxed local AI models and intelligent objects.
11. User-created creative tools, brushes, presets, and reusable `.lumasset` components.
12. Atomic local `.luminar` project persistence, Write-Ahead Logging (WAL), and high-speed vector PDF export.

Its purpose is to provide a unified, zero-lag environment in which documents, mathematical expressions, code, handwriting, diagrams, and visual assets coexist as independently editable objects.

### 1.3 Product Objectives
* Provide an instantaneous startup (< 150 ms) and 60–120 FPS document-editing experience regardless of annotation count.
* Preserve the editability of imported and newly created content wherever technically possible.
* Allow users to freely arrange, layer, resize, and rotate objects on pages.
* Strictly separate original imported document content from user-created modifications.
* Provide flexible, realistic handwriting and vector drawing capabilities.
* Support deep academic, mathematical, and software engineering workflows.
* Operate completely locally without mandatory cloud accounts, external API keys, or subscriptions.
* Keep optional AI functionality strictly sandboxed and under explicit user control.
* Support reusable, shareable creative components and custom tools.
* Provide a modular foundation for future research into resource-efficient local AI.

### 1.4 Definitions and Terminology
| Term | Definition |
| :--- | :--- |
| **Canvas** | The GPU-accelerated spatial workspace on which pages and objects are arranged. |
| **Document** | A structured collection of pages, layers, metadata, and associated objects. |
| **Layer** | An independently manageable, lockable, and toggleable group of document elements. |
| **Object** | An independently selectable and transformable element placed on a page. |
| **Annotation** | Additional information, ink, nodes, or callouts placed over or anchored to content. |
| **Ink** | Pressure-sensitive vector/mesh representation of handwritten strokes. |
| **Smart Connector** | A dynamic Bezier/straight visual connection linking annotation nodes or document objects. |
| **SVG** | Scalable Vector Graphics format preserved without premature rasterization. |
| **LaTeX** | Mathematical and technical typesetting language supported in inline and full-document modes. |
| **Local-first** | Architecture where all storage, rendering, and optional AI inference execute locally on user hardware. |
| **AI Module** | An optional, sandboxed intelligent component invoked explicitly for a specific task. |
| **Training** | User-initiated adaptation of a local model using user-provided samples. |
| **Freeze** | Locking a trained model's weights for deterministic inference without further training. |
| **`.luminar`** | Atomic local project archive containing structured scene data, immutable source PDFs, and assets. |

---

## 2. Overall Description

### 2.1 Product Perspective
Luminar Canvas operates as an integrated, cross-platform desktop application built on a **Four-Ring Decoupled Architecture**:
* **Ring 1 — Immutable Document Core (Rust):** Manages the scene graph, pages, layers, object IDs, command-pattern Undo/Redo, Write-Ahead Logging (WAL), and atomic `.luminar` persistence.
* **Ring 2 — Viewport & Interaction Canvas (HTML5/CSS3/TypeScript):** Manages R-Tree spatial indexing, 120 FPS dirty-rectangle rendering, `< 1 ms` tool state switching, pressure-sensitive ink, smart connectors, and contextual UI panels.
* **Ring 3 — Specialized Content Engines (Rust & WebAssembly):** Executes multi-threaded PDF tile rendering (`PDFium`), dual-mode LaTeX/Typst/KaTeX compilation, image-to-SVG tracing (`vtracer`), and `.ipynb` parsing.
* **Ring 4 — Sandboxed Intelligence & Execution:** Isolates handwriting synthesis, shape refinement, and optional local AI/code execution behind a fault-tolerant watchdog supervisor.

### 2.2 Product Philosophy
* **P-01 — Editability:** Content shall remain editable as structured objects/vectors rather than being flattened into raster images.
* **P-02 — Creative Freedom:** Users control the positioning, dimensions, rotation, styling, and z-order arrangement of all objects.
* **P-03 — Preservation:** Original imported content (PDFs, images, `.ipynb`, `.tex`) remains immutable and protected from destructive edits.
* **P-04 — Modularity:** Individual tools and feature engines operate independently without unnecessary coupling.
* **P-05 — Local Control:** Full operation without internet access, cloud accounts, API keys, or telemetry.
* **P-06 — Optional Intelligence:** AI assists only when explicitly triggered and never hijacks user input.
* **P-07 — Contextual Interface:** Toolbars dynamically adapt to the currently active tool or selected object (`< 1 ms` switch) without cluttering the canvas.
* **P-08 — Performance & Closed-Loop Resilience:** Routine editing feels instantaneous; isolated module faults self-heal without crashing the workspace.

### 2.3 User Classes
| User Class | Description |
| :--- | :--- |
| **General User** | Creates, annotates, organizes, and exports multi-layered documents. |
| **Student** | Compiles academic lecture notes, LaTeX equations, diagrams, and programming notes. |
| **Digital Artist** | Uses pressure-sensitive brushes, realistic ink, vector tracing, and custom assets. |
| **Developer** | Annotates code blocks, Jupyter Notebooks, architecture diagrams, and technical specs. |
| **Advanced User** | Builds custom brushes, presets, reusable `.lumasset` packs, and workspace configs. |
| **AI Experimenter** | Trains, freezes, benchmarks, and evaluates local, resource-efficient AI modules. |

### 2.4 Operating Environment
* **Target Operating Systems:** Windows 10/11 (x86_64) and Linux (Ubuntu 22.04+, Fedora, Arch x86_64 via AppImage / `.deb`).
* **Runtime & Core Stack:**
  * **Desktop Host:** Tauri v2 (`2.13.x`) using native OS WebViews (WebView2 on Windows, WebKitGTK on Linux).
  * **Backend Core:** Rust (Edition 2024) with `pdfium-render`, `lopdf`, `resvg`, `vtracer`, `ort` (ONNX Runtime), and `rusqlite` / ZIP atomic storage.
  * **Frontend Canvas & UI:** HTML5, Tailwind CSS, TypeScript, R-Tree spatial indexing, Canvas 2D / WebGL + SVG overlay, KaTeX, and Shiki.
  * **Optional Sidecar:** Local Python 3.11+ environment (invoked strictly on user demand for live `.ipynb` kernel execution or custom PyTorch/ONNX experiments).

### 2.5 General Operating Assumptions
* The user has read/write access to a local filesystem.
* The application operates 100% offline by default.
* Hardware capabilities vary; core document editing runs smoothly on integrated graphics without a discrete GPU.
* Scanned PDFs without embedded text layers may lack recoverable text unless optional local OCR is invoked.

---

## 3. Functional Requirements

**Priority Definitions:**
* **P0:** Foundational or essential (Phase 1 & core Phase 2).
* **P1:** Important core functionality (Phase 2 & Phase 3).
* **P2:** Advanced functionality (Phase 3 & Phase 4).
* **P3:** Experimental or long-term capability (Phase 5).

### 3.1 Document Management System (P0 — Foundation)
* **FR-DOC-001 — Document Creation:** The system shall allow users to create new documents with configurable page sizes and orientations.
* **FR-DOC-002 — Document Opening:** The system shall allow users to open existing `.luminar` projects and supported source documents.
* **FR-DOC-003 — Document Saving:** The system shall allow users to save documents atomically to a user-selected local location.
* **FR-DOC-004 — Automatic Saving:** The system shall support configurable automatic saving via Write-Ahead Journaling (WAL) to prevent data loss.
* **FR-DOC-005 — Document Reopening:** The system shall restore previously saved documents with all editable objects, layers, connections, and properties intact.
* **FR-DOC-006 — Document Export:** The system shall support high-speed, vector-preserving export of completed documents into PDF format.
* **FR-DOC-007 — Document Metadata:** The system shall maintain document metadata, including title, author, timestamps, page information, and object properties.
* **FR-DOC-008 — Version Recovery:** The system shall provide snapshot-based version history and crash recovery from previous document states.

### 3.2 PDF Editing (P0 — Foundation)
* **FR-PDF-001 — PDF Import:** The system shall allow users to import existing PDF documents of arbitrary page counts.
* **FR-PDF-002 — PDF Rendering:** The system shall render imported PDF pages via multi-threaded tile streaming for lag-free viewing and editing.
* **FR-PDF-003 — Original Content Preservation:** Imported PDF content shall be stored immutably and preserved independently of newly added annotations.
* **FR-PDF-004 — Text Annotations:** The system shall allow users to place and edit rich/plain text objects over PDF pages.
* **FR-PDF-005 — Handwritten Annotations:** The system shall support pressure-sensitive handwritten annotations over PDF pages.
* **FR-PDF-006 — Highlighting:** The system shall allow users to highlight selected PDF text or manually defined rectangular/freeform regions.
* **FR-PDF-007 — Underlining:** The system shall support underlining and striking through document content.
* **FR-PDF-008 — Drawing:** The system shall allow users to draw vector/ink strokes directly over PDF pages.
* **FR-PDF-009 — Image Insertion:** The system shall allow users to insert raster images into documents.
* **FR-PDF-010 — Object Insertion:** The system shall support inserting diagrams, SVGs, mathematical expressions, code blocks, and smart connectors.
* **FR-PDF-011 — Page Insertion:** The system shall allow users to insert blank or templated pages into existing documents.
* **FR-PDF-012 — Page Removal:** The system shall allow users to remove selected pages (with Undo support).
* **FR-PDF-013 — Page Rearrangement:** The system shall allow users to reorder pages via drag-and-drop or page index controls.
* **FR-PDF-014 — Page Numbering:** The system shall support customizable automatic page numbering overlays.
* **FR-PDF-015 — Undo and Redo:** The system shall provide multi-step command-pattern Undo and Redo across all editing operations.
* **FR-PDF-016 — Tool Visibility:** The system shall allow individual editing tools and panels to be enabled, hidden, or docked.
* **FR-PDF-017 — Scanned Documents:** The system shall support scanned PDF documents and provide optional local OCR (Tesseract/ONNX) when text extraction is requested.

### 3.3 Layer-Based Editing (P0 — Foundation)
* **FR-LYR-001 — Independent Layers:** The document engine shall support multiple independently manageable layers per page or document.
* **FR-LYR-002 — Original PDF Layer:** Imported PDF content shall reside on a dedicated, locked-by-default base layer.
* **FR-LYR-003 — Editable Content Layers:** The system shall support separate or mixed layers for:
  * Text and typed notes.
  * Code blocks and HTML content.
  * Handwritten annotations and digital ink.
  * Images and diagrams.
  * Vector graphics and LaTeX equations.
  * Page numbering and metadata overlays.
* **FR-LYR-004 — Layer Selection:** Users shall be able to select and target individual layers for active editing.
* **FR-LYR-005 — Layer Visibility:** Users shall be able to toggle layer visibility (`show`/`hide`) instantaneously without deleting content.
* **FR-LYR-006 — Layer Locking:** Users shall be able to lock/unlock layers against unintended selection or modification.
* **FR-LYR-007 — Layer Movement:** Users shall be able to reorder layer z-index stacking and translate layer contents.
* **FR-LYR-008 — Layer Editing:** Users shall be able to create, rename, duplicate, merge, and delete editable layers independently.
* **FR-LYR-009 — Layer Preservation:** Layer hierarchy, visibility, lock states, and opacity shall persist when saving and reopening projects.

### 3.4 Canvas and Object Manipulation (P0 — Foundation)
* **FR-CAN-001 — Flexible Canvas:** The system shall provide a smooth, hardware-accelerated workspace for placing and manipulating objects.
* **FR-CAN-002 — Independent Objects:** All supported content shall be represented as independently selectable scene-graph objects.
* **FR-CAN-003 — Object Movement:** Users shall be able to translate objects freely with optional grid/alignment snapping.
* **FR-CAN-004 — Object Resizing:** Users shall be able to resize objects independently via bounding-box handles.
* **FR-CAN-005 — Object Positioning:** Users shall be able to position objects using exact coordinates or free drag-and-drop.
* **FR-CAN-006 — Object Rotation:** The system shall support smooth 360-degree object rotation with angle snapping.
* **FR-CAN-007 — Independent Dimensions:** Objects shall maintain independent width, height, scale, and transform matrices.
* **FR-CAN-008 — Aspect Ratio:** Users shall be able to lock or unlock object aspect ratios during resizing.
* **FR-CAN-009 — Page Dimensions:** Users shall be able to customize individual or global page dimensions (A4, Letter, Custom, Infinite).
* **FR-CAN-010 — Page Orientation:** The system shall support portrait and landscape page layouts.
* **FR-CAN-011 — Multiple Objects:** Users shall be able to place arbitrary combinations of text, code, image, equation, ink, and connector objects on any page.
* **FR-CAN-012 — Object Preservation:** Moving, resizing, or rotating an object shall transform its vector/source properties without flattening it into a raster bitmap.
* **FR-CAN-013 — Selection:** The system shall support single-click selection, marquee drag-selection, and `Shift+Click` multi-object selection.
* **FR-CAN-014 — Contextual Tools:** The interface shall dynamically display relevant editing controls based on the currently selected object type(s).

### 3.5 Code and Document Integration (P0 — Core Academic Functionality)
* **FR-CODE-001 — Code Import:** The system shall allow users to import code snippets and source files (`.py`, `.rs`, `.ts`, `.js`, `.cpp`, `.c`, `.java`, `.md`, `.txt`, etc.).
* **FR-CODE-002 — Jupyter Notebook Import:** The system shall natively parse and import `.ipynb` files.
* **FR-CODE-003 — Code Cell Rendering:** The system shall render notebook code and Markdown cells as structured, editable document objects.
* **FR-CODE-004 — Output Rendering:** The system shall render saved notebook outputs (stdout, rich HTML, SVG, plots, LaTeX) linked to their parent code cells.
* **FR-CODE-005 — Source Preservation:** The system shall preserve raw source code and original `.ipynb` JSON structure.
* **FR-CODE-006 — Code Editing:** Users shall be able to edit imported or newly created code blocks directly on the canvas.
* **FR-CODE-007 — Code Copying:** Users shall be able to copy code block contents to the system clipboard in one click.
* **FR-CODE-008 — Syntax Highlighting:** The system shall provide fast, theme-aware syntax highlighting (`Shiki`) for recognized languages.
* **FR-CODE-009 — Language Identification:** Code blocks shall display and allow switching their programming language badge.
* **FR-CODE-010 — Source Identification:** The system shall track and display code origin metadata (Imported `.ipynb`, Imported File, Manual Block).
* **FR-CODE-011 — Code Positioning:** Users shall be able to freely move and position code blocks on pages.
* **FR-CODE-012 — Code Resizing:** Users shall be able to resize code block containers independently.
* **FR-CODE-013 — Line Numbers:** The system shall support toggling line numbers on code blocks.
* **FR-CODE-014 — Output Copying:** Users shall be able to select and copy text or image outputs from code cells.
* **FR-CODE-015 — Formatting Preservation:** The system shall preserve indentation, font family, and syntax coloring during PDF export.
* **FR-CODE-016 — Independent Note Area:** Users shall be able to place freeform notes, ink, and connectors beside or anchored to code cells.
* **FR-CODE-017 — Multiple Code Blocks:** Users shall be able to place multiple independent code blocks on a single page.
* **FR-CODE-018 — HTML Import:** The system shall support importing sanitized HTML snippets/documents as structured objects.
* **FR-CODE-019 — Editable Notebook Representation:** Imported notebooks shall remain structured, editable cell objects rather than flattened screenshots.
* **FR-CODE-020 — Execution Separation:** Displaying saved `.ipynb` outputs shall work natively without Python; optional live code execution shall run strictly in an isolated, user-triggered local sandbox.

### 3.6 LaTeX Studio (P1 — Core Mathematical Functionality)
#### 3.6.1 Short LaTeX Annotation
* **FR-LTX-001 — Equation Input:** Users shall be able to type or paste individual LaTeX expressions with live preview.
* **FR-LTX-002 — Equation Analysis:** The system shall validate LaTeX syntax in real time and highlight errors without crashing.
* **FR-LTX-003 — Equation Rendering:** The system shall compile valid expressions into crisp scalable vector representations (`KaTeX` / `Typst` / `MathJax`).
* **FR-LTX-004 — SVG Output:** The system shall store and render an SVG representation of each compiled equation.
* **FR-LTX-005 — Source Preservation:** The raw LaTeX string shall remain bound to the SVG object for instant double-click re-editing.
* **FR-LTX-006 — Equation Insertion:** Users shall be able to insert rendered equations anywhere on a page.
* **FR-LTX-007 — Equation Repositioning:** Users shall be able to move equations freely across the canvas.
* **FR-LTX-008 — Equation Resizing:** Users shall be able to scale equations infinitely without pixelation.
* **FR-LTX-009 — Equation Colour:** Users shall be able to customize foreground ink/text colour independently of the LaTeX source.
* **FR-LTX-010 — Background Customization:** Users shall be able to select transparent, solid, or custom RGBA background fills.
* **FR-LTX-011 — Contrast:** The system shall provide contrast-aware styling presets so equations remain legible over dark or dense PDF backgrounds.
* **FR-LTX-012 — Padding:** Users shall be able to adjust internal padding around the rendered equation.
* **FR-LTX-013 — Optional Frame:** Users shall be able to toggle a bounding frame around an equation object.
* **FR-LTX-014 — Frame Customization:** Users shall be able to configure frame stroke colour, thickness, line style, and corner radius.
* **FR-LTX-015 — Independent Appearance:** Styling properties (colour, background, padding, frame) shall persist independently of the raw LaTeX code.

#### 3.6.2 Complete LaTeX Annotation
* **FR-LTX-016 — Complete Document Input:** Users shall be able to import `.tex` files or write multi-page LaTeX/Typst documents.
* **FR-LTX-017 — Complete Document Rendering:** The system shall compile complete documents into print-grade vector pages via bundled `Typst` or local `TeX` distribution.
* **FR-LTX-018 — Preview:** Users shall be able to inspect rendered pages in a split preview modal prior to insertion.
* **FR-LTX-019 — Annotation Insertion:** Users shall be able to embed rendered LaTeX blocks/pages as movable, resizable vector annotation objects.
* **FR-LTX-020 — Page Insertion:** Users shall be able to insert compiled document pages directly into the active project's page sequence.
* **FR-LTX-021 — Insertion Position:** Users shall be able to choose exact target indices for page insertion.
* **FR-LTX-022 — Append:** Users shall be able to append rendered pages to the end of the document.
* **FR-LTX-023 — Before/After Insertion:** Users shall be able to insert rendered pages immediately before or after any selected page.
* **FR-LTX-024 — Page Replacement:** The system shall support replacing selected pages with newly compiled pages upon user confirmation.
* **FR-LTX-025 — PDF Rendering:** Complete LaTeX documents shall export cleanly into vector PDF format.
* **FR-LTX-026 — Source Association:** The `.tex` source code shall remain attached to inserted pages/objects for future recompilation.
* **FR-LTX-027 — Mathematical Fidelity:** The system shall preserve kerning, ligatures, math fonts, and vector paths during rendering and export.

### 3.7 Handwriting and Digital Ink (P1 — Core Creative Functionality)
* **FR-INK-001 — Freehand Handwriting:** The system shall support low-latency (< 8 ms) freehand handwritten strokes.
* **FR-INK-002 — Multiple Writing Styles:** The system shall provide distinct stroke rendering modes for cursive and monoline/print handwriting.
* **FR-INK-003 — Pen Presets:** The system shall include customizable quick-access pen, fountain pen, marker, and pencil presets.
* **FR-INK-004 — Brush Configuration:** Users shall be able to configure nib taper, velocity sensitivity, smoothing, and opacity.
* **FR-INK-005 — Pressure Sensitivity:** The system shall capture Pointer Events API pressure, tiltX, and tiltY from Wacom/Surface/XP-Pen/Linux `libinput` styluses.
* **FR-INK-006 — Stroke Thickness:** Users shall be able to adjust base stroke width dynamically.
* **FR-INK-007 — Stroke Colour:** Users shall be able to configure stroke colour with palette and eyedropper tools.
* **FR-INK-008 — Stroke Movement:** Individual strokes and grouped stroke clusters shall remain selectable, movable, scalable, and recolorable objects.
* **FR-INK-009 — Imported Handwriting Fonts:** The system shall support importing `.ttf`/`.otf` handwriting fonts for hybrid text-ink notes.
* **FR-INK-010 — Personal Handwriting Generation:** The system shall integrate a local stroke-synthesis interface driven by user handwriting profiles.
* **FR-INK-011 — Ink Simulation:** The system shall support physically inspired digital ink rendering shaders/meshes.
* **FR-INK-012 — Natural Ink Distribution:** Realistic ink mode shall simulate:
  * Darker pigment pooling at stroke starts/ends.
  * Velocity- and pressure-driven stroke width modulation.
  * Subtle organic edge micro-variation.
  * Pigment accumulation at stroke self-intersections.
  * Natural baseline and inter-character spacing jitter.
* **FR-INK-013 — Writing Variation:** Synthesized handwriting shall sample multiple glyph variants per character to prevent mechanical uniformity.
* **FR-INK-014 — Optional Handwriting Effects:** Users shall be able to toggle and tune realistic ink effects per brush or layer.
* **FR-INK-015 — Ink Preservation:** Raw vector point arrays (`x, y, pressure, tilt, timestamp`) shall persist losslessly in `.luminar` saves.

### 3.8 Handwriting Capture and Personalization (P2 — Advanced Functionality)
* **FR-HWR-001 — Handwriting Sample Import:** Users shall be able to import PNG/JPEG/PDF scans of handwritten sample sheets.
* **FR-HWR-002 — Handwriting Capture:** The system shall provide an in-app calibration sheet canvas for direct stylus capture.
* **FR-HWR-003 — Character Analysis:** The system shall segment and extract glyph geometry, aspect ratios, and ascender/descender metrics.
* **FR-HWR-004 — Stroke Analysis:** The system shall extract stroke ordering, curvature velocity, and pressure profiles.
* **FR-HWR-005 — Cursive Analysis:** The system shall model entry/exit ligature anchors between consecutive characters.
* **FR-HWR-006 — Spacing Analysis:** The system shall measure slant angle, baseline drift, kerning, and word spacing distributions.
* **FR-HWR-007 — Personal Profile:** The system shall store user handwriting profiles locally as portable `.lumfont` / ONNX parameter files.
* **FR-HWR-008 — Profile Improvement:** Users shall be able to append new writing samples to refine an existing profile incrementally.
* **FR-HWR-009 — Text Generation:** Users shall be able to convert typed text into editable vector ink strokes matching a chosen profile.
* **FR-HWR-010 — Training Control:** Profile fitting/training shall run strictly when explicitly started by the user.
* **FR-HWR-011 — Offline Operation:** All sample analysis and stroke synthesis shall execute 100% locally on CPU/GPU.
* **FR-HWR-012 — Training Modes:** The system shall support separate profile models for print/monoline and connected cursive styles.

### 3.9 Drawing and Intelligent Shape Correction (P1/P2 — Drawing Functionality)
* **FR-DRW-001 — Freehand Drawing:** The system shall support smooth vector freehand drawing.
* **FR-DRW-002 — Automatic Line Correction:** The system shall detect intended straight lines (e.g., hold-at-end gesture or assist mode) and snap to clean geometric segments.
* **FR-DRW-003 — Shape Recognition:** The system shall recognize circles, ellipses, rectangles, triangles, arrows, and closed polygons.
* **FR-DRW-004 — Shape Refinement:** Recognized sketches shall convert into parametric vector shapes with editable control points.
* **FR-DRW-005 — Curve Correction:** The system shall fit smooth cubic Bezier splines to rough curved strokes while preserving inflection points.
* **FR-DRW-006 — Stroke Stabilization:** The system shall provide configurable real-time input smoothing (One-Euro / Kalman filter) to eliminate hand tremor.
* **FR-DRW-007 — Diagram Correction:** The system shall support auto-aligning and spacing multi-shape flowcharts and diagrams.
* **FR-DRW-008 — Automatic Alignment:** The system shall display smart magnetic alignment guides and edge/center snapping.
* **FR-DRW-009 — Perspective Assistance:** The system shall provide optional 1-point, 2-point, and isometric grid/vanishing-point snapping guides.
* **FR-DRW-010 — Manual Mode:** Users shall be able to disable all geometric correction for pure raw drawing.
* **FR-DRW-011 — Assisted Mode:** The system shall offer non-intrusive ghost previews of recognized shapes for one-click acceptance.
* **FR-DRW-012 — Intelligent Mode:** The system shall support configurable automatic shape snapping on stroke completion.
* **FR-DRW-013 — User Control:** Users shall be able to accept, reject, or revert any shape correction with a single shortcut (`Ctrl+Z` / toggle).
* **FR-DRW-014 — Original Preservation:** The raw freehand stroke path shall be retained in history so corrections are non-destructive.
* **FR-DRW-015 — Correction Freedom:** Zero geometric alterations shall occur when Manual Mode is active.

### 3.10 Image and Vector Graphics (P1 — Core Creative Functionality)
* **FR-IMG-001 — Image Import:** The system shall support importing PNG, JPEG, WebP, and BMP images.
* **FR-IMG-002 — Image Manipulation:** Users shall be able to crop, adjust opacity, brightness/contrast, and flip imported images non-destructively.
* **FR-IMG-003 — Image Positioning:** Users shall be able to position images freely on any layer.
* **FR-IMG-004 — Image Resizing:** Users shall be able to resize images with high-quality Lanczos/bilinear filtering.
* **FR-IMG-005 — Image Transformation:** The system shall support rotation, scaling, and non-destructive bounding-box clipping.
* **FR-IMG-006 — SVG Conversion:** The system shall convert supported raster images/sketches into multi-layer vector SVGs locally via `vtracer`.
* **FR-IMG-007 — Vector Insertion:** Users shall be able to import and insert external `.svg` files directly onto the canvas.
* **FR-IMG-008 — Vector Editing:** Users shall be able to recolor fills/strokes and ungroup/edit compatible SVG elements.
* **FR-IMG-009 — Vector Scaling:** SVG objects shall render crisply at any zoom level via resolution-independent vector/tile rasterization.
* **FR-IMG-010 — Vector Positioning:** Users shall be able to move, rotate, and layer SVG objects independently.
* **FR-IMG-011 — Decorative SVG Assets:** The system shall include built-in vector callouts, sticky badges, bookmarks, arrows, and mathematical symbols.
* **FR-IMG-012 — Transparency:** Alpha channels in PNG/WebP and SVG opacity attributes shall be preserved during rendering and PDF export.
* **FR-IMG-013 — Original Image Preservation:** Original imported image binaries shall remain untouched inside `.luminar` archives alongside non-destructive edit parameters.

### 3.11 Smart Connectors and Annotation Nodes (P1 — Core Annotation Functionality)
* **FR-CON-001 — Annotation Nodes:** Users shall be able to create structured sticky/callout annotation nodes on the canvas.
* **FR-CON-002 — Node Text:** Users shall be able to enter formatted text, inline LaTeX, or checklists inside annotation nodes.
* **FR-CON-003 — Node Movement:** Users shall be able to drag and reposition nodes freely.
* **FR-CON-004 — Flexible Connectors:** Users shall be able to draw logical connector lines linking any two objects or nodes.
* **FR-CON-005 — Curved Connectors:** The system shall support straight, orthogonal (elbow), and smooth cubic Bezier connectors.
* **FR-CON-006 — Connector Customization:** Users shall be able to configure connector stroke colour, width, dash pattern, and label text.
* **FR-CON-007 — Multiple Connections:** Any object or node shall support multiple incoming and outgoing connectors.
* **FR-CON-008 — Directional Indicators:** Users shall be able to configure start/end arrowheads, dots, diamonds, or bidirectional markers.
* **FR-CON-009 — Connection Preservation:** Moving, resizing, or rotating connected objects shall dynamically recompute connector anchor endpoints in real time.
* **FR-CON-010 — Object Anchoring:** Users shall be able to anchor marginalia notes directly to specific PDF paragraphs, code cells, or equations.
* **FR-CON-011 — Anchored Comments:** Users shall be able to attach collapsible threaded comments to selected text or regions.
* **FR-CON-012 — Highlight Regions:** Users shall be able to create resizable translucent highlight zones with custom borders.
* **FR-CON-013 — Frames:** The system shall support named visual frames that group and move enclosed objects together.
* **FR-CON-014 — Numbered References:** The system shall support auto-incrementing numbered callout pins (`1, 2, 3...`) linked to footnotes or sidebars.
* **FR-CON-015 — Connector Editing:** Users shall be able to drag Bezier control handles, reroute endpoints, and restyle existing connectors.
* **FR-CON-016 — Connection Recovery:** All object-to-object graph edges (`source_id`, `target_id`, `anchor_uv`) shall persist and restore cleanly on reopen.

### 3.12 Creative Tools and Reusable Components (P2 — Extensible Functionality)
* **FR-CRT-001 — Custom Brushes:** Users shall be able to create, tune, and save custom brush definitions.
* **FR-CRT-002 — Custom Tools:** Users shall be able to save composite tool configurations (e.g., "Red Theorem Box + Auto-Number").
* **FR-CRT-003 — Custom Assets:** Users shall be able to group any selection of ink, SVG, LaTeX, and nodes into a reusable asset.
* **FR-CRT-004 — Custom Presets:** Users shall be able to store colour palettes, stroke styles, and equation frames as presets.
* **FR-CRT-005 — Asset Import:** Users shall be able to import external `.lumasset` bundles from local disk.
* **FR-CRT-006 — Asset Reuse:** Saved assets shall appear in a searchable local asset drawer for instant drag-and-drop onto any document.
* **FR-CRT-007 — Asset Organization:** Users shall be able to tag, categorize, and search custom tools and assets.
* **FR-CRT-008 — Shareable Components:** Users shall be able to export custom brushes, templates, and asset packs as self-contained `.lumasset` files.
* **FR-CRT-009 — Optional Functionality:** Users shall be able to toggle custom toolbars and extension packs on or off per workspace.

### 3.13 Optional AI and Intelligent Objects (P3 — Research & Future Expansion)
* **FR-AI-001 — Optional AI Architecture:** All AI capabilities shall reside in Ring 4 as strictly optional, decoupled plugins.
* **FR-AI-002 — Local Execution:** AI inference and training shall run locally via ONNX Runtime (`ort`) or optional local Python worker.
* **FR-AI-003 — Offline Operation:** Zero external cloud API calls shall be required or initiated by default.
* **FR-AI-004 — Ready-Made Models:** Users shall be able to load compatible local `.onnx` / `.safetensors` models manually.
* **FR-AI-005 — Specialized Models:** The architecture shall support task-specific lightweight models (e.g., handwriting style, diagram cleanup, local OCR).
* **FR-AI-006 — User-Controlled Training:** Model adaptation/training shall execute only when explicitly triggered and monitored by the user.
* **FR-AI-007 — Training Completion:** Users shall be able to save trained checkpoints locally with version metadata.
* **FR-AI-008 — Model Freezing:** Users shall be able to freeze trained models into read-only inference artifacts.
* **FR-AI-009 — Model Replacement:** Models shall adhere to versioned IPC schemas so models can be swapped without modifying Ring 1–3 code.
* **FR-AI-010 — Model Selection:** Users shall be able to select which local model handles a supported task or disable AI entirely.
* **FR-AI-011 — Resource Management:** AI workers shall unload or idle at 0% GPU/CPU when not actively executing a user task.
* **FR-AI-012 — Model Reports:** The system shall optionally display local training loss, inference latency, and memory usage metrics.
* **FR-AI-013 — Experimental Architectures:** Ring 4 IPC shall support plugging in experimental low-compute or spiking/neuro-symbolic models.
* **FR-AI-014 — Intelligent Objects:** Long-term support for stateful canvas objects binding visual appearance, local memory, and optional model inference.
* **FR-AI-015 — Object Portability:** Intelligent objects and their weights/configs shall be exportable as portable `.lumobj` bundles.
* **FR-AI-016 — AI Independence:** Disabling or removing Ring 4 shall leave Rings 1–3 100% functional with zero degraded core editing.

### 3.14 Local Storage and Project Persistence (P0 — Foundation)
* **FR-STO-001 — Local Storage:** Projects shall save to any user-specified local directory on Windows or Linux.
* **FR-STO-002 — Existing Directory Access:** Users shall be able to open files directly from OS file managers or command-line arguments.
* **FR-STO-003 — Project Representation:** Projects shall be stored as atomic **`.luminar`** archives (ZIP/SQLite container with `manifest.json`, `scene.db`, `wal.log`, and `/assets/`).
* **FR-STO-004 — Asset Persistence:** Embedded PDFs, images, SVGs, code blocks, LaTeX sources, and ink strokes shall be self-contained inside `.luminar`.
* **FR-STO-005 — Project Recovery:** Write-Ahead Logging (`.wal`) shall automatically recover unsaved edits after power loss or unexpected termination.
* **FR-STO-006 — No Mandatory Cloud Account:** Zero login, registration, or online activation is required.
* **FR-STO-007 — No Proprietary Storage Lock-In:** Standard JSON/SQLite schemas and unmodified source assets inside `.luminar` remain inspectable using standard tools.
* **FR-STO-008 — Version History:** The system shall support named local checkpoints and delta snapshots inside the project container.
* **FR-STO-009 — Separate Export Destination:** Exporting to PDF/SVG/PNG shall prompt independently without altering the `.luminar` save path.
* **FR-STO-010 — Reopen Integrity:** Reopening any `.luminar` file shall deterministically reconstruct the exact scene graph and viewport state.

### 3.15 Import and Export Requirements
| ID | Requirement | Priority |
| :--- | :--- | :--- |
| **FR-IO-001** | Import PDF files non-destructively (`PDFium`). | P0 |
| **FR-IO-002** | Import sanitized HTML files as structured objects. | P1 |
| **FR-IO-003** | Import PNG images with alpha transparency. | P1 |
| **FR-IO-004** | Import JPEG/WebP images. | P1 |
| **FR-IO-005** | Import SVG vector graphics cleanly. | P1 |
| **FR-IO-006** | Import plain TXT files. | P1 |
| **FR-IO-007** | Import Markdown (`.md`) files. | P1 |
| **FR-IO-008** | Import Jupyter Notebook (`.ipynb`) files with cells and outputs. | P0 |
| **FR-IO-009** | Import LaTeX (`.tex`) files for inline or full-document rendering. | P1 |
| **FR-IO-010** | Export finished multi-layered documents as standard PDFs (`lopdf`). | P0 |
| **FR-IO-011** | Preserve typography, syntax highlighting, and object styling on export. | P0 |
| **FR-IO-012** | Preserve vector paths (ink, SVG, LaTeX, connectors) in exported PDFs. | P1 |
| **FR-IO-013** | Preserve exact page dimensions, margins, and orientations on export. | P0 |
| **FR-IO-014** | Keep `.luminar` editable project data completely separate from exported PDFs. | P0 |

---

## 4. External Interface Requirements

### 4.1 User Interface
* **IR-UI-001:** Native desktop window via Tauri v2 (`WebView2` on Windows, `WebKitGTK` on Linux) with custom frameless/minimal titlebar option.
* **IR-UI-002:** Contextual floating/docked toolbar updating in `< 1 ms` based on `toolMachine.ts` state.
* **IR-UI-003:** Multi-page / infinite-canvas viewport with smooth pinch/wheel zoom (`10%` to `1600%`) and minimap navigation.
* **IR-UI-004:** Collapsible Layer Manager panel supporting drag-reorder, visibility eyes, and lock toggles.
* **IR-UI-005:** Bounding-box selection handles supporting 8-point resize, rotation handle, and smart snapping guides.
* **IR-UI-006:** Distraction-free Zen mode (`Tab` / `F11`) hiding all chrome except the active canvas.
* **IR-UI-007:** Immediate visual feedback for pen strokes, snapping, selection, and background save indicators.
* **IR-UI-008:** Consistent keyboard shortcuts and interaction patterns across Windows and Linux (`Ctrl`/`Super` normalized).

### 4.2 Filesystem Interface
* Native OS file dialogs (`tauri-plugin-dialog`) and drag-and-drop file ingestion for `.luminar`, `.pdf`, `.ipynb`, `.tex`, `.md`, `.txt`, `.html`, `.svg`, `.png`, `.jpg`, `.lumasset`, and local `.onnx` models.

### 4.3 Input Device Interface
* Full support for Keyboard shortcuts, Mouse (wheel zoom, middle-drag pan), Touch gestures, and Stylus/Pen tablets via W3C Pointer Events (`pointerrawupdate` for sub-frame ink polling, pressure, tilt, and barrel buttons) on both Windows Ink and Linux `libinput`/Wayland/X11.

### 4.4 Clipboard Interface
* Bi-directional OS clipboard integration (`tauri-plugin-clipboard-manager`) supporting plain text, syntax-highlighted code, LaTeX source, SVG markup, raster images, and internal scene-graph object cloning (`Ctrl+C` / `Ctrl+V`).

---

## 5. Non-Functional Requirements

### 5.1 Performance
* **NFR-PER-001 (Cold Startup):** Application window and interactive canvas shall launch in **< 150 ms** on warm cache and **< 400 ms** cold boot.
* **NFR-PER-002 (Dirty-Rect & Spatial Culling):** Moving, drawing, or resizing objects shall only redraw intersecting R-Tree viewport regions, never re-rendering unchanged pages.
* **NFR-PER-003 (Frame Rate):** Pan, zoom, and freehand ink drawing shall sustain **60–120 FPS** (`< 8.3 ms` frame budget) with 10,000+ ink strokes on canvas.
* **NFR-PER-004 (Non-Blocking I/O):** PDF tile rasterization, OCR, LaTeX compilation, and PDF export shall run on Rust async worker threads without blocking UI frames.
* **NFR-PER-005 (AI Isolation):** Ring 4 AI processes shall never cause UI frame drops or audio/input stutter.
* **NFR-PER-006 (Large Document Streaming):** 500+ page PDFs shall stream visible page tiles on demand with LRU cache eviction.
* **NFR-PER-007 (Memory Footprint):** Idle application RAM usage shall remain **< 85 MB** (excluding large loaded PDFs).

### 5.2 Reliability & Closed-Loop Fault Tolerance
* **NFR-REL-001 (Atomic Persistence):** Project saves shall write to a temporary file and atomically rename, preventing partial writes.
* **NFR-REL-002 (Error Isolation):** Malformed SVGs, invalid LaTeX, or corrupt `.ipynb` cells shall render an isolated inline warning badge without crashing the canvas.
* **NFR-REL-003 (WAL Crash Recovery):** Unsaved changes shall replay cleanly from the `.wal` journal upon restart after any crash.
* **NFR-REL-004 (Graceful Warnings):** Unsupported file formats shall display a non-blocking toast notification.
* **NFR-REL-005 (Source Immutability):** Imported PDFs and images shall be checksum-verified (`SHA-256`) and never overwritten in place.
* **NFR-REL-006 (Self-Healing Watchdog):** Hung background workers (> 2000 ms) shall be automatically terminated and respawned by `supervisor.rs` without modal error popups.

### 5.3 Usability
* **NFR-USA-001:** Intuitive single-click tool switching and direct on-canvas object manipulation.
* **NFR-USA-002:** Common actions (pen, eraser, highlight, LaTeX, undo, export) accessible via single-key shortcuts.
* **NFR-USA-003:** Progressive disclosure of advanced settings via contextual panels.
* **NFR-USA-004:** Explicit manual toggles for shape assist, ink simulation, and AI features.
* **NFR-USA-005:** Actionable, human-readable inline diagnostics for LaTeX or import errors.
* **NFR-USA-006:** Unified inspector controls for X/Y, width/height, rotation, opacity, and styling.

### 5.4 Maintainability
* **NFR-MAI-001:** Strict 4-ring modular architecture (`core`, `engines`, `ai_sandbox`, `canvas/UI`).
* **NFR-MAI-002:** Zero circular dependencies between feature engines.
* **NFR-MAI-003:** Document engine (`Ring 1`) has zero compile-time dependency on AI crates (`Ring 4`).
* **NFR-MAI-004:** New import/export formats implement a standard Rust `DocumentCodec` trait.
* **NFR-MAI-005:** Unit and integration tests cover core Rust engines (`cargo test`) and TypeScript state/canvas math (`vitest`).
* **NFR-MAI-006:** All Rust ↔ TypeScript IPC commands are strictly typed and documented in `ARCHITECTURE.md`.

### 5.5 Portability
* **NFR-POR-001:** Zero Windows-only Win32 APIs in core logic; all filesystem/path handling uses `std::path::PathBuf` and Tauri cross-platform APIs.
* **NFR-POR-002:** Native builds supported for both **Windows (MSVC/WebView2)** and **Linux (GTK/WebKitGTK)**.
* **NFR-POR-003:** `.luminar` project files are 100% binary-compatible across Windows and Linux machines.

### 5.6 Security and Privacy
* **NFR-SEC-001:** Zero network sockets opened by core application modules.
* **NFR-SEC-002:** All documents, WAL journals, and handwriting profiles remain strictly on local disk.
* **NFR-SEC-003:** Zero telemetry, crash-reporting uploads, or background analytics.
* **NFR-SEC-004:** Imported HTML and SVG content is sanitized against script injection before WebView rendering.
* **NFR-SEC-005:** Optional Python notebook execution runs in a restricted subprocess with explicit user confirmation and timeout limits.
* **NFR-SEC-006:** User handwriting datasets and trained models never leave the local machine.
* **NFR-SEC-007:** Tauri Content Security Policy (`CSP`) blocks unauthorized external network requests.

### 5.7 Resource Efficiency
* **NFR-RES-001:** Zero background model training unless explicitly initiated by the user.
* **NFR-RES-002:** Inference and training run on separate, user-capped thread pools.
* **NFR-RES-003:** Full core functionality runs on CPU + integrated GPU without requiring CUDA/discrete GPUs.
* **NFR-RES-004:** Heavy engines (OCR, `vtracer`, ONNX) lazy-load into memory only when invoked.
* **NFR-RES-005:** Identical inserted images/assets are deduplicated via `SHA-256` content-addressable storage inside `.luminar`.

---

## 6. Data Requirements

### 6.1 Document Data Model
Every `.luminar` project maintains a hierarchical scene graph:
* `DocumentManifest`: ID, title, version, created/modified timestamps, page ID list, global settings.
* `PageNode`: Page ID, index, width/height (pt), orientation, background style, optional base PDF page reference, ordered Layer ID list.
* `LayerNode`: Layer ID, name, z-index, visible flag, locked flag, opacity, ordered Object ID list.
* `SceneObject` (Polymorphic Tagged Union): `TextObject`, `CodeObject`, `LatexObject`, `ImageObject`, `SvgObject`, `InkStrokeObject`, `AnnotationNodeObject`, `ConnectorObject`, `FrameObject`, `IntelligentObject`.

### 6.2 Object Properties
| Property | Type / Description |
| :--- | :--- |
| `id` | UUIDv7 unique object identifier |
| `kind` | Discriminated object type (`text`, `code`, `latex`, `image`, `svg`, `ink`, `node`, `connector`, `frame`, `ai_obj`) |
| `transform` | `{ x: f64, y: f64, width: f64, height: f64, rotation: f64, scale_x: f64, scale_y: f64 }` |
| `layer_id` | Parent `LayerNode` UUID |
| `visible` | `bool` |
| `locked` | `bool` |
| `source` | Original raw content or `SHA-256` asset hash (immutable) |
| `style` | Fill, stroke, colour, padding, corner radius, opacity, font/brush preset |
| `connections` | Array of connected `ConnectorObject` IDs and normalized anchor points `(u, v)` |

### 6.3 Project Persistence (`.luminar` Package)
```text
project_name.luminar (Standard ZIP archive, uncompressed/fast-deflate)
├── manifest.json          # Document metadata, page order, layer hierarchy, object graph
├── wal.bin                # Binary Write-Ahead Log for sub-millisecond crash recovery
├── history/               # Compressed command-pattern undo/redo snapshots
└── assets/                # Content-addressed (SHA-256) immutable original PDFs, PNGs, SVGs, .ipynb

