const test = require('node:test');
const assert = require('node:assert/strict');
const vm = require('node:vm');
const fs = require('node:fs');
const source = fs.readFileSync(require.resolve('../static/shared/rtc-viewer.js'), 'utf8');

function fixture({codec = true, disabled = false} = {}) {
  let n = 0, now = 0;
  const timers = new Map(), peers = [], events = [];
  const video = Object.assign(new EventTarget(), {videoWidth: 720, videoHeight: 1600,
    readyState: 1, style: {}, setAttribute() {}, play: async () => {},
    requestVideoFrameCallback(fn) { this.frame = fn; return 1; },
    cancelVideoFrameCallback() { this.frame = null; }});
  const surface = {appendChild(el) { el.parentNode = this; }, removeChild(el) { el.parentNode = null; }};
  class Peer {
    constructor(config) { peers.push(this); this.config = config; this.iceGatheringState = 'complete'; }
    addTransceiver() { return {setCodecPreferences() {}}; }
    async createOffer() { return {sdp:'offer'}; }
    async setLocalDescription(o) { this.localDescription = o; this.signalingState = 'have-local-offer'; }
    async setRemoteDescription(o) { this.remote = o; this.signalingState = 'stable'; }
    async getStats() { return new Map(); }
    close() { this.closed = true; }
  }
  function schedule(fn, ms, repeat = false) { timers.set(++n, {fn, ms, repeat}); return n; }
  function fire(ms) {
    now += ms;
    for (const [id, v] of Array.from(timers)) if (v.ms === ms) {
      if (!v.repeat) timers.delete(id);
      v.fn();
    }
  }
  const root = {document: Object.assign(new EventTarget(), {hidden:false, createElement: () => video}),
    RTCPeerConnection: Peer, performance:{now:() => now},
    MediaStream: class {}, HTMLVideoElement: {prototype: video},
    sessionStorage: {getItem: () => disabled ? '0' : '1'},
    RTCRtpReceiver: {getCapabilities: () => ({codecs: codec ? [{mimeType:'video/H264', sdpFmtpLine:'packetization-mode=1'}] : []})},
    requestIdleCallback: fn => schedule(fn, 1),
    setTimeout: schedule, setInterval: (fn, ms) => schedule(fn, ms, true),
    clearInterval: id => timers.delete(id), clearTimeout: id => timers.delete(id)};
  vm.runInNewContext(source, {window:root});
  const api = root.ScrcpyGateRTC;
  const opts = {deviceId:'one', current: () => true, send: msg => events.push(msg.type),
    mount: element => surface.appendChild(element), present: () => events.push('visible'), fallback: reason => events.push(reason), rate() {}};
  return {api, opts, timers, peers, events, video, fire, document: root.document};
}

test('preparation has no offer, takes the same peer and presents on the decoded callback', async () => {
  const {api, opts, peers, fire, events, video, timers} = fixture();
  api.prepare('one'); fire(30);
  assert.equal(peers.length,1); assert.equal(events.length,0);
  const v = api.create(opts); await v.start(); assert.equal(v.pc, peers[0]);
  v.answer('ok'); assert.equal(v.pc.remote.sdp,'ok');
  v.pc.ontrack({track:{kind:'video'}});
  video.readyState = 2;
  assert.deepEqual(events,['rtc_offer']); video.frame();
  assert.deepEqual(events,['rtc_offer','visible','rtc_playing']);
  v.close(); v.close(); assert.equal(timers.size,0); assert.equal(video.srcObject,null);
});
test('idle preparation can be cancelled, hidden or reused without signaling', () => {
  for (const mode of ['cancel','hide','reuse']) {
    const f = fixture();
    f.api.warm('one');
    if (mode === 'cancel') f.api.discard();
    if (mode === 'hide') f.document.hidden = true;
    f.fire(1); f.fire(30);
    assert.equal(f.peers.length, mode === 'reuse' ? 1 : 0);
    if (mode === 'reuse') {
      const v = f.api.create(f.opts); assert.equal(v.pc, f.peers[0]); v.close();
    }
    assert.deepEqual(f.events, []);
  }
});

test('same-device preparation is reused and a connecting receiver asks once', async () => {
  const f = fixture();
  f.api.prepare('one'); f.fire(30); f.api.prepare('one'); f.fire(30);
  assert.equal(f.peers.length, 1);
  const v = f.api.create(f.opts); await v.start(); v.answer('ok');
  v.pc.connectionState = 'connected';
  v.pc.onconnectionstatechange(); v.pc.onconnectionstatechange();
  assert.deepEqual(f.events, ['rtc_offer', 'rtc_connected']);
  v.close();
});

