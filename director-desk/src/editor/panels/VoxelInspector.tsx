import { useState } from "react";
import type { DirectorAssetRef, DirectorObject } from "../schema/directorProject";
import { useDirectorStore } from "../store/directorStore";
import { flushStudioDirector, reloadStudioDirector } from "../io/studioSync";
import { getHostCanvasAssets } from "../io/hostBridge";
import { downloadStudioResource, getSourceAssetIds, notifyVoxelError, refreshVoxelStudio, resolveInstanceModel, resolveVoxelCanvasOrigin, studioAction, useVoxelStudio, waitForVoxelJob, type VoxelResolution } from "../io/voxelStudio";

const resolutions = [32, 64, 128, 256, 512] as const;
const formats = ["glb", "vxlproj", "forgeax"] as const;
type ExportFormat = typeof formats[number];

function ExportButtons({ run }: { run: (format: ExportFormat) => Promise<void> }) {
  return <div className="voxel-inspector-row" aria-label="导出格式">
    {formats.map(format => <button type="button" className="ui-button" key={format} onClick={() => void run(format).catch(notifyVoxelError)}>
      {format === "forgeax" ? "ForgeAX ZIP" : format === "vxlproj" ? ".vxlproj" : "GLB"}
    </button>)}
  </div>;
}

export function VoxelInspector({ object, source }: { object: DirectorObject; source?: DirectorAssetRef }) {
  const directorId = useVoxelStudio(state => state.directorId);
  const target = useVoxelStudio(state => state.target);
  const color = useVoxelStudio(state => state.color);
  const pick = useVoxelStudio(state => state.pick?.objectId === object.id ? state.pick : null);
  const error = useVoxelStudio(state => state.error);
  const showSource = useDirectorStore(state => state.showOriginalVoxelSource);
  const [resolution, setResolution] = useState<VoxelResolution>(64);
  const [mode, setMode] = useState<"shell" | "solid">("shell");
  const [jobStatus, setJobStatus] = useState("");
  const [jobId, setJobId] = useState("");
  const [busy, setBusy] = useState(false);
  const sourceSupported = Boolean(source?.url && /\.(glb|obj)$/i.test(source.fileName));
  if (!directorId || (!object.voxel && !sourceSupported)) return null;

  async function submit() {
    if (!source || busy || object.locked) return;
    setBusy(true);
    useVoxelStudio.setState({ error: "", brush: null, pick: null });
    try {
      if (!await flushStudioDirector()) throw new Error("请先同步当前导演场景");
      const assetIds = object.voxel?.sourceAssetIds?.length ? object.voxel.sourceAssetIds : await getSourceAssetIds(source);
      const origin = resolveVoxelCanvasOrigin(new URLSearchParams(window.location.search), source.hostSourceId, assetIds, getHostCanvasAssets());
      const result = await studioAction<{ jobId: string }>("voxel.submit", {
        assetIds, resolution, mode, directorId, objectId: object.id, name: object.name, ...origin,
      });
      setJobId(result.jobId);
      await waitForVoxelJob(result.jobId, job => {
        const percentage = job.progress === undefined ? undefined : Math.round(job.progress <= 1 ? job.progress * 100 : job.progress);
        setJobStatus(job.status === "succeeded" ? (job.warnings?.join(" ") || "体素化完成")
          : job.status === "queued" ? "排队中…" : percentage === undefined ? "正在体素化…" : `体素化 ${percentage}%`);
      });
      await Promise.all([reloadStudioDirector(), refreshVoxelStudio()]);
      useDirectorStore.getState().selectObject(object.id);
    } catch (error) { setJobStatus(""); notifyVoxelError(error); }
    finally { setBusy(false); setJobId(""); }
  }

  async function exportModel(format: ExportFormat) {
    const modelId = target === "prefab" ? object.voxel?.modelId : resolveInstanceModel(useVoxelStudio.getState().summary, object);
    if (!modelId) return;
    downloadStudioResource(await studioAction("model.export", { modelId, format }));
  }

  return <section className="voxel-inspector-group" aria-label="体素模型">
    <h3>体素模型</h3>
    {sourceSupported ? <>
      <div className="voxel-inspector-row">
        <label>分辨率 <select value={resolution} onChange={event => setResolution(Number(event.target.value) as VoxelResolution)}>{resolutions.map(value => <option key={value}>{value}</option>)}</select></label>
        <label>填充 <select value={mode} onChange={event => setMode(event.target.value as "shell" | "solid")}><option value="shell">表面壳</option><option value="solid">实心</option></select></label>
      </div>
      <div className="voxel-inspector-row">
        <button className="ui-button" type="button" disabled={busy || object.locked} onClick={() => void submit()}>{object.voxel ? "重新体素化" : "原位体素化"}</button>
        {jobId ? <button className="ui-button" type="button" onClick={() => void studioAction("job.cancel", { jobId }).catch(notifyVoxelError)}>取消转换</button> : null}
      </div>
      {jobStatus ? <div role="status">{jobStatus}</div> : null}
    </> : null}
    {object.voxel ? <>
      <div className="voxel-inspector-row">
        {sourceSupported ? <button className="ui-button" type="button" onClick={() => {
          useVoxelStudio.setState({ brush: null, pick: null });
          showSource(object.id, !object.voxel!.showSource);
        }}>{object.voxel.showSource ? "显示体素模型" : "查看源模型"}</button> : null}
        <label>编辑 <select value={target} onChange={event => useVoxelStudio.setState({ target: event.target.value as "prefab" | "instance" })}>
          <option value="instance">仅场景实例</option><option value="prefab">共享预制件</option>
        </select></label>
      </div>
      <div className="voxel-inspector-row"><label>笔刷颜色 <input aria-label="笔刷颜色" type="color" value={color} onChange={event => useVoxelStudio.setState({ color: event.target.value })} /></label>
        {pick ? <output aria-label="体素坐标">{pick.cell.join(", ")}</output> : null}
      </div>
      <ExportButtons run={exportModel} />
    </> : null}
    {error ? <div role="alert">{error}</div> : null}
  </section>;
}

export function VoxelSceneInspector() {
  const directorId = useVoxelStudio(state => state.directorId);
  const error = useVoxelStudio(state => state.error);
  if (!directorId) return null;
  return <section className="voxel-inspector-group" aria-label="体素场景">
    <h3>体素场景</h3>
    <ExportButtons run={async format => {
      if (!await flushStudioDirector()) throw new Error("请先同步当前导演场景");
      downloadStudioResource(await studioAction("director.export", { directorId, format }));
    }} />
    {error ? <div role="alert">{error}</div> : null}
  </section>;
}
