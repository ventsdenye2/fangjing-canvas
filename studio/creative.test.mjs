import test from 'node:test';
import assert from 'node:assert/strict';
import { creativeSettings, runCreative, runDirectorProjectCommand, saveDirectorProject } from './creative.mjs';

const env = { FANGJING_MEDIA_BASE_URL: 'http://provider.invalid/v1', FANGJING_MEDIA_API_KEY: 'test-only-key' };
const pngHeader = Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]);

test('media generators use the configured provider and return asset-store compatible bytes', async () => {
  for (const kind of ['text', 'image', 'audio', 'video']) {
    const paths = [];
    const savedTasks = [];
    const result = await runCreative({ kind, prompt: '生成测试素材' }, {
      env,
      onTaskId: id => savedTasks.push(id),
      fetchImpl: async (url, init) => {
        assert.equal(init.headers.Authorization, 'Bearer test-only-key');
        assert.equal(init.redirect, 'error');
        const path = new URL(url).pathname;
        paths.push(path);
        if (path.endsWith('/chat/completions')) return Response.json({ choices: [{ message: { content: '文本' } }] });
        if (path.endsWith('/images/generations')) return Response.json({ data: [{ b64_json: pngHeader.toString('base64') }] });
        if (path.endsWith('/audio/speech')) return new Response(Buffer.from([0xff, 0xfb]));
        if (path.endsWith('/videos')) {
          assert.equal(init.body.get('prompt'), '生成测试素材');
          return Response.json({ id: 'video_test', status: 'completed' });
        }
        assert.equal(path, '/v1/videos/video_test/content');
        return new Response('video sample');
      },
    });
    assert.equal(result.mime, { text: 'text/plain', image: 'image/png', audio: 'audio/mpeg', video: 'video/mp4' }[kind]);
    assert.ok(result.bytes.length);
    assert.equal(paths.length, kind === 'video' ? 2 : 1);
    assert.equal(savedTasks.length, kind === 'video' ? 1 : 0);
  }
  assert.equal(JSON.stringify(creativeSettings(env)).includes('test-only-key'), false);
});

test('provider credentials stay on the configured endpoint and external URLs are restricted', async () => {
  let fetches = 0;
  await assert.rejects(runCreative({ kind: 'image', prompt: 'x' }, {
    env,
    fetchImpl: async () => {
      fetches++;
      return Response.json({ data: [{ url: 'https://unlisted.example/asset.png' }] });
    },
  }), /DOWNLOAD_ORIGINS/);
  assert.equal(fetches, 1);
});

test('director commands update native object and camera data consistently', () => {
  const project = {};
  const entry = saveDirectorProject(project, { name: '分镜' });
  const run = command => runDirectorProjectCommand(project, { directorId: entry.id, command });
  const actor = run({ action: 'add_character', bodyType: 'slim', pose: 'sit' });
  run({ action: 'set_pose', id: actor.id, pose: 'walk' });
  assert.equal(actor.characterRig.posePresetId, 'walk');
  assert.equal(run({ action: 'add_geometry', geometry: 'sphere' }).kind, 'prop');
  const camera = run({ action: 'add_camera', target: [0, 0, 0] });
  const cameraObject = entry.project.objects.find(object => object.linkedCameraId === camera.id);
  run({ action: 'set_transform', id: cameraObject.id, position: [1, 2, 3] });
  assert.deepEqual(camera.transform.position, [1, 2, 3]);
  run({ action: 'delete_objects', ids: [cameraObject.id] });
  assert.equal(entry.project.activeCameraId, null);
  assert.equal(entry.project.cameras.length, 0);
});
