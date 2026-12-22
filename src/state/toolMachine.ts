export type ToolId =
  | "select"
  | "pen"
  | "highlighter"
  | "eraser"
  | "text"
  | "code"
  | "latex"
  | "shape"
  | "connector"
  | "node"
  | "frame"
  | "pan";

export type ShapeAssistMode = "manual" | "assisted" | "intelligent";

export type InkStyleMode = "monoline" | "cursive" | "fountain" | "marker" | "pencil";

export interface BrushConfig {
  presetId: string;
  styleMode: InkStyleMode;
  color: string;
  baseWidthPt: number;
  opacity: number;
  realisticInk: boolean;
  stabilization: number; // 0.0 (raw) to 1.0 (heavy One-Euro smoothing)
}

export interface ConnectorConfig {
  routing: "straight" | "bezier" | "orthogonal";
  strokeColor: string;
  strokeWidthPt: number;
  dashed: boolean;
  startMarker: "none" | "arrow" | "dot" | "diamond";
  endMarker: "none" | "arrow" | "dot" | "diamond";
}

export interface ToolMachineSnapshot {
  activeTool: ToolId;
  previousTool: ToolId;
  isTemporaryPanning: boolean;
  shapeAssistMode: ShapeAssistMode;
  snapToGrid: boolean;
  snapToGuides: boolean;
  gridSizePt: number;
  brush: BrushConfig;
  highlighter: BrushConfig;
  connector: ConnectorConfig;
  eraserRadiusPt: number;
  eraserMode: "stroke" | "point";
}

type Listener = (snapshot: ToolMachineSnapshot) => void;

/**
 * Ultra-fast (< 1ms) deterministic state machine governing pointer routing,
 * tool transitions, brush presets, and keyboard modifier overrides.
 */
class ToolStateMachine {
  private state: ToolMachineSnapshot;
  private listeners: Set<Listener> = new Set();

  constructor() {
    this.state = {
      activeTool: "select",
      previousTool: "select",
      isTemporaryPanning: false,
      shapeAssistMode: "assisted",
      snapToGrid: false,
      snapToGuides: true,
      gridSizePt: 16,
      brush: {
        presetId: "fountain-obsidian",
        styleMode: "fountain",
        color: "#0f172a",
        baseWidthPt: 2.2,
        opacity: 1.0,
        realisticInk: true,
        stabilization: 0.45,
      },
      highlighter: {
        presetId: "highlighter-amber",
        styleMode: "marker",
        color: "#facc15",
        baseWidthPt: 14.0,
        opacity: 0.38,
        realisticInk: false,
        stabilization: 0.6,
      },
      connector: {
        routing: "bezier",
        strokeColor: "#3b82f6",
        strokeWidthPt: 2.0,
        dashed: false,
        startMarker: "none",
        endMarker: "arrow",
      },
      eraserRadiusPt: 12.0,
      eraserMode: "stroke",
    };
  }

  public getSnapshot(): ToolMachineSnapshot {
    return this.state;
  }

  public subscribe(listener: Listener): () => void {
    this.listeners.add(listener);
    return () => {
      this.listeners.delete(listener);
    };
  }

  private emit(): void {
    for (const listener of this.listeners) {
      listener(this.state);
    }
  }

  public setTool(nextTool: ToolId): void {
    if (this.state.activeTool === nextTool && !this.state.isTemporaryPanning) {
      return;
    }
    this.state = {
      ...this.state,
      previousTool: this.state.activeTool,
      activeTool: nextTool,
      isTemporaryPanning: false,
    };
    this.emit();
  }

  /**
   * Engaged while holding Spacebar or Middle Mouse Button; restores prior tool on release.
   */
  public beginTemporaryPan(): void {
    if (this.state.isTemporaryPanning || this.state.activeTool === "pan") return;
    this.state = {
      ...this.state,
      previousTool: this.state.activeTool,
      activeTool: "pan",
      isTemporaryPanning: true,
    };
    this.emit();
  }

  public endTemporaryPan(): void {
    if (!this.state.isTemporaryPanning) return;
    this.state = {
      ...this.state,
      activeTool: this.state.previousTool,
      isTemporaryPanning: false,
    };
    this.emit();
  }

  public setShapeAssistMode(mode: ShapeAssistMode): void {
    this.state = { ...this.state, shapeAssistMode: mode };
    this.emit();
  }

  public updateBrush(partial: Partial<BrushConfig>): void {
    this.state = {
      ...this.state,
      brush: { ...this.state.brush, ...partial },
    };
    this.emit();
  }

  public updateHighlighter(partial: Partial<BrushConfig>): void {
    this.state = {
      ...this.state,
      highlighter: { ...this.state.highlighter, ...partial },
    };
    this.emit();
  }

  public updateConnector(partial: Partial<ConnectorConfig>): void {
    this.state = {
      ...this.state,
      connector: { ...this.state.connector, ...partial },
    };
    this.emit();
  }

  public setEraser(radiusPt: number, mode?: "stroke" | "point"): void {
    this.state = {
      ...this.state,
      eraserRadiusPt: Math.max(2, Math.min(96, radiusPt)),
      eraserMode: mode ?? this.state.eraserMode,
    };
    this.emit();
  }

  public toggleSnapToGuides(): void {
    this.state = { ...this.state, snapToGuides: !this.state.snapToGuides };
    this.emit();
  }

  public toggleSnapToGrid(): void {
    this.state = { ...this.state, snapToGrid: !this.state.snapToGrid };
    this.emit();
  }

  /**
   * Single-key shortcut handler (NFR-USA-002) when no text input is focused.
   */
  public handleKeyShortcut(key: string): boolean {
    switch (key.toLowerCase()) {
      case "v":
        this.setTool("select");
        return true;
      case "p":
        this.setTool("pen");
        return true;
      case "h":
        this.setTool("highlighter");
        return true;
      case "e":
        this.setTool("eraser");
        return true;
      case "t":
        this.setTool("text");
        return true;
      case "k":
        this.setTool("code");
        return true;
      case "m":
        this.setTool("latex");
        return true;
      case "c":
        this.setTool("connector");
        return true;
      case "s":
        this.setTool("shape");
        return true;
      case "n":
        this.setTool("node");
        return true;
      case "f":
        this.setTool("frame");
        return true;
      default:
        return false;
    }
  }
}

export const toolMachine = new ToolStateMachine();

