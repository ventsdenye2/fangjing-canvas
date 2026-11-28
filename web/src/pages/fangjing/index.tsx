import { lazy, Suspense, useEffect, useRef, useState } from "react";
import { Link, useSearchParams } from "react-router-dom";
import { Box, CircleHelp, FileText, Layers3, Orbit, PanelTop, Settings2, Workflow } from "lucide-react";
import { CanvasModel3dViewer } from "@/components/canvas/canvas-model3d-viewer";
import { canvasThemes } from "@/lib/canvas-theme";
import { fjAction, fjRequest, importFangjingFiles, watchFangjing, type FjAsset, type FjDocument, type FjModel, type FjState, type Instance, type Selection, type TripoSettings, type Vec } from "@/services/api/fangjing";
import type { VoxelHit } from "./viewport";
import "./workbench.css";

type Tool = "pick" | "paint" | "add" | "erase";
type Tab = "assets" | "boards" | "documents" | "jobs";
const zero: Vec = [0, 0, 0];
const one: Vec = [1, 1, 1];
const toolNames: Record<Tool, string> = { pick: "选取", paint: "着色", add: "添加", erase: "擦除" };
const axes = ["X", "Y", "Z"];
const supported = ".glb,.gltf,.obj,.mtl,.stl,.ply,.fbx,.zip,.vxlproj,.binvox,image/*";
const VoxelViewport = lazy(() => import("./viewport"));

