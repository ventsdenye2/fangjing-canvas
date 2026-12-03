import { useEffect, useState } from "react";
import { fjRequest } from "@/services/api/fangjing";

let hostCheck: Promise<boolean> | undefined;

export function useFangjingHost() {
    const [local, setLocal] = useState(false);
    useEffect(() => {
        if (import.meta.env.VITE_GITHUB_PAGES === "true") return;
        let active = true;
        hostCheck ??= fjRequest<{ service: string }>("/api/health")
            .then(({ service }) => service === "fangjing-canvas")
            .catch(() => false);
        void hostCheck.then((present) => {
            if (active) setLocal(present);
        });
        return () => {
            active = false;
        };
    }, []);
    return local;
}
