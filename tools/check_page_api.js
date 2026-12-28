const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const vm = require('node:vm');
const {endpoints, scripts} = require('../server/internal/web/pages.json');

// Exercise the page dispatcher against a local request recorder.
function client() {
  const window = {ScrcpyGateConfig:{endpoints}};
  const document = {addEventListener() {}};
  vm.runInNewContext(fs.readFileSync(require.resolve('../static/shared/api.js'), 'utf8'), {window, document});
  const api = window.ScrcpyGateApi;
  api.request = async (path, opts) => [path, opts.method];
  return api;
}

// Shared UI helpers keep attribute values safe and expiry dates local across time zones.
test('shared UI escapes attributes and counts calendar days through local midnight', () => {
  const window = {}, document = {addEventListener() {}};
  for (const name of ['page-runtime','session']) {
    vm.runInNewContext(fs.readFileSync(require.resolve('../static/shared/'+name+'.js'),'utf8'), {window, document, Date});
  }
  const {escapeHtml} = window.ScrcpyGateUi;
  assert.equal(escapeHtml(`<&"'>`),'&lt;&amp;&quot;&#39;&gt;');
  assert.deepEqual([null,undefined,0,false].map(escapeHtml),['','','0','false']);
  const {timestampDate,fmtTs,dateStr,calendarDaysUntil,expiryEpoch} = window.ScrcpyGateSession;
  const end = new Date();
  end.setDate(end.getDate()+30);
  end.setHours(23,59,59,0);
  for (const value of [end, end.getTime(), String(end.getTime()/1000), fmtTs(end), dateStr(end)]) {
    assert.equal(calendarDaysUntil(value),30);
  }
  assert.equal(timestampDate(dateStr(end)).getHours(),0);
  assert.equal(timestampDate('99999999999999999'),null);
  assert.equal(calendarDaysUntil(''),null);
  assert.equal(calendarDaysUntil('invalid'),null);
  assert.equal(expiryEpoch('2026-03-08'),new Date(2026,2,8,23,59,59).getTime()/1000);
  assert.equal(expiryEpoch(''),null);
});

// Replacing a status must clear stale error styling without interpreting markup.
test('shared status messages are plain text and reset the previous tone', () => {
  const window = {}, node = {dataset:{}};
  const document = {addEventListener(){},getElementById:() => node};
  vm.runInNewContext(fs.readFileSync(require.resolve('../static/shared/page-runtime.js'),'utf8'), {window, document});
  const status = window.ScrcpyGateUi.setStatus.bind(null,'notice');
  status('<error>', 'error');
  assert.equal(node.textContent,'<error>');
  assert.equal(node.dataset.tone,'error');
  status('saved');
  assert.equal(node.dataset.tone,'');
});

// Browser focus needs to stay in the originating keyboard gesture.
test('local actions run synchronously and failures stay catchable', async () => {
  const api = client();
  let active = false;
  api.register({'keyboard.focus': () => { active = true; throw new Error('unavailable'); }});
  const result = api.configured('keyboard.focus');
  assert.equal(active, true);
  await assert.rejects(result, /unavailable/);
  assert.equal(api.isConfigured('sessions.create'), false);
  await assert.rejects(api.configured('sessions.create'), {code:'API_NOT_CONFIGURED'});
});

// Administrator actions must never take the local stop-self path.
test('admin controls use direct HTTP routes without loading the player', async () => {
  const api = client();
  const opts = {params:{deviceId:'lab/1'}};
  assert.deepEqual(await api.configured('devices.stop',opts), ['/api/devices/lab%2F1/mirror/stop','POST']);
  assert.deepEqual(await api.configured('devices.release',opts), ['/api/devices/lab%2F1/control/release','POST']);
  for (const [page,assets] of Object.entries(scripts)) {
    assert.equal(assets.some(s => s.includes('mirror-transport.js')), page === 'mirror.html', page);
  }
  for (const page of ['login','site','mirror-admin','push','security']) {
    assert.ok(!scripts[page+'.html'].some(s => s.includes('v2-adapter.js')), page);
  }
});

