/*
 * 集成测试：复刻 app.js 的粘合逻辑（逻辑时钟 -> 音频时钟换算、
 * 事件回调里预排/取消提示、tick 推进、闪避重建），用 mock 音频上下文
 * 验证控制器级行为，重点覆盖"合播前插单 + 撤销"与无心跳后台场景。
 */
"use strict";
const assert = require("assert");
const Scheduler = require("../static/scheduler.js");
const AudioEngine = require("../static/audio-engine.js");
const { MockAudioContext } = require("./mock-audio.js");

let passed = 0;
function test(name, fn) {
  const harness = makeHarness();
  fn(harness);
  passed++;
  console.log("  ✓ " + name);
}

function makeHarness() {
  // 单一音频时钟：Scheduler 的时刻即 AudioContext.currentTime（与 app.js 一致）
  const ctx = new MockAudioContext();
  ctx.currentTime = 1050;
  const engine = new AudioEngine(ctx);
  const scheduler = new Scheduler(() => ctx.currentTime);
  const perfBase = ctx.currentTime;
  const audioBase = ctx.currentTime;
  const toAudio = (t) => audioBase + (t - perfBase);
  const calls = [];

  scheduler.onEvent = (ev) => {
    calls.push(ev);
    if (ev.type === "soloAccepted" || ev.type === "jointQueued") {
      const p = scheduler.getPrompt(ev.detail.id);
      engine.schedulePrompt(p, toAudio(p.startAt));
      duck();
    } else if (ev.type === "jointStarted") {
      const p = scheduler.getPrompt(ev.detail.id);
      // 与 app.js 一致：排队时已预排的节点不动它（音频线程准时播完）；
      // 只有立即开场、此前没有节点的合播才按剩余进度补排，已过去的不补播
      if (!engine.promptNodes.has(p.id)) {
        engine.schedulePrompt(p, toAudio(p.startAt), ctx.currentTime);
      }
      duck();
    } else if (ev.type === "jointCancelled") {
      engine.cancelPrompt(ev.detail.id);
      duck();
    } else if (ev.type === "promptEnded") {
      engine.disposePrompt(ev.detail.id);
      duck();
    }
  };
  function duck() {
    for (const zone of Scheduler.ZONES) {
      const iv = scheduler.intervalsForZone(zone).map((x) => ({
        startAt: toAudio(x.startAt),
        endAt: toAudio(x.endAt),
      }));
      engine.applyDucking(zone, iv, ctx.currentTime);
    }
  }
  function advance(seconds, withHeartbeat = true) {
    const steps = Math.max(1, Math.round(seconds / 0.1));
    const dt = seconds / steps;
    for (let i = 0; i < steps; i++) {
      ctx.currentTime += dt;
      if (withHeartbeat) scheduler.tick();
    }
    if (!withHeartbeat) scheduler.tick(); // 后台场景：恢复时补一次心跳
  }
  return { scheduler, engine, advance, calls, toAudio, ctx, get perf() { return ctx.currentTime; } };
}

test("合播前插单完整链路：排队->空闲区插单（赶得上）->超时插单被拒->准时同播->播完接回", (h) => {
  const { scheduler, engine, advance } = h;

  // 大厅长提示占用 3.5s
  const soloHall = scheduler.requestSolo("hall", "long");
  assert.equal(soloHall.ok, true);

  // 合播排队，开场 = 大厅腾空时刻
  const joint = scheduler.requestJoint("short");
  assert.equal(joint.state, "scheduled");
  assert.ok(Math.abs(joint.startAt - (1050 + 3.5)) < 1e-9);
  assert.ok(engine.promptNodes.has(joint.id), "合播应已预排音频节点");

  // 走廊插短单（1.2s），在合播前播完 -> 接
  const okSolo = scheduler.requestSolo("corridor", "short");
  assert.equal(okSolo.ok, true);

  advance(1.2);
  assert.equal(scheduler.snapshot().zones.corridor.busy, false);

  // 走廊再插长单会跨过合播开场（1051.2+3.5=1054.7 > 1053.5）-> 拒，安排不变
  const late = scheduler.requestSolo("corridor", "long");
  assert.equal(late.ok, false);
  assert.match(late.reason, /晚于待播合播开场/);
  assert.equal(scheduler.snapshot().pendingJoint.id, joint.id);

  // 短单仍赶得上（1052.4 < 1053.5）-> 接
  const inTime = scheduler.requestSolo("corridor", "short");
  assert.equal(inTime.ok, true);
  advance(1.2); // 至 1002.4，走廊再次腾空

  // 走到合播开场（模拟后台：不做任何中间心跳）。
  // 合播按排队时算好的原定时刻 1053.5 起播，而不是等心跳恢复才起播。
  advance(1.5, false); // 1052.4 -> 1053.9，合播应已在播
  const snap = scheduler.snapshot();
  assert.equal(snap.pendingJoint, null);
  assert.equal(snap.zones.hall.prompt.id, joint.id);
  assert.equal(snap.zones.corridor.prompt.id, joint.id);
  assert.ok(Math.abs(snap.zones.hall.prompt.startAt - 1053.5) < 1e-9);

  // 合播播完两区同时释放
  advance(1.2);
  assert.equal(scheduler.snapshot().zones.hall.busy, false);
  assert.equal(scheduler.snapshot().zones.corridor.busy, false);
  assert.equal(engine.promptNodes.size, 0, "播完节点已清理");
});

