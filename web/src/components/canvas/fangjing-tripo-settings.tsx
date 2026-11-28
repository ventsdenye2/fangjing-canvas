import { useEffect, useState } from "react";
import { Alert, Button, Input, Modal, Select } from "antd";
import { fjRequest, type TripoSettings } from "@/services/api/fangjing";

export function FangjingTripoSettings({ onClose, onSaved }: { onClose: () => void; onSaved: () => void }) {
    const [settings, setSettings] = useState<TripoSettings>();
    const [key, setKey] = useState("");
    const [region, setRegion] = useState<TripoSettings["region"]>("global");
    const [proxy, setProxy] = useState("");
    const [busy, setBusy] = useState(false);
    const [feedback, setFeedback] = useState<{ success: boolean; message: string }>();
    useEffect(() => {
        let active = true;
        void fjRequest<TripoSettings>("/api/tripo/settings")
            .then((value) => {
                if (!active) return;
                setSettings(value);
                setRegion(value.region);
                setProxy(value.proxy || "");
            })
            .catch((error: Error) => {
                if (active) setFeedback({ success: false, message: error.message });
            });
        return () => {
            active = false;
        };
    }, []);

    const changed = Boolean(key.trim()) || region !== settings?.region || proxy.trim() !== (settings?.proxy || "");
    const canSave = Boolean(settings && (key.trim() || (settings.configured && region === settings.region)));
    async function save(test: boolean) {
        if (busy || !canSave) return;
        setBusy(true);
        setFeedback(undefined);
        try {
            if (changed) {
                const next = await fjRequest<TripoSettings>("/api/tripo/settings", "PUT", { region, proxy: proxy.trim() || null, ...(key.trim() ? { apiKey: key.trim() } : {}) });
                setSettings(next);
                setKey("");
            }
            if (test) {
                const result = await fjRequest<{ ok: boolean; message?: string }>("/api/tripo/test", "POST", {});
                setFeedback({ success: result.ok, message: result.ok ? "Tripo 连接成功" : result.message || "Tripo 连接失败" });
            } else onSaved();
        } catch (error) {
            setFeedback({ success: false, message: error instanceof Error ? error.message : "Tripo 设置失败" });
        } finally {
            setBusy(false);
        }
    }

    return (
        <Modal
            title="Tripo 设置"
            open
            onCancel={onClose}
            maskClosable={!busy}
            closable={!busy}
            keyboard={!busy}
            footer={[
                <Button key="later" disabled={busy} onClick={onClose}>
                    关闭
                </Button>,
                <Button key="test" disabled={busy || !canSave} onClick={() => void save(true)}>
                    {changed ? "保存并测试" : "测试连接"}
                </Button>,
                <Button key="save" type="primary" loading={busy} disabled={!canSave} onClick={() => void save(false)}>
                    保存设置
                </Button>,
            ]}
        >
            <form
                className="grid gap-3"
                onSubmit={(event) => {
                    event.preventDefault();
                    void save(false);
                }}
            >
                <label htmlFor="fangjing-tripo-key">API Key</label>
                <Input.Password
                    id="fangjing-tripo-key"
                    autoFocus
                    autoComplete="off"
                    value={key}
                    onChange={(event) => setKey(event.target.value)}
                    placeholder={settings?.configured && settings.region === region ? "已保存，留空沿用现有密钥" : "密钥保存在本机服务中"}
                />
                <label htmlFor="fangjing-tripo-region">区域</label>
                <Select
                    id="fangjing-tripo-region"
                    value={region}
                    onChange={setRegion}
                    options={[
                        { value: "global", label: "国际" },
                        { value: "cn", label: "中国大陆" },
                    ]}
                />
                <label htmlFor="fangjing-tripo-proxy">代理（可选）</label>
                <Input id="fangjing-tripo-proxy" value={proxy} onChange={(event) => setProxy(event.target.value)} placeholder="http://127.0.0.1:端口" />
                {feedback && <Alert type={feedback.success ? "success" : "error"} message={feedback.message} />}
            </form>
        </Modal>
    );
}
