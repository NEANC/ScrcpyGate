// Full adapter entrypoints with instrumented DOM, video/control sockets and diagnostics.
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const vm = require('node:vm');
const src = fs.readFileSync(require.resolve('../static/shared/mirror-transport.js'), 'utf8') +
  fs.readFileSync(process.env.SG_DIAGNOSTIC_ADAPTER || require.resolve('../static/shared/v2-adapter.js'), 'utf8');
const origin = 1700000000000;
const noop = () => {};

function fixture({admin = true, frameApi = true, request} = {}) {
  let ms = 10000, number = 0, rtc, input, flushRate;
  const timers = new Map(), intervals = new Set(), sockets = [];
  const surface = Object.assign(new EventTarget(), {
    insertBefore(el) { el.parentNode = this; }, removeChild(el) { el.parentNode = null; }
  });
  const document = Object.assign(new EventTarget(), {hidden:false,
    createElement: createVideo, getElementById: id => id === 'video-surface' ? surface : null, querySelector: () => null});
  function createVideo() {
    const frames = new Map();
    let presented = 100;
    const el = Object.assign(new EventTarget(), {style:{}, videoWidth:160, videoHeight:96, readyState:2,
      setAttribute:noop, removeAttribute:noop, play:async () => {}, frames,
      getVideoPlaybackQuality: () => ({droppedVideoFrames:4}),
      fire(presentationTime = ms, n = 1, meta = {}) {
        presented += n;
        for (const [id, fn] of Array.from(frames)) { if (frames.delete(id)) fn(ms,{presentationTime,presentedFrames:presented,...meta}); }
      }
    });
    if (frameApi) {
      el.requestVideoFrameCallback = fn => { frames.set(++number,fn); return number; };
      el.cancelVideoFrameCallback = id => frames.delete(id);
    }
    return el;
  }
  class Socket {
    constructor(url) { this.url=url; this.out=[]; this.readyState=0; sockets.push(this); }
    open() { this.readyState=1; this.onopen(); }
    recv(data) { this.onmessage({data:typeof data==='string'||data instanceof ArrayBuffer ? data : JSON.stringify(data)}); }
    send(data) { if (this.failSend) throw Error('send rejected'); this.out.push(data); }
    close() { this.readyState=3; }
  }
  class Input {
    constructor(send, element) { input = this; this.send=send; this.videoElement=element; }
    setKeyboardInputMode() {}
    destroy() {}
  }
  const window = {addEventListener:noop,document,performance:{now:()=>ms,timeOrigin:origin},location:{protocol:'http:',host:'fixture.local'},
    ScrcpyGateConfig:{}, ScrcpyGateSession:{current:()=>({roleKey:admin?'admin':'user',username:'tester'})},
    ScrcpyGateApi:{request:request || (async path=>path.endsWith('/start')?{ok:true,viewer_token:'local'}:{})},
    ViewerPolicy:{limit:noop,join:noop,leave:noop,update:noop,sync:noop,control:noop},
    ScrcpyInput:Input, WebSocket:Socket, setTimeout(fn, wait){timers.set(++number,{fn,at:ms+wait});return number},
    clearTimeout(id){timers.delete(id);}, setInterval(fn){if(fn.name==='flushVideoRate') flushRate=fn;intervals.add(++number);return number},
    clearInterval(id){intervals.delete(id);},
    JMuxer:class { constructor() { this.frameDuration=33; } feed() {} destroy() {} },
    ScrcpyGateRTC:{supported:()=>true,discard:noop,create(opts) {
      rtc = {opts,start:noop,close:noop,answer:noop,
        fallback(reason){opts.fallback(reason,true);}
      };
      return rtc;
    }}
  };
  class ClockDate extends Date { static now(){return origin+ms;} }
  const context = {window,document,setTimeout:window.setTimeout,clearTimeout:window.clearTimeout,performance:window.performance,CustomEvent,Date:ClockDate,ArrayBuffer,Uint8Array,console};
  // Match production script order while stubbing only network and current account.
  const {request:send} = window.ScrcpyGateApi;
  const {current} = window.ScrcpyGateSession;
  for (const name of ['api','session','raw-v2']) {
    vm.runInNewContext(fs.readFileSync(require.resolve('../static/shared/'+name+'.js'),'utf8'),context);
  }
  window.ScrcpyGateApi.request = send;
  window.ScrcpyGateSession.current = current;
  vm.runInNewContext(src,context);
  const {videoRecord, state} = window.ScrcpyGateV2;
  const call = (name,opts) => window.ScrcpyGateApi.configured(name,opts);
  const flush = () => new Promise(done=>setImmediate(done));
  async function open({supportsRTC = true, protocol = 'raw-v2', upstream = null, fallbackReason, clientId = 'client-a', deviceId = 'A'} = {}) {
    await call('sessions.create',{body:{deviceId}});
    const v = sockets.at(-1); v.open();
    v.recv({type:'hello',video_transport:protocol,video_packet_unit:protocol==='raw-v2'?'access_unit':'nal',
      video_protocol_version:protocol==='raw-v2'?1:0,video_upstream:upstream,
      rtc_fallback_reason:fallbackReason,rtc:supportsRTC,rtc_epoch:1,session:{running:true},client_id:clientId});
    return v;
  }
  function raw(v,seq,key=false,publishedUs=0) {
    const bytes = new Uint8Array(37), data = new DataView(bytes.buffer);
    bytes.set([83,71,86,50,1,key?1:0,0,32]);
    data.setUint32(8,seq); data.setUint32(12,1); data.setUint16(24,160); data.setUint16(26,96);
    data.setUint32(20,publishedUs);
    data.setUint32(28,5); bytes.set([0,0,1,key?0x65:0x41,0x80],32);
    v.recv(bytes.buffer);
  }
  async function control() {
    const pending = call('sessions.control.acquire',{});
    const c = sockets.at(-1); c.open();
    await flush();
    c.recv({type:'control_lock',ok:true});
    await pending;
    assert.ok(state.controlOwnership && input, 'test fixture has control');
    return c;
  }
  function advance(amount) {
    const to = ms+amount;
    for (;;) {
      const next = [...timers.entries()].filter(([,v])=>v.at<=to).sort((a,b)=>a[1].at-b[1].at)[0];
      if (!next) break;
      timers.delete(next[0]); ms=next[1].at; next[1].fn();
    }
    ms=to;
  }
  function touch() { return input.send(Uint8Array.of(2,0,111,12,13,14).buffer); }
  const exportJson = () => JSON.parse(JSON.stringify(videoRecord.json()));
  const entries = () => exportJson().entries;
  return {window,document,open,control,raw,state,videoRecord,createVideo,advance,touch,exportJson,entries,
    rtc:()=>rtc, display(){const el=createVideo(); rtc.opts.mount(el); rtc.opts.present(el); return el},
    flushRate:()=>flushRate()};
}