// Run the same dispatcher and snapshot adapter as the workbench without opening a browser.
function workbenchClient(notify = () => {}) {
  const window = {ScrcpyGateConfig:{endpoints}};
  const document = {addEventListener() {}};
  window.dispatchEvent = notify;
  const ctx = {window, document, CustomEvent:class {
    constructor(type, options) { this.type = type; this.detail = options.detail; }
  }};
  for (const name of ['api','session','audit-mapping','dashboard-state','users-api','v2-adapter']) {
    vm.runInNewContext(fs.readFileSync(require.resolve('../static/shared/'+name+'.js'),'utf8'),ctx);
  }
  window.ScrcpyGateSession.current = () => ({roleKey:'admin'});
  return window.ScrcpyGateApi;
}

// Simple settings and account writes share the manifest, without page adapters.
test('direct account and ALAS routes keep methods, escaped IDs and request fields', async () => {
  const api = client();
  for (const [name,path,method] of [
    ['settings.get','settings','GET'], ['settings.update','settings','PUT'],
    ['alas.catalog','alas/configs','GET'], ['alas.permissions.catalog','alas/permissions','GET'],
    ['alas.autoBind','alas/auto-bind','POST'], ['alas.configMatches','alas/config-matches','GET'],
    ['devices.permissions.update','permissions','PUT'], ['users.save','users','PUT'],
    ['users.password-reminder','users/A%2FB/password-reminder','POST'],
    ['users.delete','users/A%2FB','DELETE']
  ]) {
    assert.deepEqual(await api.configured(name,{params:{id:'A/B'}}),['/api/admin/'+path,method]);
  }
  assert.deepEqual(await api.configured('account.password'),['/api/account/password','PUT']);
  api.request = async (_,opts) => opts.body;
  const body = {username:'guest',password:'test',current_password:'test',must_change_password:false};
  assert.deepEqual(await api.configured('users.save',{body}),body);
});

// A failed read must never multiply requests or bypass the permission-scoped snapshot.
test('devices keep one snapshot per refresh, including network failures', async () => {
  const api = workbenchClient(), calls = [];
  let error;
  api.request = async path => {
    calls.push(path);
    if (error) throw error;
    return {user:{role:'admin'}, devices:[{id:'dev_a',name:'Phone',can_view:true}],
      admin_devices:[{id:'a',public_id:'dev_a'}], admin_sessions:[], alas_assignments:[]};
  };
  const first = await api.configured('devices.list');
  assert.equal(first.items[0].internalId, 'a');
  for (error of [{code:'TIMEOUT'}, {code:'NETWORK_ERROR'}, {detail:{status:404}}, {detail:{status:405}}]) {
    await assert.rejects(api.configured('devices.list'), reason => reason === error);
  }
  error = {detail:{status:429}};
  const last = await api.configured('devices.list');
  assert.equal(last.stale, true);
  assert.equal(last.items[0].id, 'dev_a');
  assert.deepEqual(calls, Array(6).fill('/api/workbench/snapshot'));
});

// The picture controls must still initialize when local recording UI is simplified.
test('every workbench drawer retains its own event backdrop', () => {
  const html = fs.readFileSync(require.resolve('../static/pages/mirror.html'), 'utf8');
  for (const id of ['vp','ap','up','tl']) {
    assert.ok(html.includes('id="'+id+'-panel"'));
    assert.ok(html.includes('id="'+id+'-backdrop"'), id);
  }
});

