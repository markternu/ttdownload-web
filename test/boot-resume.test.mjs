/**
 * 断电/重启后的自动恢复（用户要求：不用再手动「其它任务 → 全部恢复」）
 */
import test from 'node:test';
import assert from 'node:assert/strict';
import { setupRuntime } from './helpers.mjs';

setupRuntime();
const { tasksRepo } = await import('../dist/core/db.js');
const { recoverTasks } = await import('../dist/core/scheduler.js');

test('断电恢复：上次 failed（可恢复错误）→ 自动重新排队、重试次数清零', async () => {
  const t = tasksRepo.create({ module: 'aria2', title: 'x', platform: 'URL', url: 'http://x/a.mp4' });
  tasksRepo.update(t.id, {
    status: 'failed',
    error: 'connect ECONNREFUSED：网络还没就绪',
    retryCount: 2,
    finishedAt: new Date().toISOString(),
  });
  await recoverTasks();
  const after = tasksRepo.get(t.id);
  assert.equal(after.status, 'waiting', '失败任务要自动重新排队');
  assert.equal(Number(after.retryCount ?? 0), 0, '重试预算要重置');
  assert.equal(after.error, null);
});

test('断电恢复：永久错误（URL 格式错）不自动恢复', async () => {
  const t = tasksRepo.create({ module: 'aria2', title: 'bad', platform: 'URL', url: 'bad-url' });
  tasksRepo.update(t.id, { status: 'failed', error: 'URL 格式错误', retryCount: 0 });
  await recoverTasks();
  assert.equal(tasksRepo.get(t.id).status, 'failed', '永久错误不能被自动恢复反复撞');
});

test('断电恢复：downloading/parsing 仍然重新排队（原逻辑保留）', async () => {
  const t = tasksRepo.create({ module: 'webvideo', title: 'w', platform: 'douyin', url: 'https://x' });
  tasksRepo.update(t.id, { status: 'downloading', progress: 50 });
  await recoverTasks();
  assert.equal(tasksRepo.get(t.id).status, 'waiting');
});
