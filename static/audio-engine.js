/*
 * Web Audio 实播引擎。
 *
 * 音频图（左右声道分播，每区两条总线）：
 *   节目振荡器 -> programBus(gain，提示期闪避) ┐
 *                                              ├-> ChannelMerger(2 入) -> master -> destination
 *   提示音振荡器 -> promptBus(gain，恒定) ─────┘
 *   hall     -> merger 输入 0 = 左声道
 *   corridor -> merger 输入 1 = 右声道
 * 提示音不经过闪避总线，保证通知声始终清晰；节目照常播放只是被压低。
 *
 * 后台可靠性：所有发声与节目恢复均以 audioCtx.currentTime 为时间基准，
 * 由音频线程按时渲染，不依赖 setInterval 精度；
 * setInterval 仅用于状态刷新（标签页后台被节流也不影响声音）。
 */
(function (root, factory) {
  if (typeof module === "object" && module.exports) {
    module.exports = factory();
  } else {
    root.AudioEngine = factory();
  }
})(typeof self !== "undefined" ? self : this, function () {
  "use strict";

  const ZONE_CHANNEL = { hall: 0, corridor: 1 }; // 0=左, 1=右

  // 节目前瞻预排窗口（秒）。必须明显大于后台标签页 setInterval 的约 1s 节流，
  // 才能保证 JS 回调停顿时循环节目不断声。真实浏览器优先用循环缓冲区
  // （完全由音频线程播放），此窗口用于没有缓冲区能力的实现/测试环境。
  const PROGRAM_LOOKAHEAD = 30;

  // 节目循环：两个区各一段简易旋律（频率Hz, 拍长s），循环播放
  const MELODIES = {
    hall: {
      name: "大厅循环节目",
      notes: [
        [523.25, 0.45], [659.25, 0.45], [783.99, 0.45], [659.25, 0.45],
        [587.33, 0.45], [698.46, 0.45], [880.0, 0.45], [698.46, 0.45],
      ],
      waveform: "triangle",
      baseGain: 0.16,
    },
    corridor: {
      name: "走廊循环节目",
      notes: [
        [392.0, 0.6], [440.0, 0.6], [523.25, 0.6], [440.0, 0.6],
        [349.23, 0.6], [392.0, 0.6], [466.16, 0.6], [392.0, 0.6],
      ],
      waveform: "sine",
      baseGain: 0.14,
    },
  };

  /**
   * 纯函数：按提示音类型生成 (起播相对秒, 时长秒, 频率Hz) 事件。
   * 事件总时长必须与 Scheduler.PROMPT_TYPES 一致（短1.2s / 长3.5s）。
   */
  function buildToneEvents(type) {
    if (type === "short") {
      // 短：双音叮咚，共 1.2s
      return [
        { at: 0.0, dur: 0.45, freq: 880.0 },
        { at: 0.55, dur: 0.65, freq: 659.25 },
      ];
    }
    if (type === "long") {
      // 长：三音一组、反复两轮（6 音），最后一音结束恰为 3.5s
      const seq = [987.77, 783.99, 587.33];
      const events = [];
      for (let round = 0; round < 2; round++) {
        for (let i = 0; i < 3; i++) {
          events.push({ at: round * 1.75 + i * 0.6, dur: 0.55, freq: seq[i] });
        }
      }
      return events;
    }
    throw new Error("未知提示音类型: " + type);
  }

  function AudioEngine(ctx) {
    this.ctx = ctx;
    this.merger = ctx.createChannelMerger(2);
    this.master = ctx.createGain();
    this.master.gain.value = 0.9;
    this.merger.connect(this.master).connect(ctx.destination);

    this.programBuses = {}; // 节目总线：提示期闪避
    this.promptBuses = {}; // 提示音总线：恒定音量，不被闪避
    for (const zone of Object.keys(ZONE_CHANNEL)) {
      const programBus = ctx.createGain();
      programBus.gain.value = 1;
      programBus.connect(this.merger, 0, ZONE_CHANNEL[zone]);
      this.programBuses[zone] = programBus;

      const promptBus = ctx.createGain();
      promptBus.gain.value = 1;
      promptBus.connect(this.merger, 0, ZONE_CHANNEL[zone]);
      this.promptBuses[zone] = promptBus;
    }

    // 兼容名称：外部（控制器/测试）通过 zoneBuses 访问提示音总线
    this.zoneBuses = this.promptBuses;

    this.program = {}; // zone -> {nextNoteTime, noteIndex, startedAt}
    this.promptNodes = new Map(); // promptId -> {zones, nodes:[], stopAt}
    this._duckTokens = { hall: 0, corridor: 0 };
  }

  AudioEngine.MELODIES = MELODIES;
  AudioEngine.buildToneEvents = buildToneEvents;
  AudioEngine.PROGRAM_LOOKAHEAD = PROGRAM_LOOKAHEAD;

  AudioEngine.prototype._melodyDuration = function (zone) {
    return MELODIES[zone].notes.reduce((s, n) => s + n[1], 0);
  };

  /** 整段旋律的采样数据（单声道 Float32），供缓冲区循环/渲染复用。 */
  AudioEngine.prototype._renderMelodySamples = function (zone, sampleRate) {
    const melody = MELODIES[zone];
    const total = this._melodyDuration(zone);
    const length = Math.max(1, Math.round(total * sampleRate));
    const data = new Float32Array(length);
    const twoPi = Math.PI * 2;
    let offset = 0;
    for (const [freq, dur] of melody.notes) {
      const first = Math.round(offset * sampleRate);
      const count = Math.round(dur * sampleRate);
      for (let i = 0; i < count && first + i < length; i++) {
        const t = i / sampleRate;
        const phase = twoPi * freq * t;
        const raw =
          melody.waveform === "triangle"
            ? (2 / Math.PI) * Math.asin(Math.sin(phase))
            : Math.sin(phase);
        // 与 _playProgramNote 相同：40ms 起音、最后 60ms 收尾
        let env;
        if (t < 0.04) env = t / 0.04;
        else if (t > dur - 0.06) env = Math.max(0, (dur - t) / 0.06);
        else env = 1;
        data[first + i] = raw * melody.baseGain * env;
      }
      offset += dur;
    }
    return { data, length, sampleRate };
  };

  /** 用与 OSC 一致的波形/包络把整段旋律渲染成可无缝循环的 AudioBuffer。 */
  AudioEngine.prototype._renderMelodyBuffer = function (zone) {
    const ctx = this.ctx;
    const sampleRate = ctx.sampleRate;
    try {
      const samples = this._renderMelodySamples(zone, sampleRate);
      const buffer = ctx.createBuffer(1, samples.length, sampleRate);
      buffer.getChannelData(0).set(samples.data);
      return buffer;
    } catch (_) {
      return null;
    }
  };

  /** 启动某区循环节目的调度器。 */
  AudioEngine.prototype.startProgram = function (zone) {
    if (this.program[zone]) return;
    const ctx = this.ctx;
    const now = ctx.currentTime;
    const state = { startedAt: now, bufferSource: null, timer: null };
    this.program[zone] = state;

    // 首选：把整段旋律渲染进 AudioBuffer，用 loop=true 交给音频线程循环。
    // 循环完全由音频线程完成，JS 回调停顿（后台标签页节流、页面卡死）时
    // 节目仍按各自进度连贯播放、绝不断声；恢复时也无需补排任何过去的音符。
    const buffer =
      typeof ctx.createBuffer === "function" &&
      typeof ctx.createBufferSource === "function" &&
      ctx.sampleRate
        ? this._renderMelodyBuffer(zone)
        : null;
    if (buffer) {
      const src = ctx.createBufferSource();
      src.buffer = buffer;
      src.loop = true;
      src.connect(this.programBuses[zone]);
      const startAt = now + 0.05;
      src.start(startAt);
      state.bufferSource = src;
      state.startedAt = startAt; // 进度原点 = 实际起播时刻
      return;
    }

    // 兜底（无 AudioBuffer 能力的实现/测试环境）：lookahead 预排。
    // 窗口必须明显大于后台 setInterval 的约 1s 节流，否则循环节目断声。
    state.nextNoteTime = now + 0.08;
    state.noteIndex = 0;
    this._scheduleProgramAhead(zone);
    state.timer = setInterval(() => this._scheduleProgramAhead(zone), 100);
  };

  /** 把某区节目音符预排到 LOOKAHEAD 秒之外；只追加，不重复排。 */
  AudioEngine.prototype._scheduleProgramAhead = function (zone) {
    const state = this.program[zone];
    if (!state) return;
    const melody = MELODIES[zone];
    const now = this.ctx.currentTime;

    // 页面回调长时间停摆后再恢复：音频时钟已经走到很后面，
    // 错过的音符直接跳过（已经过去的声音不补播），按原来的节拍相位
    // 对齐到当前时刻之后的第一个音符，循环节目从"当时的进度"继续。
    while (state.nextNoteTime < now) {
      state.nextNoteTime += melody.notes[state.noteIndex % melody.notes.length][1];
      state.noteIndex++;
    }

    const horizon = now + AudioEngine.PROGRAM_LOOKAHEAD;
    while (state.nextNoteTime < horizon) {
      const note = melody.notes[state.noteIndex % melody.notes.length];
      this._playProgramNote(zone, note[0], note[1], state.nextNoteTime);
      state.nextNoteTime += note[1];
      state.noteIndex++;
    }
  };

  AudioEngine.prototype._playProgramNote = function (zone, freq, dur, when) {
    const ctx = this.ctx;
    const osc = ctx.createOscillator();
    const g = ctx.createGain();
    osc.type = MELODIES[zone].waveform;
    osc.frequency.value = freq;
    const peak = MELODIES[zone].baseGain;
    g.gain.setValueAtTime(0.0001, when);
    g.gain.exponentialRampToValueAtTime(peak, when + 0.04);
    g.gain.setValueAtTime(peak, when + dur - 0.06);
    g.gain.exponentialRampToValueAtTime(0.0001, when + dur);
    osc.connect(g).connect(this.programBuses[zone]);
    osc.start(when);
    osc.stop(when + dur + 0.02);
  };

  /** 节目在音频时钟下的循环进度（0..1），用于页面展示"从当时进度接回"。 */
  AudioEngine.prototype.programProgress = function (zone) {
    const st = this.program[zone];
    if (!st) return 0;
    const elapsed = Math.max(0, this.ctx.currentTime - st.startedAt);
    const loop = this._melodyDuration(zone);
    return (((elapsed % loop) + loop) % loop) / loop;
  };

  /**
   * 预排一条提示音（可立即起播，也可排在未来的合播开场时刻）。
   * 以音频时钟为准：只排实际仍在未来的音符；页面停顿期间已经过去的
   * 音符/提示音不补排（Web Audio 对过去时刻的 start 会立即发声，
   * 那正是"恢复时补播"的根因）。已经开始但尚未结束的，从当时进度接上。
   * 返回 entry 或 null（整条已成过去时）。
   */
  AudioEngine.prototype.schedulePrompt = function (prompt, startAudioTime, notBeforeAudioTime) {
    const ctx = this.ctx;
    const events = buildToneEvents(prompt.type);
    const now =
      typeof notBeforeAudioTime === "number" ? notBeforeAudioTime : ctx.currentTime;
    const nodes = [];
    for (const zone of prompt.zones) {
      for (const ev of events) {
        const when = startAudioTime + ev.at;
        if (when + ev.dur <= now + 1e-6) continue; // 已经过去的音符：不补播
        const osc = ctx.createOscillator();
        const g = ctx.createGain();
        osc.type = "square";
        osc.frequency.value = ev.freq;
        // 迟到恢复时可能正处在某个音符中间：从当前时刻起播，不补前半段
        const begin = Math.max(when, now);
        const end = when + ev.dur;
        g.gain.setValueAtTime(0.0001, begin);
        g.gain.exponentialRampToValueAtTime(0.22, begin + 0.02);
        g.gain.setValueAtTime(0.22, Math.max(begin + 0.02, end - 0.05));
        g.gain.exponentialRampToValueAtTime(0.0001, end);
        osc.connect(g).connect(this.promptBuses[zone]);
        osc.start(begin);
        osc.stop(end + 0.03);
        nodes.push(osc, g);
      }
    }
    if (!nodes.length) return null; // 整条提示都已成为过去
    const entry = {
      zones: prompt.zones.slice(),
      nodes,
      stopAt: startAudioTime + prompt.duration,
    };
    this.promptNodes.set(prompt.id, entry);
    return entry;
  };

  /** 撤销尚未响起的预排提示：取消全部节点并断开。已响起的不会调用这里。 */
  AudioEngine.prototype.cancelPrompt = function (id) {
    const entry = this.promptNodes.get(id);
    if (!entry) return;
    for (const node of entry.nodes) {
      try {
        if (typeof node.stop === "function") node.stop();
        node.disconnect();
      } catch (_) {
        /* 节点可能已自然结束 */
      }
    }
    this.promptNodes.delete(id);
  };

  /** 清理已播完提示的节点引用。 */
  AudioEngine.prototype.disposePrompt = function (id) {
    const entry = this.promptNodes.get(id);
    if (!entry) return;
    for (const node of entry.nodes) {
      try {
        node.disconnect();
      } catch (_) {
        /* noop */
      }
    }
    this.promptNodes.delete(id);
  };

  /**
   * 按当前全部提示区间，重建某区节目总线的闪避自动化。
   * 区间内压到 0.06（提示盖住节目），区间外恢复 1；区间相接处平滑过渡。
   * 节目振荡器本身照常按音频时钟推进——恢复时自然落在"当时进度"。
   */
  AudioEngine.prototype.applyDucking = function (zone, intervals, nowAudioTime) {
    const bus = this.programBuses[zone];
    const param = bus.gain;
    const token = ++this._duckTokens[zone];
    const DUCK = 0.06;
    const NORMAL = 1;
    const ramp = 0.03;

    param.cancelScheduledValues(nowAudioTime);
    param.setValueAtTime(param.value, nowAudioTime);

    // 只保留"实际还没播完"的区间：页面停顿期间已成为过去的提示，
    // 恢复时既不需要再压低节目，也绝不能在过去的时刻重新排一串自动化。
    const future = intervals.filter((iv) => iv.endAt > nowAudioTime + 1e-6);

    if (!future.length) {
      param.linearRampToValueAtTime(NORMAL, nowAudioTime + ramp);
      return;
    }

    let cursor = nowAudioTime;
    for (const iv of future) {
      // 已经开始的提示：从当前时刻起直接压低，结束时刻按原定时刻恢复。
      // 这样恢复时节目落在"当时的进度"，音量回到原值，不会补播。
      const inAt = Math.max(iv.startAt, nowAudioTime);
      if (inAt > cursor + 0.001) {
        param.linearRampToValueAtTime(NORMAL, Math.min(inAt, cursor + ramp));
      }
      param.setValueAtTime(DUCK, inAt);
      cursor = iv.endAt;
      param.setValueAtTime(DUCK, Math.max(nowAudioTime, iv.endAt - 0.02));
      param.linearRampToValueAtTime(NORMAL, iv.endAt + ramp);
    }
    // token 仅用于调试/测试断言，避免悬空自动化
    this._duckTokens[zone] = token;
  };

  AudioEngine.prototype.suspend = function () {
    for (const zone of Object.keys(this.program)) {
      clearInterval(this.program[zone].timer);
    }
    return this.ctx.suspend();
  };

  /** 停止某区循环节目并释放节点（销毁/测试用）。 */
  AudioEngine.prototype.stopProgram = function (zone) {
    const st = this.program[zone];
    if (!st) return;
    clearInterval(st.timer);
    if (st.bufferSource) {
      try {
        st.bufferSource.stop();
        st.bufferSource.disconnect();
      } catch (_) {
        /* noop */
      }
    }
    delete this.program[zone];
  };

  return AudioEngine;
});