// No admin subscription survives a close, and a mandatory password change owns focus.
test('workbench panels open once and release the timeline listener on every exit', () => {
  const assets = scripts['mirror.html'].join(' ');
  assert.match(assets,/page-runtime\.js.*mirror-panels\.js.*mirror-page\.js/);
  const nodes = new Map();
  function getElementById(id) {
    if (!nodes.has(id)) nodes.set(id, {
      id, classList:{add(){}, remove(){}, contains:()=>false},style:{},
      addEventListener(type,fn){this[type]=fn;},setAttribute(){},replaceChildren(){},appendChild(){},reset(){}
    });
    return nodes.get(id);
  }
  const document = {getElementById,createElement:()=>({}),body:getElementById('body')};
  let admin = false, subscriptions = 0, active, escape;
  const modal = {
    open(id,opts){ active=id; escape=opts.onEscape; return true; },
    close(){ active=null; }
  };
  const videoRecord = {
    entries:()=>[],stats:()=>({total:0,error:0}),
    subscribe(){ subscriptions++; return () => subscriptions--; }
  };
  const window = {ScrcpyGateUi:{modal},ScrcpyGateV2:{videoRecord}, matchMedia:()=>({addEventListener(){}})};
  vm.runInNewContext(fs.readFileSync(require.resolve('../static/shared/mirror-panels.js'),'utf8'),{window,document});
  const options = {tr:v=>v,isAdmin:()=>admin,onAlasClose(){}};
  const panels = window.ScrcpyGateMirrorPanels(options);
  assert.equal(window.ScrcpyGateMirrorPanels(options),panels);
  const show = () => getElementById('record-item').click({preventDefault(){}});
  show();
  assert.equal(subscriptions,0);
  admin=true;
  show(); show();
  assert.equal(subscriptions,1);
  escape();
  assert.equal(subscriptions,0);
  show();
  getElementById('tl-backdrop').click();
  assert.equal(subscriptions,0);
  show();
  panels.open('up');
  getElementById('up-panel').classList.contains = key => key==='password-required';
  escape(); show();
  assert.equal(active,'up-panel');
  assert.equal(subscriptions,0);
});

// Repeated device reads must not force live ALAS discovery or reset the grid timer.
test('ALAS availability is announced initially and only when it changes', async () => {
  const events = [];
  const api = workbenchClient(e => {
    if (e.type === 'scrcpygate:workbench-alas-availability') events.push(e.detail.enabled);
  });
  for (const enabled of [false, false, true, true, false]) {
    api.request = async () => ({user:{role:'user'}, devices:[], alas_enabled:enabled});
    await api.configured('devices.list', {force:true});
  }
  assert.deepEqual(events, [false,true,false]);
});

// Permissions and expiry are managed by the administrator.
test('the workbench offers no unsupported permission or renewal action', () => {
  const api = workbenchClient();
  for (const name of ['permissions.request','devices.permission.request','account.renewal.request','users.renewal.request']) {
    assert.equal(api.isConfigured(name), false, name);
  }
  const html = fs.readFileSync(require.resolve('../static/pages/mirror.html'), 'utf8');
  assert.doesNotMatch(html, /noperm-apply|expired-renew/);
});

// A single catalog response contains presets and the effective viewer policy.
test('quality uses one request per read or save, including administrator sessions', async () => {
  const api = workbenchClient(), calls = [];
  api.request = async (path, opts) => {
    calls.push([path,opts.method]);
    return {defaults:{profile:'balanced'}, effective:{profile:'balanced'}, max_session_minutes:90,
      preset_catalog:[{id:'balanced',display_name:'720p',width:1280,height:720,fps:30,bitrate_mbps:3,builtin:true}]};
  };
  assert.equal((await api.configured('quality.config')).presets.items[0].id, 'balanced');
  const result = await api.configured('quality.admin.update', {body:{sessionLimitH:90}});
  assert.equal(result.config.sessionLimitH, '90');
  assert.deepEqual(calls, [['/api/video/preferences','GET'],['/api/admin/video','PUT']]);
});

// Security actions use the same path interpolation as the other direct endpoints.
test('security actions are available without the workbench adapter', async () => {
  const api = client();
  assert.deepEqual(await api.configured('access.records'), ['/api/admin/access/records','GET']);
  assert.deepEqual(await api.configured('access.export'), ['/api/admin/access/export','POST']);
  assert.deepEqual(await api.configured('settings.update'), ['/api/admin/settings','PUT']);
  const params = {ip:'2001:db8::1'};
  assert.deepEqual(await api.configured('ban.lift',{params}), ['/api/admin/ip-bans/2001%3Adb8%3A%3A1','DELETE']);
});