test('disabled browser and stale preparation create no session', () => {
  const off = fixture({disabled:true}); off.api.prepare('one'); off.fire(30); assert.equal(off.peers.length,0);
  const {api, fire, peers} = fixture(); api.prepare('one'); fire(30); fire(15000); assert.ok(peers[0].closed);
});
test('unsupported codec and no decoded picture retain MSE', async () => {
  for (const codec of [true,false]) {
    const {api, opts, events, fire, timers} = fixture({codec});
    const v = api.create(opts); await v.start(); fire(6000);
    assert.deepEqual(events,codec ? ['rtc_offer','startup_timeout'] : ['no_h264']);
    assert.ok(v.pc.closed); assert.equal(timers.size,0);
  }
});
test('late callback cannot show a retired viewer', async () => {
  const {api, opts, events, video} = fixture(); const v = api.create(opts); await v.start();
  v.pc.ontrack({track:{kind:'video'}}); const stale = video.frame; v.close(); stale();
  assert.deepEqual(events,['rtc_offer']);
});

test('probe is mounted without taking over playback and tolerates a suppressed frame callback', async () => {
  const {api, opts, events, fire, video, timers} = fixture();
  const v = api.create(opts); await v.start();
  v.pc.ontrack({track:{kind:'video'}});
  assert.ok(video.parentNode, 'signal-only/detached video may never get a compositor callback');
  assert.match(video.style.cssText, /pointer-events:none/);
  assert.deepEqual(events,['rtc_offer']);
  video.dispatchEvent(new Event('loadeddata'));
  fire(80);
  assert.deepEqual(events,['rtc_offer'], 'metadata or zero ready frames must not stop MSE');
  video.readyState = 2;
  video.dispatchEvent(new Event('loadeddata'));
  video.dispatchEvent(new Event('playing'));
  const stale = video.frame;
  assert.deepEqual(events,['rtc_offer']);
  fire(80);
  stale();
  assert.deepEqual(events,['rtc_offer','visible','rtc_playing']);
  v.close();
  assert.equal(timers.size,0);
  assert.equal(video.parentNode,null);
});

test('mount failure or a late readiness timer cannot replace existing MSE', async () => {
  const blocked = fixture();
  blocked.opts.mount = () => { throw Error('surface retired'); };
  const failed = blocked.api.create(blocked.opts); await failed.start();
  failed.pc.ontrack({track:{kind:'video'}});
  assert.deepEqual(blocked.events,['rtc_offer','attach_failed']);
  assert.ok(failed.pc.closed);
  assert.equal(blocked.timers.size,0);
  const {api,opts,events,fire,video} = fixture();
  const v=api.create(opts); await v.start();
  v.pc.ontrack({track:{kind:'video'}});
  video.readyState=2;
  video.dispatchEvent(new Event('playing'));
  v.close();
  fire(80);
  assert.deepEqual(events,['rtc_offer']);
});


// getStats() returns a host Promise which the VM adopts asynchronously.
const settleStats = () => new Promise(resolve => setImmediate(resolve));

async function playing({rows = r => [r], receiverRows, receiverRead} = {}) {
  const f = fixture();
  const fallbacks = [], rates = [], health = [];
  f.opts.fallback = (reason, active) => fallbacks.push([reason, active]);
  f.opts.rate = (mbps, fps, report, loss, interval) =>
    rates.push({mbps, fps, id:report.id, timestamp:report.timestamp, loss, interval});
  f.opts.statsHealth = status => health.push(status);
  const v = f.api.create(f.opts);
  await v.start();
  let report = {id:'video-in', kind:'video', type:'inbound-rtp', ssrc:7, timestamp:1000,
    framesDecoded:1, framesReceived:1, bytesReceived:2000, packetsReceived:3, packetsLost:0};
  const snapshot = getRows => new Map(getRows(report).map(row => [row.id, row]));
  v.pc.getStats = async () => snapshot(rows);
  const receiver = receiverRead ? {getStats:receiverRead} :
    receiverRows ? {getStats:async () => snapshot(receiverRows)} : null;
  const track = {kind:'video', id:'presented-track'};
  v.pc.ontrack({track, receiver, transceiver:{mid:'0'}});
  f.video.readyState = 2;
  f.video.frame();
  await settleStats();
  async function tick(update = {}) {
    report = {...report, timestamp: report.timestamp + 1000, ...update};
    f.fire(1000);
    await settleStats();
  }
  function ingress(extra = {}) {
    return tick({bytesReceived:report.bytesReceived+2400, packetsReceived:report.packetsReceived+3, ...extra});
  }
  return {...f, v, track, fallbacks, rates, health, tick, ingress, report:() => report};
}

