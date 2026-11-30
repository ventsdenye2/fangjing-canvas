import type { DirectorProject } from "../schema/directorProject";
import { useDirectorStore } from "../store/directorStore";

type StudioEntry = { id: string; name: string; project: DirectorProject; updatedAt: string };
export type StudioSyncState = "loading" | "saved" | "saving" | "offline" | "conflict";
let currentSync: ReturnType<typeof createStudioSync> | undefined;
export function setCurrentStudioSync(sync: ReturnType<typeof createStudioSync> | undefined) { currentSync = sync; }
export const flushStudioDirector = () => currentSync?.flush() ?? Promise.resolve(true);
export const reloadStudioDirector = () => currentSync?.reload() ?? Promise.resolve();

const toDataUrl = (blob: Blob) => new Promise<string>((resolve, reject) => {
  const reader = new FileReader();
  reader.onload = () => resolve(String(reader.result));
  reader.onerror = () => reject(reader.error);
  reader.readAsDataURL(blob);
});

export function createStudioSync(ready: Promise<void>, report: (state: StudioSyncState | null) => void) {
  const parameters = new URLSearchParams(window.location.search);
  const explicitId = parameters.get("directorId");
  const id = explicitId || parameters.get("instanceId");
  const abort = new AbortController();
  const persistedAssets = new Map<string, string>();
  let enabled = false;
  let loaded = false;
  let remote: StudioEntry | null = null;
  let acknowledged: DirectorProject | undefined;
  let conflict = false;
  let applying = false;
  let epoch = 0;
  let unsubscribe: (() => void) | undefined;
  let timer: ReturnType<typeof setTimeout> | undefined;
  let interval: ReturnType<typeof setInterval> | undefined;
  let saving: Promise<boolean> | undefined;
  let pulling: Promise<void> | undefined;
  const initial = () => useDirectorStore.getState().project;
  let projectBeforeLoad: DirectorProject | undefined;

  async function entry() {
    const response = await fetch("/api/directors/" + encodeURIComponent(id!), { signal: abort.signal, cache: "no-store" });
    if (response.status === 404) return null;
    if (!response.ok) throw new Error("读取共享导演项目失败");
    return (await response.json()) as StudioEntry;
  }

  async function action<T>(body: object) {
    const response = await fetch("/api/actions?summary=1", {
      method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify(body), signal: abort.signal,
    });
    if (response.status === 409) {
      conflict = true;
      report("conflict");
    }
    if (!response.ok) throw new Error("保存共享导演项目失败");
    return ((await response.json()) as { result: T }).result;
  }

  async function normalizeAssets(project: DirectorProject) {
    const assets = [];
    for (const asset of project.assets) {
      if (!asset.url.startsWith("blob:")) {
        assets.push(asset);
        continue;
      }
      let url = persistedAssets.get(asset.url);
      if (!url) {
        const response = await fetch(asset.url, { signal: abort.signal });
        if (!response.ok) throw new Error("无法读取场景素材");
        const blob = await response.blob();
        const dataUrl = await toDataUrl(blob);
        const { assetIds } = await action<{ assetIds: string[] }>({
          type: "asset.import", files: [{ name: asset.fileName, mime: blob.type || "application/octet-stream", data: dataUrl.split(",")[1] }],
        });
        url = "/api/resources/" + encodeURIComponent(assetIds[0]);
        persistedAssets.set(asset.url, url);
      }
      assets.push({ ...asset, url });
    }
    return { ...project, assets };
  }

  function apply(next: StudioEntry) {
    if (abort.signal.aborted) return;
    applying = true;
    try {
      const store = useDirectorStore.getState();
      const ids = new Set(next.project.objects.map(object => object.id));
      const selectedObjectIds = store.selectedObjectIds.filter(id => ids.has(id));
      useDirectorStore.setState({
        project: next.project, undoStack: [], selectedObjectIds,
        selectedObjectId: store.selectedObjectId && ids.has(store.selectedObjectId) ? store.selectedObjectId : selectedObjectIds[0] ?? null,
        selectedCrowdId: null,
      });
      useDirectorStore.getState().saveLatestSnapshot();
      acknowledged = next.project;
      remote = next;
      conflict = false;
      report("saved");
    } finally {
      applying = false;
    }
  }

  function pull() {
    if (pulling || saving || conflict || !enabled || abort.signal.aborted) return;
    const requestEpoch = epoch;
    pulling = entry().then(next => {
      if (abort.signal.aborted || requestEpoch !== epoch) return;
      const project = initial();
      if (!loaded) {
        loaded = true;
        if (next && projectBeforeLoad === project) apply(next);
        else if (next) {
          remote = next;
          conflict = true;
          report("conflict");
        } else schedule();
        return;
      }
      if (!next || next.updatedAt === remote?.updatedAt) {
        if (!next) remote = null;
        if (acknowledged === project) report("saved");
        else schedule();
        return;
      }
      if (acknowledged !== project) {
        conflict = true;
        report("conflict");
        return;
      }
      apply(next);
    }).catch(() => { if (!abort.signal.aborted) report("offline"); }).finally(() => { pulling = undefined; });
  }

  function write(): Promise<boolean> {
    if (saving) return saving;
    if (!enabled || abort.signal.aborted) return Promise.resolve(true);
    if (!loaded) return Promise.resolve(false);
    if (conflict) return Promise.resolve(false);
    const project = useDirectorStore.getState().project;
    if (acknowledged === project) return Promise.resolve(true);
    epoch++;
    report("saving");
    saving = normalizeAssets(project).then(normalized => action<StudioEntry>({
      type: "director.save", directorId: id, expectedUpdatedAt: remote?.updatedAt ?? null, project: normalized,
    })).then(next => {
      if (abort.signal.aborted) return false;
      remote = next;
      acknowledged = project;
      report("saved");
      return true;
    }).catch(() => {
      if (!abort.signal.aborted && !conflict) report("offline");
      return false;
    }).finally(() => {
      saving = undefined;
      if (!abort.signal.aborted && !conflict && project !== useDirectorStore.getState().project) schedule();
    });
    return saving;
  }

  function schedule() {
    if (timer) clearTimeout(timer);
    timer = setTimeout(() => { void write(); }, 350);
  }

  const open = (async () => {
    await ready;
    if (!id || abort.signal.aborted) return;
    try {
      if (!explicitId) {
        const response = await fetch("/api/health", { signal: abort.signal, cache: "no-store" });
        if (!response.ok || (await response.json()).service !== "fangjing-canvas") return;
      }
      enabled = true;
      report("loading");
      projectBeforeLoad = initial();
      unsubscribe = useDirectorStore.subscribe((state, previous) => {
        if (!applying && state.project !== previous.project) schedule();
      });
      interval = setInterval(pull, 1500);
      pull();
      await pulling;
    } catch {
      if (enabled && !abort.signal.aborted) report("offline");
    }
  })();

  return {
    scoped: Boolean(id),
    get directorId() { return enabled ? id : null; },
    open,
    async flush() {
      await open;
      if (enabled && !loaded) {
        pull();
        await pulling;
      }
      if (timer) clearTimeout(timer);
      while (enabled && !abort.signal.aborted && acknowledged !== useDirectorStore.getState().project) {
        if (!await write()) return false;
      }
      return true;
    },
    async reload() {
      try {
        if (saving) await saving;
        const next = await entry();
        if (next) apply(next);
        else {
          remote = null;
          conflict = false;
          report("saved");
        }
      } catch { if (!abort.signal.aborted) report("offline"); }
    },
    stop() {
      abort.abort();
      if (timer) clearTimeout(timer);
      if (interval) clearInterval(interval);
      unsubscribe?.();
    },
  };
}