// Removed tabs must not leave a section labelled by an element that no longer exists.
test('dashboard and security panels point to live section labels', () => {
  for (const page of ['admin','security','logs']) {
    const html = fs.readFileSync(require.resolve('../static/pages/'+page+'.html'),'utf8');
    for (const [,names] of html.matchAll(/aria-labelledby="([^"]+)"/g)) {
      for (const id of names.split(/\s+/)) assert.ok(html.includes('id="'+id+'"'), page+' '+id);
    }
  }
});

// Logs use Go's page cursors and event IDs directly, without initializing the workbench.
test('log queries, maintenance and exports work without V2', async () => {
  const api = client();
  const assets = scripts['logs.html'].join(' ');
  assert.doesNotMatch(assets, /v2-adapter|dashboard-state/);
  assert.match(assets, /audit-mapping\.js.*logs-page\.js/);
  for (const [name, path, method] of [
    ['list','runtime-logs','GET'], ['audit','logs','GET'], ['audit.facets','logs/facets','GET'],
    ['audit.detail','logs/event%2F42','GET'], ['export','logs/export','POST'],
    ['integrity','logs/integrity-check','POST'], ['storage','logs/storage','GET'],
    ['cleanup','logs/cleanup','POST']
  ]) {
    const route = await api.configured('logs.'+name, {params:{id:'event/42'}});
    assert.deepEqual(route, ['/api/admin/'+path, method]);
  }
});

// A localized warning must not hide a failed event or rewrite the exported record.
test('audit labels follow the locale and the strongest event signal', () => {
  let lang = 'zh-CN';
  const window = {ScrcpyGateI18n:{getLang:() => lang}};
  for (const name of ['session','audit-mapping']) {
    vm.runInNewContext(fs.readFileSync(require.resolve('../static/shared/'+name+'.js'),'utf8'), {window, document:{addEventListener() {}}});
  }
  const labels = window.ScrcpyGateDashboard;
  const event = Object.freeze({action:'mirror_start',severity:'error',outcome:'success',reason:'device_offline'});
  assert.equal(labels.title(event),'设备离线');
  assert.equal(labels.resultClass(event),'fail');
  assert.equal(labels.resultLabel(event),'失败');
  lang = 'en-US';
  assert.equal(labels.title(event),'Device offline');
  assert.equal(labels.runtimeEventLabel('http.request'),'HTTP request');
  assert.equal(labels.resultClass({action:'login',outcome:'success'}),'success');
  assert.equal(labels.resultClass({severity:'warning',outcome:'success'}),'denied');
  assert.equal(event.outcome,'success');
});

// Go returns structured notices. Switching languages should not need a second inbox request.
test('the mirror inbox localizes live notices and sends numeric read IDs without V2', async () => {
  const calls = [];
  let lang = 'zh-CN', translate, click, markAll;
  const list = {querySelectorAll:() => [{
    addEventListener:(_, handler) => { click = handler; },
    getAttribute:name => name === 'data-notify-id' ? '42' : ''
  }]};
  const all = {addEventListener:(_, handler) => { markAll = handler; }};
  const document = {addEventListener() {}, getElementById:id => ({'notify-list':list,'notify-mark-all':all})[id]};
  const window = {ScrcpyGateConfig:{endpoints},ScrcpyGateI18n:{getLang:() => lang, on:fn => { translate = fn; }}};
  for (const name of ['api','session','page-runtime','mirror-notifications','audit-mapping']) {
    vm.runInNewContext(fs.readFileSync(require.resolve('../static/shared/'+name+'.js'),'utf8'),{window, document});
  }
  window.ScrcpyGateApi.request = async (path, options) => {
    calls.push([path, options.method, JSON.stringify(options.body)]);
    if (options.method === 'POST') return {unread:options.body.all ? 0 : 1};
    return {unread:2, items:[{id:42, kind:'alas_guard_failed', data:{config:'A<B'}, severity:'warning'}]};
  };
  await window.ScrcpyGateMirrorNotifications.create().load();
  assert.match(list.innerHTML,/无法恢复 ALAS 实例 A&lt;B/);
  lang = 'en-US';
  translate();
  assert.match(list.innerHTML,/Could not recover ALAS instance A&lt;B/);
  click();
  await new Promise(setImmediate);
  assert.equal(all.disabled,false);
  markAll();
  await new Promise(setImmediate);
  assert.equal(all.disabled,true);
  assert.deepEqual(calls, [
    ['/api/notifications','GET',undefined],
    ['/api/notifications/read','POST','{"ids":[42]}'],
    ['/api/notifications/read','POST','{"all":true}']
  ]);
});

