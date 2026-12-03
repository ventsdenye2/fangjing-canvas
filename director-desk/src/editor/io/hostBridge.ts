import { useDirectorStore } from "../store/directorStore";
import { attachVoxelModel, notifyVoxelError, useVoxelStudio } from "./voxelStudio";

interface HostPanoramaPayload {
  edgeId?: unknown;
  sourceNodeId?: unknown;
  imageUrl?: unknown;
  fileName?: unknown;
}

interface HostModelPayload {
  sourceNodeId?: unknown;
  url?: unknown;
  fileName?: unknown;
  name?: unknown;
  modelId?: unknown;
  resourceId?: unknown;
}

interface HostSessionPayload {
  instanceId?: unknown;
  theme?: unknown;
}

interface HostCanvasAssetPayload {
  sourceNodeId?: unknown;
  kind?: unknown;
  url?: unknown;
  fileName?: unknown;
  name?: unknown;
  thumbUrl?: unknown;
  modelId?: unknown;
  resourceId?: unknown;
}

export interface HostCanvasAsset {
  sourceNodeId: string;
  kind: "model" | "image";
  url: string;
  fileName: string;
  name: string;
  thumbUrl?: string;
  modelId?: string;
  resourceId?: string;
}

export interface HostCaptureItemPayload {
  dataUrl?: unknown;
  fileName?: unknown;
}

export interface HostCaptureBatchPayload {
  captures?: HostCaptureItemPayload[];
}

interface HostConnectedPanorama {
  edgeId: string;
  sourceNodeId: string;
}


let initialized = false;
let hostConnectedPanorama: HostConnectedPanorama | null = null;
let removeUnsubscribe: (() => void) | null = null;
let suppressNextPanoramaRemovalNotice = false;
let canvasAssets: HostCanvasAsset[] = [];
const canvasAssetListeners = new Set<(assets: HostCanvasAsset[]) => void>();

function normalizeString(value: unknown) {
  return typeof value === "string" ? value.trim() : "";
}

function getHostOrigin() {
  return window.location.origin;
}

function normalizeTheme(value: unknown): "dark" | "light" | null {
  return value === "light" || value === "dark" ? value : null;
}

function applyDirectorDeskTheme(theme: "dark" | "light") {
  document.documentElement.dataset.theme = theme;
  document.documentElement.classList.toggle("dark", theme === "dark");
}

function getInitialHostTheme() {
  try {
    return normalizeTheme(new URLSearchParams(window.location.search).get("theme"));
  } catch {
    return null;
  }
}

function notifyPanoramaRemoved() {
  if (!hostConnectedPanorama) {
    return;
  }

  window.parent?.postMessage(
    {
      type: "storyai:director-desk-panorama-removed",
      payload: hostConnectedPanorama,
    },
    getHostOrigin()
  );
  hostConnectedPanorama = null;
}


function subscribeToPanoramaRemoval() {
  if (removeUnsubscribe) {
    return;
  }

  let previousPanoramaAssetId = useDirectorStore.getState().project.panoramaAssetId;
  removeUnsubscribe = useDirectorStore.subscribe((state) => {
    const nextPanoramaAssetId = state.project.panoramaAssetId;

    if (previousPanoramaAssetId && !nextPanoramaAssetId) {
      if (suppressNextPanoramaRemovalNotice) {
        suppressNextPanoramaRemovalNotice = false;
        hostConnectedPanorama = null;
      } else {
        notifyPanoramaRemoved();
      }
    }

    previousPanoramaAssetId = nextPanoramaAssetId;
  });
}

function importHostPanorama(payload: HostPanoramaPayload) {
  const imageUrl = normalizeString(payload.imageUrl);
  if (!imageUrl) {
    return;
  }

  const fileName = normalizeString(payload.fileName) || "画布全景图.png";
  const edgeId = normalizeString(payload.edgeId);
  const sourceNodeId = normalizeString(payload.sourceNodeId);

  hostConnectedPanorama = edgeId && sourceNodeId ? { edgeId, sourceNodeId } : null;
  const { project } = useDirectorStore.getState();
  const current = project.assets.find((asset) => asset.id === project.panoramaAssetId);
  if (current?.hostSourceId === sourceNodeId && current.url === imageUrl && current.fileName === fileName) return;
  useDirectorStore.getState().addImportedAsset({
    kind: "panorama",
    name: fileName,
    fileName,
    url: imageUrl,
    projectionMode: "backdrop",
    hostSourceId: sourceNodeId || undefined,
  });
}

