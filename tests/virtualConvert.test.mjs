import test from 'node:test';
import assert from 'node:assert/strict';
import { acquireTestPort } from './helpers/port.js';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawn } from 'node:child_process';
import { once } from 'node:events';
import { buildVirtualDslFromScript } from '../server/toVirtual.js';
import { validateDsl, applyPatches, organelleDialogueTemplate } from '../server/virtualDsl.js';
import { compileDsl } from '../server/virtualInterpreter.js';
import { virtualRegistry } from '../server/virtualScene.js';
import { buildRetimePatches } from '../src/components/virtual/retime.js';

// ---- 导演台：改镜头时长后时间轴重排仍合法 ----
test('导演台改镜头时长：retime 重排后总时长一致且校验通过', () => {
  let cur = organelleDialogueTemplate();
  for (const [shotId, nd] of [['sh-1', 12], ['sh-2', 5], ['sh-1', 2], ['sh-3', 20], ['sh-3', 1]]) {
    const res = applyPatches(cur, buildRetimePatches(cur, shotId, nd), []);
    const check = validateDsl(res.dsl, virtualRegistry());
    assert.ok(check.ok, `${shotId}->${nd}s: ${JSON.stringify((check.diagnostics || []).filter(d => d.severity === 'error'))}`);
    cur = check.dsl;
    const sum = cur.shots.reduce((a, s) => a + s.durationSec, 0);
    assert.ok(Math.abs(sum - cur.meta.durationSec) <= 0.5, `总时长需一致: ${sum} vs ${cur.meta.durationSec}`);
  }
});

const ROOT = path.resolve(import.meta.dirname, '..');

// ---- 纯函数：Script 内容 → 合法 virtual DSL ----
test('toVirtual：剧本内容生成合法 DSL（正常/空/长剧本）', () => {
  const script = {
    name: '光合作用小剧场',
    characters: ['旁白', '叶绿体', '线粒体'],
    knowledge: [{ title: '光合作用', content: '植物利用光能合成有机物。' }],
    episodes: [{ nodes: [
      { type: 'scene', text: '细胞内 日' },
      { type: 'character', text: '叶绿体' }, { type: 'dialogue', text: '我能把阳光变成养分！' },
      { type: 'character', text: '线粒体' }, { type: 'dialogue', text: '那养分怎么变成能量呢？' },
      { type: 'character', text: '叶绿体' }, { type: 'dialogue', text: '这就要靠你啦。' },
    ]}],
  };
  const dsl = buildVirtualDslFromScript(script);
  const check = validateDsl(dsl, virtualRegistry());
  assert.ok(check.ok, JSON.stringify(check.diagnostics));
  assert.equal(dsl.characters.length, 2, '仅对白说话人成为角色');
  assert.equal(dsl.knowledge.length, 1, '知识点被携带');
  // 时间闭包：用编译产物的 timeline 验证每条对白落在所属镜头时间窗内（validateDsl 已保证，这里再独立复核）
  const comp = compileDsl(check.dsl, virtualRegistry());
  assert.ok(comp.ok);
  for (const d of comp.timeline.dialogue) {
    const shot = comp.timeline.shots.find(s => s.id === d.shotId);
    assert.ok(shot, `对白 ${d.id} 有所属镜头`);
    assert.ok(d.startSec >= shot.startSec - 0.001 && d.endSec <= shot.endSec + 0.001,
      `对白 ${d.id} (${d.startSec}-${d.endSec}) 应落在镜头 ${shot.id} (${shot.startSec}-${shot.endSec}) 内`);
  }

  // 空剧本也能产出可预演占位
  const empty = buildVirtualDslFromScript({ name: '空', episodes: [{ nodes: [] }] });
  assert.ok(validateDsl(empty, virtualRegistry()).ok);

  // 长剧本被截断到上限且仍合法
  const longNodes = [];
  for (let i = 0; i < 40; i++) { longNodes.push({ type: 'character', text: `角色${i % 3}` }, { type: 'dialogue', text: `第${i}句台词内容` }); }
  const long = buildVirtualDslFromScript({ name: '长', episodes: [{ nodes: longNodes }] });
  assert.ok(long.dialogue.length <= 12);
  assert.ok(long.meta.durationSec <= 95);
  assert.ok(validateDsl(long, virtualRegistry()).ok, JSON.stringify(validateDsl(long, virtualRegistry()).diagnostics));
});

