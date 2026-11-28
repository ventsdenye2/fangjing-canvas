import { useEffect, useRef } from "react";
import { App } from "antd";
import { fjAction, watchFangjing, type Job } from "@/services/api/fangjing";

const jobLabels: Record<string, string> = { voxel: "体素化", tripo: "Tripo 建模", creative: "生成素材" };

export function FangjingJobFeedback() {
    const { message } = App.useApp();
    const messageRef = useRef(message);
    messageRef.current = message;
    useEffect(() => {
        let revision = -1;
        const observed = new Map<string, Job["status"]>();
        return watchFangjing((state) => {
            if (state.revision < revision) return;
            const starting = revision === -1;
            revision = state.revision;
            for (const job of state.jobs) {
                const previous = observed.get(job.id);
                if (previous === job.status) continue;
                observed.set(job.id, job.status);
                if (starting) continue;
                const toast = messageRef.current;
                const label = jobLabels[job.kind || ""] || "任务";
                if (!previous) void toast.info(`${label}已提交`, 2);
                if (job.status === "succeeded") void toast.success(`${label}完成`, 3);
                if (job.status === "failed") {
                    const toastKey = `fangjing-job-${job.id}`;
                    void toast.error({
                        key: toastKey,
                        duration: 7,
                        content: (
                            <span>
                                {label}失败：{job.error || "本地服务未返回原因"}{" "}
                                <button
                                    className="ml-1 underline"
                                    onClick={() => {
                                        void fjAction("job.retry", { jobId: job.id }).then(
                                            () => toast.destroy(toastKey),
                                            (error: Error) => {
                                                void toast.error(error.message, 4);
                                            },
                                        );
                                    }}
                                >
                                    重试
                                </button>
                            </span>
                        ),
                    });
                }
            }
        });
    }, []);
    return null;
}
