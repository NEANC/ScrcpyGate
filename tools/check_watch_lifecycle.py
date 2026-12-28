"""Offline Chromium regression checks. Run python -m tools.check_watch_lifecycle with Playwright."""
import shutil
from pathlib import Path



def main():
    from playwright.sync_api import sync_playwright

    with sync_playwright() as playwright:
        browser = playwright.chromium.launch(executable_path=shutil.which("chromium"))
        page = browser.new_page()
        page.route("http://localhost/**", lambda route: route.fulfill(body="<html></html>", content_type="text/html"))
        page.goto("http://localhost/mirror")
        page.evaluate("""() => {
          window.ScrcpyGateConfig = {};
          window.sockets = [];
          window.WebSocket = class {
            constructor(url) { this.url = url; sockets.push(this); }
            close() { this.closed = true; }
          };
        }""")
        page.add_script_tag(path=str(Path(__file__).resolve().parents[1] / "static/shared/api.js"))
        page.add_script_tag(path=str(Path(__file__).resolve().parents[1] / "static/shared/session.js"))
        page.add_script_tag(path=str(Path(__file__).resolve().parents[1] / "static/shared/raw-v2.js"))
        page.add_script_tag(path=str(Path(__file__).resolve().parents[1] / "static/shared/viewer-policy.js"))
        page.add_script_tag(path=str(Path(__file__).resolve().parents[1] / "static/shared/mirror-transport.js"))
        page.add_script_tag(path=str(Path(__file__).resolve().parents[1] / "static/shared/v2-adapter.js"))
        page.evaluate("""async () => {
          function check(value, name) { if (!value) throw Error(name); }
          const call = (name, deviceId) => ScrcpyGateApi.configured('sessions.' + name, {body:{deviceId}});
          const start = id => call('create', id);
          const stop = id => call('stop', id);
          const reply = {ok:true, viewer_token:'test', viewer_stop:{viewer_hidden_stop_enabled:true, viewer_hidden_stop_minutes:8}, sessions:{
            A:{running:true, control_lock:{username:'other'}}, B:{running:true}
          }};
          const released = [], requests = [];
          let onStart = () => ({ok:false, error:'start failed'});
          let onStop = () => ({ok:true});
          ScrcpyGateApi.request = async (path, opts) => {
            requests.push(path);
            if (path.endsWith('/start')) {
              check(opts.query.compact === true, 'compact start');
              return onStart();
            }
            if (path.endsWith('/stop-self')) {
              released.push([path, opts.body.viewer_token]);
              return onStop();
            }
            return {};
          };
          const failure = await start('B').then(() => null, e => e.message);
          check(requests.length === 1, 'no preferences round trip');
          check(failure === 'start failed' && !sockets.length, 'start failure');

          let finish;
          onStart = () => new Promise(resolve => { finish = resolve; });
          const pending = start('B');
          await new Promise(resolve => setTimeout(resolve, 0));
          await stop('B');
          finish(reply);
          check((await pending).stale && !sockets.length, 'cancel pending start');
          check(released.length === 1 && released[0][1] === 'test', 'release reservation');

          onStart = () => reply;
          const b = await start('B');
          check(ScrcpyGateV2.state.viewerStopSettings.viewer_hidden_stop_minutes === 8, 'viewer policy');
          check(b.session.controller === 'free' && b.session.running, 'select session by device');
          onStop = () => new Promise(resolve => { finish = resolve; });
          const stopping = stop('B');
          await start('B');
          finish({ok:true});
          await stopping;
          check(sockets[0].closed && !sockets[1].closed, 'late stop');
          onStop = () => ({ok:true});

          for (const success of [false, true]) {
            await start('A');
            let signal;
            const retry = new Promise(resolve => { signal = resolve; });
            onStart = () => new Promise((resolve, reject) => {
              finish = () => success ? resolve({...reply, viewer_token:'old'}) : reject({detail:{status:403}});
              signal();
            });
            sockets.at(-1).onclose({code:1006});
            await Promise.race([retry, new Promise((_,reject) => setTimeout(() => reject(Error('no retry')), 3000))]);
            ScrcpyGateV2.suspendWatchForSwitch();
            onStart = () => reply;
            await start('B');
            const active = sockets.at(-1);
            finish();
            await new Promise(resolve => setTimeout(resolve, 0));
            check(active === sockets.at(-1) && !active.closed, 'stale reconnect');
            if (success) check(released.at(-1).join() === '/api/devices/A/mirror/stop-self,old', 'release old retry');
          }
        }""")
        page.evaluate("""async () => {
          let received;
          ScrcpyGateApi.request = async (path, opts) => { received = opts.body; return {ok:true}; };
          await ScrcpyGateApi.configured('sessions.viewer.start', {
            body:{deviceId:'A', thumbnail:true, thumbnailFps:5}
          });
          if (received.profile !== 'grid' || received.max_fps !== 5 || Object.keys(received).length !== 2)
            throw Error('grid must submit only the preview preset and rate');
        }""")
        # Exercise the page coordinator with delayed HTTP responses, without a live Android device.
        source = (Path(__file__).resolve().parents[1] / "static/shared/mirror-page.js").read_text()
        # Explicitly hidden navigation stays hidden. Migrate only existing secondary navigation.
        dock = source[source.index("var DOCK_MENU_IDS="):source.index("function dockFeatureEnabled(")]
        page.evaluate("""() => {
        """ + dock + """
          if (!dockMenuLayout().level1.includes('nav')) throw Error('default navigation missing');
          dockLayout = {level1:['watch','rotate'],level2:[]};
          if (dockMenuLayout().level1.includes('nav')) throw Error('hidden navigation restored');
          dockLayout.level2.push('nav');
          const menu = dockMenuLayout();
          if (!menu.level1.includes('nav') || menu.level2.includes('nav')) throw Error('legacy navigation');
        }""")
        coordinator = source[source.index("var fullscreenRequest="):source.index("function applyFullscreenState(")]
        page.evaluate("""async () => {
          let watchRequestGeneration=1, selectedDevice={id:'B'}, fullscreenActive=true, watchState='idle';
          const calls=[], notices=[];
          const showToast = text => notices.push(text);
          const rateText = String;
          const originalApi = ScrcpyGateApi.configured;
          ScrcpyGateApi.isConfigured = () => true;
          ScrcpyGateApi.configured = (_, opts) => new Promise(done => calls.push({done, ...opts.body}));
        """ + coordinator + """
          await setFullscreenQuality(true);
          if (calls.length) throw Error('no fullscreen request before playback');
          watchState='playing';
          const enter=setFullscreenQuality(true);
          fullscreenActive=false;
          setFullscreenQuality(false,true);
          calls[0].done({fullscreen_profile:'sharp'});
          await enter;
          if (calls.length!==2 || calls[1].fullscreen || notices.length) throw Error('restore after rapid exit');
          calls[1].done({});
          await new Promise(resolve => setTimeout(resolve, 0));
          fullscreenActive=true;
          const stale=setFullscreenQuality(true);
          watchRequestGeneration++;
          selectedDevice={id:'A'};
          ScrcpyGateV2.state.deviceId='A';
          const current=setFullscreenQuality(true);
          calls[2].done({fullscreen_profile:'sharp'});
          await stale;
          if (notices.length || calls[3].deviceId!=='A') throw Error('stale fullscreen response');
          calls[3].done({fullscreen_profile:'sharp'});
          await current;
          if (notices.length!==1) throw Error('missing fullscreen response');
          ScrcpyGateApi.configured = originalApi;
        }""")
        # A single viewer can receive multiple foreground events while waiting for
        # access diagnosis, a backoff timer, or the start response. Exercise all
        # three phases without waiting through the production retry delays.
        page.evaluate("""async () => {
          const check = (ok, why) => { if (!ok) throw Error(why); };
          const state = ScrcpyGateV2.state;
          const realTimer = window.setTimeout, realClear = window.clearTimeout;
          const realRandom = Math.random, realRequest = ScrcpyGateApi.request;
          const retryMs = ScrcpyGateV2.videoReconnect.retryDelays;
          const timers = new Set();
          let hidden=false, diagnose, finish, started=0;
          const settle = () => new Promise(r => realTimer(r, 0));
          const show = () => {
            hidden=true; document.dispatchEvent(new Event('visibilitychange'));
            hidden=false; document.dispatchEvent(new Event('visibilitychange'));
          };
          ScrcpyGateV2.suspendWatchForSwitch();
          try {
            Object.defineProperty(document,'hidden',{configurable:true,get:()=>hidden});
            Math.random = () => 0.5;
            window.setTimeout = (fn, ms, ...args) => {
              if (!retryMs.includes(ms)) return realTimer(fn, ms, ...args);
              const timer={fn,ms}; timers.add(timer); return timer;
            };
            window.clearTimeout = id => { if (!timers.delete(id)) realClear(id); };
            window.ScrcpyGateAccess = {check: () => new Promise(r => { diagnose=r; })};
            const reply = {ok:true, viewer_token:'first', sessions:{F:{running:true}}};
            ScrcpyGateApi.request = async path => {
              if (!path.endsWith('/start')) return {ok:true};
              started++;
              return started===1 ? reply : new Promise(r => { finish=r; });
            };
            await ScrcpyGateApi.configured('sessions.create',{body:{deviceId:'F'}});
            const count = sockets.length;
            sockets.at(-1).onclose({code:1006});
            for(let i=0;i<7;i++) show();
            check(state.watchActive && timers.size===0 && started===1, 'foreground cannot consume retries or bypass access check');
            diagnose({blocked:false}); await settle();
            const timer = timers.values().next().value;
            show(); show();
            check(timers.size===1 && timers.has(timer) && timer.ms===1000, 'foreground keeps the original retry deadline');
            timers.delete(timer); timer.fn(); await settle();
            for(let i=0;i<7;i++) show();
            check(state.watchActive && started===2 && !timers.size, 'foreground cannot create parallel reservations');
            finish({...reply, viewer_token:'fresh'}); await settle();
            check(sockets.length===count+1 && sockets.at(-1).url.includes('viewer_token=fresh'), 'retry still opens a fresh socket');
            sockets.at(-1).onclose({code:1006});
            await settle();
            show();
            diagnose({blocked:true}); await settle();
            check(!state.watchActive && !timers.size && started===2, 'denied access cannot be retried from foreground');
          } finally {
            ScrcpyGateV2.suspendWatchForSwitch();
            delete document.hidden;
            delete window.ScrcpyGateAccess;
            Math.random=realRandom; ScrcpyGateApi.request=realRequest;
            window.setTimeout=realTimer; window.clearTimeout=realClear;
          }
        }""")
        page.add_script_tag(path=str(Path(__file__).resolve().parents[1] / "static/shared/page-runtime.js"))
        page.add_script_tag(path=str(Path(__file__).resolve().parents[1] / "static/shared/mirror-grid.js"))
        # Drive a real tile button and its HTTP/WS adapter. Only the server, decoder,
        # and long backoff delays are simulated; verify decoded input as well as UI state.
        page.evaluate("""async () => {
          const assert = (ok, why) => { if (!ok) throw Error(why); };
          const realTimer = window.setTimeout.bind(window), realRequest = ScrcpyGateApi.request;
          const delays = [], starts = [], stopped = [], reservations = new Set(), fed = [], acks = [];
          const oldPlayer = window.JMuxer;
          const host = document.createElement('div');
          document.body.append(host);
          let pending, delayStart = false;
          const grid = ScrcpyGateMirrorGrid.create({slotCount:1});
          const settle = () => new Promise(r => realTimer(r, 0));
          const wait = async f => {
            for (let i=0; i<100; i++) { if (f()) return; await new Promise(r => realTimer(r, 10)); }
            throw Error('grid transition timed out');
          };
          ScrcpyGateV2.suspendWatchForSwitch();
          try {
            window.setTimeout = (fn, ms, ...args) => {
              if ([1500, 3000, 6000].includes(ms)) { delays.push(ms); ms = 0; }
              return realTimer(fn, ms, ...args);
            };
            window.JMuxer = class {
              constructor(opts) { this.opts = opts; this.frameDuration = 33; }
              feed(x) { fed.push(x.video[3]); }
              destroy() {}
            };
            ScrcpyGateApi.request = async (path, opts) => {
              if (path.endsWith('/stop-self')) { stopped.push(opts.body); return {ok:true}; }
              assert(path.endsWith('/start'), 'unexpected request: ' + path);
              starts.push(opts.body);
              const token = 'tile-' + starts.length;
              reservations.add(token);
              if (delayStart) await new Promise(r => { pending = r; });
              return {ok:true, viewer_token:token};
            };
            const hello = ws => {
              const url = new URL(ws.url), token = url.searchParams.get('viewer_token');
              assert(url.searchParams.get('view') === 'grid' && reservations.delete(token),
                'reconnect must consume a fresh grid reservation');
              ws.readyState = 1;
              ws.send = raw => { const msg = JSON.parse(raw); if (msg.type === 'rate_ack') acks.push([token, msg]); };
              ws.onopen();
              ws.onmessage({data:JSON.stringify({type:'hello', client_id:'c-'+token, video_transport:'raw-v2'})});
            };
            const probe = (ws, token) => ws.onmessage({data:JSON.stringify({type:'rate_probe', token})});
            const packet = (ws, seq, key) => {
              const bytes=new Uint8Array(36), view=new DataView(bytes.buffer);
              bytes.set([83,71,86,50,1, key ? 1 : 0, 0,32]);
              view.setUint32(8,seq); view.setUint32(12,1); view.setUint32(28,4);
              bytes.set([0,0,1,key ? 0x65 : 0x41],32);
              ws.onmessage({data:bytes.buffer});
            };
            const close = ws => { ws.readyState=3; return ws.onclose({code:1006}); };
            grid.mount(host); grid.render([{id:'G',name:'G',online:true,permission:true}]);
            grid.setThumbnailFps(5);
            await grid.setActive(true);
            const begin = sockets.length;
            host.querySelector('[data-action="start"]').click();
            await wait(() => sockets.length === begin+1);
            let ws=sockets.at(-1); hello(ws); packet(ws,30,true); packet(ws,31,false);
            probe(ws,'first'); probe(ws,'');
            ws.readyState=0; probe(ws,'not-open'); ws.readyState=1;
            const retired = ws;
            await close(ws);
            await wait(() => sockets.length === begin+2);
            ws=sockets.at(-1); hello(ws); packet(ws,1,false); packet(ws,2,true); packet(ws,3,false);
            retired.readyState=1; probe(retired,'stale'); probe(ws,'second');
            assert(JSON.stringify(acks) === JSON.stringify([
              ['tile-1',{type:'rate_ack',token:'first'}],
              ['tile-2',{type:'rate_ack',token:'second'}]
            ]), 'only the current open grid socket acknowledges its probe');
            assert(fed.join() === '101,65,101,65', 'new decoder must wait for restarted IDR');
            assert(host.querySelector('[data-state="playing"]'), 'reconnected grid must return to playing');
            assert(starts.every(x => x.profile==='grid' && x.max_fps===5), 'keep grid quality across reconnect');
            // Brief successes at WS-open (or even one picture) cannot restart the retry budget.
            for (let i=0; i<2; i++) {
              const before=sockets.length;
              await close(ws); await wait(() => sockets.length === before+1);
              ws=sockets.at(-1); hello(ws);
            }
            await close(ws);
            assert(delays.join() === '1500,3000,6000' && !grid.isLive('G'), 'three bounded attempts');
            // Stop while the next start reservation is pending. No stale socket or reservation survives.
            host.querySelector('[data-action="start"]').click();
            await wait(() => starts.length===5); await settle();
            ws=sockets.at(-1); hello(ws); delayStart=true;
            await close(ws);
            await wait(() => !!pending);
            const before=sockets.length;
            host.querySelector('[data-action="stop"]').click();
            pending(); await wait(() => stopped.some(s => s.viewer_token==='tile-6'));
            assert(!grid.isLive('G') && sockets.length===before, 'stopped tile cannot be resurrected');
          } finally {
            grid.destroy(); host.remove(); ScrcpyGateApi.request=realRequest;
            window.JMuxer=oldPlayer; window.setTimeout=realTimer;
          }
        }""")
        page.evaluate("""async () => {
          ScrcpyGateV2.suspendWatchForSwitch();
          const check = (ok, name) => { if (!ok) throw Error(name); };
          const settings = {viewer_hidden_stop_enabled:true, viewer_hidden_stop_minutes:5,
            viewer_blur_stop_enabled:true, viewer_blur_stop_minutes:5, viewer_idle_minutes:30,
            viewer_grid_idle_enabled:true, viewer_warning_seconds:60};
          const state = ScrcpyGateV2.state, messages = [], warnings = [];
          const start = () => ScrcpyGateApi.configured('sessions.create',{body:{deviceId:'A'}});
          ScrcpyGateApi.request = async path => path.endsWith('/start') ?
            {ok:true, viewer_token:'t', viewer_stop:settings, sessions:{A:{running:true}}} : {ok:true};
          Object.assign(WebSocket.prototype, {readyState:1,send(text){ messages.push(JSON.parse(text)); }});
          let now = Date.now(), hidden = false;
          Date.now = () => now;
          Object.defineProperties(document,{hidden:{get:()=>hidden},visibilityState:{get:()=>hidden?'hidden':'visible'}});
          document.addEventListener('scrcpygate:viewer-countdown', e=>warnings.push(e.detail));
          const show = visible => { hidden=!visible; document.dispatchEvent(new Event('visibilitychange')); };
          const step = seconds => {now+=seconds*1000; ViewerPolicy.sync();};
          window.dispatchEvent(new Event('focus'));
          await start();
          const clock = state.videoSocket;
          let cleared = false;
          document.addEventListener('scrcpygate:viewer-stop-cancelled', e=>{ if(e.detail.mode==='limit') cleared=true; });
          ViewerPolicy.limit('single', 20);
          step(5);
          check(warnings.at(-1).mode==='limit','session warning');
          clock.onmessage({data:JSON.stringify({type:'viewer_limit', limit_seconds:600})});
          check(cleared && state.watchActive, 'control renewal clears old warning');
          step(16);
          check(state.watchActive, 'passed old deadline');
          ViewerPolicy.limit('single', 0);
          window.dispatchEvent(new Event('blur'));
          step(265);
          check(warnings.at(-1).text.includes('35 秒'), 'actual remaining seconds');
          show(false);
          now+=35000;
          show(true);
          check(!state.watchActive && sockets.at(-1).closed, 'continuous blur across tab switch');
          window.dispatchEvent(new Event('focus'));
          await start();
          show(false);
          step(275);
          show(true);
          window.dispatchEvent(new Event('focus'));
          step(1480);
          check(state.watchActive && warnings.at(-1).mode==='idle','idle survives focus');
          ViewerPolicy.resume();
          step(60);
          check(state.watchActive,'continue watching');
          step(1740);
          check(!state.watchActive && messages.at(-1).mode==='idle','idle terminal');
          await start();
          show(false);
          const request = ScrcpyGateApi.request;
          const beforeRetry = sockets.length;
          let released = false;
          ScrcpyGateApi.request = async (path, opts) => {
            if (path.endsWith('/start')) {
              now+=301000; // Timer suspended while the reconnect request is pending.
              return {ok:true, viewer_token:'late', viewer_stop:settings, sessions:{A:{running:true}}};
            }
            if (opts.body.viewer_token==='late') released=true;
            return {ok:true};
          };
          sockets.at(-1).onclose({code:1006});
          for(let i=0;i<60 && !released;i++) await new Promise(r=>setTimeout(r,50));
          check(released && !state.watchActive && sockets.length===beforeRetry,'late reconnect after timeout');
          ScrcpyGateApi.request=request;
          show(true);
          const grid=ScrcpyGateMirrorGrid.create();
          grid.mount(document.body);
          grid.render(['A','B'].map(id=>({id,name:id,online:true,permission:true})));
          grid.setActive(true);
          settings.viewer_grid_idle_enabled=false;
          check(grid.startAll()===2,'grid start');
          await new Promise(r=>setTimeout(r,350));
          step(1900);
          check(grid.isLive('A') && grid.isLive('B'),'grid idle exception');
          show(false);
          now+=301000;
          show(true);
          check(!grid.isLive('A') && !grid.isLive('B'),'grid stops after frozen timer');
          grid.destroy();
          Object.assign(settings, {viewer_focus_enabled:true, viewer_focus_grace_seconds:30,
              viewer_focus_timeout_seconds:60, viewer_focus_reset_seconds:10});
          const focus = () => window.dispatchEvent(new Event('focus'));
          const blur = () => window.dispatchEvent(new Event('blur'));
          focus();
          await start();
          ViewerPolicy.limit('single', 30);
          warnings.length=0;
          step(7200);
          check(state.watchActive && !warnings.length, 'focused viewer has no viewing deadline');
          blur(); step(20); focus(); step(4); blur(); step(9);
          check(!warnings.length,'grace survives short switches');
          step(1);
          check(warnings.at(-1).text.includes('60 秒'),'countdown starts after cumulative grace');
          step(45); focus(); step(9); blur(); step(1);
          check(warnings.at(-1).text.includes('14 秒'),'brief focus pauses countdown');
          focus(); step(10); blur(); step(30);
          check(warnings.at(-1).text.includes('60 秒'),'stable focus resets grace and countdown');
          show(false); step(59);
          check(state.watchActive,'still viewing before deadline');
          step(1);
          check(!state.watchActive,'background deadline enforced');
          show(true); focus();
        }""")
        # Use the real page handlers and adapter with a competing owner arriving during handshake.
        controls = source[source.index("function applyControlResult("):source.index("acquireBtn.addEventListener('click'")]
        controls += source[source.index("function acquireOnlyIfFree("):source.index("function savedFullscreenAutoControl(")]
        controls += source[source.index("function watchingNow("):source.index("/* 全屏收起时把手")]
        page.evaluate("""async () => {
          let selectedDevice={id:'A'}, watchState='playing', watchRequestGeneration=1;
          let currentSession={id:'A'}, controlBusy=false, controlState='other', controlOwner='alice';
          let fullscreenActive=true, fullscreenAutoControl=true, watchAutoControl=true, dockHidden=false;
          let fullscreenControlAttempt=-1, watchAutoControlAttemptGeneration=-1;
          const workbenchFeatureEnabled=()=>true, selfHoldsControl=()=>false, renderControl=()=>{};
          const revealFullscreenDockForControl=()=>{}, showToast=()=>{}, apiErrorText=String;
          const messages=[], requests=[];
          window.ScrcpyGateSession={current:()=>({username:'bob',roleKey:'admin'})};
          ScrcpyGateApi.request=async path=>{
            requests.push(path);
            return {ok:true,viewer_token:'t',sessions:{A:{running:true}}};
          };
          await ScrcpyGateApi.configured('sessions.create',{body:{deviceId:'A'}});
          const before=sockets.length;
          const settle=()=>new Promise(resolve=>setTimeout(resolve,0));
        """ + controls + """
          autoAcquireControlOnWatch();
          autoAcquireControlOnFullscreen();
          controlState='free';
          autoAcquireControlOnWatch();
          autoAcquireControlOnFullscreen();
          await settle();
          if(sockets.length!==before) throw Error('occupied view must not acquire or retry on playback');
          watchRequestGeneration++;
          autoAcquireControlOnWatch();
          autoAcquireControlOnFullscreen();
          await settle();
          const ws=sockets.at(-1);
          if(sockets.length!==before+1 || !ws.url.endsWith('/control')) throw Error('one control channel');
          ws.readyState=1;
          ws.send=raw=>messages.push(JSON.parse(raw));
          ws.onopen();
          await settle();
          if(messages.length!==1 || messages[0].type!=='acquire_control' || messages[0].force!==false ||
             messages[0].only_if_free!==true) throw Error('automatic request must be non-preemptive');
          ws.onmessage({data:JSON.stringify({type:'control_lock',ok:false,owner:'bob'})});
          await settle();
          if(controlState!=='other'||requests.length!==1||messages.length!==1||!ScrcpyGateV2.state.watchActive)
            throw Error('occupied tab must remain view-only without releasing or retrying');
          ScrcpyGateV2.suspendWatchForSwitch();
        }""")
        # Both ALAS entry points render the same task editor after a successful read.
        page.set_content('<div id="alasNative"></div>')
        page.evaluate("""() => {
          window.ScrcpyGateI18n = {t: String};
          ScrcpyGateApi.request = async () => ({
            task:'Main', tasks:[{id:'Main',label:'Main'}], can_edit:true,
            fields:[{name:'Main_Test',type:'text',value:'sample'}]
          });
        }""")
        page.add_script_tag(path=str(Path(__file__).resolve().parents[1] / "static/shared/alas-native.js"))
        page.evaluate("ScrcpyGateAlas.open('Demo','device')")
        assert page.locator("#alasNative select").input_value() == "Main", page.locator("#alasNative").inner_text()
        assert page.locator("#alasNative input").input_value() == "sample"
        browser.close()
        print("Watch lifecycle checks passed")


if __name__ == "__main__":
    main()
