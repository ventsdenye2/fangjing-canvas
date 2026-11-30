import { getMediaBlob } from "@/services/file-storage";
import type { CanvasNodeData } from "@/types/canvas";
import { fjAction, fjRequest, importFangjingFiles, type FjState, type Job } from "./fangjing";
import { publishLibraryBlob } from "./project-library";

export type StudioAnimationOperation = "rig-check" | "rig" | "retarget";
type AnimationParams = Record<string, string | number | boolean>;
type StudioInput = { input: string } | { assetId: string };

export function studioAnimationParameters(operation: StudioAnimationOperation, params: AnimationParams) {
    if (operation === "rig-check") return {};
    if (operation === "rig") return {
        model: String(params.model),
        rig_type: String(params.rigType),
        spec: String(params.spec),
        out_format: String(params.outFormat),
    };
    return {
        animation: String(params.animation),
        out_format: String(params.outFormat),
        animate_in_place: Boolean(params.animateInPlace),
    };
}

export async function resolveStudioAnimationInput(node: CanvasNodeData, operation: StudioAnimationOperation, signal: AbortSignal): Promise<StudioInput> {
    const metadata = node.metadata;
    if (operation === "retarget") {
        if (metadata?.model3dTaskKind !== "rig" || !metadata.model3dSourceTaskId) throw new Error("请先对该模型绑定骨骼。");
        return { input: metadata.model3dSourceTaskId };
    }
    if (metadata?.model3dSourceTaskId) return { input: metadata.model3dSourceTaskId };
    return { assetId: await resolveStudioModelResource(node, signal) };
}

export async function resolveStudioModelResource(node: CanvasNodeData, signal: AbortSignal): Promise<string> {
    const metadata = node.metadata;
    const resourceId = metadata?.resourceId ?? /\/api\/resources\/([\w-]+)$/i.exec(metadata?.content ?? "")?.[1];
    if (resourceId) return resourceId;

    let blob = metadata?.storageKey ? await getMediaBlob(metadata.storageKey) : undefined;
    if (!blob && metadata?.content) {
        const response = await fetch(metadata.content, { signal });
        if (response.ok) blob = await response.blob();
    }
    signal.throwIfAborted();
    if (!blob?.size) throw new Error("无法读取原模型。");
    const mime = blob.type || metadata?.mimeType || "model/gltf-binary";
    const name = node.title.replace(/[\\/:*?"<>|]/g, "_") || "model";
    const extension = /fbx/i.test(mime) ? "fbx" : /wavefront|\/obj/i.test(mime) ? "obj" : /gltf\+json/i.test(mime) ? "gltf" : "glb";
    const fileName = /\.(glb|gltf|obj|fbx)$/i.test(name) ? name : `${name}.${extension}`;
    if (metadata?.storageKey) {
        const assetId = await publishLibraryBlob(blob.type === mime ? blob : new Blob([blob], { type: mime }), name, `browser:storage:${metadata.storageKey}`, undefined, fileName);
        if (!assetId) throw new Error("原模型未登记到素材库。");
        return assetId;
    }
    const { result } = await importFangjingFiles([new File([blob], fileName, { type: mime })]);
    if (!result.assetIds[0]) throw new Error("原模型未登记到素材库。");
    return result.assetIds[0];
}

function nextStatus(signal: AbortSignal) {
    return new Promise<void>((resolve, reject) => {
        if (signal.aborted) return reject(signal.reason);
        const stop = () => { clearTimeout(timer); reject(signal.reason); };
        const timer = setTimeout(() => { signal.removeEventListener("abort", stop); resolve(); }, 1000);
        signal.addEventListener("abort", stop, { once: true });
    });
}

async function readJob(jobId: string, signal: AbortSignal) {
    const state = await fjRequest<FjState>("/api/state?summary=1", "GET", undefined, signal);
    return { state, job: state.jobs.find(({ id }) => id === jobId) };
}

export async function runStudioAnimation(operation: StudioAnimationOperation, input: StudioInput | undefined, params: AnimationParams, options: {
    signal: AbortSignal; recoverJobId?: string; retryFailed?: boolean; onJob?: (id: string) => void; onTask?: (id: string) => void;
}) {
    const { signal, recoverJobId, retryFailed, onJob, onTask } = options;
    let jobId = recoverJobId;
    if (jobId) {
        const { job } = await readJob(jobId, signal);
        if (!job) throw new Error("素材库中已找不到这次任务。");
        if (retryFailed && (job.status === "failed" || job.status === "cancelled")) {
            jobId = (await fjAction<{ jobId: string }>("job.retry", { jobId })).result.jobId;
        }
    } else {
        signal.throwIfAborted();
        if (!input) throw new Error("缺少三维模型来源。");
        jobId = (await fjAction<{ jobId: string }>("tripo.submit", {
            operation: `animations/${operation}`, ...input, parameters: studioAnimationParameters(operation, params),
        })).result.jobId;
    }
    onJob?.(jobId);
    let previousTask: string | undefined;
    for (;;) {
        const { job, state } = await readJob(jobId, signal);
        if (!job) throw new Error("素材库中已找不到这次任务。");
        if (job.taskId && job.taskId !== previousTask) {
            onTask?.(job.taskId);
            previousTask = job.taskId;
        }
        if (job.status === "succeeded") {
            const assetId = (job.assetIds ?? job.result?.assetIds)?.[0];
            return { job, asset: state.project.assets.find(({ id }) => id === assetId) };
        }
        throwIfFailed(job);
        await nextStatus(signal);
    }
}

function throwIfFailed(job: Job) {
    if (job.status === "failed" || job.status === "cancelled") throw new Error(job.error || (job.status === "cancelled" ? "任务已取消。" : "三维任务失败。"));
}
