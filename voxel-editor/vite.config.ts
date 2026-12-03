import { fileURLToPath } from "node:url";
import { defineConfig } from "vite";

export default defineConfig({
    base: "./",
    resolve: { dedupe: ["three"] },
    server: { fs: { allow: [fileURLToPath(new URL(".", import.meta.url)), fileURLToPath(new URL("../studio/geometry", import.meta.url))] } },
    build: { outDir: "../web/public/voxel-editor", emptyOutDir: true, chunkSizeWarningLimit: 1500 },
});
