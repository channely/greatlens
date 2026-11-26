// Script → Virtual 显式转换（与 toCinema 同构：peer 类型，一次性复制，源项目保持不变）。
// 把剧本的角色、对白、知识点映射为合法的 virtual-scene-dsl/v1，并预编译，转换后即可直接预演。
// 虚拟制片是「3D 科普叙事」形态，这里生成的是可编辑草稿：模型用内置细胞器 GLB 占位，用户再在导演台调整。
import { db, uid, makeProject } from './store.js';
import { validateDsl, DSL_SCHEMA_ID } from './virtualDsl.js';
import { compileDsl } from './virtualInterpreter.js';
import { virtualRegistry } from './virtualScene.js';
import { stableHash } from './migrations.js';
import { createVersion } from './versions.js';

const bad = (message, status = 422) => Object.assign(new Error(message), { status });

const MODELS = ['nucleus', 'mitochondrion', 'ribosome', 'membrane'];
const COLORS = ['#8b5cf6', '#ef4444', '#f59e0b', '#10b981', '#3b82f6', '#ec4899'];
const MAX_CHARS = 6;
const MAX_LINES = 12;
const MAX_TOTAL_SEC = 90;
const round = n => Math.round(n * 100) / 100;
// 中文约 4 字/秒，单句限制在 2~8 秒，避免单句过长破坏节奏。
const durOf = text => Math.max(2, Math.min(8, Math.ceil(String(text || '').length / 4)));
const charName = c => (typeof c === 'string' ? c : String(c?.name || c?.id || '')).trim();

// 从剧本 nodes 提取「说话人 + 对白」序列（scene 重置说话人，character 设定说话人，dialogue 记录台词）。
function extractDialogue(script) {
  const lines = [];
  for (const ep of script.episodes || []) {
    let speaker = null;
    for (const n of ep.nodes || []) {
      const t = String(n.text || '').trim();
      if (!t) continue;
      if (n.type === 'scene') speaker = null;
      else if (n.type === 'character') speaker = t;
      else if (n.type === 'dialogue') lines.push({ speaker: speaker || '旁白', text: t });
    }
  }
  return lines;
}

function extractKnowledge(script) {
  const out = [];
  for (const k of script.knowledge || []) {
    const label = String(k?.title || k?.name || k?.label || '').trim();
    const statement = String(k?.content || k?.text || k?.statement || '').trim().slice(0, 120);
    if (!label && !statement) continue;
    out.push({ label: label || statement.slice(0, 20), statement: statement || label });
    if (out.length >= 3) break;
  }
  return out;
}