test('a viewer starts one direct offer without external ICE servers', async () => {
  const f = fixture(), v = f.api.create(f.opts);
  await v.start();
  await v.start();
  assert.deepEqual(f.events, ['rtc_offer']);
  assert.equal(v.pc.config.iceServers.length, 0);
  v.close();
  assert.equal(f.timers.size, 0);
});

test('repeated video ingress without decode still falls back across quiet polls', async () => {
  const p = await playing();
  // Like an intermittent source, one meaningful ingress snapshot then three
  // quiet polls. It keeps arriving for 12 seconds but never decodes again.
  for (let second=1; second<=12; second++) {
    if (second % 4 === 1) await p.ingress();
    else await p.tick();
  }
  assert.deepEqual(p.fallbacks, [['decoder_stall', true]]);
  assert.ok(p.v.pc.closed);
  assert.equal(p.video.parentNode, null);
  assert.equal(p.track.onended, null);
  assert.equal(p.timers.size, 0);
});

test('continuous ingress stays bounded to three seconds and stops telemetry on fallback', async () => {
  const p = await playing();
  await p.ingress(); await p.ingress();
  assert.deepEqual(p.fallbacks, []);
  await p.ingress();
  assert.deepEqual(p.fallbacks, [['decoder_stall', true]]);
  const last = p.rates.length;
  await p.ingress();
  assert.equal(p.rates.length, last);
});

test('quiet still screen, one-off traffic and tiny non-frame deltas do not fall back', async () => {
  const p = await playing();
  for (let i=0;i<12;i++) await p.tick();
  for (let i=0;i<12;i++) await p.tick({bytesReceived:p.report().bytesReceived+25, packetsReceived:p.report().packetsReceived+1});
  for (let i=0;i<3;i++) {
    await p.ingress();
    for (let j=0;j<5;j++) await p.tick();
  }
  assert.deepEqual(p.fallbacks, []);
  assert.ok(!p.v.pc.closed);
  p.v.close();
});

test('production of a decoded frame breaks the no-progress interval', async () => {
  const p = await playing();
  await p.ingress(); await p.ingress();
  await p.ingress({framesDecoded:2, framesReceived:2});
  await p.ingress(); await p.ingress();
  assert.deepEqual(p.fallbacks, []);
  await p.ingress();
  assert.deepEqual(p.fallbacks, [['decoder_stall', true]]);
});

test('complete received frames count as meaningful even when small', async () => {
  const p = await playing();
  for (let i=0;i<3;i++) await p.tick({framesReceived:p.report().framesReceived+1, bytesReceived:p.report().bytesReceived+25});
  assert.deepEqual(p.fallbacks, [['decoder_stall', true]]);
});

test('report changes, counter resets and a long sampling gap discard prior evidence', async () => {
  for (const change of [
    {id:'new-report'}, {ssrc:8}, {bytesReceived:20, packetsReceived:1, framesDecoded:0, framesReceived:0},
    {framesDecoded:0}, {framesReceived:0}, {packetsReceived:1},
    {timestamp:100}, {timestamp:9000}
  ]) {
    const q = await playing();
    await q.ingress(); await q.ingress();
    await q.tick(change);
    await q.ingress(); await q.ingress();
    assert.deepEqual(q.fallbacks, [], JSON.stringify(change));
    await q.ingress();
    assert.deepEqual(q.fallbacks, [['decoder_stall', true]], JSON.stringify(change));
  }
});

test('hidden and long-pause stats cannot charge a later visible decoder stall', async () => {
  const p = await playing();
  await p.ingress(); await p.ingress();
  p.document.hidden=true;
  p.document.dispatchEvent(new Event('visibilitychange'));
  for(let i=0;i<8;i++) await p.ingress();
  assert.deepEqual(p.fallbacks, []);
  p.document.hidden=false;
  p.document.dispatchEvent(new Event('visibilitychange'));
  // The first foreground report spans the visibility boundary.
  await p.ingress();
  await p.ingress(); await p.ingress();
  assert.deepEqual(p.fallbacks, []);
  await p.ingress();
  assert.deepEqual(p.fallbacks, [['decoder_stall', true]]);
});