test("撤销待播合播：预排音频节点同步取消，之后合播窗口约束消失", (h) => {
  const { scheduler, engine } = h;
  scheduler.requestSolo("hall", "long");
  const joint = scheduler.requestJoint("long");
  assert.equal(joint.state, "scheduled");
  assert.ok(engine.promptNodes.has(joint.id));

  const cancel = scheduler.cancelJoint(joint.id);
  assert.equal(cancel.ok, true);
  assert.equal(engine.promptNodes.has(joint.id), false, "撤销后音频节点应取消");

  // 走廊可自由接长单（不再受合播窗口限制）
  const free = scheduler.requestSolo("corridor", "long");
  assert.equal(free.ok, true);
});

test("已响起的合播撤不掉：拒绝撤销且节点保留至自然播完", (h) => {
  const { scheduler, engine, advance } = h;
  const joint = scheduler.requestJoint("short");
  assert.equal(joint.state, "active");
  const c = scheduler.cancelJoint(joint.id);
  assert.equal(c.ok, false);
  assert.ok(engine.promptNodes.has(joint.id));
  advance(1.2);
  assert.equal(engine.promptNodes.has(joint.id), false);
});

test("时钟换算正确：音频起播时间 = 音频基准 + 逻辑偏移", (h) => {
  const { scheduler, toAudio } = h;
  const r = scheduler.requestSolo("hall", "short");
  assert.ok(Math.abs(toAudio(r.startAt) - (1050 + 0)) < 1e-9);
  h.advance(2);
  const r2 = scheduler.requestSolo("hall", "short"); // 大厅此前提示已结束
  assert.equal(r2.ok, true);
  assert.ok(Math.abs(toAudio(r2.startAt) - 1052) < 1e-9);
});

test("闪避区间随接单/结束/撤销动态重建，提示音总线始终不挂自动化", (h) => {
  const { scheduler, engine } = h;
  scheduler.requestSolo("hall", "short");
  assert.ok(engine.programBuses.hall.gain.events.some((e) => e.v === 0.06));
  assert.equal(engine.promptBuses.hall.gain.events.length, 0);
  assert.equal(engine.programBuses.corridor.gain.events.filter((e) => e.v === 0.06).length, 0);

  const j = scheduler.requestJoint("long");
  // 合播覆盖两区
  assert.ok(engine.programBuses.corridor.gain.events.some((e) => e.v === 0.06));
  scheduler.cancelJoint(j.id);
  // 撤销后走廊不再有闪避区间
  const corrDucks = engine.programBuses.corridor.gain.events.filter((e) => e.v === 0.06);
  assert.equal(corrDucks.length, 0);
});

test("后台停顿：合播仍实际在播时，恢复后第一次操作报忙且日志不补播", (h) => {
  const { scheduler, engine, ctx } = h;
  // 大厅长提示 1050-1053.5，合播排队 1053.5-1054.7
  scheduler.requestSolo("hall", "long");
  const joint = scheduler.requestJoint("short");
  assert.ok(engine.promptNodes.has(joint.id), "合播已预排");

  // 心跳彻底停摆，页面恢复时音频时钟已走到 1053.9（合播在播、未播完）
  h.advance(3.9, false);
  // 第一次操作：单区插播
  const solo = scheduler.requestSolo("corridor", "short");
  assert.equal(solo.ok, false, "合播仍在播，应报忙");
  assert.match(solo.reason, /提示在播|合播/);
  // 撤销同样被拒
  const cancel = scheduler.cancelJoint(joint.id);
  assert.equal(cancel.ok, false);
  // 合播的实际结束时刻没有被推迟
  const p = scheduler.getPrompt(joint.id);
  assert.equal(p.state, "active");
  assert.ok(Math.abs(p.endAt - 1054.7) < 1e-9);
});