// Log exports must preserve CSV quoting and treat user-controlled formulas as text.
test('access, runtime and audit CSV share escaping without the V2 adapter', () => {
  const csv = client().toCsv(['account','path'], [{account:'  =1+1',path:'/a,"b"'}]);
  assert.equal(csv, '\ufeffaccount,path\r\n\'  =1+1,"/a,""b"""');
});

// Common stop controls stay visible while one advanced disclosure preserves mode-specific settings.
test('quality stop policies expose applicable timers and open the encoder cleanup field', () => {
  const html = fs.readFileSync(require.resolve('../static/pages/quality.html'),'utf8');
  const quality = fs.readFileSync(require.resolve('../static/shared/quality-page.js'),'utf8');
  const runtime = fs.readFileSync(require.resolve('../static/shared/runtime-settings.js'),'utf8');
  const i18n = fs.readFileSync(require.resolve('../static/shared/i18n.js'),'utf8');
  const session = html.slice(html.indexOf('id="seg-panel-session"'), html.indexOf('id="seg-panel-runtime"'));
  assert.equal((session.match(/<details\b/g) || []).length, 1);
  assert.match(session, /id="stop-policy-main"/);
  assert.match(session, /data-open-transport-settings="MIRROR_VIEWER_DISCONNECT_GRACE"/);
  const main = session.slice(session.indexOf('id="stop-policy-main"'), session.indexOf('<details'));
  for (const name of ['control_idle_minutes','viewer_focus_timeout_seconds','viewer_warning_seconds']) {
    assert.ok(main.includes('id="' + name + '"'), name);
    assert.equal(session.split('id="' + name + '"').length, 2);
  }
  const toggle = quality.match(/function syncFocusRows\(\) \{[\s\S]*?\n      \}/)[0];
  // Exercise the policy toggle with lightweight DOM nodes to verify both modes.
  function policyState(enabled) {
    const nodes = new Map();
    const context = {
      current: {viewer_focus_enabled:enabled},
      tr: value => value,
      $: id => {
        if (!nodes.has(id)) nodes.set(id, {hidden:false,open:false,textContent:''});
        return nodes.get(id);
      }
    };
    vm.runInNewContext(toggle+'\nsyncFocusRows()', context);
    return nodes;
  }
  const focused = policyState(true), independent = policyState(false);
  assert.equal(focused.get('stop-policy-advanced').open, false);
  assert.equal(focused.get('row-viewer_focus_timeout_seconds').hidden, false);
  assert.equal(focused.get('row-viewer_focus_grace_seconds').hidden, false);
  assert.equal(focused.get('stop-policy-independent').hidden, true);
  assert.equal(independent.get('stop-policy-advanced').open, true);
  assert.equal(independent.get('row-viewer_focus_timeout_seconds').hidden, true);
  assert.equal(independent.get('stop-policy-independent').hidden, false);
  assert.match(runtime, /selectGroup\('transport'\);\s*if \(field\) reveal\(\$\(field\)\)/);
  for (const copy of ['自动释放空闲控制权、停止无人观看的编码，并在到期前提醒','常用停止策略','更多停止策略',
    '最后一名观看者离开后停止编码设置','离开页面后停止观看','焦点模式下，页面停止倒计时在失焦宽限期结束后开始。']) {
    assert.ok(i18n.includes("'"+copy+"':"), copy);
  }
});