test('a pending stats sample resolving after detach cannot emit or fall back', async () => {
  const p = await playing();
  await p.ingress(); await p.ingress();
  let finish;
  p.v.pc.getStats = () => new Promise(resolve => { finish = resolve; });
  p.fire(1000);
  p.v.close();
  finish(new Map([['video-in',{...p.report(), timestamp:4000, bytesReceived:9200}]]));
  await settleStats();
  assert.equal(p.rates.length, 2);
  assert.deepEqual(p.fallbacks, []);
  assert.equal(p.timers.size,0);
});


test('retired and active video SSRCs do not mix counters or depend on report order', async () => {
  const retired = {type:'inbound-rtp', kind:'video', id:'archived', ssrc:22,
    bytesReceived:1e8, packetsReceived:90000, packetsLost:100, framesReceived:9000, framesDecoded:9000};
  for (const decode of [false, true]) {
    const p = await playing({rows(r) {
      const old = {...retired, timestamp:r.timestamp};
      return (r.timestamp / 1000) % 2 ? [old, r] : [r, old];
    }});
    for (let i=0; i<12; i++) await p.ingress({framesReceived:p.report().framesReceived+1,
      framesDecoded:p.report().framesDecoded+Number(decode)});
    assert.deepEqual(p.fallbacks, decode ? [] : [['decoder_stall', true]]);
    assert.equal(p.rates.length, decode ? 12 : 3);
    assert.ok(p.rates.every(v => v.id === 'video-in' && v.fps === Number(decode) && v.mbps > 0));
    p.v.close();
  }
});

test('wrong track, wrong MID and repair payload are not reported as presented video', async () => {
  const p = await playing({rows(r) {
    const moving = {...r, ssrc:90, bytesReceived:r.timestamp*1000, framesDecoded:r.timestamp,
      framesReceived:r.timestamp, packetsLost:r.timestamp};
    return [{...moving, id:'foreign', trackIdentifier:'unrelated-track'},
      {...moving, id:'mid-mismatch', mid:'1'}, {...moving, id:'repair', codecId:'codec-repair'},
      {id:'codec-repair', type:'codec', mimeType:'video/rtx'}, r];
  }});
  for (let i=0;i<3;i++) await p.ingress();
  assert.deepEqual(p.fallbacks, [['decoder_stall', true]]);
  assert.equal(p.rates.length, 3);
  assert.ok(p.rates.every(v => v.id === 'video-in' && v.fps === 0 && !v.loss));
});

test('receiver-scoped stats win; unimplemented or empty receiver switches to peer without sharing epochs', async () => {
  for (const empty of [false, true]) {
    let scoped = 0, peer = 0;
    const p = await playing({
      receiverRows(r) {
        scoped++;
        if (scoped <= 3) return [r];
        if (empty) return [];
        throw new Error('receiver stats unavailable');
      },
      rows(r) { peer++; return [{...r, bytesReceived:r.bytesReceived+8e6, framesReceived:r.framesReceived+1000}]; }
    });
    await p.ingress(); await p.ingress();
    assert.equal(peer, 0);
    await p.ingress(); // receiver stops reporting; fresh peer baseline, not an 8 MB media burst
    await p.ingress(); await p.ingress();
    assert.deepEqual(p.fallbacks, []);
    await p.ingress();
    assert.deepEqual(p.fallbacks, [['decoder_stall', true]]);
    assert.equal(scoped, 4); assert.equal(peer, 4);
    assert.equal(p.rates.length, 5); assert.ok(p.rates.every(v => v.mbps < 1));
  }
});

test('cached identical snapshots are neutral; they cannot manufacture or erase progress', async () => {
  const p = await playing();
  for (let i=0;i<3;i++) {
    await p.tick({timestamp:p.report().timestamp});
    await p.ingress({timestamp:p.report().timestamp+2000, framesReceived:p.report().framesReceived+1});
  }
  assert.deepEqual(p.fallbacks, [['decoder_stall', true]]);
  assert.equal(p.rates.length, 3);
  const idle = await playing();
  await idle.ingress(); await idle.ingress();
  for (let i=0;i<32;i++) await idle.tick({timestamp:idle.report().timestamp});
  assert.deepEqual(idle.fallbacks, []); assert.equal(idle.rates.length, 2);
  await idle.ingress({timestamp:idle.report().timestamp+33000});
  await idle.ingress(); await idle.ingress();
  assert.deepEqual(idle.fallbacks, []); // new measurement after suspension discards old evidence
  idle.v.close();
});

