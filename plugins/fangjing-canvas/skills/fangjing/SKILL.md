---
name: fangjing
description: 打开方境无限画布，转换体素、编辑场景和使用 Tripo 生成模型。
---
Call studio_open to start or reconnect and show the canvas link. If Tripo is unconfigured, ask the user to enter their key in the local settings. Consult the existing project notes and maintain a concise summary of confirmed creative decisions, asset roles and unfinished work using document.save after meaningful changes. Never store credentials there. Imported and generated assets enter the shared library. Generating a model or converting to voxels automatically places a result node in the active canvas. Inspect activeBoardId, pass boardId and nodeId when the user refers to a specific source, and avoid duplicating the automatic result. Use studio_help, studio_inspect, studio_view and studio_action to edit the same director scene. Scope local edits to the selected instance, inspect before changing, and poll submitted jobs to a terminal status.

For `tripo.submit`, give `name` a short title in the user's language that describes the requested subject. For an operation on an existing asset, use its current name and the intended change. To rename an existing asset, find it with `studio_library` and pass `assetId` and `name` to `asset.rename`.