export default function FangjingDashboard() {
    const [params, setParams] = useSearchParams();
    const [state, setState] = useState<FjState>();
    const [connected, setConnected] = useState(false);
    const [problem, setProblem] = useState("");
    const [notice, setNotice] = useState("");
    const [tab, setTab] = useState<Tab>("assets");
    const [assets, setAssets] = useState<string[]>(params.getAll("asset"));
    const [sourceMode, setSourceMode] = useState(params.has("asset") || params.has("prompt"));
    const [resolution, setResolution] = useState(64);
    const [mode, setMode] = useState<"shell" | "solid">("shell");
    const [tool, setTool] = useState<Tool>("pick");
    const [color, setColor] = useState("#72a2ff");
    const [cell, setCell] = useState<Vec>(zero);
    const [nodeId, setNodeId] = useState("");
    const [scopeMin, setScopeMin] = useState<Vec>(zero);
    const [scopeMax, setScopeMax] = useState<Vec>(zero);
    const [placing, setPlacing] = useState(false);
    const [groupItems, setGroupItems] = useState<string[]>([]);
    const [placementModel, setPlacementModel] = useState("");
    const [position, setPosition] = useState<Vec>(zero);
    const [rotation, setRotation] = useState<Vec>(zero);
    const [scale, setScale] = useState<Vec>(one);
    const [prompt, setPrompt] = useState(params.get("prompt") || "");
    const [editInstance, setEditInstance] = useState(false);
    const [settingsOpen, setSettingsOpen] = useState(false);
    const [settings, setSettings] = useState<TripoSettings>();
    const [apiKey, setApiKey] = useState("");
    const [region, setRegion] = useState<"global" | "cn">("global");
    const [proxy, setProxy] = useState("");
    const [pending, setPending] = useState(false);
    const [setupProblem, setSetupProblem] = useState("");
    const [document, setDocument] = useState<FjDocument>();
    const [nameEdit, setNameEdit] = useState<{ target: string; value: string }>();
    const initialSetup = useRef(false);

    function applyState(next: FjState) {
        setState((prev) => (prev && prev.revision > next.revision ? prev : next));
    }
    useEffect(() => watchFangjing(applyState, setConnected), []);
    useEffect(() => {
        const title = window.document.title;
        window.document.title = "方境画布 · 工作台";
        return () => {
            window.document.title = title;
        };
    }, []);
    useEffect(() => {
        if (!state || initialSetup.current) return;
        initialSetup.current = true;
        if (!state.setup.tripoConfigured) setSettingsOpen(true);
        if (sourceMode)
            void run("selection.set", { selection: { kind: "project", id: state.project.id } })
                .then(() => setSourceMode(false))
                .catch((error: Error) => setProblem(error.message));
    }, [state]);
    useEffect(() => {
        if (!settingsOpen) return;
        setSetupProblem("");
        void fjRequest<TripoSettings>("/api/tripo/settings")
            .then((value) => {
                setSettings(value);
                setRegion(value.region);
                setProxy(value.proxy || "");
            })
            .catch((error: Error) => setSetupProblem(error.message));
    }, [settingsOpen]);

    const project = state?.project;
    const prefabs = project?.models.filter(({ instanceId }) => !instanceId) || [];
    const docs = project?.documents || [];
    const selection = project?.selection;
    const viewScene = !sourceMode && (selection?.kind === "scene" || selection?.kind === "instance");
    const scene = viewScene ? project?.scenes.find(({ id }) => id === (selection?.sceneId || selection?.id)) : undefined;
    const instance = scene?.instances.find(({ id }) => id === selection?.instanceId);
    const model = !sourceMode && (!viewScene || editInstance) ? project?.models.find(({ id }) => id === (instance?.modelId || selection?.modelId || selection?.id)) : undefined;
    const viewportScene = editInstance && model ? undefined : scene;
    const sourceAsset = !model && !scene ? project?.assets.find((asset) => assets.includes(asset.id) && (/\.(glb|fbx)$/i.test(asset.name) || asset.mime.startsWith("image/"))) : undefined;
    const sceneContext = editInstance && scene && instance ? { sceneId: scene.id, instanceId: instance.id } : {};
    const activeNode = model?.project.nodes.find(({ id }) => id === (nodeId || selection?.nodeId)) || model?.project.nodes.find(({ assetId }) => assetId);

    useEffect(() => {
        setNodeId("");
        setCell(zero);
        setScopeMin(zero);
        setScopeMax(zero);
    }, [model?.id]);
    useEffect(() => {
        if (!model?.scope?.bounds) return;
        setScopeMin(model.scope.bounds.min);
        setScopeMax(model.scope.bounds.max);
    }, [model?.id, JSON.stringify(model?.scope?.bounds)]);
    useEffect(() => {
        setPosition(instance?.position || zero);
        setRotation(instance?.rotation || zero);
        setScale(instance?.scale || one);
    }, [instance?.id, JSON.stringify(instance?.position), JSON.stringify(instance?.rotation), JSON.stringify(instance?.scale)]);
    useEffect(() => {
        setGroupItems([]);
    }, [scene?.id]);
    useEffect(() => {
        const id = params.get("model");
        if (!id || !project?.models.some((item) => item.id === id)) return;
        setParams(
            (previous) => {
                const next = new URLSearchParams(previous);
                next.delete("model");
                return next;
            },
            { replace: true },
        );
        selectModel(id);
    }, [params, project?.models]);

    async function run<T = unknown>(type: string, fields: object = {}) {
        const { state: next, result } = await fjAction<T>(type, fields);
        applyState(next);
        return result;
    }
    function act(work: () => Promise<unknown>) {
        setProblem("");
        setNotice("");
        void work().catch((error: Error) => setProblem(error.message));
    }
    function select(next: Selection) {
        act(() => run("selection.set", { selection: next }));
    }
    function selectModel(id: string) {
        setSourceMode(false);
        setEditInstance(false);
        select({ kind: "model", id, modelId: id });
    }
    function selectScene(id: string) {
        setSourceMode(false);
        setEditInstance(false);
        setPlacing(false);
        select({ kind: "scene", id, sceneId: id });
    }
    function selectInstance(id: string) {
        const target = scene?.instances.find((item) => item.id === id);
        if (scene && target) {
            setEditInstance(false);
            select({ kind: "instance", id, instanceId: id, sceneId: scene.id, modelId: target.modelId });
        }
    }
    function toggleAsset(id: string) {
        setAssets((prev) => (prev.includes(id) ? prev.filter((item) => item !== id) : [...prev, id]));
    }
    async function addAssets(files: File[]) {
        const { state: next, result } = await importFangjingFiles(files);
        applyState(next);
        setAssets(result.assetIds);
        if (result.modelIds?.length === 1) selectModel(result.modelIds[0]);
        else select({ kind: "project", id: next.project.id });
        setParams(
            (previous) => {
                const next = new URLSearchParams(previous);
                next.delete("asset");
                return next;
            },
            { replace: true },
        );
        setNotice(`已导入 ${result.assetIds.length} 个文件`);
    }
    function editVoxel(action: Tool, at: Vec, target: string, face: Vec = zero) {
        if (!model || action === "pick") return;
        const [x, y, z] = action === "add" ? at.map((value, axis) => value + face[axis]) : at;
        const rgba = [...[1, 3, 5].map((offset) => Number.parseInt(color.slice(offset, offset + 2), 16)), 255];
        act(() => run("model.paint", { modelId: model.id, ...sceneContext, nodeId: target, edits: [{ x, y, z, color: action === "erase" ? null : rgba }] }));
    }
    function pickVoxel(hit: VoxelHit) {
        setCell(hit.cell);
        setNodeId(hit.nodeId);
        if (tool === "pick" && model)
            select({ kind: editInstance && instance ? "instance" : "voxel", id: editInstance && instance ? instance.id : model.id, modelId: model.id, ...sceneContext, nodeId: hit.nodeId, bounds: { min: hit.cell, max: hit.cell } });
        else editVoxel(tool, hit.cell, hit.nodeId, hit.face);
    }
    function place(at: Vec) {
        if (!scene || !placementModel) return;
        setPlacing(false);
        act(() => run("scene.place", { sceneId: scene.id, modelId: placementModel, position: at }));
    }
    function exportFile(type: "model" | "scene", id: string, format: string) {
        act(async () => {
            const file = await run<{ resourceId: string; name: string; url: string }>(`${type}.export`, { [type === "model" ? "modelId" : "sceneId"]: id, format });
            const link = window.document.createElement("a");
            link.href = file.url || `/api/resources/${file.resourceId}`;
            link.download = file.name;
            link.click();
        });
    }
    function addToBoard(target: FjModel, boardId: string) {
        act(async () => {
            const board = project?.boards.find(({ id }) => id === boardId);
            if (!board) throw new Error("请先创建画布");
            const nodes = board.canvas?.nodes || board.nodes;
            const sourceNode = nodes.find(({ id }) => id === params.get("node"));
            const anchor = (sourceNode || nodes.at(-1))?.position || { x: -256, y: 0 };
            const item = { id: crypto.randomUUID(), type: "model3d", title: target.name, position: { x: anchor.x + 346, y: anchor.y }, width: 308, height: 260, metadata: { mimeType: "model/gltf-binary", fangjingModelId: target.id, status: "success" } };
            const file = await run<{ resourceId: string; url: string }>("model.export", { modelId: target.id, format: "glb" });
            await run("board.node.upsert", { boardId, node: { ...item, metadata: { ...item.metadata, content: file.url || `/api/resources/${file.resourceId}` } } });
            if (sourceNode) await run("board.edge.upsert", { boardId, edge: { id: crypto.randomUUID(), fromNodeId: sourceNode.id, toNodeId: item.id } });
            setNotice(`已加入画布「${board.name}」`);
        });
    }
    const imageAssets = project?.assets.filter((asset) => asset.mime.startsWith("image/")) || [];
    const referenceId = assets.find((id) => imageAssets.some((item) => item.id === id));
    function submitTripo() {
        if (!state?.setup.tripoConfigured) {
            setSettingsOpen(true);
            return;
        }
        act(async () => {
            await run("tripo.submit", { prompt: prompt.trim(), assetId: referenceId, boardId: params.get("board") || undefined, nodeId: params.get("node") || undefined });
            setTab("jobs");
        });
    }
    function regionEdit(operation: "paint" | "delete" | "extract") {
        if (!model || !activeNode) return;
        act(() => run("model.region", { modelId: model.id, ...sceneContext, nodeId: activeNode.id, operation, bounds: { min: scopeMin, max: scopeMax }, color }));
    }
    function loadDocs() {
        setTab("documents");
    }
    function saveSettings(test = false) {
        setSetupProblem("");
        setPending(true);
        void (async () => {
            if (!test || apiKey || settings?.region !== region || (settings?.proxy || "") !== proxy) {
                const next = await fjRequest<TripoSettings>("/api/tripo/settings", "PUT", { ...(apiKey ? { apiKey } : {}), region, proxy: proxy.trim() || null });
                setSettings(next);
                setApiKey("");
                applyState(await fjRequest<FjState>("/api/state"));
            }
            if (test) {
                const result = await fjRequest<{ ok: boolean; message?: string }>("/api/tripo/test", "POST", {});
                setSetupProblem(result.ok ? "Tripo 连接成功" : result.message || "Tripo 连接失败");
            } else setSettingsOpen(false);
        })()
            .catch((error: Error) => setSetupProblem(error.message))
            .finally(() => setPending(false));
    }
    function submitName() {
        if (!nameEdit?.value.trim()) return;
        const { target, value } = nameEdit;
        setNameEdit(undefined);
        act(async () => {
            const field = target === "project.rename" || target === "scene.create" || target === "board.create" || target === "version.save" ? { name: value.trim() } : {};
            await run(target, field);
        });
    }

    if (!project)
        return (
            <main className="fj-start">
                <div>
                    <Box size={30} />
                    <h1>方境画布</h1>
                    <p>{connected ? "正在读取项目…" : "正在连接本地服务…"}</p>
                </div>
            </main>
        );

    return (
        <main className="fj-workbench">
            <header className="fj-header">
                <div className="fj-brand">
                    <Box size={23} />
                    <span>方境画布</span>
                    <span className="fj-divider" />
                    <button onClick={() => setNameEdit({ target: "project.rename", value: project.name })}>{project.name}</button>
                </div>
                <div className="fj-top-actions">
                    <span data-online={connected} className="fj-connection">
                        <i />
                        {connected ? "已连接" : "正在重连"}
                    </span>
                    <button disabled={!state.canUndo} onClick={() => act(() => run("history.undo"))}>
                        撤销
                    </button>
                    <button disabled={!state.canRedo} onClick={() => act(() => run("history.redo"))}>
                        重做
                    </button>
                    <button onClick={() => setNameEdit({ target: "version.save", value: "" })}>保存版本</button>
                    <button className="fj-icon" aria-label="Tripo 设置" onClick={() => setSettingsOpen(true)}>
                        <Settings2 size={19} />
                    </button>
                </div>
            </header>
            <div className="fj-layout">
                <aside className="fj-library">
                    <h2>项目浏览</h2>
                    <nav className="fj-tabs" aria-label="项目浏览">
                        <button data-active={tab === "assets"} onClick={() => setTab("assets")}>
                            <Layers3 size={14} />
                            素材
                        </button>
                        <button data-active={tab === "boards"} onClick={() => setTab("boards")}>
                            <Workflow size={14} />
                            画布
                        </button>
                        <button data-active={tab === "documents"} onClick={loadDocs}>
                            <FileText size={14} />
                            文档
                        </button>
                        <button data-active={tab === "jobs"} onClick={() => setTab("jobs")}>
                            <PanelTop size={14} />
                            任务
                        </button>
                    </nav>
                    {tab === "assets" && (
                        <>
                            <label className="fj-upload">
                                导入模型或图片
                                <input
                                    type="file"
                                    multiple
                                    accept={supported}
                                    onChange={({ target }) => {
                                        const files = Array.from(target.files || []);
                                        target.value = "";
                                        if (files.length) act(() => addAssets(files));
                                    }}
                                />
                            </label>
                            <div className="fj-list">
                                {project.assets.map((asset) => (
                                    <AssetRow key={asset.id} asset={asset} selected={assets.includes(asset.id)} onToggle={() => toggleAsset(asset.id)} />
                                ))}
                            </div>
                            <h3>体素预制体</h3>
                            <div className="fj-list">
                                {prefabs.map((item) => (
                                    <button key={item.id} data-active={model?.id === item.id} onClick={() => selectModel(item.id)}>
                                        <Box size={15} />
                                        {item.name}
                                    </button>
                                ))}
                                {!prefabs.length && <p>体素化后的模型会出现在这里。</p>}
                            </div>
                            <div className="fj-section-title">
                                <h3>关卡场景</h3>
                                <button aria-label="新建场景" onClick={() => setNameEdit({ target: "scene.create", value: "" })}>
                                    ＋
                                </button>
                            </div>
                            <div className="fj-list">
                                {project.scenes.map((item) => (
                                    <button key={item.id} data-active={scene?.id === item.id} onClick={() => selectScene(item.id)}>
                                        <Orbit size={15} />
                                        {item.name}
                                    </button>
                                ))}
                            </div>
                        </>
                    )}
                    {tab === "boards" && (
                        <>
                            <button className="fj-primary" onClick={() => setNameEdit({ target: "board.create", value: "" })}>
                                新建无限画布
                            </button>
                            <div className="fj-list">
                                {project.boards.map((board) => (
                                    <Link key={board.id} to={`/canvas/${encodeURIComponent(board.id)}`}>
                                        <Workflow size={16} />
                                        <span>{board.name}</span>
                                        <small>{board.nodes.length}</small>
                                    </Link>
                                ))}
                            </div>
                            <Link className="fj-text-link" to="/canvas">
                                查看所有画布
                            </Link>
                        </>
                    )}
                    {tab === "documents" && (
                        <>
                            <button className="fj-primary" onClick={() => setDocument({ id: "", title: "", content: "" })}>
                                新建文档
                            </button>
                            <div className="fj-list">
                                {docs.map((item) => (
                                    <button key={item.id} onClick={() => act(async () => setDocument(await fjRequest<FjDocument>(`/api/docs/${encodeURIComponent(item.id)}`)))}>
                                        <FileText size={15} />
                                        {item.title}
                                    </button>
                                ))}
                            </div>
                        </>
                    )}
                    {tab === "jobs" && (
                        <>
                            <h3>后台任务</h3>
                            <div className="fj-list fj-job-list">
                                {state.jobs.map((job) => (
                                    <div key={job.id}>
                                        <strong>{job.name || (job.kind === "voxel" ? "模型体素化" : job.kind === "tripo" ? "Tripo 建模" : job.kind || "任务")}</strong>
                                        <span>
                                            {({ queued: "等待中", running: "进行中", succeeded: "完成", failed: "失败", cancelled: "已取消" } as Record<string, string>)[job.status] || job.status}
                                            {job.progress != null ? ` · ${Math.round(job.progress * 100)}%` : ""}
                                        </span>
                                        {job.error && <p>{job.error}</p>}
                                        {job.warnings?.map((warning) => (
                                            <p key={warning}>{warning}</p>
                                        ))}
                                        {(job.status === "running" || job.status === "queued") && <button onClick={() => act(() => run("job.cancel", { jobId: job.id }))}>取消</button>}
                                        {(job.status === "failed" || job.status === "cancelled") && <button onClick={() => act(() => run("job.retry", { jobId: job.id }))}>重试</button>}
                                        {job.status === "succeeded" && job.modelId && <button onClick={() => selectModel(job.modelId!)}>打开预制体</button>}
                                        {job.status === "succeeded" && job.kind === "tripo" && !!job.assetIds?.length && (
                                            <button
                                                onClick={() => {
                                                    setAssets(job.assetIds!);
                                                    setTab("assets");
                                                    select({ kind: "project", id: project.id });
                                                }}
                                            >
                                                选作体素源
                                            </button>
                                        )}
                                    </div>
                                ))}
                                {!state.jobs.length && <p>暂无后台任务。</p>}
                            </div>
                            <h3>项目版本</h3>
                            <div className="fj-list">
                                {state.versions.map((version) => (
                                    <button
                                        key={version.id}
                                        onClick={() => {
                                            if (window.confirm(`恢复到「${version.name}」？`)) act(() => run("version.restore", { id: version.id }));
                                        }}
                                    >
                                        {version.name} · 恢复
                                    </button>
                                ))}
                            </div>
                        </>
                    )}
                </aside>
                <section className="fj-stage">
                    <header className="fj-stage-header">
                        <div>
                            <span>{viewportScene ? "关卡场景" : model ? (editInstance ? "独立实例体素" : "体素预制体") : sourceAsset ? "源素材" : "项目工作区"}</span>
                            <h1>{viewportScene?.name || model?.name || sourceAsset?.name || "三维视口"}</h1>
                        </div>
                        <div className="fj-tools">
                            {model &&
                                (Object.keys(toolNames) as Tool[]).map((id) => (
                                    <button key={id} data-active={id === tool} onClick={() => setTool(id)}>
                                        {toolNames[id]}
                                    </button>
                                ))}
                        </div>
                    </header>
                    {sourceAsset ? (
                        <div className="fj-viewport-host">
                            {sourceAsset.mime.startsWith("image/") ? (
                                <img className="fj-source-image" alt={sourceAsset.name} src={`/api/resources/${sourceAsset.resourceId}`} />
                            ) : (
                                <CanvasModel3dViewer interactive src={`/api/resources/${sourceAsset.resourceId}`} theme={canvasThemes.dark} mimeType={sourceAsset.name.toLowerCase().endsWith(".fbx") ? "application/x-fbx" : sourceAsset.mime} />
                            )}
                        </div>
                    ) : (
                        <Suspense fallback={null}>
                            <VoxelViewport
                                models={project.models}
                                model={model}
                                scene={viewportScene}
                                selectedInstance={instance?.id}
                                onVoxel={pickVoxel}
                                onInstance={selectInstance}
                                onGround={(at) => {
                                    if (placing) place(at);
                                }}
                            />
                        </Suspense>
                    )}
                    {!scene && !model && !sourceAsset && (
                        <div className="fj-stage-empty">
                            <Box size={34} />
                            <strong>选择预制体或场景</strong>
                            <span>导入模型后，在右侧提交体素化。</span>
                        </div>
                    )}
                    <footer className="fj-stage-footer">
                        <span>{placing ? "点击地面放置预制体" : "左键旋转 · 右键平移 · 滚轮缩放"}</span>
                        {model && <span className="fj-coordinates">{axes.map((axis, index) => `${axis} ${cell[index]}`).join("   /   ")}</span>}
                    </footer>
                    {(problem || notice) && (
                        <div className="fj-feedback" role={problem ? "alert" : "status"} data-error={Boolean(problem)}>
                            {problem || notice}
                            <button
                                onClick={() => {
                                    setProblem("");
                                    setNotice("");
                                }}
                                aria-label="关闭提示"
                            >
                                ×
                            </button>
                        </div>
                    )}
                </section>
                <aside className="fj-inspector">
                    <h2>检视与操作</h2>
                    {!model && !scene && (
                        <>
                            <section>
                                <h3>模型体素化</h3>
                                <p>已选择 {assets.length} 个源文件</p>
                                <label>
                                    分辨率
                                    <select value={resolution} onChange={(e) => setResolution(Number(e.target.value))}>
                                        {[32, 64, 128, 256, 512].map((size) => (
                                            <option key={size} value={size}>
                                                {size}
                                            </option>
                                        ))}
                                    </select>
                                </label>
                                <label>
                                    填充
                                    <select value={mode} onChange={(e) => setMode(e.target.value as typeof mode)}>
                                        <option value="shell">表面</option>
                                        <option value="solid">实体</option>
                                    </select>
                                </label>
                                <button
                                    className="fj-primary"
                                    disabled={!assets.length}
                                    onClick={() =>
                                        act(async () => {
                                            await run("voxel.submit", { assetIds: assets, resolution, mode });
                                            setTab("jobs");
                                        })
                                    }
                                >
                                    开始体素化
                                </button>
                            </section>
                            <section>
                                <h3>Tripo 建模</h3>
                                <textarea aria-label="建模提示词" value={prompt} onChange={(e) => setPrompt(e.target.value)} placeholder="描述要生成的模型" />
                                <label>
                                    参考图
                                    <select
                                        value={referenceId || ""}
                                        onChange={(event) => {
                                            const next = event.target.value;
                                            setAssets((prev) => [...prev.filter((id) => !imageAssets.some((item) => item.id === id)), ...(next ? [next] : [])]);
                                        }}
                                    >
                                        <option value="">无</option>
                                        {imageAssets.map((asset) => (
                                            <option key={asset.id} value={asset.id}>
                                                {asset.name}
                                            </option>
                                        ))}
                                    </select>
                                </label>
                                <button disabled={!prompt.trim() && !referenceId} onClick={submitTripo}>
                                    生成 3D 模型
                                </button>
                            </section>
                        </>
                    )}
                    {model && (
                        <>
                            <section>
                                <div className="fj-section-title">
                                    <h3>{editInstance ? "独立实例体素" : "体素编辑"}</h3>
                                    <button
                                        onClick={() => {
                                            if (editInstance) setEditInstance(false);
                                            else select({ kind: "project", id: project.id });
                                        }}
                                    >
                                        返回
                                    </button>
                                </div>
                                <label>
                                    部件
                                    <select value={activeNode?.id || ""} onChange={(e) => setNodeId(e.target.value)}>
                                        {model.project.nodes
                                            .filter(({ assetId }) => assetId)
                                            .map((node) => (
                                                <option key={node.id} value={node.id}>
                                                    {node.name}
                                                </option>
                                            ))}
                                    </select>
                                </label>
                                <label>
                                    颜色
                                    <input type="color" value={color} onChange={(e) => setColor(e.target.value)} />
                                </label>
                                <Vector label="网格坐标" value={cell} onChange={setCell} />
                                <div className="fj-button-row">
                                    {(["paint", "add", "erase"] as const).map((action) => (
                                        <button key={action} disabled={!activeNode || activeNode.locked} onClick={() => activeNode && editVoxel(action, cell, activeNode.id)}>
                                            {toolNames[action]}
                                        </button>
                                    ))}
                                </div>
                            </section>
                            <section>
                                <h3>编辑范围</h3>
                                <Vector label="最小坐标" value={scopeMin} onChange={setScopeMin} />
                                <Vector label="最大坐标" value={scopeMax} onChange={setScopeMax} />
                                {!editInstance && (
                                    <div className="fj-button-row">
                                        <button onClick={() => act(() => run("model.scope", { modelId: model.id, scope: { nodeIds: activeNode ? [activeNode.id] : undefined, bounds: { min: scopeMin, max: scopeMax } } }))}>设为范围</button>
                                        <button onClick={() => act(() => run("model.scope", { modelId: model.id, scope: {} }))}>清除</button>
                                    </div>
                                )}
                                <div className="fj-button-row">
                                    <button disabled={!activeNode || activeNode.locked} onClick={() => regionEdit("paint")}>
                                        范围着色
                                    </button>
                                    <button disabled={!activeNode || activeNode.locked} onClick={() => regionEdit("delete")}>
                                        范围擦除
                                    </button>
                                    <button disabled={!activeNode || activeNode.locked} onClick={() => regionEdit("extract")}>
                                        提取预制体
                                    </button>
                                </div>
                            </section>
                            {!editInstance && (
                                <section>
                                    <h3>共享与导出</h3>
                                    <select aria-label="加入画布" value="" onChange={(e) => addToBoard(model, e.target.value)}>
                                        <option value="" disabled>
                                            加入无限画布…
                                        </option>
                                        {project.boards.map((board) => (
                                            <option key={board.id} value={board.id}>
                                                {board.name}
                                            </option>
                                        ))}
                                    </select>
                                    <div className="fj-button-row">
                                        {["glb", "vxlproj", "forgeax"].map((format) => (
                                            <button key={format} onClick={() => exportFile("model", model.id, format)}>
                                                {format === "forgeax" ? "ForgeAX" : format.toUpperCase()}
                                            </button>
                                        ))}
                                    </div>
                                </section>
                            )}
                        </>
                    )}
                    {viewportScene && scene && (
                        <>
                            <section>
                                <div className="fj-section-title">
                                    <h3>场景布置</h3>
                                    <button onClick={() => select({ kind: "project", id: project.id })}>返回</button>
                                </div>
                                <select aria-label="待放置预制体" value={placementModel} onChange={(e) => setPlacementModel(e.target.value)}>
                                    <option value="">选择预制体…</option>
                                    {prefabs.map((item) => (
                                        <option key={item.id} value={item.id}>
                                            {item.name}
                                        </option>
                                    ))}
                                </select>
                                <div className="fj-button-row">
                                    <button disabled={!placementModel} onClick={() => setPlacing(!placing)}>
                                        {placing ? "取消放置" : "在视口放置"}
                                    </button>
                                    <button disabled={!placementModel} onClick={() => place(position)}>
                                        放在坐标
                                    </button>
                                </div>
                            </section>
                            <section>
                                <h3>场景层级</h3>
                                <div className="fj-list">
                                    {sceneRows(scene.instances).map(({ item, level }) => (
                                        <div className="fj-scene-row" key={item.id} style={{ paddingInlineStart: level * 14 }}>
                                            <input
                                                type="checkbox"
                                                aria-label={`选择${item.name || "实体"}用于编组`}
                                                checked={groupItems.includes(item.id)}
                                                onChange={() => setGroupItems((before) => (before.includes(item.id) ? before.filter((id) => id !== item.id) : [...before, item.id]))}
                                            />
                                            <button data-active={instance?.id === item.id} data-hidden={item.visible === false} onClick={() => selectInstance(item.id)}>
                                                {item.kind === "group" ? <Layers3 size={15} /> : <Box size={15} />}
                                                {item.name || project.models.find(({ id }) => id === item.modelId)?.name || item.modelId || "组"}
                                            </button>
                                        </div>
                                    ))}
                                </div>
                                <button
                                    disabled={!groupItems.length}
                                    onClick={() =>
                                        act(async () => {
                                            await run("scene.group", { sceneId: scene.id, instanceIds: groupItems });
                                            setGroupItems([]);
                                        })
                                    }
                                >
                                    将所选实体编组
                                </button>
                                <Vector label="位置" value={position} onChange={setPosition} />
                                {instance && (
                                    <>
                                        <Vector label="旋转（度）" value={rotation} onChange={setRotation} />
                                        <Vector label="缩放" value={scale} onChange={setScale} />
                                        <button disabled={instance.locked} onClick={() => act(() => run("scene.update", { sceneId: scene.id, instanceId: instance.id, position, rotation, scale }))}>
                                            应用实例变换
                                        </button>
                                        <div className="fj-button-row">
                                            {instance.modelId && (
                                                <button disabled={instance.locked} onClick={() => setEditInstance(true)}>
                                                    独立编辑体素
                                                </button>
                                            )}
                                            {instance.kind === "group" && (
                                                <button disabled={instance.locked} onClick={() => act(() => run("scene.ungroup", { sceneId: scene.id, instanceId: instance.id }))}>
                                                    解散组
                                                </button>
                                            )}
                                            <button onClick={() => act(() => run("scene.visibility", { sceneId: scene.id, instanceId: instance.id, visible: instance.visible === false }))}>{instance.visible === false ? "显示" : "隐藏"}</button>
                                            <button onClick={() => act(() => run("scene.lock", { sceneId: scene.id, instanceId: instance.id, locked: !instance.locked }))}>{instance.locked ? "解锁" : "锁定"}</button>
                                            <button onClick={() => act(() => run("scene.duplicate", { sceneId: scene.id, instanceId: instance.id }))}>复制</button>
                                            <button disabled={instance.locked} onClick={() => act(() => run("scene.remove", { sceneId: scene.id, instanceId: instance.id }))}>
                                                移除
                                            </button>
                                        </div>
                                    </>
                                )}
                            </section>
                            <section>
                                <h3>导出场景</h3>
                                <div className="fj-button-row">
                                    {["glb", "vxlproj", "forgeax"].map((format) => (
                                        <button key={format} onClick={() => exportFile("scene", scene.id, format)}>
                                            {format === "forgeax" ? "ForgeAX" : format.toUpperCase()}
                                        </button>
                                    ))}
                                </div>
                            </section>
                        </>
                    )}
                    {document && (
                        <section>
                            <h3>项目文档</h3>
                            <input aria-label="文档标题" value={document.title} onChange={(e) => setDocument({ ...document, title: e.target.value })} />
                            <textarea aria-label="文档正文" rows={10} value={document.content || ""} onChange={(e) => setDocument({ ...document, content: e.target.value })} />
                            <button
                                disabled={!document.title.trim()}
                                onClick={() =>
                                    act(async () => {
                                        await run("document.save", { id: document.id || undefined, title: document.title, content: document.content || "" });
                                        setDocument(undefined);
                                        loadDocs();
                                    })
                                }
                            >
                                保存文档
                            </button>
                        </section>
                    )}
                    <section className="fj-help">
                        <CircleHelp size={15} />
                        <span>可在宿主对话中操控同一项目，修改会实时同步。</span>
                    </section>
                </aside>
            </div>
            {settingsOpen && (
                <div className="fj-overlay">
                    <form
                        className="fj-dialog"
                        aria-modal="true"
                        role="dialog"
                        aria-labelledby="fj-setup-title"
                        onSubmit={(e) => {
                            e.preventDefault();
                            saveSettings();
                        }}
                    >
                        <div className="fj-section-title">
                            <h2 id="fj-setup-title">Tripo 设置</h2>
                            <button
                                type="button"
                                aria-label="关闭设置"
                                onClick={() => {
                                    setApiKey("");
                                    setSettingsOpen(false);
                                }}
                            >
                                ×
                            </button>
                        </div>
                        <p>{settings?.configured ? "已配置密钥。留空会继续使用已保存的密钥。" : "输入 Tripo API Key，即可生成 3D 模型。密钥保存在本机服务中。"}</p>
                        <label>
                            API Key
                            <input autoFocus type="password" autoComplete="off" placeholder={settings?.configured ? "已保存" : "输入密钥"} value={apiKey} onChange={(e) => setApiKey(e.target.value)} />
                        </label>
                        <label>
                            区域
                            <select value={region} onChange={(e) => setRegion(e.target.value as typeof region)}>
                                <option value="global">国际</option>
                                <option value="cn">中国大陆</option>
                            </select>
                        </label>
                        <label>
                            代理（可选）
                            <input type="url" autoComplete="off" value={proxy} onChange={(e) => setProxy(e.target.value)} />
                        </label>
                        {setupProblem && <p role="status">{setupProblem}</p>}
                        <div className="fj-button-row">
                            <button
                                type="button"
                                onClick={() => {
                                    setApiKey("");
                                    setSettingsOpen(false);
                                }}
                            >
                                稍后配置
                            </button>
                            <button type="button" disabled={pending || !(apiKey || settings?.configured)} onClick={() => saveSettings(true)}>
                                {apiKey || settings?.region !== region || (settings?.proxy || "") !== proxy ? "保存并测试" : "测试连接"}
                            </button>
                            <button className="fj-primary" disabled={pending || !(apiKey || settings?.configured)} type="submit">
                                保存设置
                            </button>
                        </div>
                    </form>
                </div>
            )}
            {nameEdit && (
                <div className="fj-overlay">
                    <form
                        className="fj-dialog"
                        aria-modal="true"
                        role="dialog"
                        aria-label="输入名称"
                        onSubmit={(e) => {
                            e.preventDefault();
                            submitName();
                        }}
                    >
                        <label>
                            名称
                            <input autoFocus value={nameEdit.value} onChange={(e) => setNameEdit({ ...nameEdit, value: e.target.value })} />
                        </label>
                        <div className="fj-button-row">
                            <button type="button" onClick={() => setNameEdit(undefined)}>
                                取消
                            </button>
                            <button type="submit" className="fj-primary" disabled={!nameEdit.value.trim()}>
                                确定
                            </button>
                        </div>
                    </form>
                </div>
            )}
        </main>
    );
}