// The browser is polled every second; a cached RTCStatsReport need not advance
// its timestamp or counters on every one of those polls.
function cachedRows(period) {
  let index = 0, row;
  return r => {
    if (index++ % period === 0) row = r;
    return [row];
  };
}

test('regular 1–3s report refresh detects only a real stall on the receiver itself', async () => {
  for (const period of [1, 2, 3]) for (const mode of ['stall', 'idle', 'decode']) {
    let peerReads = 0;
    const p = await playing({receiverRows:cachedRows(period),
      rows(r) { peerReads++; return [r]; }});
    let first = null;
    for (let t=1; t<=30; t++) {
      if (mode === 'idle') await p.tick();
      else await p.ingress({framesReceived:t+1, framesDecoded:mode === 'decode' ? t+1 : 1});
      if (p.fallbacks.length && first === null) first=t;
    }
    assert.equal(first, mode === 'stall' ? period*3 : null, mode + '/' + period);
    assert.equal(p.fallbacks.length, Number(mode === 'stall'));
    if (p.fallbacks.length) assert.deepEqual(p.fallbacks, [['decoder_stall', true]]);
    assert.equal(peerReads, 0, 'periodic reports are not a receiver outage');
    assert.deepEqual(p.health, ['receiver']);
    assert.ok(p.rates.every(s => s.interval.intervalMs === period*1000));
    assert.ok(p.rates.length > 0);
    p.v.close();
  }
});

test('an already active receiver refreshing every three seconds cannot mask ongoing decoder failure', async () => {
  let current, peerReads=0;
  const p=await playing({receiverRows(r) {
    if (r.timestamp<=3000 || (r.timestamp-3000)%3000===0) current=r;
    return [current];
  }, rows(r) { peerReads++; return [r]; }});
  for (let t=1;t<=2;t++) await p.ingress({framesDecoded:t+1, framesReceived:t+1});
  let first=null;
  for (let t=1;t<=30;t++) {
    await p.ingress({framesReceived:3+t});
    if (p.fallbacks.length && first===null) first=t;
  }
  assert.equal(first, 9, 'three new reports, not nine timer callbacks');
  assert.deepEqual(p.fallbacks, [['decoder_stall', true]]);
  assert.equal(peerReads, 0);
  p.v.close();
});

test('4–5s stale receivers still yield to a responsive peer; no telemetry is not a stall', async () => {
  for (const period of [4, 5]) {
    const p = await playing({receiverRows:cachedRows(period)});
    for (let i=1; i<=12; i++) await p.ingress({framesReceived:i+1});
    assert.deepEqual(p.fallbacks, [['decoder_stall', true]]);
    assert.ok(p.health.includes('peer'));
    p.v.close();
  }
  const u=await playing({receiverRows:cachedRows(100), rows:cachedRows(100)});
  for (let i=1;i<=30;i++) await u.ingress({framesReceived:i+1});
  assert.deepEqual(u.fallbacks, []);
  assert.deepEqual(u.rates, []);
  assert.equal(u.health.at(-1), 'unavailable');
  u.v.close();
});

test('a visibility change or actual poll interruption while reports are cached cannot charge a stall', async () => {
  for (const mode of ['visibility', 'pause-on-cache', 'pause-on-refresh']) {
    const p = await playing({rows:cachedRows(3)});
    let first = null;
    for (let t=1; t<=19; t++) {
      if (mode === 'visibility' && (t === 7 || t === 8)) {
        p.document.hidden=t === 7;
        p.document.dispatchEvent(new Event('visibilitychange'));
      }
      if ((mode === 'pause-on-cache' && t === 7) || (mode === 'pause-on-refresh' && t === 9)) {
        p.fire(12000); // wall clock advances without firing the normal 1s polling timer
      }
      await p.ingress({framesReceived:t+1});
      if (p.fallbacks.length && first === null) first=t;
    }
    assert.equal(first, 18, mode); // first safe fresh deltas at 12, 15, 18
    assert.deepEqual(p.fallbacks, [['decoder_stall', true]]);
    p.v.close();
  }
});

test('a recovered receiver with a 3s report cadence can earn promotion on fresh deltas', async () => {
  let available=false;
  const periodic=cachedRows(3);
  const p=await playing({receiverRows(r) { return available ? periodic(r) : []; }});
  for (let i=1;i<=6;i++) await p.ingress({framesDecoded:i+1, framesReceived:i+1});
  assert.equal(p.health.at(-1), 'peer');
  available=true;
  for (let i=7;i<=38;i++) await p.ingress({framesDecoded:i+1, framesReceived:i+1});
  assert.equal(p.health.at(-1), 'receiver');
  assert.deepEqual(p.fallbacks, []);
  assert.ok(p.rates.every(s => s.fps === 1 && !s.loss));
  p.v.close();
});

