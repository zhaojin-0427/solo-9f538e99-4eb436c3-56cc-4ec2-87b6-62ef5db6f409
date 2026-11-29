/*
 * 控制器（static/app.js）端到端测试：用假 DOM + 假浏览器把页面脚本真正跑起来，
 * 复刻"值班员排好合播后切走标签页、页面回调停顿时音频照跑"的场景。
 *
 * 关键点：Scheduler 的时刻直接等于 AudioContext.currentTime（实际播出时钟），
 * 页面心跳停摆时时间照常前进，因此恢复后的第一次操作会按实际播出进度判断。
 */
"use strict";
const assert = require("assert");
const fs = require("fs");
const path = require("path");
const vm = require("vm");

const Scheduler = require("../static/scheduler.js");
const AudioEngine = require("../static/audio-engine.js");
const { MockBufferAudioContext } = require("./mock-audio.js");

let passed = 0;
function test(name, fn) {
  const page = bootPage();
  fn(page);
  passed++;
  console.log("  ✓ " + name);
}

/* ------------------------- 迷你浏览器环境 ------------------------- */

class FakeClassList {
  constructor() {
    this.set = new Set();
  }
  add(...c) {
    c.forEach((x) => this.set.add(x));
  }
  remove(...c) {
    c.forEach((x) => this.set.delete(x));
  }
  contains(c) {
    return this.set.has(c);
  }
}

class FakeElement {
  constructor(id) {
    this.id = id || "";
    this.classList = new FakeClassList();
    this.style = {};
    this.listeners = {};
    this.children = [];
    this.parent = null;
    this.textContent = "";
    this.innerHTML = "";
    this.disabled = false;
    this.value = "";
    this.className = "";
  }
  addEventListener(type, fn) {
    (this.listeners[type] = this.listeners[type] || []).push(fn);
  }
  fire(type) {
    (this.listeners[type] || []).forEach((fn) => fn());
  }
  prepend(el) {
    el.parent = this;
    this.children.unshift(el);
  }
  remove() {
    if (!this.parent) return;
    const i = this.parent.children.indexOf(this);
    if (i >= 0) this.parent.children.splice(i, 1);
  }
  get childElementCount() {
    return this.children.length;
  }
  get lastChild() {
    return this.children[this.children.length - 1];
  }
}

function bootPage() {
  const elements = new Map();
  const getEl = (id) => {
    if (!elements.has(id)) elements.set(id, new FakeElement(id));
    return elements.get(id);
  };
  const documentListeners = {};
  const document = {
    visibilityState: "visible",
    getElementById: getEl,
    createElement: (tag) => new FakeElement(tag),
    addEventListener: (type, fn) => {
      (documentListeners[type] = documentListeners[type] || []).push(fn);
    },
    fire(type) {
      (documentListeners[type] || []).forEach((fn) => fn());
    },
  };
  const windowListeners = {};
  const window = {
    AudioContext: MockBufferAudioContext,
    addEventListener: (type, fn) => {
      (windowListeners[type] = windowListeners[type] || []).push(fn);
    },
    fire(type) {
      (windowListeners[type] || []).forEach((fn) => fn());
    },
  };

  // 心跳定时器不自动触发，由测试手动推进（模拟后台节流/完全停摆）
  const intervals = [];
  const setInterval_ = (fn) => {
    intervals.push(fn);
    return intervals.length;
  };

  const sandbox = {
    window,
    document,
    Scheduler,
    AudioEngine,
    setInterval: setInterval_,
    clearInterval: () => {},
    setTimeout: () => 0,
    clearTimeout: () => {},
  };
  sandbox.self = sandbox;
  const context = vm.createContext(sandbox);
  const code = fs.readFileSync(path.join(__dirname, "..", "static", "app.js"), "utf8");
  vm.runInContext(code, context, { filename: "static/app.js" });

  // 页面加载完成：注册按钮
  document.fire("DOMContentLoaded");

  const pilot = () => window.__pilot;
  return {
    ctx: () => pilot().scheduler, // 占位，下方用 getter 覆盖
    get scheduler() {
      return pilot().scheduler;
    },
    get engine() {
      return pilot().engine;
    },
    audio() {
      return pilot().engine.ctx;
    },
    el: getEl,
    click(id) {
      getEl(id).fire("click");
    },
    domReady() {
      document.fire("DOMContentLoaded");
    },
    /** 启动试播 */
    start() {
      getEl("start-btn").fire("click");
    },
    /** 页面心跳（setInterval 回调）跑一次 */
    heartbeat() {
      intervals.slice().forEach((fn) => fn());
    },
    /** 时间前进但不触发任何页面回调（模拟后台标签页/页面卡死） */
    elapse(seconds) {
      this.audio().currentTime += seconds;
    },
    /** 标签页重新可见 */
    visible() {
      document.fire("visibilitychange");
    },
    logLines() {
      return getEl("event-log").children.map((c) => c.textContent);
    },
    selectSolo(zone, type) {
      getEl("solo-zone").value = zone;
      getEl("solo-type").value = type;
    },
    selectJoint(type) {
      getEl("joint-type").value = type;
    },
  };
}