function AssetRow({ asset, selected, onToggle }: { asset: FjAsset; selected: boolean; onToggle: () => void }) {
    return (
        <label className="fj-asset" title={asset.name}>
            <input type="checkbox" checked={selected} onChange={onToggle} />
            <span>{asset.name}</span>
            <a href={`/api/resources/${asset.resourceId}`} download={asset.name} aria-label={`下载 ${asset.name}`}>
                ↓
            </a>
        </label>
    );
}

function Vector({ label, value, onChange }: { label: string; value: Vec; onChange: (next: Vec) => void }) {
    return (
        <fieldset className="fj-vector">
            <legend>{label}</legend>
            {axes.map((axis, index) => (
                <label key={axis}>
                    <span>{axis}</span>
                    <input
                        type="number"
                        step="any"
                        aria-label={`${label} ${axis}`}
                        value={value[index]}
                        onChange={(event) => {
                            const next = [...value] as Vec;
                            next[index] = Number(event.target.value);
                            onChange(next);
                        }}
                    />
                </label>
            ))}
        </fieldset>
    );
}

function sceneRows(instances: Instance[]) {
    const rows: { item: Instance; level: number }[] = [];
    const visited = new Set<string>();
    function visit(parentId: string | undefined, level: number) {
        for (const item of instances) {
            if (!visited.has(item.id) && item.parentId === parentId) {
                visited.add(item.id);
                rows.push({ item, level });
                visit(item.id, level + 1);
            }
        }
    }
    visit(undefined, 0);
    for (const item of instances) if (!visited.has(item.id)) rows.push({ item, level: 0 });
    return rows;
}