test('sparse complete frames every five seconds over 22s recover without shortening the quiet guard', async () => {
  const p = await playing();
  let first = null;
  for (let i=1;i<=22;i++) {
    if (i%5===0) await p.tick({framesReceived:p.report().framesReceived+1, bytesReceived:p.report().bytesReceived+160});
    else await p.tick();
    if (p.fallbacks.length && first === null) first = i;
  }
  assert.equal(first, 20); // complete frames at 5, 10, 15 and 20 seconds
  assert.deepEqual(p.fallbacks, [['decoder_stall', true]]);
});

test('sparse payload alone and isolated complete frames are not proof of a frozen decoder', async () => {
  for (const mode of ['no-frame-counter', 'bytes-only', 'isolated-frames', 'decode-recovers']) {
    const p = await playing();
    for (let i=1;i<=45;i++) {
      const hasData = i % (mode === 'isolated-frames' ? 12 : 5) === 1;
      const r = p.report();
      if (hasData) await p.ingress({
        framesReceived:mode === 'no-frame-counter' ? undefined : r.framesReceived+Number(
          mode === 'isolated-frames' || mode === 'decode-recovers'),
        framesDecoded:r.framesDecoded+Number(mode === 'decode-recovers' && i%10===6)
      });
      else await p.tick();
    }
    assert.deepEqual(p.fallbacks, [], mode); p.v.close();
  }
});

test('sparse frame evidence cannot survive a replacement, decode, counter reset or tab switch', async () => {
  for (const boundary of ['ssrc', 'decoded', 'reset', 'hidden']) {
    const p = await playing();
    for (let i=1;i<=26;i++) {
      if (i===12) {
        if (boundary === 'hidden') { p.document.hidden=true; p.document.dispatchEvent(new Event('visibilitychange')); }
        const change = boundary==='ssrc' ? {ssrc:80} : boundary==='decoded' ? {framesDecoded:8} :
          boundary==='reset' ? {framesReceived:0} : {};
        await p.tick(change);
      } else {
        if (i===13 && boundary==='hidden') {
          p.document.hidden=false; p.document.dispatchEvent(new Event('visibilitychange'));
        }
        if (i%5===1) await p.tick({framesReceived:p.report().framesReceived+1});
        else await p.tick();
      }
    }
    assert.deepEqual(p.fallbacks, [], boundary);
    p.v.close();
  }
});


test('a repeatedly cached receiver stops masking a live peer decoder stall', async () => {
  let frozen, n = 0, peerPolls = 0;
  const p = await playing({
    receiverRows(r) { if (++n <= 2) frozen = r; return [frozen]; },
    rows(r) {
      peerPolls++;
      return [{...r, bytesReceived:r.bytesReceived+8e6, framesReceived:r.framesReceived+1000, packetsLost:10000}];
    }
  });
  for (let i=1;i<=6;i++) {
    await p.ingress();
    assert.deepEqual(p.fallbacks, [], 'three fresh comparable intervals required');
  }
  await p.ingress();
  assert.deepEqual(p.fallbacks, [['decoder_stall', true]]);
  assert.deepEqual(p.health, ['receiver','unavailable','peer']);
  assert.equal(peerPolls, 4);
  assert.equal(p.rates.length, 4);
  assert.ok(p.rates.every(v => v.mbps < 0.1 && !v.loss));
});

test('receiver stats missing a decode counter or usable video deltas do not suppress valid peer stats', async () => {
  for (const malformed of [undefined, null, -1, NaN, Infinity, 'rotate-id']) {
    let peerPolls = 0;
    const p = await playing({
      receiverRows(r) { return [malformed === 'rotate-id' ? {...r, id:'ssrc-'+r.timestamp} : {...r, framesDecoded:malformed}]; },
      rows(r) { peerPolls++; return [r]; }
    });
    for (let i=1;i<=8;i++) await p.ingress({framesDecoded:i+1});
    assert.deepEqual(p.fallbacks, []);
    assert.ok(peerPolls>=6, String(malformed));
    assert.ok(p.rates.length>=5 && p.rates.every(v => v.fps===1 && !v.loss));
    assert.equal(p.health.at(-1), 'peer');
    p.v.close();
  }
});

