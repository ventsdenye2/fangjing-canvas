import { randomUUID } from 'node:crypto';
import { setTimeout as delay } from 'node:timers/promises';

const defaultModels = { text: 'gpt-4.1-mini', image: 'gpt-image-1', audio: 'gpt-4o-mini-tts', video: 'sora-2' };
const maxAssetBytes = 128 * 1024 ** 2;
const object = value => value && typeof value === 'object' && !Array.isArray(value);
const vector = value => Array.isArray(value) && value.length === 3 && value.every(Number.isFinite);
const idText = value => typeof value === 'string' && Boolean(value.trim());

function bad(message, status = 400) {
  throw Object.assign(Error(message), { status });
}

async function takeBytes(response, limit) {
  if (Number(response.headers.get('content-length')) > limit) {
    await response.body?.cancel();
    bad('服务返回的资源超过容量限制', 502);
  }
  const reader = response.body?.getReader();
  if (!reader) bad('服务没有返回资源内容', 502);
  const chunks = [];
  let length = 0;
  try {
    while (true) {
      const { value, done } = await reader.read();
      if (done) break;
      length += value.byteLength;
      if (length > limit) {
        await reader.cancel();
        bad('服务返回的资源超过容量限制', 502);
      }
      chunks.push(value);
    }
  } finally {
    reader.releaseLock();
  }
  if (length === 0) bad('服务返回了空资源', 502);
  return Buffer.concat(chunks, length);
}

async function takeJson(response, limit = 2 * 1024 ** 2) {
  const bytes = await takeBytes(response, limit);
  try { return JSON.parse(bytes.toString('utf8')); }
  catch { return bad('服务未返回有效的 JSON', 502); }
}

export function creativeSettings(env = process.env) {
  return {
    configured: Boolean(env.FANGJING_MEDIA_API_KEY?.trim() || env.FANGJING_MEDIA_BASE_URL?.trim()),
    models: Object.fromEntries(Object.entries(defaultModels).map(([kind, model]) => [
      kind, env['FANGJING_MEDIA_' + kind.toUpperCase() + '_MODEL']?.trim() || model,
    ])),
  };
}

export function validateCreativeInput(input) {
  if (!Object.hasOwn(defaultModels, input?.kind)) bad('生成类型应为 text、image、audio 或 video');
  if (!idText(input.prompt) || input.prompt.length > (input.kind === 'audio' ? 4096 : 32_768)) bad('请输入有效长度的生成提示词');
  for (const key of ['model', 'size', 'voice', 'seconds']) {
    const value = input[key];
    if (value !== undefined && (typeof value !== 'string' && !(key === 'seconds' && Number.isSafeInteger(value)) || String(value).length > 128)) {
      bad('无效的生成参数 ' + key);
    }
  }
  if (input.name !== undefined && (!idText(input.name) || input.name.length > 128)) bad('无效的资源名称');
}

export function handleCreative(req, res, pathname) {
  const allowed = pathname === '/api/creative/settings' && req.method === 'GET';
  res.writeHead(allowed ? 200 : 404, { 'Content-Type': 'application/json', 'Cache-Control': 'no-store' });
  res.end(JSON.stringify(allowed ? creativeSettings() : { error: '未知的媒体服务路由' }));
}

