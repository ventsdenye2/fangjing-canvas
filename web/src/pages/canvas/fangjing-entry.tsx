import { useEffect, useState } from "react";
import { Navigate, useSearchParams } from "react-router-dom";
import { fjAction, fjRequest, type Board, type FjState } from "@/services/api/fangjing";
import HomePage from "@/pages/home";

const lastBoard = "fangjing:last-board";
let creating: Promise<Board> | undefined;

export function rememberFangjingBoard(id: string) {
    try {
        localStorage.setItem(lastBoard, id);
    } catch {
        /* Storage can be disabled. */
    }
}

function rememberedBoard() {
    try {
        return localStorage.getItem(lastBoard);
    } catch {
        return null;
    }
}

export function FangjingCanvasEntry({ legacy = false }: { legacy?: boolean }) {
    const [params] = useSearchParams();
    const requested = params.get("board");
    const [destination, setDestination] = useState<string>();
    const [error, setError] = useState("");
    const [attempt, setAttempt] = useState(0);
    useEffect(() => {
        let active = true;
        void (async () => {
            if (import.meta.env.VITE_GITHUB_PAGES === "true") {
                setDestination(legacy ? "/canvas" : "/canvas?mode=recent");
                return;
            }
            const health = await fjRequest<{ service: string }>("/api/health").catch(() => null);
            if (!active) return;
            if (health?.service !== "fangjing-canvas") {
                setDestination(legacy ? "/canvas" : "/");
                return;
            }
            const { project } = await fjRequest<FjState>("/api/state?summary=1");
            const boards = project.boards;
            const saved = rememberedBoard();
            const board =
                boards.find(({ id }) => id === requested) ||
                boards.find(({ id }) => id === saved) ||
                boards[0] ||
                (await (creating ??= fjAction<Board>("board.create", { name: "无限画布" })
                    .then(({ result }) => result)
                    .finally(() => {
                        creating = undefined;
                    })));
            if (active) setDestination(`/canvas/${encodeURIComponent(board.id)}`);
        })().catch((reason: Error) => {
            if (active) setError(reason.message);
        });
        return () => {
            active = false;
        };
    }, [requested, attempt, legacy]);
    if (destination === "/") return <HomePage />;
    if (destination) return <Navigate to={destination} replace />;
    if (error)
        return (
            <main className="grid flex-1 place-content-center gap-3 p-8">
                <p role="alert">{error}</p>
                <button
                    onClick={() => {
                        setError("");
                        setAttempt(attempt + 1);
                    }}
                >
                    重试
                </button>
            </main>
        );
    return <main className="p-8">正在读取画布…</main>;
}