// 由剧本内容动态构建合法 DSL（通过 validateDsl 自检后才落库）。
export function buildVirtualDslFromScript(script) {
  const allLines = extractDialogue(script);
  const lines = allLines.slice(0, MAX_LINES);

  // 角色：优先取对白中出现的说话人（保证 dialogue.characterId 均有对应）；无对白时退回项目角色或旁白。
  let speakers = [...new Set(lines.map(l => l.speaker))].slice(0, MAX_CHARS);
  if (!speakers.length) {
    speakers = (script.characters || []).map(charName).filter(Boolean).slice(0, 4);
    if (!speakers.length) speakers = ['旁白'];
  }
  const charIdOf = new Map(speakers.map((s, i) => [s, `ch-${i + 1}`]));
  // 对白里若出现超出角色表的说话人，归并到首个角色，保证引用闭包。
  const resolveChar = name => charIdOf.get(name) || charIdOf.get(speakers[0]);

  const characters = speakers.map((name, i) => ({
    id: `ch-${i + 1}`, name, assetId: `asset-ch-${i + 1}`, voiceId: `voice-ch-${i + 1}`,
    expression: 'neutral', position: [round((i - (speakers.length - 1) / 2) * 1.5), 0, 0],
    rotationY: 0, scale: 1, knowledgeRole: i === 0 ? 'narrator' : 'subject',
  }));
  const assets = speakers.map((name, i) => ({
    id: `asset-ch-${i + 1}`, kind: 'character', source: 'polyspoon',
    modelRef: { url: `/models/${MODELS[i % MODELS.length]}/asset.glb`, controlsUrl: `/models/${MODELS[i % MODELS.length]}/asset.controls.json` },
    controls: { color: COLORS[i % COLORS.length], scale: 1 }, license: 'Apache-2.0', note: `${name}（模型占位，可换）`,
  }));
  assets.push({
    id: 'asset-bg', kind: 'prop', source: 'local', modelRef: { url: '/media/bg-cell.png' },
    controls: {}, license: 'generated', note: '静态背景占位，可在资产页生成并替换',
  });

  // 分镜与时间轴：每 shot 最多 2 句对白；对白间隔 0.5s，shot 末尾留 1s 缓冲，确保对白落在镜头时间窗内。
  const shots = [], dialogue = [];
  let cursor = 0;
  for (let i = 0; i < lines.length || (i === 0 && !lines.length); i += 2) {
    const group = lines.slice(i, i + 2);
    const gi = shots.length;
    const shotId = `sh-${gi + 1}`;
    const shotStart = cursor;
    let t = shotStart + 0.5;
    const refs = [];
    if (!group.length) {
      // 空剧本占位，保证产出可直接预演。
      dialogue.push({ id: 'd-1', characterId: resolveChar(speakers[0]), text: '这里是你的虚拟制片场景。', startSec: round(t), durationSec: 4, shotId, expression: 'neutral', knowledgeRefs: [] });
      refs.push('d-1');
      t += 4;
    }
    for (const line of group) {
      const dur = durOf(line.text);
      const did = `d-${dialogue.length + 1}`;
      dialogue.push({ id: did, characterId: resolveChar(line.speaker), text: line.text.slice(0, 300), startSec: round(t), durationSec: dur, shotId, expression: 'neutral', knowledgeRefs: [] });
      refs.push(did);
      t += dur + 0.5;
    }
    const shotDur = round(t - shotStart + 1); // 末尾 1s 缓冲
    shots.push({
      id: shotId, sceneId: 'sc-main', order: gi, durationSec: shotDur,
      camera: { type: 'perspective', fov: 45, position: [0, 1.6, 6], lookAt: [0, 0.6, 0], targetCharacterId: resolveChar(group[0]?.speaker || speakers[0]), motion: { type: 'static' } },
      dialogueRefs: refs,
    });
    cursor += shotDur;
    if (cursor >= MAX_TOTAL_SEC) break;
  }
  const totalSec = round(cursor);

  const knowledge = extractKnowledge(script).map((k, i) => ({
    id: `k-${i + 1}`, label: k.label, statement: k.statement,
    state: 'introduced', dependencies: [], introducedAtShotId: 'sh-1',
  }));

  return {
    $schema: DSL_SCHEMA_ID,
    meta: { id: `virt-${uid().slice(0, 8)}`, title: `${script.name || '未命名'} · 虚拟制片`.slice(0, 40), durationSec: totalSec, language: 'zh', stylePreset: 'flat-science', fps: 30 },
    environment: { id: 'env-main', kind: 'static-image', backgroundAssetRef: 'asset-bg', note: '静态背景；世界模型延后' },
    assets, characters, knowledge,
    scenes: [{ id: 'sc-main', name: script.name || '主场景', environmentRef: 'env-main', characterRefs: characters.map(c => c.id), durationSec: totalSec }],
    shots, dialogue,
    timeline: { totalSec, computedFrom: 'shots' },
  };
}

export function convertScriptToVirtual({ sourceId, name } = {}) {
  const source = db.all().projects.find(p => p.id === sourceId);
  if (!source) throw bad('源项目不存在', 404);
  if (source.type !== 'script') throw bad('只有 Script 项目可以转换为虚拟制片', 422);

  const dsl = buildVirtualDslFromScript(source);
  const check = validateDsl(dsl, virtualRegistry());
  if (!check.ok) throw bad(`转换生成的 DSL 未通过校验：${check.diagnostics.map(d => d.message).join('; ')}`, 500);
  const compiled = compileDsl(check.dsl, virtualRegistry());
  if (!compiled.ok) throw bad('转换生成的 DSL 编译失败', 500);

  const project = db.update(d => {
    const src = d.projects.find(p => p.id === sourceId);
    const p = makeProject('virtual', String(name || `${src.name} · 虚拟制片`).trim() || '未命名虚拟制片');
    p.virtual.dsl = check.dsl;
    p.virtual.compiled = {
      hash: compiled.hash, dslHash: stableHash(check.dsl), scenePlan: compiled.sceneGraph,
      timeline: compiled.timeline, diagnostics: compiled.diagnostics, compiledAt: new Date().toISOString(),
    };
    p.virtual.knowledgeState = compiled.knowledgeState;
    p.convertedFrom = { projectId: src.id, name: src.name, at: new Date().toISOString() };
    // 预置主角与旁白音色 IP 锁，与内置演示一致。
    p.virtual.ipLocks = [
      { id: `lock_${uid()}`, kind: 'character', refId: 'asset-ch-1', locked: true, priority: 'high', note: '主角形象锁定' },
      { id: `lock_${uid()}`, kind: 'voice', refId: 'voice-ch-1', locked: true, priority: 'high', note: '旁白音色锁定' },
    ];
    d.projects.unshift(p);
    return p;
  });

  createVersion(project.id, {
    name: '从 Script 转换',
    description: `由「${source.name}」一次性转换为虚拟制片草稿；模型为占位 GLB，可在导演台继续调整。源项目保持不变。`,
  });
  return project;
}
