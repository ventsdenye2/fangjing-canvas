import { readdirSync, readFileSync } from "node:fs";
import { dirname, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import react from "@vitejs/plugin-react";
import { defineConfig, type Plugin } from "vite";

import { parseChangelog } from "./src/lib/release";

const webDir = dirname(fileURLToPath(import.meta.url));
const localVersion = readFileSync(resolve(webDir, "../VERSION"), "utf8").trim() || "dev";
const localChangelog = readFileSync(resolve(webDir, "../CHANGELOG.md"), "utf8");
const studioApiPath = "^/api/(health|state|actions|events|library|resources|models|boards|directors|docs|bambu|tripo|creative|voxel)(/|\\?|$)";
const studioApi = new RegExp(studioApiPath);

function loopbackStudioApi(): Plugin {
    return {
        name: "loopback-studio-api",
        configureServer(server) {
            server.middlewares.use((req, res, next) => {
                if (!studioApi.test(req.url ?? "") || ["127.0.0.1", "::1", "::ffff:127.0.0.1"].includes(req.socket.remoteAddress ?? "")) return next();
                res.writeHead(403, { "Content-Type": "application/json" });
                res.end(JSON.stringify({ error: "Local connection required" }));
            });
        },
    };
}

// Expose /plugins/index.json with local plugin files from public/plugins.
// The frontend can discover and list them when enabled; development reads the directory live, while builds emit a static registry.
function localPluginsManifest(): Plugin {
    const pluginsDir = resolve(webDir, "public/plugins");
    const base = process.env.VITE_BASE || "/";
    const publicBase = base.endsWith("/") ? base : `${base}/`;
    const listLocalPlugins = () => {
        try {
            return readdirSync(pluginsDir)
                .filter((file) => file.endsWith(".js"))
                .sort()
                .map((file) => `${publicBase}plugins/${file}`);
        } catch {
            return [];
        }
    };
    return {
        name: "local-plugins-manifest",
        configureServer(server) {
            server.middlewares.use("/plugins/index.json", (_req, res) => {
                res.setHeader("Content-Type", "application/json");
                res.end(JSON.stringify(listLocalPlugins()));
            });
        },
        generateBundle() {
            this.emitFile({ type: "asset", fileName: "plugins/index.json", source: JSON.stringify(listLocalPlugins()) });
        },
    };
}

export default defineConfig({
    base: process.env.VITE_BASE || "/",
    plugins: [react(), localPluginsManifest(), loopbackStudioApi()],
    // In dev the director desk runs its own Vite server (director-desk/, port 5174); proxy it so the iframe stays same-origin.
    server: {
        proxy: {
            "/director-desk": { target: "http://127.0.0.1:5174", ws: true },
            [studioApiPath]: { target: `http://127.0.0.1:${process.env.FANGJING_STUDIO_PORT || process.env.FANGJING_PORT || 47831}` },
        },
    },
    resolve: {
        alias: {
            "@": resolve(webDir, "src"),
        },
    },
    define: {
        __APP_VERSION__: JSON.stringify(localVersion),
        __APP_RELEASES__: JSON.stringify(parseChangelog(localChangelog)),
    },
});