// Use the real dispatcher so missing adapter dependencies fail with a non-empty catalog.
test('users reuse the permission catalog and preserve grants between same-name devices', async () => {
  const api = workbenchClient(), calls = [];
  const users = [{username:'alice',role:'user',enabled:true}];
  const devices = ['A','B'].map(id => ({id,public_id:'dev_'+id,name:'Twin',adb_state:'device'}));
  const permissions = [{username:'alice',device_id:'A',public_device_id:'dev_A',can_view:true,can_control:false}];
  api.request = async path => {
    calls.push(path);
    return {users,devices,permissions,assignments:[],configs:['Demo']};
  };
  const data = await api.configured('users.list');
  assert.equal(data.devices.length, 2);
  assert.equal(data.devices[0].online, true);
  assert.deepEqual(Array.from(data.items[0].deviceIds), ['dev_A']);
  assert.equal(data.items[0].devicePermissions[0].canControl, false);
  assert.equal(data.configs[0].name, 'Demo');
  assert.deepEqual(calls.sort(), ['/api/admin/alas/configs','/api/admin/alas/permissions','/api/admin/permissions']);
});

// The single batch write must not drop newer grants or add unassigned devices.
test('permission save preserves concurrent grants without reading the remote catalog', async () => {
  const api = workbenchClient(), writes = [], reads = [];
  api.request = async (path, opts) => {
    if (opts.method === 'PUT') { writes.push([path,opts.body]); return {ok:true}; }
    reads.push(path);
    return {assignments:[{username:'alice',config_name:'new',can_edit:true},
      {username:'alice',config_name:'removed',is_default:true}],
      permissions:[{username:'alice',device_id:'A',public_device_id:'dev_A',assigned:true,can_view:true},
        {username:'alice',device_id:'B',public_device_id:'dev_B',assigned:false,can_view:false},
        {username:'alice',device_id:'C',public_device_id:'dev_C',assigned:true,can_view:true}]};
  };
  const update = body => api.configured('users.permissions',{method:'PUT',params:{id:'alice'},body});
  await update({});
  await assert.rejects(update({configIds:[]}));
  await assert.rejects(update({devicePermissions:[]}));
  assert.equal(writes.length, 0);
  await update({devicePermissions:[],deviceIdsBaseline:['C'],configIds:[],configIdsBaseline:['removed']});
  assert.equal(writes.length, 1);
  assert.equal(writes[0][0], '/api/admin/users/alice/permissions');
  assert.deepEqual(Array.from(writes[0][1].device_permissions,p=>p.device_id), ['dev_A']);
  assert.deepEqual(Array.from(writes[0][1].alas_assignments,a=>a.config_name),['new']);
  assert.equal(writes[0][1].alas_assignments[0].can_edit, true);
  assert.equal(writes[0][1].alas_assignments[0].is_default, true);
  assert.deepEqual(reads.sort(), ['/api/admin/alas/permissions','/api/admin/permissions']);
});

// The page refreshes after all writes, including related grant and notification changes.
test('account mutations return push results without an intermediate users refresh', async () => {
  const api = workbenchClient(), calls = [];
  api.request = async path => {
    calls.push(path);
    return {ok:true,push_setup:{status:'saved'},push_cleanup:{status:'removed'}};
  };
  const opts = {params:{id:'guest'},body:{username:'guest'}};
  await api.configured('users.save',opts);
  assert.equal((await api.configured('users.save',opts)).push_setup.status, 'saved');
  assert.equal((await api.configured('users.delete',opts)).push_cleanup.status, 'removed');
  assert.deepEqual(calls, ['/api/admin/users','/api/admin/users','/api/admin/users/guest']);
});

// Opening either account dialog should never enumerate ALAS emulator addresses.
test('user pairing waits for a selection and respects later manual edits', async () => {
  const src = fs.readFileSync(require.resolve('../static/shared/users-page.js'),'utf8');
  for (const name of ['resetAddPermissions','openEditModal']) {
    const start = src.indexOf('function '+name+'(');
    assert.ok(start >= 0, name);
    assert.doesNotMatch(src.slice(start,src.indexOf('\n      }',start)), /loadAlasMatches/);
  }
  const config = {value:'Demo'}, device = {value:'',options:[{value:'auto'}]};
  let finish, reads = 0;
  const ctx = {ALAS_POOL:[{}], DEVICE_POOL:[{}], document:{getElementById:id=>id.endsWith('config')?config:device},
    syncAlasSummary(){}, showToast(){}, matchedDeviceForConfig:()=> 'auto',
    loadAlasMatches(){ reads++; return new Promise(resolve=>{finish=resolve;}); }};
  vm.runInNewContext(src.slice(src.indexOf('var pairing ='),src.indexOf('/* ---------- 新增用户')),ctx);
  const pending = ctx.autoPairAlas('edit','config');
  assert.equal(reads,1);
  device.value = 'manual';
  await ctx.autoPairAlas('edit','device');
  finish();
  await pending;
  assert.equal(device.value,'manual');
  assert.equal(reads,1);
  ctx.pairing.edit = null;
  device.value = '';
  const next = ctx.autoPairAlas('edit','config');
  finish();
  await next;
  assert.equal(device.value,'auto');
});

