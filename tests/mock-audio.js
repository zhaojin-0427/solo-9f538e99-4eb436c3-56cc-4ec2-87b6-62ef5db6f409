/* 极简 Web Audio mock，供 Node 集成/单元测试注入 AudioEngine。 */
"use strict";

class MockParam {
  constructor(value) {
    this.value = value;
    this.events = [];
  }
  setValueAtTime(v, t) {
    this.events.push({ fn: "setValueAtTime", v, t });
  }
  linearRampToValueAtTime(v, t) {
    this.events.push({ fn: "linearRamp", v, t });
  }
  exponentialRampToValueAtTime(v, t) {
    this.events.push({ fn: "expRamp", v, t });
  }
  cancelScheduledValues(t) {
    this.events = this.events.filter((e) => e.t < t);
    this.events.push({ fn: "cancel", t });
  }
}

class MockNode {
  constructor(ctx) {
    this.ctx = ctx;
    this.connections = [];
    this.stopped = false;
    this.disconnected = false;
  }
  connect(dest, outCh, inCh) {
    this.connections.push({ dest, outCh, inCh });
    return dest;
  }
  disconnect() {
    this.disconnected = true;
  }
  start(t) {
    this.startTime = t;
    this.ctx.active.add(this);
  }
  stop() {
    this.stopped = true;
    // mock 不模拟时间推进，节点保留在 active 中供断言计数
  }
}

class MockOscillator extends MockNode {
  constructor(ctx) {
    super(ctx);
    this.frequency = new MockParam(440);
    this.type = "sine";
  }
}
class MockGain extends MockNode {
  constructor(ctx) {
    super(ctx);
    this.gain = new MockParam(1);
  }
}
class MockMerger extends MockNode {}
class MockDestination extends MockNode {}
class MockBufferSource extends MockNode {
  constructor(ctx) {
    super(ctx);
    this.buffer = null;
    this.loop = false;
    this.playbackRate = new MockParam(1);
  }
}
class MockAudioBuffer {
  constructor(channels, length, sampleRate) {
    this.numberOfChannels = channels;
    this.length = length;
    this.sampleRate = sampleRate;
    this._data = new Float32Array(length);
  }
  getChannelData() {
    return this._data;
  }
}

class MockAudioContext {
  constructor() {
    this.currentTime = 0;
    this.active = new Set();
    this.destination = new MockDestination(this);
  }
  createOscillator() {
    return new MockOscillator(this);
  }
  createGain() {
    return new MockGain(this);
  }
  createChannelMerger(channels) {
    const m = new MockMerger(this);
    m.inputs = channels;
    return m;
  }
}

/**
 * 可渲染 AudioBuffer 的上下文：用于验证"整段旋律交给音频线程循环"的路径。
 * sampleRate 刻意取小值，避免测试里生成大数组。
 */
class MockBufferAudioContext extends MockAudioContext {
  constructor(sampleRate = 8000) {
    super();
    this.sampleRate = sampleRate;
  }
  createBuffer(channels, length, sampleRate) {
    return new MockAudioBuffer(channels, length, sampleRate);
  }
  createBufferSource() {
    return new MockBufferSource(this);
  }
}

module.exports = {
  MockAudioContext,
  MockBufferAudioContext,
  MockParam,
  MockNode,
  MockOscillator,
  MockGain,
  MockMerger,
  MockDestination,
  MockBufferSource,
  MockAudioBuffer,
};