export async function runCreative(input, { env = process.env, signal, progress = () => {}, onTaskId = () => {}, fetchImpl = fetch } = {}) {
  validateCreativeInput(input);
  const settings = creativeSettings(env);
  if (!settings.configured) bad('请在运行服务时配置 FANGJING_MEDIA_API_KEY 或 FANGJING_MEDIA_BASE_URL', 503);
  const endpoint = new URL(env.FANGJING_MEDIA_BASE_URL?.trim() || 'https://api.openai.com/v1');
  if (!['https:', 'http:'].includes(endpoint.protocol) || endpoint.username || endpoint.password || endpoint.search || endpoint.hash) {
    bad('媒体服务地址配置无效', 503);
  }
  const allowedOrigins = new Set([endpoint.origin, ...(env.FANGJING_MEDIA_DOWNLOAD_ORIGINS ?? '').split(',').map(origin => origin.trim())]);
  const base = endpoint.href.replace(/\/+$/, '');
  const providerKey = env.FANGJING_MEDIA_API_KEY?.trim();
  const deadline = AbortSignal.timeout(input.kind === 'video' ? 20 * 60_000 : 5 * 60_000);
  const requestSignal = signal ? AbortSignal.any([signal, deadline]) : deadline;
  const model = input.model?.trim() || settings.models[input.kind];
  const prompt = input.prompt.trim();
  const headers = providerKey ? { Authorization: 'Bearer ' + providerKey } : {};
  const metadata = { provider: 'openai-compatible', kind: input.kind, model };
  const references = input.files ?? [];
  const maxReferences = { text: 4, image: 4, audio: 0, video: 1 }[input.kind];
  if (references.length > maxReferences || references.some(file => !/^image\/(png|jpeg|webp)$/.test(file.mime)
    || !(file.bytes instanceof Uint8Array) || !file.bytes.length || file.bytes.length > 20 * 1024 ** 2)) {
    bad('请提供支持的 PNG、JPEG 或 WebP 参考图');
  }
  const referenceBlob = file => new Blob([file.bytes], { type: file.mime });

  async function request(url, init = {}) {
    const response = await fetchImpl(url, { redirect: 'error', signal: requestSignal, ...init });
    if (!response.ok) {
      await response.body?.cancel();
      bad('媒体服务请求失败 HTTP ' + response.status, 502);
    }
    return response;
  }
  const api = (path, body) => body instanceof FormData
    ? request(base + path, { method: 'POST', headers, body })
    : body === undefined
      ? request(base + path, { headers })
      : request(base + path, { method: 'POST', headers: { ...headers, 'Content-Type': 'application/json' }, body: JSON.stringify(body) });
  const output = (bytes, suffix, mime) => ({
    bytes, mime, metadata, name: (input.name?.trim().replace(/[<>:"/\\|?*\u0000-\u001f]/g, '-').slice(0, 80) || input.kind + '-' + randomUUID().slice(0, 8)) + suffix,
  });
  await progress(5);
  if (input.kind === 'text') {
    const content = references.length ? [
      { type: 'text', text: prompt },
      ...references.map(file => ({
        type: 'image_url', image_url: { url: 'data:' + file.mime + ';base64,' + Buffer.from(file.bytes).toString('base64') },
      })),
    ] : prompt;
    const result = await takeJson(await api('/chat/completions', { model, messages: [{ role: 'user', content }] }));
    const text = result.choices?.[0]?.message?.content;
    if (!idText(text)) bad('服务没有生成文本', 502);
    return output(Buffer.from(text), '.txt', 'text/plain');
  }
  if (input.kind === 'audio') {
    const response = await api('/audio/speech', { model, input: prompt, voice: input.voice ?? 'alloy', response_format: 'mp3' });
    return output(await takeBytes(response, maxAssetBytes), '.mp3', 'audio/mpeg');
  }
  if (input.kind === 'image') {
    const dataFields = { model, prompt, n: 1, ...(input.size ? { size: input.size } : {}) };
    let response;
    if (references.length) {
      const form = new FormData();
      for (const [key, value] of Object.entries(dataFields)) form.set(key, String(value));
      for (const file of references) form.append('image[]', referenceBlob(file), file.name);
      response = await api('/images/edits', form);
    } else {
      response = await api('/images/generations', dataFields);
    }
    const { data } = await takeJson(response, 64 * 1024 ** 2);
    const image = data?.[0];
    let bytes;
    if (image?.b64_json) bytes = Buffer.from(image.b64_json, 'base64');
    else if (image?.url) {
      const url = new URL(image.url);
      if (!allowedOrigins.has(url.origin) || url.username || url.password) bad('图片来源未加入 FANGJING_MEDIA_DOWNLOAD_ORIGINS', 502);
      bytes = await takeBytes(await request(url), maxAssetBytes);
    }
    if (bytes?.subarray(0, 8).equals(Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]))) return output(bytes, '.png', 'image/png');
    if (bytes?.[0] === 255 && bytes[1] === 216) return output(bytes, '.jpg', 'image/jpeg');
    if (bytes?.toString('ascii', 0, 4) === 'RIFF' && bytes.toString('ascii', 8, 12) === 'WEBP') return output(bytes, '.webp', 'image/webp');
    bad('服务未生成有效的 PNG、JPEG 或 WebP 图片', 502);
  }

  const form = new FormData();
  form.set('model', model);
  form.set('prompt', prompt);
  if (input.size) form.set('size', input.size);
  if (input.seconds) form.set('seconds', String(input.seconds));
  if (references.length) form.set('input_reference', referenceBlob(references[0]), references[0].name);
  let job = input.taskId ? { id: input.taskId } : await takeJson(await api('/videos', form));
  if (!idText(job.id)) bad('服务没有返回视频任务 ID', 502);
  metadata.taskId = job.id;
  if (!input.taskId) await onTaskId(job.id);
  const route = '/videos/' + encodeURIComponent(job.id);
  while (job.status !== 'completed') {
    if (job.status && !['queued', 'in_progress'].includes(job.status)) bad('媒体服务的视频生成任务未完成', 502);
    if (Number.isFinite(job.progress)) await progress(Math.max(5, Math.min(95, job.progress)));
    await delay(3000, null, { signal: requestSignal });
    job = await takeJson(await api(route));
  }
  return output(await takeBytes(await api(route + '/content'), maxAssetBytes), '.mp4', 'video/mp4');
}

const defaultTransform = () => ({ position: [0, 0, 0], rotation: [0, 0, 0], scale: [1, 1, 1] });
const defaultScene = () => ({
  scale: 1, position: [0, 0, 0], rotation: [0, 0, 0], backgroundColor: '#000000', panoramaYaw: 0,
  panoramaRadius: 60, showLabels: true, snapToGrid: false, showGround: true, groundOpacity: 0.4, groundHeight: 0,
});
const directorEmpty = () => ({
  version: 1, scene: defaultScene(), assets: [], objects: [], cameras: [],
  activeCameraId: null, panoramaAssetId: null,
});
const geometryTypes = ['box', 'sphere', 'cylinder', 'torus', 'cone', 'pyramid'];
const bodyTypes = ['mannequin', 'female', 'broad', 'muscular', 'slim', 'teen', 'child', 'chibi'];
const poses = ['stand', 't-pose', 'walk', 'run', 'sit', 'crouch', 'kneel-one', 'kneel-two', 'hands-on-hips', 'lean',
  'bow', 'think', 'fight', 'kick', 'throw', 'push', 'wave', 'reach', 'cross-arms', 'phone'];

function transform(value, previous = defaultTransform()) {
  const next = { ...previous };
  for (const key of ['position', 'rotation', 'scale']) {
    if (value[key] !== undefined) {
      if (!vector(value[key])) bad('导演台变换无效 ' + key);
      next[key] = value[key];
    }
  }
  return next;
}

function validateDirector(value) {
  if (!object(value) || value.version !== 1 || !object(value.scene)
    || ![value.assets, value.objects, value.cameras].every(Array.isArray)) bad('无效的导演台项目');
  for (const collection of [value.assets, value.objects, value.cameras]) {
    if (collection.some(item => !object(item) || !idText(item.id))
      || new Set(collection.map(item => item.id)).size !== collection.length) bad('导演台项目包含无效或重复的 ID');
  }
  if ([...value.objects, ...value.cameras].some(item => !idText(item.name) || !object(item.transform)
    || ![item.transform.position, item.transform.rotation, item.transform.scale].every(vector))) bad('导演台项目包含无效的对象或机位');
  if (value.activeCameraId != null && !value.cameras.some(camera => camera.id === value.activeCameraId)) bad('导演台项目包含失效的活动机位引用');
}

export function saveDirectorProject(project, action) {
  const entries = project.directorProjects ??= [];
  const id = action.directorId ?? action.id ?? randomUUID();
  if (!idText(id)) bad('无效的导演台项目 ID');
  const index = entries.findIndex(entry => entry.id === id);
  const previous = entries[index];
  const entry = {
    id, name: action.name ?? previous?.name ?? '导演台',
    project: action.project ?? previous?.project ?? directorEmpty(), updatedAt: new Date().toISOString(),
  };
  if (!idText(entry.name)) bad('无效的导演台项目名称');
  validateDirector(entry.project);
  if (index < 0) entries.push(entry);
  else entries[index] = entry;
  return entry;
}

export function runDirectorProjectCommand(project, action) {
  const entry = project.directorProjects?.find(item => item.id === action.directorId);
  if (!entry) bad('找不到导演台项目', 404);
  const command = action.command;
  if (!object(command)) bad('缺少导演台命令');
  const state = entry.project;
  const find = (collection, id) => collection.find(item => item.id === id) ?? bad('找不到导演台对象或机位', 404);
  let result;
  switch (command.action) {
    case 'add_geometry':
    case 'add_character': {
      const prop = command.action === 'add_geometry';
      const shape = prop ? command.geometry : command.bodyType ?? 'mannequin';
      if (!(prop ? geometryTypes : bodyTypes).includes(shape)) bad('无效的道具形状或角色体型');
      const pose = command.pose ?? 'stand';
      if (!prop && !poses.includes(pose)) bad('无效的角色姿态');
      result = { id: randomUUID(), name: command.name ?? (prop ? shape : '角色'), kind: prop ? 'prop' : 'character',
        visible: true, locked: false, transform: transform(command), color: prop ? '#d7e7ff' : '#4f8ef7',
        ...(prop ? { geometryType: shape } : { bodyType: shape, characterRig: { rigType: 'ue4-mannequin', posePresetId: pose, controls: {} } }),
      };
      state.objects.push(result);
      break;
    }
    case 'add_camera': {
      const view = transform(command, { ...defaultTransform(), position: [1.2, 2.2, 9] });
      const target = command.target ?? [0, 1.2, 0];
      const fov = command.fov ?? 50;
      if (!vector(target) || !Number.isFinite(fov) || fov <= 0 || fov >= 180) bad('无效的机位目标或视场角');
      result = { id: randomUUID(), name: command.name ?? '机位', transform: view, fov, target, targetMode: 'manual', lastCaptureUrl: null, captures: [] };
      state.cameras.push(result);
      state.objects.push({ id: randomUUID(), name: result.name, kind: 'camera', visible: true, locked: false, linkedCameraId: result.id, transform: view });
      state.activeCameraId = result.id;
      break;
    }
    case 'set_transform': {
      result = find(state.objects, command.id);
      if (result.locked) bad('导演台对象已锁定');
      result.transform = transform(command, result.transform);
      const camera = state.cameras.find(item => item.id === result.linkedCameraId);
      if (camera) camera.transform = result.transform;
      break;
    }
    case 'set_pose': {
      result = find(state.objects, command.id);
      if (result.locked || result.kind !== 'character' || !poses.includes(command.pose)) bad('无效的角色姿态或角色已锁定');
      result.characterRig = { rigType: 'ue4-mannequin', ...result.characterRig, posePresetId: command.pose };
      result.characterRig.controls ??= {};
      break;
    }
    case 'set_active_camera':
      state.activeCameraId = command.id === null ? null : find(state.cameras, command.id).id;
      result = { activeCameraId: state.activeCameraId };
      break;
    case 'set_camera': {
      result = find(state.cameras, command.id);
      if (command.target !== undefined) {
        if (!vector(command.target)) bad('无效的机位目标');
        Object.assign(result, { target: command.target, targetMode: 'manual', targetObjectId: null });
      }
      if (command.fov !== undefined) {
        if (!Number.isFinite(command.fov) || command.fov <= 0 || command.fov >= 180) bad('无效的机位视场角');
        result.fov = command.fov;
      }
      break;
    }
    case 'set_scene': {
      const defaults = defaultScene();
      if (!object(command.scene)) bad('缺少导演台场景设置');
      for (const [key, value] of Object.entries(command.scene)) {
        if (!Object.hasOwn(defaults, key) || (Array.isArray(defaults[key]) ? !vector(value)
          : typeof defaults[key] !== typeof value || (typeof value === 'number' && !Number.isFinite(value)))) bad('无效的场景设置 ' + key);
        state.scene[key] = value;
      }
      result = state.scene;
      break;
    }
    case 'delete_objects': {
      if (!Array.isArray(command.ids) || !command.ids.length) bad('缺少导演台对象 ID');
      const deleted = new Set(command.ids.map(id => find(state.objects, id)));
      if ([...deleted].some(item => item.locked)) bad('导演台对象已锁定');
      const cameraIds = new Set([...deleted].map(item => item.linkedCameraId).filter(Boolean));
      state.objects = state.objects.filter(item => !deleted.has(item));
      state.cameras = state.cameras.filter(item => !cameraIds.has(item.id));
      if (cameraIds.has(state.activeCameraId)) state.activeCameraId = state.cameras[0]?.id ?? null;
      for (const camera of state.cameras) {
        if ([...deleted].some(item => item.id === camera.targetObjectId)) Object.assign(camera, { targetMode: 'manual', targetObjectId: null });
      }
      result = { deleted: [...deleted].map(item => item.id) };
      break;
    }
    default: bad('未知的导演台命令');
  }
  validateDirector(state);
  entry.updatedAt = new Date().toISOString();
  return result;
}