/* ------------------------------ 用例 ------------------------------ */

test("停顿期间合播仍在播：恢复后第一次操作即报忙，撤销也被拒", (page) => {
  page.start();
  page.selectSolo("hall", "long");
  page.click("solo-btn"); // 大厅 0-3.5
  page.selectJoint("short");
  page.click("joint-btn"); // 合播排队 3.5-4.7
  const { scheduler, engine } = page;
  const joint = scheduler.snapshot().pendingJoint;
  assert.ok(joint);
  assert.ok(engine.promptNodes.has(joint.id), "合播已预排到音频时钟");

  // 页面回调完全停摆，音频时钟走到 3.9（合播已按原时刻开场、仍在播）
  page.elapse(3.9);
  // 第一次操作：单区插播
  page.selectSolo("corridor", "short");
  page.click("solo-btn");
  assert.equal(scheduler.snapshot().zones.corridor.busy, true, "走廊已被合播占用");
  assert.match(page.logLines()[0], /报忙拒单/);

  // 撤销按钮同样失效
  page.click("cancel-joint-btn");
  assert.match(page.logLines()[0], /撤销失败/);
  assert.equal(scheduler.getPrompt(joint.id).state, "active");
  assert.ok(Math.abs(scheduler.getPrompt(joint.id).endAt - 4.7) < 1e-9);
});

test("停顿期间合播已播完：恢复后能接新单，旧合播不再压低节目", (page) => {
  page.start();
  page.selectSolo("hall", "long");
  page.click("solo-btn");
  page.selectJoint("short");
  page.click("joint-btn"); // 3.5-4.7
  const { scheduler, engine } = page;
  const jointId = scheduler.snapshot().pendingJoint.id;

  page.elapse(5.2); // 合播整段已成为过去
  page.selectSolo("corridor", "short");
  page.click("solo-btn"); // 第一次操作即接新单

  assert.equal(scheduler.getPrompt(jointId).state, "done");
  assert.equal(page.logLines().some((l) => l.includes("报忙")), false);
  // 新单接上了：走廊有人占着
  assert.equal(scheduler.snapshot().zones.corridor.busy, true);
  assert.notEqual(scheduler.snapshot().zones.corridor.prompt.id, jointId);

  // 旧合播不再压低节目：当前时刻之后不再有任何来自它的压低序列
  // （新接的单区提示会压低走廊，那是新单的区间，不是旧合播的）。
  for (const zone of ["hall", "corridor"]) {
    const nowAudio = page.audio().currentTime;
    const futureDucks = engine.programBuses[zone].gain.events.filter(
      (e) => e.v === 0.06 && e.t > nowAudio + 0.001
    );
    if (zone === "hall") {
      assert.equal(futureDucks.length, 0, "大厅不应再被旧合播压低");
    } else {
      // 走廊只有新单那一段，长度等于短提示 1.2s，而不是旧合播的残留
      assert.ok(futureDucks.length >= 1);
      assert.ok(futureDucks.every((e) => e.t <= nowAudio + 1.3));
    }
  }
  // 大厅音量回到原值
  const hallLast = engine.programBuses.hall.gain.events
    .filter((e) => e.fn === "linearRamp" || e.fn === "setValueAtTime")
    .pop();
  assert.equal(hallLast.v, 1);
});

test("恢复时页面心跳按实际播出时刻结算：合播开场/结束日志各一次且时间正确", (page) => {
  page.start();
  page.selectSolo("hall", "long");
  page.click("solo-btn");
  page.selectJoint("short");
  page.click("joint-btn"); // 3.5-4.7
  const { scheduler } = page;
  const jointId = scheduler.snapshot().pendingJoint.id;

  page.elapse(4.0); // 停摆到 4.0：合播在播
  page.visible(); // 切回前台，立即补结算
  page.heartbeat();
  page.visible();
  page.heartbeat();

  const started = scheduler.events.filter((e) => e.type === "jointStarted");
  const ended = scheduler.events.filter(
    (e) => e.type === "promptEnded" && e.detail.id === jointId
  );
  assert.equal(started.length, 1);
  assert.equal(ended.length, 0, "尚未播完，不应有结束日志");
  assert.ok(Math.abs(started[0].t - 3.5) < 1e-9, "开场日志 = 实际开场时刻");

  // 日志文本里的时间戳也应是 3.50s，而不是恢复时刻 4.00s
  const startLine = page.logLines().find((l) => l.includes("合播响起"));
  assert.ok(startLine, "应有合播响起日志");
  assert.match(startLine, /\[003\.50s\]/);

  page.elapse(1.0); // 到 5.0，播完
  page.visible();
  page.heartbeat();
  const endsNow = scheduler.events.filter(
    (e) => e.type === "promptEnded" && e.detail.id === jointId
  );
  assert.equal(endsNow.length, 1);
  assert.ok(Math.abs(endsNow[0].t - 4.7) < 1e-9, "结束日志 = 实际结束时刻");
  const endLine = page.logLines().find((l) => l.includes("合播播完（" + jointId));
  assert.match(endLine, /\[004\.70s\]/);
});

