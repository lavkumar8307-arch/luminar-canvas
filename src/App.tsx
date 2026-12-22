import React, { useEffect, useMemo, useRef } from "react";
import ContextualToolbar from "./components/ContextualToolbar";
import LayerPanel from "./components/LayerPanel";
import LatexStudioModal from "./components/LatexStudioModal";
import CodeCellWidget from "./components/CodeCellWidget";
import { ViewportEngine } from "./canvas/ViewportEngine";
import { useLuminarStore, type SceneObject } from "./state/store";

type CodeSceneObject = Extract<SceneObject, { kind: "code" }>;

const PAGE_GAP_PT = 28;

export default function App() {
  const viewportRef = useRef<HTMLDivElement | null>(null);
  const engineRef = useRef<ViewportEngine | null>(null);

  const manifest = useLuminarStore((s) => s.manifest);
  const selectedObjectIds = useLuminarStore((s) => s.selectedObjectIds);
  const camera = useLuminarStore((s) => s.camera);
  const zenMode = useLuminarStore((s) => s.zenMode);
  const layerPanelOpen = useLuminarStore((s) => s.layerPanelOpen);
  const latexModalOpen = useLuminarStore((s) => s.latexModalOpen);
  const toastMessage = useLuminarStore((s) => s.toastMessage);
  const createDocument = useLuminarStore((s) => s.createDocument);
  const selectObjects = useLuminarStore((s) => s.selectObjects);

  useEffect(() => {
    if (!manifest) {
      void createDocument("Untitled Notebook");
    }
  }, [manifest, createDocument]);

  useEffect(() => {
    const el = viewportRef.current;
    if (!el) return;
    const engine = new ViewportEngine(el, { wheelMode: "pan" });
    engineRef.current = engine;
    useLuminarStore.getState().setExportPdfHandler(() => engine.exportDocumentAsPdf());
    return () => {
      useLuminarStore.getState().setExportPdfHandler(null);
      engine.dispose();
      engineRef.current = null;
    };
  }, []);

  const positionedCodeObjects = useMemo(() => {
    if (!manifest) return [];
    const result: Array<{ obj: CodeSceneObject; worldX: number; worldY: number }> = [];
    let cursorY = 0;

    for (const pageId of manifest.pageOrder) {
      const page = manifest.pages[pageId];
      if (!page) continue;
      const pageWorldX = -page.widthPt / 2;
      const pageWorldY = cursorY;

      for (const layerId of page.layerOrder) {
        const layer = manifest.layers[layerId];
        if (!layer || !layer.visible) continue;
        for (const objId of layer.objectOrder) {
          const obj = manifest.objects[objId];
          if (obj && obj.kind === "code" && obj.visible) {
            result.push({
              obj,
              worldX: pageWorldX + obj.transform.x,
              worldY: pageWorldY + obj.transform.y,
            });
          }
        }
      }

      cursorY += page.heightPt + PAGE_GAP_PT;
    }

    return result;
  }, [manifest]);

  return (
    <div className="relative flex h-screen w-screen flex-col overflow-hidden bg-[var(--bg-canvas)] text-[var(--text-primary)] select-none">
      {!zenMode && <ContextualToolbar />}

      <div className="relative flex flex-1 overflow-hidden">
        <main className="relative flex-1 overflow-hidden">
          <div ref={viewportRef} className="h-full w-full" />

          <div
            className="pointer-events-none absolute inset-0 origin-top-left"
            style={{
              transform: `translate(${camera.panX}px, ${camera.panY}px) scale(${camera.zoom})`,
            }}
          >
            {positionedCodeObjects.map(({ obj, worldX, worldY }) => (
              <div
                key={obj.id}
                className="pointer-events-auto absolute"
                style={{
                  left: worldX,
                  top: worldY,
                  width: obj.transform.width,
                  minHeight: obj.transform.height,
                  transform: obj.transform.rotationDeg
                    ? `rotate(${obj.transform.rotationDeg}deg)`
                    : undefined,
                }}
              >
                <CodeCellWidget
                  obj={obj}
                  selected={selectedObjectIds.includes(obj.id)}
                  onSelect={(id) => selectObjects([id], false)}
                />
              </div>
            ))}
          </div>

          {toastMessage && (
            <div className="pointer-events-none fixed bottom-5 left-1/2 z-50 -translate-x-1/2 rounded-lg border border-white/15 bg-slate-900/90 px-4 py-2 text-xs font-medium text-slate-100 shadow-lg backdrop-blur">
              {toastMessage}
            </div>
          )}
        </main>

        {!zenMode && layerPanelOpen && <LayerPanel />}
      </div>

      {latexModalOpen && <LatexStudioModal />}
    </div>
  );
}