test('a readable retired row cannot disguise missing counters in the active receiver', async () => {
  const p = await playing({receiverRows(r) {
    const active = r.timestamp>2000 ? {...r, framesDecoded:undefined} : r;
    return [active, {...r, id:'idle-old',ssrc:22, bytesReceived:9e6, framesReceived:10, framesDecoded:10}];
  }});
  for (let i=1;i<=6;i++) await p.ingress({framesDecoded:i+1});
  assert.deepEqual(p.health, ['receiver','unavailable','peer']);
  assert.ok(p.rates.length>=3 && p.rates.every(v => v.id==='video-in' && !v.loss));
  assert.deepEqual(p.fallbacks, []);
  p.v.close();
});

test('one refresh per visible stall, rearmed only by decoded progress', async () => {
  const f = await playing();
  f.v.pc.connectionState = 'connected';
  await f.ingress({framesDecoded:2,framesReceived:2});
  for (let i=0;i<5;i++) await f.tick();
  assert.equal(f.events.filter(x=>x==='rtc_refresh').length,1);
  await f.ingress({framesDecoded:3,framesReceived:3});
  await f.tick();
  assert.equal(f.events.filter(x=>x==='rtc_refresh').length,2);
  assert.deepEqual(f.fallbacks, []);
  f.v.close();
});

test('healthy idle receiver stats never trigger backup or network fallback', async () => {
  let n = 0, peerPolls = 0, cached;
  const p = await playing({
    receiverRows(r) {
      if (n++ % 2 === 0) cached = r;
      return [cached];
    },
    rows(r) { peerPolls++; return [r]; }
  });
  for (let i=1;i<=30;i++) await p.tick();
  assert.deepEqual(p.health, ['receiver']); assert.equal(peerPolls, 0);
  assert.equal(p.rates.length, 15);
  assert.ok(p.rates.every(v => v.mbps===0 && v.fps===0 && !v.loss));
  assert.deepEqual(p.fallbacks, []);
  p.v.close();
});

test('diagnostics recover via peer and then receiver, with disjoint comparable epochs', async () => {
  let stage = 'receiver', receiverReads = 0;
  const p = await playing({
    receiverRows(r) {
      receiverReads++;
      if (stage === 'receiver') return [r];
      if (stage === 'recovered') return [{...r, bytesReceived:r.bytesReceived+8e6, packetsLost:6000}];
      return [];
    },
    rows(r) {
      if (stage === 'unavailable') return [{...r, framesDecoded:null}];
      return [{...r, bytesReceived:r.bytesReceived+3e6, packetsLost:3000}];
    }
  });
  await p.ingress({framesDecoded:2});
  assert.equal(p.rates.length,1);
  stage = 'unavailable';
  for (let i=1;i<=10;i++) {
    await p.ingress({packetsLost:i*100});
  }
  assert.deepEqual(p.health, ['receiver','unavailable']);
  assert.equal(p.rates.length, 1); // no rate, loss or fallback from missing stats
  assert.deepEqual(p.fallbacks, []); assert.ok(p.video.parentNode);
  stage = 'peer';
  await p.ingress({framesDecoded:30}); await p.ingress({framesDecoded:31});
  assert.equal(p.health.at(-1), 'peer');
  assert.ok(p.rates.length > 1);
  stage = 'recovered';
  for (let i=0;i<10;i++) await p.ingress({framesDecoded:32+i});
  assert.deepEqual(p.health, ['receiver','unavailable','peer','receiver']);
  assert.ok(receiverReads < 20, 'degraded receiver is probed, not polled on every sample');
  assert.ok(p.rates.every(v => v.mbps < 0.1 && !v.loss && v.interval.intervalMs===1000));
  assert.deepEqual(p.fallbacks, []);
  p.v.close();
});

test('one hung getStats call does not latch receiver stats or queue duplicate reads', async () => {
  let finish, calls = 0, peerPolls = 0;
  const p = await playing({
    receiverRead() { calls++; return new Promise(resolve => { finish=resolve; }); },
    rows(r) { peerPolls++; return [r]; }
  });
  assert.ok(p.timers.size>=2);
  p.fire(1500); await settleStats();
  for (let i=1;i<=12;i++) await p.ingress({framesDecoded:i+1});
  assert.equal(calls, 1);
  assert.equal(peerPolls, 13);
  assert.deepEqual(p.health, ['unavailable','peer']);
  assert.deepEqual(p.fallbacks, []);
  assert.equal(p.rates.length, 12);
  p.v.close();
  finish(new Map([['video-in',p.report()]]));
  await settleStats();
  assert.equal(p.timers.size, 0);
  assert.equal(p.rates.length, 12);
});