test('playback health stays available without cadence or per-frame diagnostics',async()=>{
  const f=fixture(), v=await f.open();f.display();
  const rate=()=>f.rtc().opts.rate(1,24,{freezeCount:1,totalFreezesDuration:.4,framesDecoded:20,totalDecodeTime:.04},false,
    {previous:{freezeCount:0,totalFreezesDuration:0,framesDecoded:10,totalDecodeTime:.02},intervalMs:1000});
  rate();f.advance(1000);rate();
  assert.equal(f.entries().filter(e=>e.kind==='video_health').length,1);
  assert.equal(v.out.some(x=>typeof x==='string'&&x.includes('video_cadence')),false);
});

// Both workbench views must load the same wire parser before creating a socket.
test('the shared Raw v2 codec handles both single and grid playback',()=>{
  const assets = require('../server/internal/web/pages.json').scripts['mirror.html'].join(' ');
  assert.match(assets,/raw-v2\.js.*mirror-transport\.js.*mirror-grid\.js/);
  const f=fixture();
  assert.equal(typeof f.window.ScrcpyGateRawV2?.parse,'function');
  assert.doesNotMatch(src,/function (parseRawV2Packet|rawV2SequenceIsNewer)\(/);
});

// Late control messages and media packets must never take over a new device.
test('video signaling is scoped to the current socket and RTC epoch',async()=>{
  const f=fixture(), old=await f.open();
  const v=await f.open({deviceId:'B',clientId:'current'});
  const answers=[];
  f.rtc().answer=(...args)=>answers.push(args);
  old.recv({type:'hello',session:{},client_id:'retired'});
  old.recv({type:'stream_reset'});
  old.recv({type:'rtc_answer',rtc_epoch:1,sdp:'old'});
  old.recv(new ArrayBuffer(1));
  old.onclose({code:4401});
  v.recv({type:'rtc_fallback',rtc_epoch:0});
  v.recv({type:'rtc_answer',rtc_epoch:0,sdp:'stale'});
  v.recv({type:'rtc_answer',rtc_epoch:1,sdp:'accepted',restart:true});
  assert.deepEqual(answers,[['accepted',true]]);
  assert.equal(f.state.session.client_id,'current');
  assert.equal(f.state.videoSocket,v);
  assert.equal(f.state.authInvalid,false);
});

// A bad control message is ignored. A corrupt media frame terminates only this viewer.
test('ignored control payloads and decoder failures do not consume the next keyframe',async()=>{
  const f=fixture(), v=await f.open({supportsRTC:false});
  for(const text of ['not-json','null','{}','{"type":"rtc_unknown"}']) v.recv(text);
  f.raw(v,1,false);
  assert.equal(f.state.rawV2KeyframeSeen,false);
  f.raw(v,2,true);
  assert.equal(f.state.rawV2LastFedSequence,2);
  f.state.jmuxer.feed=()=>{throw Error('decoder busy');};
  f.raw(v,3);
  assert.equal(f.state.watchActive,true);
  f.state.jmuxer.feed=noop;
  f.raw(v,4,true);
  assert.equal(f.state.rawV2LastFedSequence,4);
  v.recv(new ArrayBuffer(1));
  assert.equal(f.state.session,null);
  assert.equal(f.state.watchActive,false);
  assert.ok(!f.state.viewerToken && !f.state.videoSocket);
});

// The policy can synchronously stop playback during the handshake.
test('a stopped viewer cannot be reactivated by the remainder of hello',async()=>{
  const f=fixture(), v=await f.open({supportsRTC:false});
  f.window.ViewerPolicy.limit=()=>{f.state.videoSocket=null;};
  v.recv({type:'hello',rtc:true,video_transport:'raw-v2',rtc_epoch:4,session:{},client_id:'obsolete'});
  assert.equal(f.rtc(),undefined);
  assert.notEqual(f.state.session.client_id,'obsolete');
});

test('a long-lived socket without a playable frame cannot replenish retries',async()=>{
  for(const mode of ['empty','late','stable']){
    const f=fixture();
    const v=await f.open({supportsRTC:false});
    const {stableMs,retryDelays}=f.window.ScrcpyGateV2.videoReconnect;
    f.state.videoRetryCount=retryDelays.length;
    const display=()=>{f.raw(v,1,true);f.state.videoEl.fire();};
    if(mode==='stable') display();
    f.advance(stableMs+100);
    if(mode==='late') display();
    v.onclose({code:1006});
    assert.equal(f.state.watchActive,mode==='stable',mode);
    assert.equal(!!f.state.videoRetryAttempt,mode==='stable',mode);
  }
});

test('grid does not renew retries on handshake or late media alone',async()=>{
  const grid=fs.readFileSync(require.resolve('../static/shared/mirror-grid.js'),'utf8');
  const start=grid.indexOf('function openSocket(tile)');
  const end=grid.indexOf('function mount(',start);
  assert.ok(start>0&&end>start);
  for(const [firstFrameAt,readyState,remaining] of [[null,0,3],[5900,2,3],[100,0,3],[100,2,0]]){
    const tile={retryIndex:3,video:{readyState},firstFrameAt};
    let retry;
    const context={tile,global:{WebSocket:class {},ViewerPolicy:{sync:noop}},wsBase:()=>'ws://local',
      performance:{now:()=>6000},RECONNECT_STABLE_MS:5000,setState:(t,s)=>t.state=s,
      resetStreamState:noop,scheduleRetry:t=>retry=t.retryIndex};
    vm.runInNewContext(grid.slice(start,end)+';openSocket(tile)',context);
    tile.ws.onopen();
    await tile.ws.onclose({code:1006});
    assert.equal(retry,remaining);
  }
});

test('playback health records interval freezes, recovery and clears ICE on fallback',async()=>{
  const f=fixture();
  await f.open(); f.display();
  const rate=freezeCount=>f.rtc().opts.rate(3,25,{freezeCount, totalFreezesDuration:freezeCount*.6, framesDecoded:40, totalDecodeTime:.12, jitter:.012, jitterBufferDelay:2,
    jitterBufferEmittedCount:30,packetsReceived:100,packetsLost:0},false,
    {previous:{freezeCount:0,totalFreezesDuration:0,framesDecoded:20,totalDecodeTime:.04,jitterBufferDelay:1,jitterBufferEmittedCount:10,packetsReceived:0,packetsLost:0},
      intervalMs:1000,rttSeconds:.04,localType:'host',remoteType:'srflx'});
  rate(0);rate(1);rate(1);rate(0);
  const rows=f.exportJson().entries.filter(x=>x.kind==='video_health');
  assert.deepEqual(Array.from(rows,x=>x.level),['info','warn','info']);
  const m=rows[1].data;
  assert.deepEqual([m.issue,m.jitterMs,m.bufferMs,m.rttMs,m.ice_path],['freeze',12,50,40,'host/srflx']);
  assert.deepEqual([m.freezeMs,m.decodeMs],[600,4]);
  assert.equal(f.exportJson().media_route.ice_path, 'host/srflx');
  f.rtc().fallback('decoder_stall');
  assert.equal(f.exportJson().media_route.ice_path,undefined);
});

test('video loss uses interval counters and the selected media RTT',async()=>{
  const f=fixture();
  let sample;
  f.document.addEventListener('scrcpygate:videostats',e=>sample=e.detail.sample);
  await f.open(); f.display();
  const rate=(packetsReceived,packetsLost)=>f.rtc().opts.rate(1,30,{packetsReceived,packetsLost},false,
    {previous:{packetsReceived:500,packetsLost:30},intervalMs:1000,rttSeconds:.037});
  rate(599,31);
  assert.equal(sample.lossPercent,1);
  assert.equal(sample.rttMs,37);
  rate(599,30); assert.equal(sample.lossPercent,0);
  for(const counters of [[500,30],[499,31],[510,29],[undefined,30],[530,undefined]]){
    rate(...counters); assert.equal(sample.lossPercent,null);
  }
  f.rtc().opts.statsHealth('unavailable'); assert.equal(sample,null);
});

test('WebSocket RTT matches one echo, expires and never reports RTP loss',async()=>{
  const f=fixture();
  let sample;
  f.document.addEventListener('scrcpygate:videostats',e=>sample=e.detail.sample);
  const v=await f.open({supportsRTC:false});
  f.raw(v,1,true); f.state.videoEl.fire();
  const tick=()=>{ f.advance(1000); f.flushRate(); };
  tick();
  const ping=JSON.parse(v.out.at(-1));
  assert.equal(ping.type,'video_ping');
  assert.equal(sample.rttMs,null);
  v.recv({type:'video_pong',token:ping.token+1});
  f.advance(43);
  v.recv({type:'video_pong',token:ping.token});
  f.advance(9);
  v.recv({type:'video_pong',token:ping.token});
  tick();
  assert.equal(sample.rttMs,43); assert.equal(sample.lossPercent,null);
  tick(); tick(); tick(); assert.equal(sample.rttMs,null);
});

test('upstream ICE timeout is visible without initiating browser RTC or abandoning Raw v2',async()=>{
  const f=fixture();
  const v=await f.open({supportsRTC:false,upstream:'adb-forward',fallbackReason:'upstream_ice_timeout'});
  f.raw(v,1,true); f.state.videoEl.fire();
  assert.equal(f.state.rtcFallback,true);
  assert.equal(f.exportJson().media_route.rtc_fallback_reason,'upstream_ice_timeout');
  assert.equal(f.exportJson().transport,'raw-v2');
  assert.equal(f.rtc(),undefined);
  v.recv({type:'stream_reset',generation:2});
  assert.equal(f.state.rtcFallback,false);
  assert.equal(f.state.rtcFallbackReason,null);
  v.recv({type:'rtc_upstream_fallback',rtc_epoch:2,rtc_fallback_reason:'upstream_video'});
  assert.equal(f.state.rtcFallbackReason,'upstream_video');
  v.recv({type:'stream_reset',generation:3});
  v.recv({type:'rtc_ready',rtc:true,rtc_epoch:3}); f.display();
  assert.equal(f.state.rtcFallback,false);
  assert.equal(f.exportJson().media_route.rtc_fallback_reason,null);
  assert.equal(f.exportJson().transport,'webrtc');
});

test('normal WebSocket playback and unrecognized reasons are not RTC failures',async()=>{
  for(const fallbackReason of [undefined,'unknown']){
    const f=fixture(); await f.open({supportsRTC:false,upstream:'adb-forward',fallbackReason});
    assert.equal(f.state.rtcFallback,false);
    assert.equal(f.state.rtcFallbackReason,null);
  }
});

test('JSON keeps media and control routes distinct through MSE fallback', async () => {
  const f=fixture(), v=await f.open({upstream:'webrtc-helper'}), el=f.display(), c=await f.control();
  const rtc = f.exportJson();
  assert.equal(rtc.transport,'webrtc');
  assert.deepEqual([rtc.media_route.compatibility_video, rtc.media_route.device_to_gateway_video,
    rtc.media_route.browser_to_gateway_control, rtc.media_route.gateway_to_device_control, rtc.media_route.local_control_lease],
    ['raw-v2','webrtc-helper','websocket','scrcpy-adb-forward', true]);
  assert.equal(f.videoRecord.text, undefined);
  f.rtc().fallback('decoder_stall');
  assert.equal(el.parentNode,null);
  assert.equal(f.exportJson().transport,'','waiting is not falsely labeled as playback');
  assert.equal(f.exportJson().media_route.rtc_fallback_reason,'decoder_stall');
  f.raw(v,1,true);
  f.state.videoEl.fire();
  const raw=f.exportJson();
  assert.equal(raw.transport,'raw-v2');
  assert.equal(raw.media_route.device_to_gateway_video,'webrtc-helper','browser fallback does not reroute Android');
  const history=raw.entries.filter(x=>x.kind==='media_route').map(x=>x.data);
  assert.ok(history.some(x=>x.media==='webrtc'));
  assert.ok(history.some(x=>x.event==='rtc_fallback' && x.rtc_fallback_reason==='decoder_stall'));
  assert.ok(history.some(x=>x.media==='raw-v2'));
  assert.equal(f.videoRecord.line, undefined);
  assert.equal(c.out.some(x=>typeof x==='string' && x.includes('rtc_fallback')),false);
  assert.equal(v.out.some(x=>typeof x==='string' && x.includes('rtc_fallback')),true);
});

test('old and reset server metadata stays unknown, while explicit ADB provenance is retained', async () => {
  for (const upstream of [null,'adb-forward','unexpected']) {
    const f=fixture(), v=await f.open({supportsRTC:false,upstream});
    f.raw(v,1,true);
    f.state.videoEl.fire();
    assert.deepEqual([f.exportJson().transport,f.exportJson().media_route.device_to_gateway_video],
      ['raw-v2',upstream==='adb-forward'?upstream:null]);
    v.recv({type:'stream_reset',generation:2});
    assert.deepEqual([f.exportJson().transport,f.exportJson().media_route.device_to_gateway_video],['',null]);
  }
});


test('a current visible RTC statistics interval is acknowledged at most once', async () => {
  const f = fixture(), v = await f.open(); f.display();
  const rate = () => f.rtc().opts.rate(1, 24, {packetsReceived:195,packetsLost:7,jitter:0.032,nackCount:7}, true,
    {previous:{packetsReceived:100,packetsLost:2,nackCount:4},intervalMs:1000,fresh:true,rttSeconds:0.142});
  function probe() {
    v.recv({type:'rate_probe',token:'probe'});
    return JSON.parse(v.out.at(-1)).media;
  }
  rate(); assert.deepEqual(probe(), {received:95,lost:5,rttMs:142,jitterMs:32,nack:3});
  assert.equal(probe(), null);
  rate(); f.advance(1501); assert.equal(probe(), null);
  rate(); f.document.hidden = true; assert.equal(probe(), null);
  f.document.hidden = false; assert.equal(probe(), null);
});


test('the local timeline keeps playback context without raw packet or touch archives', async () => {
  const f = fixture(), v = await f.open();
  f.raw(v, 1, true);
  f.state.videoEl.fire();
  assert.doesNotMatch(src, /recordTouchCadence|touchProbe/);
  assert.equal(f.window.ScrcpyGateV2.videoRecordRaw, undefined);
  assert.equal(Object.hasOwn(f.exportJson(), 'raw'), false);
  const html = fs.readFileSync(require.resolve('../static/pages/mirror.html'), 'utf8');
  const pages = JSON.parse(fs.readFileSync(require.resolve('../server/internal/web/pages.json'), 'utf8'));
  assert.doesNotMatch(html, /tl-raw|tl-archive|tl-float-mark/);
  assert.equal(pages.scripts['mirror.html'].some(x => x.includes('record-cadence.js')), false);
  assert.equal(f.exportJson().media_route.media, 'raw-v2');
});

test('local diagnostics remain admin only and scoped to the selected device', async () => {
  const guest = fixture({admin:false});
  await guest.open();
  assert.equal(guest.videoRecord.setPaused(false), false);
  assert.equal(guest.videoRecord.push('test','error','hidden',{}), null);
  const admin = fixture();
  await admin.open({deviceId:'device-a'});
  admin.videoRecord.push('test','error','local',{});
  admin.state.deviceId = 'device-b';
  admin.state.videoSocketDevice = 'device-b';
  assert.equal(admin.videoRecord.entries().length, 0);
  assert.equal('raw' in admin.exportJson(), false);
  admin.videoRecord.push('test','info','second',{});
  assert.deepEqual(admin.entries().map(e=>e.text), ['second']);
});

test('pausing diagnostics preserves connection evidence and leaves binary touch control alone', async () => {
  const f = fixture();
  await f.open({supportsRTC:false});
  const control = await f.control();
  const prior = f.entries();
  assert.ok(prior.some(e=>e.kind==='videohello'));
  assert.ok(f.videoRecord.setPaused(true));
  f.touch();
  assert.deepEqual(Array.from(new Uint8Array(control.out.at(-1))), [2,0,111,12,13,14]);
  assert.equal(f.videoRecord.push('test','info','paused'), null);
  assert.ok(f.videoRecord.setPaused(false));
  assert.deepEqual(f.entries(), prior);
  f.videoRecord.push('test','error','resumed');
  assert.equal(f.entries().at(-1).text, 'resumed');
});
