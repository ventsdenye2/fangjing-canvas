import { afterEach, expect, it, vi } from "vitest";
import type { DirectorObject } from "../schema/directorProject";
import { editVoxel, resolveVoxelCanvasOrigin, useVoxelStudio } from "./voxelStudio";

const object: DirectorObject = {
  id: "object", name: "Voxel", kind: "prop", visible: true, locked: false,
  transform: { position: [0, 0, 0], rotation: [0, 0, 0], scale: [1, 1, 1] },
  voxel: { modelId: "prefab", sceneId: "scene", instanceId: "object" },
};
const pick = { objectId: "object", nodeId: "voxels", cell: [0, 5, 5] as [number, number, number], normal: [-1, 0, 0] as [number, number, number] };
const summary = {
  revision: 1, jobs: [],
  project: { assets: [], models: [], scenes: [{ id: "scene", instances: [{ id: "object", modelId: "private" }] }] },
};

afterEach(() => {
  vi.unstubAllGlobals();
  useVoxelStudio.setState(useVoxelStudio.getInitialState());
});

it("uses private instance backing and sends an expanded neighbouring cell for the add brush", async () => {
  const requests: unknown[] = [];
  useVoxelStudio.setState({ summary, target: "instance", color: "#283745" });
  vi.stubGlobal("fetch", vi.fn(async (url: string, options: RequestInit) => {
    if (url.startsWith("/api/state")) return Response.json(summary);
    requests.push(JSON.parse(String(options.body)));
    return Response.json({ result: true });
  }));
  await editVoxel(object, pick, "add");
  expect(requests).toEqual([{ type: "model.paint", modelId: "private", sceneId: "scene", instanceId: "object", nodeId: "voxels",
    edits: [{ x: -1, y: 5, z: 5, color: "#283745" }] }]);
  expect(useVoxelStudio.getState().pick).toBeNull();
});

it("deletes from the shared prefab only when the prefab scope is selected", async () => {
  const requests: unknown[] = [];
  useVoxelStudio.setState({ summary, target: "prefab" });
  vi.stubGlobal("fetch", vi.fn(async (url: string, options: RequestInit) => {
    if (url.startsWith("/api/state")) return Response.json(summary);
    requests.push(JSON.parse(String(options.body)));
    return Response.json({ result: true });
  }));
  await editVoxel(object, pick, "delete");
  expect(requests).toEqual([{ type: "model.paint", modelId: "prefab", nodeId: "voxels", edits: [{ x: 0, y: 5, z: 5, color: null }] }]);
});

it("keeps the board-card ID distinct from the director session and resolves model provenance", () => {
  const query = new URLSearchParams({ boardId: "board", instanceId: "desk-card", directorId: "director-document" });
  const model = { kind: "model" as const, sourceNodeId: "raw-model", fileName: "fixture.glb", name: "Fixture", url: "/api/resources/raw-asset", resourceId: "raw-asset" };
  expect(resolveVoxelCanvasOrigin(query, model.sourceNodeId, [], [model])).toEqual({ boardId: "board", deskNodeId: "desk-card", sourceNodeId: "raw-model" });
  expect(resolveVoxelCanvasOrigin(query, undefined, ["raw-asset"], [model]).sourceNodeId).toBe("raw-model");
  expect(resolveVoxelCanvasOrigin(query, undefined, ["raw-asset"], [model, { ...model, sourceNodeId: "other-model" }])).toEqual({ boardId: "board", deskNodeId: "desk-card", sourceNodeId: undefined });
  expect(resolveVoxelCanvasOrigin(new URLSearchParams({ directorId: "director-document" }), model.sourceNodeId, [], [model])).toEqual({});
});