test("两区节目在停顿期间按各自进度继续：进度来自音频时钟，与心跳无关", (page) => {
  page.start();
  const { engine } = page;
  const startedAt = engine.program.hall.startedAt;
  page.elapse(10); // 10 秒没有任何页面回调
  const p1 = engine.programProgress("hall");
  const loop = engine._melodyDuration("hall");
  const elapsed = page.audio().currentTime - startedAt;
  const expected = ((elapsed % loop) + loop) % loop / loop;
  assert.ok(Math.abs(p1 - expected) < 1e-9, "节目进度应随音频时钟连续推进");
  // 节目由音频线程循环缓冲播放（无定时器），停顿不会断声
  assert.equal(engine.program.hall.timer, null);
  assert.equal(engine.program.hall.bufferSource.loop, true);
});

test("停顿期间恢复：已预排的提示不重复排、不补播，日志只按实际时刻记一次", (page) => {
  page.start();
  page.selectSolo("hall", "long");
  page.click("solo-btn");
  page.selectJoint("short");
  page.click("joint-btn"); // 3.5-4.7，两个音符 3.5-3.95 / 4.05-4.7
  const { engine } = page;
  const jointId = page.scheduler.snapshot().pendingJoint.id;
  const scheduled = engine.promptNodes.get(jointId).nodes.length;
  assert.ok(scheduled > 0);

  // 停摆到 4.4：第一个音已由音频线程播过，第二个音进行中
  page.elapse(4.4);
  page.visible(); // 恢复结算
  page.heartbeat();

  // 已排节点原封不动：音频线程照原时刻播，JS 既不重复排也不回放过去的音
  assert.equal(engine.promptNodes.get(jointId).nodes.length, scheduled);
  // 开场日志只记一次，时间戳是实际开场时刻 3.50s
  const starts = page.scheduler.events.filter((e) => e.type === "jointStarted");
  assert.equal(starts.length, 1);
  const startLine = page.logLines().find((l) => l.includes("合播响起"));
  assert.match(startLine, /^\[003\.50s\]/);
});

test("恢复后若立即开场的合播晚排，只排仍在未来的音符（不补播）", (page) => {
  page.start();
  // 直接构造：没有预排节点的合播，页面恢复时开场已过去 0.6s
  const { engine } = page;
  page.elapse(0.6);
  const entry = engine.schedulePrompt(
    { id: "late", zones: ["hall", "corridor"], type: "short", duration: 1.2 },
    0,
    page.audio().currentTime
  );
  assert.ok(entry);
  const nowAudio = page.audio().currentTime;
  const oscs = entry.nodes.filter((n) => typeof n.startTime === "number");
  assert.ok(oscs.length > 0 && oscs.length < 4, "只排剩余音符");
  for (const n of oscs) {
    assert.ok(n.startTime >= nowAudio - 1e-6, "不能补播过去的音符");
  }
});

test("页面恢复后节目音量在原时刻恢复原值，不补响", (page) => {
  page.start();
  page.selectSolo("hall", "long"); // 0-3.5，压低大厅
  page.click("solo-btn");
  const { engine } = page;
  assert.ok(
    engine.programBuses.hall.gain.events.some((e) => e.v === 0.06),
    "提示期间大厅被压低"
  );

  page.elapse(3.6); // 停摆越过结束时刻 3.5
  page.visible(); // 恢复
  const nowAudio = page.audio().currentTime;
  // 注意：cancelScheduledValues 会替换事件数组，恢复后必须重新取引用
  const hallGain = engine.programBuses.hall.gain.events;
  const restore = hallGain.filter((e) => e.fn === "linearRamp" && e.v === 1).pop();
  assert.ok(restore, "应有恢复到原音量的自动化");
  assert.ok(restore.t >= nowAudio - 1e-6, "恢复动作发生在当前时刻之后");
  // 提示已播完：之后不再有压低，音量回到原值
  assert.equal(hallGain.filter((e) => e.v === 0.06 && e.t > nowAudio).length, 0);
  assert.equal(engine.program.hall.bufferSource ? 1 : 0, 1, "节目仍在按音频时钟循环");
});

console.log("\napp-glue.test.js: " + passed + " 个用例全部通过\n");
