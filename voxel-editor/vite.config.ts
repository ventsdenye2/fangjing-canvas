import { defineConfig } from "vite";

export default defineConfig({
    base: "./",
    build: { outDir: "../web/public/voxel-editor", emptyOutDir: true, chunkSizeWarningLimit: 1500 },
});
