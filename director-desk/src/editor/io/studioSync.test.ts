import { afterEach, expect, it, vi } from "vitest";
import { createInitialDirectorState, useDirectorStore } from "../store/directorStore";
import { createStudioSync } from "./studioSync";

afterEach(() => {
  vi.unstubAllGlobals();
  window.history.replaceState({}, "", "/");
});

it("shares the canvas card project with Studio and respects concurrent host edits", async () => {
  window.history.replaceState({}, "", "/director-desk/?instanceId=canvas-director");
  const local = createInitialDirectorState();
  useDirectorStore.setState(local);
  let remote = { id: "canvas-director", name: "分镜", updatedAt: "1", project: structuredClone(local.project) };
  remote.project.scene.backgroundColor = "#121212";
  const received: unknown[] = [];
  vi.stubGlobal("fetch", vi.fn(async (url: string, options?: RequestInit) => {
    if (url === "/api/health") return Response.json({ service: "fangjing-canvas" });
    if (url === "/api/directors/canvas-director") return Response.json(remote);
    if (url === "/api/actions?summary=1") {
      const save = JSON.parse(String(options?.body));
      received.push(save);
      if (save.expectedUpdatedAt !== remote.updatedAt) return Response.json({ error: "conflict" }, { status: 409 });
      remote = { ...remote, updatedAt: "2", project: save.project };
      return Response.json({ result: remote });
    }
    throw new Error(url);
  }));
  const status = vi.fn();
  const session = createStudioSync(Promise.resolve(), status);
  try {
    await session.open;
    expect(useDirectorStore.getState().project.scene.backgroundColor).toBe("#121212");
    useDirectorStore.getState().updateScene({ backgroundColor: "#232323" });
    await expect(session.flush()).resolves.toBe(true);
    expect(received[0]).toMatchObject({ type: "director.save", directorId: "canvas-director", expectedUpdatedAt: "1" });
    expect(remote.project.scene.backgroundColor).toBe("#232323");

    remote = { ...remote, updatedAt: "3", project: structuredClone(remote.project) };
    remote.project.scene.backgroundColor = "#343434";
    useDirectorStore.getState().updateScene({ backgroundColor: "#454545" });
    await expect(session.flush()).resolves.toBe(false);
    expect(status).toHaveBeenLastCalledWith("conflict");
    expect(useDirectorStore.getState().project.scene.backgroundColor).toBe("#454545");
    await session.reload();
    expect(useDirectorStore.getState().project.scene.backgroundColor).toBe("#343434");
  } finally {
    session.stop();
  }
});