function parseCanvasAssets(payload: { assets?: unknown }) {
  if (!Array.isArray(payload.assets)) return [];
  const assets: HostCanvasAsset[] = [];
  for (const item of payload.assets) {
    const sourceNodeId = normalizeString((item as HostCanvasAssetPayload)?.sourceNodeId);
    const url = normalizeString((item as HostCanvasAssetPayload)?.url);
    const kind = (item as HostCanvasAssetPayload)?.kind === "image" ? "image" : (item as HostCanvasAssetPayload)?.kind === "model" ? "model" : null;
    const modelId = normalizeString((item as HostCanvasAssetPayload)?.modelId);
    const resourceId = normalizeString((item as HostCanvasAssetPayload)?.resourceId);
    if (!sourceNodeId || (!url && !modelId) || !kind) continue;
    const fileName = normalizeString((item as HostCanvasAssetPayload)?.fileName) || (kind === "image" ? "画布图片.png" : "画布模型.glb");
    assets.push({
      sourceNodeId,
      kind,
      url,
      fileName,
      name: normalizeString((item as HostCanvasAssetPayload)?.name) || fileName,
      thumbUrl: normalizeString((item as HostCanvasAssetPayload)?.thumbUrl) || undefined,
      ...(modelId ? { modelId } : {}),
      ...(resourceId ? { resourceId } : {}),
    });
  }
  return assets;
}

function setCanvasAssets(next: HostCanvasAsset[]) {
  canvasAssets = next;
  canvasAssetListeners.forEach((listener) => listener(next));
}

export function getHostCanvasAssets() {
  return canvasAssets;
}

export function subscribeHostCanvasAssets(listener: (assets: HostCanvasAsset[]) => void) {
  canvasAssetListeners.add(listener);
  listener(canvasAssets);
  return () => {
    canvasAssetListeners.delete(listener);
  };
}

async function applyHostModel(payload: HostModelPayload, addToScene: boolean) {
  const modelId = normalizeString(payload.modelId);
  const resourceId = normalizeString(payload.resourceId);
  const url = normalizeString(payload.url) || (resourceId ? "/api/resources/" + encodeURIComponent(resourceId) : "");
  if (!url && !modelId) return;

  const fileName = normalizeString(payload.fileName) || "画布模型.glb";
  const name = normalizeString(payload.name) || fileName;
  const sourceNodeId = normalizeString(payload.sourceNodeId);
  if (!sourceNodeId) return;

  const store = useDirectorStore.getState();
  if (!addToScene && !store.project.assets.some(item => item.sourceType === "model" && item.hostSourceId === sourceNodeId)) return;
  const studioAssetIds = resourceId ? [resourceId] : [];
  store.upsertHostModelAsset({ hostSourceId: sourceNodeId, name, fileName, url, studioAssetIds });
  if (!modelId || !useVoxelStudio.getState().directorId) return;
  const project = useDirectorStore.getState().project;
  const asset = project.assets.find(item => item.sourceType === "model" && item.hostSourceId === sourceNodeId);
  if (!asset) return;
  for (const object of project.objects) {
    if (object.assetRefId !== asset.id || object.voxel?.modelId === modelId) continue;
    await attachVoxelModel(modelId, { objectId: object.id, sourceAssetIds: studioAssetIds, select: addToScene });
  }
}

export function importHostModel(payload: HostModelPayload) {
  return applyHostModel(payload, true);
}

// Host messages are applied in order; a session switch reads storage, so later imports wait for it.
let hostMessageQueue: Promise<void> = Promise.resolve();

