// 纯函数：改镜头时长时重排整条时间轴。
// 后续镜头与所有对白的绝对时间平移、镜头内对白按比例缩放，同步场景与全片总时长。
// 保证「镜头时长之和≈meta.durationSec」与「对白落在镜头窗内」两条校验在改时长后仍成立。
// 对白时间向下取整，确保舍入后不越出镜头窗。无 DOM/IO 依赖，可被前端与测试共用。
export function buildRetimePatches(dsl, shotId, newDur) {
  const round2 = n => Math.round(n * 100) / 100;
  const floor2 = n => Math.max(0, Math.floor(n * 100) / 100);
  const shots = [...(dsl.shots || [])].sort((a, b) => (a.order ?? 0) - (b.order ?? 0));
  const dlgById = Object.fromEntries((dsl.dialogue || []).map(d => [d.id, d]));
  const durOf = s => (s.id === shotId ? newDur : Number(s.durationSec) || 0);
  const oldStart = {}; let oc = 0;
  for (const s of shots) { oldStart[s.id] = oc; oc += Number(s.durationSec) || 0; }
  const patches = [];
  let nc = 0;
  for (const s of shots) {
    const nd = durOf(s), od = Number(s.durationSec) || 0;
    const r = od > 0 ? nd / od : 1;
    if (s.id === shotId) patches.push({ op: 'set', targetId: s.id, path: 'durationSec', value: round2(nd) });
    for (const ref of s.dialogueRefs || []) {
      const d = dlgById[ref]; if (!d) continue;
      const relStart = (Number(d.startSec) || 0) - oldStart[s.id];
      patches.push({ op: 'set', targetId: d.id, path: 'startSec', value: floor2(nc + relStart * r) });
      patches.push({ op: 'set', targetId: d.id, path: 'durationSec', value: floor2((Number(d.durationSec) || 0) * r) });
    }
    nc += nd;
  }
  if (dsl.meta?.id) patches.push({ op: 'set', targetId: dsl.meta.id, path: 'durationSec', value: round2(nc) });
  for (const sc of dsl.scenes || []) {
    const scTotal = shots.filter(s => s.sceneId === sc.id).reduce((a, s) => a + durOf(s), 0);
    patches.push({ op: 'set', targetId: sc.id, path: 'durationSec', value: round2(scTotal) });
  }
  return patches;
}
