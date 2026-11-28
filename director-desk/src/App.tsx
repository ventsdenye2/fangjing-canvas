import "./styles/index.css";
import { useEffect, useRef, useState } from "react";
import { X } from "lucide-react";
import { DirectorDeskShell } from "./app/layout/DirectorDeskShell";
import { DirectorCanvas } from "./editor/canvas/DirectorCanvas";
import { initDirectorDeskHostBridge } from "./editor/io/hostBridge";
import { createStudioSync, setCurrentStudioSync, type StudioSyncState } from "./editor/io/studioSync";
import { notifyVoxelError, startVoxelStudio, traverseStudioHistory, useVoxelStudio } from "./editor/io/voxelStudio";
import { useDirectorStore } from "./editor/store/directorStore";

function isEditableShortcutTarget(target: EventTarget | null) {
  if (!(target instanceof HTMLElement)) return false;

  return target.isContentEditable || ["INPUT", "TEXTAREA", "SELECT"].includes(target.tagName);
}

export default function App() {
  const viewMode = useDirectorStore((state) => state.viewMode);
  const setViewMode = useDirectorStore((state) => state.setViewMode);
  const [studioStatus, setStudioStatus] = useState<StudioSyncState | null>(null);
  const sync = useRef<ReturnType<typeof createStudioSync> | null>(null);

  useEffect(() => {
    const session = createStudioSync(initDirectorDeskHostBridge(), setStudioStatus);
    sync.current = session;
    setCurrentStudioSync(session);
    let stopVoxels: (() => void) | undefined;
    const notifyReady = () => {
      if (sync.current !== session) return;
      if (session.directorId) stopVoxels = startVoxelStudio(session.directorId);
      window.parent?.postMessage({ type: "storyai:director-desk-ready" }, window.location.origin);
    };
    if (session.scoped) void session.open.then(notifyReady, notifyReady);
    else notifyReady();
    return () => {
      sync.current = null;
      setCurrentStudioSync(undefined);
      stopVoxels?.();
      session.stop();
    };
  }, []);

  async function handleClose() {
    if (sync.current && !await sync.current.flush()) return;
    window.parent?.postMessage({ type: "storyai:director-desk-close" }, window.location.origin);
  }

  useEffect(() => {
    function handleKeyDown(event: KeyboardEvent) {
      if (event.defaultPrevented || isEditableShortcutTarget(event.target)) return;
      if (!event.metaKey && !event.ctrlKey) return;

      const key = event.key.toLowerCase();
      if (key === "c") {
        event.preventDefault();
        useDirectorStore.getState().copySelectedObjects();
        return;
      }

      if (key === "v") {
        event.preventDefault();
        useDirectorStore.getState().pasteClipboardObjects();
        return;
      }

      if (key === "z" || key === "y") {
        event.preventDefault();
        if (useVoxelStudio.getState().directorId) {
          void traverseStudioHistory(key === "y" || event.shiftKey ? "history.redo" : "history.undo").catch(notifyVoxelError);
        } else if (key === "z" && !event.shiftKey) useDirectorStore.getState().undo();
      }
    }

    window.addEventListener("keydown", handleKeyDown);

    return () => {
      window.removeEventListener("keydown", handleKeyDown);
    };
  }, []);

  return (
    <div className="app-shell">
      <header className="top-bar">
        <div className="top-bar-left">
          <h1 className="top-bar-title">3D导演台</h1>
        </div>
        <div className="top-bar-center">
          <div className="mode-toggle ui-segmented" role="group" aria-label="视角切换">
            <button
              className={`mode-toggle-button ui-segmented-item ${viewMode === "director" ? "ui-segmented-item-active" : ""}`}
              aria-pressed={viewMode === "director"}
              type="button"
              onClick={() => setViewMode("director")}
            >
              导演视角
            </button>
            <button
              className={`mode-toggle-button ui-segmented-item ${viewMode === "camera" ? "ui-segmented-item-active" : ""}`}
              aria-pressed={viewMode === "camera"}
              type="button"
              onClick={() => setViewMode("camera")}
            >
              机位视角
            </button>
          </div>
        </div>
        <div className="top-bar-actions">
          {studioStatus === "conflict" ? (
            <button type="button" className="studio-sync-action" title="共享项目已修改，载入后会替换当前未保存的修改" onClick={() => void sync.current?.reload()}>载入共享版本</button>
          ) : studioStatus === "offline" ? (
            <button type="button" className="studio-sync-action" onClick={() => void sync.current?.flush()}>保存失败 · 重试</button>
          ) : studioStatus === "loading" || studioStatus === "saving" ? (
            <span className="studio-sync-status" role="status">{studioStatus === "loading" ? "正在读取…" : "正在保存…"}</span>
          ) : null}
          <button
            className="top-bar-action-button"
            type="button"
            aria-label="关闭"
            title="关闭"
            onClick={handleClose}
          >
            <X aria-hidden="true" size={16} strokeWidth={1.8} />
          </button>
        </div>
      </header>
      <DirectorDeskShell>
        <DirectorCanvas />
      </DirectorDeskShell>
    </div>
  );
}