test("后台停顿：合播已整段播完，恢复后能接新单，旧合播不再压低节目", (h) => {
  const { scheduler, engine } = h;
  scheduler.requestSolo("hall", "long");
  const joint = scheduler.requestJoint("short"); // 1053.5-1054.7
  // 停摆到 1055.2，合播已成为过去
  h.advance(5.2, false);

  // 恢复：按实际进度静默结算，不补播
  scheduler.tick();
  assert.equal(scheduler.getPrompt(joint.id).state, "done");
  assert.equal(engine.promptNodes.size, 0, "已过去的声音不补播");

  // 旧合播的闪避被清除：之后重建自动化时只按当前仍在播的提示，
  // 两个节目总线都在当前时刻恢复原音量，不再给旧合播留压低序列。
  const nowAudio = h.ctx.currentTime;
  for (const zone of Scheduler.ZONES) {
    const iv = scheduler.intervalsForZone(zone).map((x) => ({
      startAt: h.toAudio(x.startAt),
      endAt: h.toAudio(x.endAt),
    }));
    engine.applyDucking(zone, iv, nowAudio);
  }
  for (const zone of ["hall", "corridor"]) {
    const evs = engine.programBuses[zone].gain.events;
    // 当前时刻之后不再有任何压低序列（历史自动化保留是 Web Audio 语义）
    assert.equal(evs.filter((e) => e.v === 0.06 && e.t >= nowAudio).length, 0);
    const last = evs[evs.length - 1];
    assert.equal(last.v, 1, zone + " 节目音量回到原值");
  }

  // 播完就能接新单
  const s = scheduler.requestSolo("corridor", "short");
  assert.equal(s.ok, true);
});

test("迟到恢复不补播：合播中途恢复不重复排、不起播在过去时刻", (h) => {
  const { scheduler, engine, ctx } = h;
  scheduler.requestSolo("hall", "long"); // 1050-1053.5
  const joint = scheduler.requestJoint("short"); // 排队 1053.5-1054.7，已预排
  const nodesBefore = engine.promptNodes.get(joint.id).nodes.length;
  // 停摆到 1054.3：合播已按原时刻开场、仍在播（还剩 0.4s）
  h.advance(4.3, false);
  scheduler.tick(); // 迟到的第一次心跳

  // 预排节点不重建、也不重复：已经由音频线程准时播放的部分不回放
  const entry = engine.promptNodes.get(joint.id);
  assert.equal(entry.nodes.length, nodesBefore, "节点数不变，不重复排");
  assert.equal(
    engine.promptNodes.size, 1, "只有一个合播条目"
  );
  // 合播按原定时刻结束，不因恢复而顺延
  assert.ok(Math.abs(scheduler.getPrompt(joint.id).endAt - 1054.7) < 1e-9);

  h.advance(1.0);
  scheduler.tick();
  assert.equal(engine.promptNodes.has(joint.id), false, "播完清理");
});

test("立即开场的合播在迟到恢复时只补排仍在未来的音符", (h) => {
  const { engine, ctx } = h;
  const prompt = { id: "late", zones: ["hall", "corridor"], type: "short", duration: 1.2 };
  // 页面恢复时开场已过去 0.6s：第一条音的 0-0.45 已过，另一条 0.55-1.2 还在
  ctx.currentTime = 1050.6;
  const entry = engine.schedulePrompt(prompt, 1050, ctx.currentTime);
  assert.ok(entry);
  const oscs = entry.nodes.filter((n) => typeof n.startTime === "number");
  assert.ok(oscs.length > 0 && oscs.length < 2 * 2, "只排未过去的部分");
  for (const n of oscs) {
    assert.ok(n.startTime >= ctx.currentTime - 1e-6, "起播时刻不能在过去");
  }
});

test("事件顺序符合规约：accepted/queued -> rejected -> cancelled/started -> ended", (h) => {
  const { scheduler, advance } = h;
  scheduler.requestSolo("hall", "short");
  scheduler.requestSolo("hall", "short"); // rejected
  const j = scheduler.requestJoint("long");
  scheduler.cancelJoint(j.id);
  const types = h.calls.map((e) => e.type);
  assert.deepEqual(types, ["soloAccepted", "rejected", "jointQueued", "jointCancelled"]);

  const j2 = scheduler.requestJoint("short");
  advance(1.2);
  const tail = h.calls.slice(-2).map((e) => e.type);
  // 同一拍内：先结束前一条、再开场合播
  assert.deepEqual(tail, ["promptEnded", "jointStarted"]);
});

console.log("\nintegration.test.js: " + passed + " 个用例全部通过\n");
