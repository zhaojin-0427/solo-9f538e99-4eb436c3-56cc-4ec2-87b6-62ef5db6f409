/*
 * 试播页控制器：把纯逻辑 Scheduler 与 Web Audio 引擎粘合起来。
 *
 * 时钟：Scheduler 的时刻直接使用 audioCtx.currentTime（实际播出时钟）。
 * 标签页切到后台、页面回调被节流甚至完全停顿时，音频时钟仍在推进，
 * 所以恢复后的第一次 tick/操作会按"实际播出进度"结算：
 *   已在播的提示照原时刻结束、节目在原音量接回；已经过去的声音不补播。
 */
(function () {
  "use strict";

  const ZONE_LABEL = { hall: "大厅(左声道)", corridor: "走廊(右声道)" };
  const TYPE_LABEL = { short: "短提示音", long: "长提示音" };

  const els = {
    startBtn: document.getElementById("start-btn"),
    audioState: document.getElementById("audio-state"),
    soloZone: document.getElementById("solo-zone"),
    soloType: document.getElementById("solo-type"),
    soloBtn: document.getElementById("solo-btn"),
    jointType: document.getElementById("joint-type"),
    jointBtn: document.getElementById("joint-btn"),
    cancelJointBtn: document.getElementById("cancel-joint-btn"),
    testBtn: document.getElementById("test-btn"),
    log: document.getElementById("event-log"),
    clock: document.getElementById("clock"),
    zones: {
      hall: {
        card: document.getElementById("zone-hall"),
        status: document.getElementById("hall-status"),
        detail: document.getElementById("hall-detail"),
        progress: document.getElementById("hall-progress"),
      },
      corridor: {
        card: document.getElementById("zone-corridor"),
        status: document.getElementById("corridor-status"),
        detail: document.getElementById("corridor-detail"),
        progress: document.getElementById("corridor-progress"),
      },
    },
    pending: document.getElementById("pending-joint"),
  };

  let ctx = null;
  let engine = null;
  let scheduler = null;
  let perfBase = 0;
  let refreshTimer = null;
  let started = false;

  // 统一以音频时钟为"实际播出进度"的基准：Scheduler 的时刻就是音频时刻。
  // 页面回调（setInterval）被节流甚至停摆时，音频时钟仍在推进——
  // 停摆期间发生过的一切都按这个时钟结算，恢复后不会补播已经过去的声音；
  // 若上下文被浏览器挂起（音频本身也没在响），时钟不前进，恢复后照常接续。
  const nowClock = () => (ctx ? ctx.currentTime : 0);

  function logLine(text, kind, atClock) {
    const row = document.createElement("div");
    row.className = "log-line " + (kind || "");
    // 日志时间用实际播出时刻（音频时钟），而不是页面恢复/刷新的时刻
    const logical = typeof atClock === "number" ? atClock : nowClock();
    const t = (logical - perfBase).toFixed(2);
    row.textContent = "[" + t.padStart(6, "0") + "s] " + text;
    els.log.prepend(row);
    while (els.log.childElementCount > 60) {
      els.log.lastChild.remove();
    }
  }

  /** 依据排程快照，重建两个区的节目闪避自动化。 */
  function refreshDucking() {
    if (!engine) return;
    const nowAudio = ctx.currentTime;
    for (const zone of Scheduler.ZONES) {
      const intervals = scheduler.intervalsForZone(zone);
      engine.applyDucking(zone, intervals, nowAudio);
    }
  }

  /**
   * 按"实际播出进度"预排一条提示：只排音频时钟仍在未来的音符。
   * 页面停顿恢复后，已经过去的音符/提示音不补播；还来得及的部分从
   * 当时的进度继续（开场前已过去的音符直接跳过）。
   */
  function schedulePromptFromNow(prompt) {
    const remaining = prompt.endAt - ctx.currentTime;
    if (remaining <= 1e-6) return false; // 整条已成过去：不补播
    return !!engine.schedulePrompt(prompt, prompt.startAt, ctx.currentTime);
  }

  function handleEvent(ev) {
    switch (ev.type) {
      case "soloAccepted": {
        const p = scheduler.getPrompt(ev.detail.id);
        schedulePromptFromNow(p);
        logLine(
          "单区接单：" + ZONE_LABEL[ev.detail.zone] + " · " +
            TYPE_LABEL[ev.detail.type] + "（" + ev.detail.id + "）",
          "ok",
          ev.t
        );
        refreshDucking();
        break;
      }
      case "jointQueued": {
        const p = scheduler.getPrompt(ev.detail.id);
        // 预排到未来开场时刻；撤单时整体取消
        engine.schedulePrompt(p, p.startAt);
        logLine(
          "合播已排队：" + TYPE_LABEL[ev.detail.type] + "（" + ev.detail.id +
            "），将于 " + (p.startAt - perfBase).toFixed(2) + "s 双区同播",
          "warn",
          ev.t
        );
        refreshDucking();
        break;
      }
      case "jointStarted": {
        const p = scheduler.getPrompt(ev.detail.id);
        // 排队时已按原定开场时刻预排过节点，音频线程会准时播完（页面停顿也不影响），
        // 因此已存在节点时不动它——不重复、也不补排已经过去的部分。
        // 只有"两区皆空、立即开场"的合播没有预排节点，此时从实际剩余进度补排。
        if (!engine.promptNodes.has(p.id)) {
          schedulePromptFromNow(p);
        }
        logLine(
          "合播响起：双区同时从头播放 " + TYPE_LABEL[ev.detail.type] +
            "（" + ev.detail.id + "）",
          "warn",
          ev.t
        );
        refreshDucking();
        break;
      }
      case "jointCancelled":
        engine.cancelPrompt(ev.detail.id);
        logLine("待播合播已撤销（" + ev.detail.id + "），原节目安排不变", "info", ev.t);
        refreshDucking();
        break;
      case "promptEnded": {
        const p = scheduler.getPrompt(ev.detail.id);
        const isJoint = p ? p.isJoint : false;
        engine.disposePrompt(ev.detail.id);
        logLine(
          isJoint
            ? "合播播完（" + ev.detail.id + "），两区节目按当时进度恢复原音量"
            : "提示播完（" + ev.detail.id + "），目标区节目从当时进度接回",
          "ok",
          ev.t
        );
        refreshDucking();
        break;
      }
      case "rejected":
        logLine("报忙拒单：" + ev.detail.reason, "err");
        break;
      default:
        break;
    }
  }

  function render() {
    if (!scheduler) return;
    const snap = scheduler.snapshot();
    els.clock.textContent = (nowClock() - perfBase).toFixed(1) + "s";

    for (const zone of Scheduler.ZONES) {
      const view = snap.zones[zone];
      const ui = els.zones[zone];
      const bar = ui.progress;
      const pct = Math.round(engine.programProgress(zone) * 100);
      bar.style.width = pct + "%";
      bar.textContent = pct + "%";

      if (view.busy) {
        ui.card.classList.add("busy");
        ui.status.textContent = view.prompt.isJoint ? "合播提示中" : "插播提示中";
        ui.detail.textContent =
          TYPE_LABEL[view.prompt.type] + " · " + view.prompt.id +
          " · 剩余 " + view.prompt.remaining.toFixed(1) + "s · 节目已压低并继续走进度";
      } else {
        ui.card.classList.remove("busy");
        ui.status.textContent = "循环节目播放中";
        ui.detail.textContent = AudioEngine.MELODIES[zone].name + "（正常音量）";
      }
    }

    if (snap.pendingJoint) {
      const pj = snap.pendingJoint;
      els.pending.className = "";
      els.pending.classList.add("pending");
      els.pending.innerHTML =
        "<strong>待播合播 " + pj.id + "</strong>：" + TYPE_LABEL[pj.type] +
        " · " + pj.startsIn.toFixed(1) + "s 后双区同时开场" +
        "（开场 " + (pj.startAt - perfBase).toFixed(2) + "s）";
      els.cancelJointBtn.disabled = false;
    } else {
      els.pending.className = "";
      els.pending.textContent = "当前没有待播合播";
      els.cancelJointBtn.disabled = true;
    }
  }

  function start() {
    if (started) return;
    ctx = new (window.AudioContext || window.webkitAudioContext)();
    // 部分浏览器即便在点击事件里建上下文也处于 suspended，显式恢复
    if (ctx.state === "suspended") ctx.resume();
    // 逻辑时刻直接采用音频时钟（同一时间轴），日志/倒计时都以实际播出时刻为准
    perfBase = ctx.currentTime;

    scheduler = new Scheduler(nowClock);
    scheduler.onEvent = handleEvent;
    engine = new AudioEngine(ctx);
    engine.startProgram("hall");
    engine.startProgram("corridor");

    // 逻辑心跳：只负责状态流转与 UI；真正发声由 Web Audio 时钟保证。
    // 后台被节流后，下一次回调（含恢复时的 visibilitychange）会按实际
    // 播出进度一次性结算：过去的音符不补，未播完的按当时进度继续。
    refreshTimer = setInterval(() => {
      scheduler.tick();
      render();
    }, 100);
    started = true;

    els.audioState.textContent = "运行中（" + ctx.state + "）";
    els.startBtn.disabled = true;
    [els.soloBtn, els.jointBtn, els.testBtn].forEach((b) => (b.disabled = false));
    logLine("试播开始：大厅=左声道，走廊=右声道，循环节目已上线", "info");
    render();
  }

  /**
   * 页面恢复时立即补一次结算：tick 按实际播出进度推进，
   * 事件回调据此重建闪避与提示音排程——已经过去的声音不补播，
   * 仍在播的提示照原时刻结束、节目在原音量接回。
   */
  function resume() {
    if (!scheduler) return;
    // 后台时音频上下文可能被挂起（此时时钟不前进，恢复后从原处接续）
    if (ctx.state === "suspended") ctx.resume();
    scheduler.tick();
    render();
  }
  document.addEventListener("visibilitychange", () => {
    if (document.visibilityState === "visible") resume();
  });
  // 页面回调被冻结后恢复（bfcache / 系统唤醒）同样补结算
  window.addEventListener("pageshow", resume);
  window.addEventListener("focus", resume);

  function requestSolo() {
    if (!scheduler) return;
    // 页面可能刚从停顿中恢复：先按实际播出进度结算，再判断是否可接单，
    // 保证第一次操作与"定时器一直在跑"时结论一致。
    scheduler.tick();
    const zone = els.soloZone.value;
    const type = els.soloType.value;
    const res = scheduler.requestSolo(zone, type);
    if (!res.ok) flashError(els.soloBtn);
    render();
  }

  function requestJoint() {
    if (!scheduler) return;
    scheduler.tick();
    const type = els.jointType.value;
    const res = scheduler.requestJoint(type);
    if (!res.ok) flashError(els.jointBtn);
    render();
  }

  function cancelJoint() {
    if (!scheduler) return;
    scheduler.tick();
    const res = scheduler.cancelJoint();
    if (!res.ok) {
      logLine("撤销失败：" + res.reason, "err");
      flashError(els.cancelJointBtn);
    }
    render();
  }

  /** 左右声道测试音：左 440Hz / 右 554Hz，各 0.8s，方便戴耳机核对声道。 */
  function channelTest() {
    if (!ctx) return;
    // 停顿恢复后若音频时钟已跑远，立即对齐；测试音只从当前时刻往后响，
    // 已经过去的时刻不可能补播。
    if (ctx.state === "suspended") ctx.resume();
    const t0 = ctx.currentTime + 0.1;
    [
      { zone: "hall", freq: 440 },
      { zone: "corridor", freq: 554.37 },
    ].forEach((item) => {
      const osc = ctx.createOscillator();
      const g = ctx.createGain();
      osc.type = "sine";
      osc.frequency.value = item.freq;
      g.gain.setValueAtTime(0.0001, t0);
      g.gain.exponentialRampToValueAtTime(0.25, t0 + 0.05);
      g.gain.exponentialRampToValueAtTime(0.0001, t0 + 0.8);
      osc.connect(g).connect(engine.zoneBuses[item.zone]);
      osc.start(t0);
      osc.stop(t0 + 0.85);
    });
    logLine("声道测试：左(大厅)440Hz / 右(走廊)554Hz", "info");
  }

  function flashError(btn) {
    btn.classList.add("flash-err");
    setTimeout(() => btn.classList.remove("flash-err"), 450);
  }

  document.addEventListener("DOMContentLoaded", () => {
    els.startBtn.addEventListener("click", start);
    els.soloBtn.addEventListener("click", requestSolo);
    els.jointBtn.addEventListener("click", requestJoint);
    els.cancelJointBtn.addEventListener("click", cancelJoint);
    els.testBtn.addEventListener("click", channelTest);
    [els.soloBtn, els.jointBtn, els.cancelJointBtn, els.testBtn].forEach(
      (b) => (b.disabled = true)
    );
  });

  // 暴露给浏览器控制台/自检脚本
  window.__pilot = {
    get scheduler() {
      return scheduler;
    },
    get engine() {
      return engine;
    },
  };
})();