// The adapter and its page scripts must share the same status and audit vocabulary.
test('dashboard pages use only the shared labels and state model', async () => {
  for (const [page,assets] of Object.entries(scripts)) {
    const adapter = assets.findIndex(s => s.includes('v2-adapter.js'));
    if (adapter < 0) continue;
    assert.ok(!assets.some(s=>s.includes('admin-dashboard.js')),page);
    for (const name of ['audit-mapping.js','dashboard-state.js']) {
      const index = assets.findIndex(s => s.includes(name));
      assert.ok(index >= 0 && index < adapter && !assets[index].includes('defer'),page);
    }
  }
  const api = workbenchClient();
  api.request = async () => ({
    users:[{username:'a',enabled:false}],
    devices:[{id:'one',public_id:'dev_1'},{id:'two',public_id:'dev_2'}],
    alas:{configs:['Demo','Other'],bindings:[{config_name:'Demo',device_id:'dev_1',username:'a'},
      {config_name:'Other',device_id:'dev_2'}],
      config_statuses:[{config:'Demo',status:'running'},{config:'Other',status:'disconnected'}]}
  });
  const dashboard = await api.configured('dashboard.overview');
  assert.deepEqual(Array.from(dashboard.items,d=>d.alasStatusCode),['disabled','unreachable']);
});

// ZIP downloads use the same authenticated POST and error path as other admin operations.
test('log archives download as bytes with CSRF and retain structured errors', async () => {
  const window = {ScrcpyGateConfig:{endpoints},location:{origin:'https://gateway.test'}};
  const document = {addEventListener(){},querySelector:()=>({content:'example'})};
  vm.runInNewContext(fs.readFileSync(require.resolve('../static/shared/api.js'),'utf8'),
    {window,document,URL,Headers,Blob,FormData});
  const bytes = Uint8Array.of(80,75,3,4,255,0);
  const download = () => window.ScrcpyGateApi.configured('logs.export.full',
    {query:{runtime_only:true},body:{},accept:'application/zip'});
  window.fetch = async (url,opts) => {
    assert.equal(url,'https://gateway.test/api/admin/logs/export-full?runtime_only=true');
    assert.equal(opts.method,'POST');
    assert.equal(opts.headers.get('X-CSRF-Token'),'example');
    assert.equal(opts.headers.get('Accept'),'application/zip');
    return new Response(bytes,{headers:{'Content-Type':'application/zip'}});
  };
  assert.deepEqual(new Uint8Array(await (await download()).arrayBuffer()),bytes);
  window.fetch = async () => Response.json({detail:'export_too_large'},{status:413});
  await assert.rejects(download, e=>e.detail.status===413 && e.detail.payload.detail==='export_too_large');
  window.fetch = async () => new Response('<html>oops</html>',{headers:{'Content-Type':'text/html'}});
  await assert.rejects(download, {code:'EDGE_CHALLENGE'});
});

// Keep shared defaults ahead of the page-specific overrides on every admin route.
test('admin pages share one stylesheet for navigation and theme tokens', () => {
  for (const [page,assets] of Object.entries(scripts)) {
    const css = assets.filter(a => a.includes('.css'));
    const shell = css.filter(a => a.includes('/admin-shell.css'));
    const admin = page !== 'login.html' && page !== 'mirror.html';
    assert.equal(shell.length, Number(admin), page);
    if (!admin) continue;
    const local = css.find(a => a.includes('/'+page.replace('.html','-page.css')));
    if (local) assert.ok(css.indexOf(shell[0]) < css.indexOf(local), page);
  }
});