test('selected transport RTT and rates remain scoped without an extra diagnostic snapshot', async () => {
  const p = await playing({rows(r) {
    return [{...r, transportId:'active-transport'},
      {id:'active-transport',type:'transport',selectedCandidatePairId:'current-pair'},
      {id:'other-pair',type:'candidate-pair',nominated:true,currentRoundTripTime:0.003},
      {id:'current-pair',type:'candidate-pair',currentRoundTripTime:0.127,localCandidateId:'l',remoteCandidateId:'r'},
      {id:'l',type:'local-candidate',candidateType:'host',address:'private-address'},
      {id:'r',type:'remote-candidate',candidateType:'srflx',url:'private-url'}];
  }});
  assert.equal(p.v.inboundSnapshot, undefined);
  await p.ingress();
  assert.equal(p.rates[0].interval.rttSeconds, 0.127);
  const {localType,remoteType}=p.rates[0].interval;
  assert.deepEqual([localType,remoteType],['host','srflx']);
  assert.doesNotMatch(JSON.stringify(p.rates[0].interval),/private-address|private-url/);
  assert.equal(p.rates[0].interval.previous.bytesReceived, 2000);
  assert.equal(p.rates[0].interval.intervalMs, 1000);
  await p.tick({timestamp:p.report().timestamp});
  assert.equal(p.rates.length, 1);
  await p.tick({bytesReceived:30});
  assert.equal(p.rates.length, 1);
  await p.ingress();
  assert.equal(p.rates.at(-1).interval.previous.bytesReceived, 30);
  p.document.hidden=true; p.document.dispatchEvent(new Event('visibilitychange'));
  await p.ingress();
  assert.equal(p.rates.at(-1).interval.fresh, false);
  p.v.close();
});

test('direct offer uses the first usable IPv4 candidate or its bounded deadline', async () => {
  for (const ip of ['192.0.2.4', 'camera.local', '2001:db8::1', '']) {
    const f = fixture(), v = f.api.create(f.opts);
    v.pc.iceGatheringState = 'gathering';
    const ready = v.start();
    await settleStats();
    if (ip) {
      v.pc.localDescription.sdp = 'a=candidate:1 1 UDP 1 ' + ip + ' 5001 typ host';
      v.pc.onicecandidate();
    }
    f.fire(100); await settleStats();
    assert.equal(f.events.length, ip && !ip.includes(':') ? 1 : 0);
    f.fire(900); await ready;
    assert.deepEqual(f.events, ['rtc_offer']);
    v.close(); assert.equal(f.timers.size, 0);
  }
});

test('direct ICE restarts once and ignores a transient recovery before the new answer', async () => {
  const f = await playing(), pc = f.v.pc, sent = [];
  f.opts.send = msg => sent.push(msg);
  pc.signalingState = 'stable';
  let resolveOffer;
  pc.createOffer = options => {
    assert.equal(options.iceRestart, true);
    return new Promise(resolve => { resolveOffer = resolve; });
  };
  pc.connectionState = 'disconnected'; pc.onconnectionstatechange(); f.fire(450);
  pc.connectionState = 'connected'; pc.onconnectionstatechange();
  assert.equal(sent.length, 0);
  resolveOffer({sdp:'replacement'}); await settleStats();
  assert.equal(sent[0].restart, true);
  f.v.answer('late-initial'); assert.equal(pc.remote, undefined);
  f.v.answer('new', true); await settleStats();
  assert.equal(pc.remote.sdp, 'new');
  assert.deepEqual(sent.map(m => m.type), ['rtc_offer', 'rtc_refresh']);
  f.fire(4500); assert.deepEqual(f.fallbacks, []);
  pc.connectionState = 'disconnected'; pc.onconnectionstatechange(); f.fire(450); f.fire(1800);
  assert.deepEqual(f.fallbacks, [['disconnected', true]]);
  assert.equal(f.timers.size, 0);
});

test('failed direct restart times out once and ignores a late answer', async () => {
  const f = await playing(), pc = f.v.pc, sent = [];
  f.opts.send = msg => sent.push(msg);
  pc.signalingState = 'stable';
  pc.connectionState = 'disconnected'; pc.onconnectionstatechange(); f.fire(450); await settleStats();
  assert.equal(sent.filter(m => m.restart).length, 1);
  f.fire(1800); f.fire(4500); f.v.answer('late', true);
  assert.deepEqual(f.fallbacks, [['disconnected', true]]);
  assert.equal(f.timers.size, 0);
});
