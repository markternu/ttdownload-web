/**
 * BT 种子：网页对齐 transmission(9091) 的实时状态 + 详情 + 文件勾选 + 开始/暂停
 */
import test from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import { setupRuntime, startTransmissionMock } from './helpers.mjs';

const mock = await startTransmissionMock({ downloadDir: '/tmp', torrentName: 'Demo' });
const root = setupRuntime({ env: { TRANSMISSION_RPC_PORT: String(mock.port) } });

const { createApp } = await import('../dist/app.js');
const { tasksRepo, seedsRepo } = await import('../dist/core/db.js');
const { updateSettings } = await import('../dist/services/settings.js');

test.after(async () => {
  await mock.close();
});

async function withServer(fn) {
  const server = http.createServer(createApp());
  await new Promise((r) => server.listen(0, '127.0.0.1', r));
  const base = `http://127.0.0.1:${server.address().port}`;
  try {
    await fn(base);
  } finally {
    await new Promise((r) => server.close(r));
  }
}

async function postJson(url, body) {
  const res = await fetch(url, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify(body),
  });
  return { status: res.status, json: await res.json() };
}

test('BT 种子列表带 transmission 实时状态、详情带文件、可勾选文件、可暂停/继续', async () => {
  updateSettings({ showFileNames: true });
  mock.state.torrents = [
    {
      id: 7,
      name: 'Demo',
      hashString: 'h1',
      percentDone: 0.5,
      files: [
        { name: 'a.mp4', length: 100, bytesCompleted: 50 },
        { name: 'b.jpg', length: 20, bytesCompleted: 0 },
      ],
    },
  ];
  const seed = seedsRepo.upsertByPath({ name: 'Demo.torrent', path: '/tmp/Demo.torrent' });
  const task = tasksRepo.create({ module: 'transmission', title: 'Demo', platform: 'BT' });
  tasksRepo.update(task.id, { status: 'downloading', payload: { torrentId: 7 } });
  seedsRepo.update(seed.id, { status: 'downloading', taskId: task.id, sizeBytes: 120, fileCount: 2 });

  await withServer(async (base) => {
    // 1) 列表：实时状态 + 进度
    const list = await (await fetch(`${base}/api/bt/seeds`)).json();
    const item = list.items.find((s) => s.id === seed.id);
    assert.ok(item.bt, '种子列表要带 transmission 实时状态');
    assert.equal(item.bt.stateText, '正在下载');
    assert.equal(item.bt.percentDone, 0.5);

    // 2) 详情：文件列表
    const detail = await (await fetch(`${base}/api/bt/seeds/${seed.id}`)).json();
    assert.equal(detail.torrent.files.length, 2);
    assert.equal(detail.torrent.files[0].name, 'a.mp4');
    assert.equal(detail.torrent.files[1].wanted, true);

    // 3) 勾选：只下第 0 个（b.jpg 不要了）
    const saved = await postJson(`${base}/api/bt/seeds/${seed.id}/files`, { wanted: [0] });
    assert.equal(saved.status, 200);
    assert.ok(
      mock.state.torrentSets.some((s) => Array.isArray(s['files-unwanted']) && s['files-unwanted'].includes(1)),
      '要把没勾的文件标 unwanted',
    );
    assert.ok(
      mock.state.torrentSets.some((s) => Array.isArray(s['files-wanted']) && s['files-wanted'].includes(0)),
      '要勾选的文件标 wanted',
    );
    assert.equal(seedsRepo.get(seed.id).fileCount, 1, '种子记录的文件数跟着变');
    assert.equal(Number(tasksRepo.get(task.id).expectBytes), 100, '任务预计大小跟着变');

    // 4) 暂停 / 继续（相当于 9091 的 Start / Pause）
    const stopped = await postJson(`${base}/api/bt/seeds/${seed.id}/action`, { action: 'stop' });
    assert.equal(stopped.status, 200);
    assert.ok(mock.state.stopped.includes(7), 'transmission 收到 torrent-stop');
    assert.equal(tasksRepo.get(task.id).status, 'paused');

    const started = await postJson(`${base}/api/bt/seeds/${seed.id}/action`, { action: 'start' });
    assert.equal(started.status, 200);
    assert.ok(mock.state.started.includes(7), 'transmission 收到 torrent-start');
    assert.equal(tasksRepo.get(task.id).status, 'downloading');
  });
});

test('全不勾文件要被拒绝（否则 transmission 报 No data found）', async () => {
  await withServer(async (base) => {
    const seed = seedsRepo.upsertByPath({ name: 'Demo2.torrent', path: '/tmp/Demo2.torrent' });
    const task = tasksRepo.create({ module: 'transmission', title: 'Demo2', platform: 'BT' });
    tasksRepo.update(task.id, { status: 'downloading', payload: { torrentId: 7 } });
    seedsRepo.update(seed.id, { status: 'downloading', taskId: task.id });
    const res = await postJson(`${base}/api/bt/seeds/${seed.id}/files`, { wanted: [] });
    assert.equal(res.status, 400);
  });
});

test('任务页 BT 详情：/api/tasks/:id/bt 带实时状态和文件；可勾选文件、可暂停/继续', async () => {
  updateSettings({ showFileNames: true });
  mock.state.torrents = [
    {
      id: 7,
      name: 'Demo',
      hashString: 'h1',
      percentDone: 0.5,
      files: [
        { name: 'a.mp4', length: 100, bytesCompleted: 50 },
        { name: 'b.jpg', length: 20, bytesCompleted: 0 },
      ],
    },
  ];
  const task = tasksRepo.create({ module: 'transmission', title: 'TaskDemo', platform: 'BT' });
  tasksRepo.update(task.id, { status: 'downloading', payload: { torrentId: 7 } });

  await withServer(async (base) => {
    const d = await (await fetch(`${base}/api/tasks/${task.id}/bt`)).json();
    assert.ok(d.torrent, '任务详情要带 transmission 实时状态');
    assert.equal(d.title, 'TaskDemo');
    assert.equal(d.torrent.files.length, 2);
    assert.equal(d.torrent.files[0].name, 'a.mp4');

    const saved = await postJson(`${base}/api/tasks/${task.id}/bt/files`, { wanted: [0] });
    assert.equal(saved.status, 200);
    assert.ok(mock.state.torrentSets.some((s) => Array.isArray(s['files-unwanted']) && s['files-unwanted'].includes(1)));

    const stopped = await postJson(`${base}/api/tasks/${task.id}/bt/action`, { action: 'stop' });
    assert.equal(stopped.status, 200);
    assert.equal(tasksRepo.get(task.id).status, 'paused');

    const started = await postJson(`${base}/api/tasks/${task.id}/bt/action`, { action: 'start' });
    assert.equal(started.status, 200);
    assert.equal(tasksRepo.get(task.id).status, 'downloading');
  });

  // 非 BT 任务：明确拒绝
  const aria = tasksRepo.create({ module: 'aria2', title: 'not bt', platform: 'URL', url: 'http://x/a.mp4' });
  await withServer(async (base) => {
    const res = await fetch(`${base}/api/tasks/${aria.id}/bt`);
    assert.equal(res.status, 400);
  });
});