// ---- 集成：to-virtual 路由 + 两项正确性保护 + script PUT 防回归 ----
test('to-virtual 端到端 + type 锁 + FDX 限定 + script PUT 防回归（stub 零扣费）', async t => {
  const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'greatlens-tovirtual-'));
  const portLease = acquireTestPort();
  const PORT = portLease.port;
  const BASE = `http://127.0.0.1:${PORT}/api`;
  const server = spawn(process.execPath, [path.join(ROOT, 'server/index.js')], {
    cwd: ROOT, env: { ...process.env, GL_DATA_DIR: dataDir, PORT: String(PORT), GL_STUB_MODELS: '1' },
    stdio: ['ignore', 'pipe', 'pipe'],
  });
  const api = async (p, opts = {}) => {
    const r = await fetch(BASE + p, { ...opts, headers: { 'Content-Type': 'application/json', ...(opts.headers || {}) } });
    const text = await r.text();
    let body; try { body = JSON.parse(text); } catch { body = text; }
    return { status: r.status, body };
  };
  for (let i = 0; i < 80; i++) {
    try { if ((await fetch(BASE + '/settings')).ok) break; } catch {}
    await new Promise(r => setTimeout(r, 100));
    if (i === 79) throw new Error('测试服务启动超时');
  }
  t.after(async () => {
    if (server && server.exitCode === null) {
      server.kill('SIGTERM');
      await Promise.race([once(server, 'exit'), new Promise(r => setTimeout(r, 2000))]);
      if (server.exitCode === null) server.kill('SIGKILL');
    }
    fs.rmSync(dataDir, { recursive: true, force: true });
    portLease.release();
  });

  // 建 script 项目并写入剧本 nodes（走通用 PUT，验证原平台保存能力不受 type 锁影响）
  const created = await api('/projects', { method: 'POST', body: JSON.stringify({ type: 'script', name: '细胞工厂' }) });
  assert.equal(created.status, 201);
  const sid = created.body.id;
  const proj = created.body;
  proj.episodes[0].nodes = [
    { id: 'n1', type: 'character', text: '细胞核' }, { id: 'n2', type: 'dialogue', text: '我指挥一切。' },
    { id: 'n3', type: 'character', text: '线粒体' }, { id: 'n4', type: 'dialogue', text: '我提供能量。' },
  ];
  const saved = await api(`/projects/${sid}`, { method: 'PUT', body: JSON.stringify(proj) });
  assert.equal(saved.status, 200, JSON.stringify(saved.body));
  assert.equal(saved.body.episodes[0].nodes.length, 4, 'script PUT 必须仍能保存 episodes.nodes（防回归）');

  // 正确性：通用 PUT 不得篡改 type
  const hacked = await api(`/projects/${sid}`, { method: 'PUT', body: JSON.stringify({ ...saved.body, type: 'cinema' }) });
  assert.equal(hacked.body.type, 'script', 'type 必须被锁定，不可篡改');

  // Script → Virtual
  const conv = await api(`/projects/${sid}/to-virtual`, { method: 'POST', body: JSON.stringify({}) });
  assert.equal(conv.status, 201, JSON.stringify(conv.body));
  assert.equal(conv.body.type, 'virtual');
  assert.ok(conv.body.virtual.dsl, '转换应产出 DSL');
  assert.ok(conv.body.virtual.compiled.scenePlan, '转换应预编译，可直接预演');
  const vid = conv.body.id;
  const recompile = await api(`/virtual/${vid}/compile`, { method: 'POST', body: JSON.stringify({ persist: false }) });
  assert.equal(recompile.body.ok, true, '转换产物必须可编译');
  // 源项目保持不变
  const srcAfter = await api(`/projects/${sid}`);
  assert.equal(srcAfter.body.type, 'script');
  assert.equal(srcAfter.body.episodes[0].nodes.length, 4);

  // 正确性：FDX 合并非 script 项目被拒绝
  const fdx = await api('/import/fdx', { method: 'POST', body: JSON.stringify({ xml: '<x/>', mode: 'merge', projectId: vid }) });
  // xml 为空解析会先 400；用最小可解析内容再验证类型拒绝
  const minimal = '<?xml version="1.0"?><FinalDraft><Content><Paragraph Type="Action"><Text>测试</Text></Paragraph></Content></FinalDraft>';
  const fdx2 = await api('/import/fdx', { method: 'POST', body: JSON.stringify({ xml: minimal, mode: 'merge', projectId: vid }) });
  assert.ok(fdx2.status === 422 || fdx2.status === 400, `FDX 合并到 virtual 应被拒绝，实际 ${fdx2.status}`);
  if (fdx2.status === 422) assert.match(fdx2.body.error, /Script/);
});