async function openHostSession(payload: HostSessionPayload) {
  const instanceId = normalizeString(payload.instanceId);
  const theme = normalizeTheme(payload.theme);
  if (theme) {
    applyDirectorDeskTheme(theme);
  }
  suppressNextPanoramaRemovalNotice = true;
  await useDirectorStore.getState().openScopedScene(instanceId || null);
  suppressNextPanoramaRemovalNotice = false;
  hostConnectedPanorama = null;
}

export function postDirectorDeskCapturesToHost(
  captures: Array<{
    dataUrl: string;
    fileName?: string;
  }>
) {
  const normalizedCaptures = captures
    .map((capture, index) => {
      const dataUrl = normalizeString(capture.dataUrl);
      if (!dataUrl) {
        return null;
      }

      return {
        dataUrl,
        fileName: normalizeString(capture.fileName) || `director-desk-capture-${index + 1}.png`,
      };
    })
    .filter((capture): capture is { dataUrl: string; fileName: string } => Boolean(capture));

  if (normalizedCaptures.length === 0) {
    return;
  }

  window.parent?.postMessage(
    {
      type: "storyai:director-desk-captures-sent",
      payload: {
        captures: normalizedCaptures,
      },
    },
    getHostOrigin()
  );
}

function handleHostMessage(event: MessageEvent) {
  if (event.origin !== getHostOrigin()) {
    return;
  }

  const payload = event.data?.payload || {};

  if (event.data?.type === "storyai:director-desk-session") {
    hostMessageQueue = hostMessageQueue.then(() => openHostSession(payload as HostSessionPayload));
    return;
  }

  if (event.data?.type === "storyai:director-desk-panorama") {
    hostMessageQueue = hostMessageQueue.then(() => importHostPanorama(payload as HostPanoramaPayload));
    return;
  }

  if (event.data?.type === "storyai:director-desk-model") {
    hostMessageQueue = hostMessageQueue.then(() => importHostModel(payload as HostModelPayload)).catch(notifyVoxelError);
    return;
  }

  if (event.data?.type === "storyai:director-desk-command") {
    const requestId = normalizeString(event.data?.requestId);
    // Queued behind session loads and imports, so a command sent right after opening sees the restored scene.
    hostMessageQueue = hostMessageQueue.then(async () => {
      const reply = (body: { result?: unknown; error?: string }) => window.parent?.postMessage({ type: "storyai:director-desk-command-result", requestId, ...body }, getHostOrigin());
      try {
        const { runDirectorCommand } = await import("./agentCommands");
        reply({ result: await runDirectorCommand(payload as Record<string, unknown>) });
      } catch (error) {
        reply({ error: error instanceof Error ? error.message : String(error) });
      }
    });
    return;
  }

  if (event.data?.type === "storyai:director-desk-assets") {
    hostMessageQueue = hostMessageQueue.then(async () => {
      const assets = parseCanvasAssets(payload as { assets?: unknown });
      setCanvasAssets(assets);
      for (const asset of assets) if (asset.kind === "model") await applyHostModel(asset, false).catch(notifyVoxelError);
    }).catch(notifyVoxelError);
  }
}

export function initDirectorDeskHostBridge() {
  if (initialized) {
    return hostMessageQueue;
  }

  initialized = true;
  applyDirectorDeskTheme(getInitialHostTheme() ?? "dark");
  // Load the scene named in the URL first; host messages queue behind it.
  const parameters = new URLSearchParams(window.location.search);
  const initialScope = parameters.get("directorId") || parameters.get("instanceId");
  hostMessageQueue = hostMessageQueue.then(() => useDirectorStore.getState().openScopedScene(initialScope));
  window.addEventListener("message", handleHostMessage);
  subscribeToPanoramaRemoval();
  return hostMessageQueue;
}

export function clearDirectorDeskHostBridge() {
  if (!initialized) {
    return;
  }

  initialized = false;
  hostMessageQueue = Promise.resolve();
  hostConnectedPanorama = null;
  setCanvasAssets([]);
  suppressNextPanoramaRemovalNotice = false;
  window.removeEventListener("message", handleHostMessage);
  removeUnsubscribe?.();
  removeUnsubscribe = null;
}
