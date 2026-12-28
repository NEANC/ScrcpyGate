const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const vm = require('node:vm');

// Read exactly the browser scripts shipped by the Go server.
function read(file) { return fs.readFileSync(file, 'utf8'); }

test('ALAS uses the WebUI password only when entered, including an explicit reset', async () => {
  const src = read('static/shared/alas-api.js');
  const ctx = {apiPut: async (_, body) => body, apiPost: async (_, body) => body};
  vm.runInNewContext(src.slice(src.indexOf('function handlerAlasSettingsUpdate'),src.indexOf('function handlerAlasConfigAction')), ctx);
  const save = body => ctx.handlerAlasSettingsUpdate({body});
  assert.deepEqual(Object.keys(await save({baseUrl:'http://alas:22267'})), ['base_url']);
  assert.equal((await save({password:' x '})).password, ' x ');
  assert.equal((await save({password:''})).password, '');
  const menus = await save({hiddenTasks:[], hiddenWebUIMenus:['Update']});
  assert.deepEqual(menus.hidden_tasks, []);
  assert.deepEqual(menus.hidden_webui_menus, ['Update']);
});

test('both ALAS entry points use the same local controls without embedding upstream HTML', () => {
  const pages = JSON.parse(read('server/internal/web/pages.json'));
  for (const name of ['alas','mirror']) {
    assert.ok(pages.scripts[name+'.html'].some(asset=>asset.includes('alas-native.js')));
    for (const src of [read('static/pages/'+name+'.html'), read('static/shared/'+name+'-page.js'),read('static/shared/alas-api.js')]) {
      assert.equal(/\/alas\/(embed|setup|runtime-package)|alasTokenInput|alas-float-frame/.test(src),false);
    }
  }
  const src = read('static/shared/alas-native.js');
  assert.doesNotMatch(src,/innerHTML|eval\(/);
  assert.doesNotMatch(src,/\/api\/alas\/logs|new WebSocket/);
  assert.match(src,/\/api\/alas\/config-fields/);
});

// Verify the same messages are used for probes, saves and opening an instance.
test('ALAS distinguishes unexpected forms and disconnections from login failures', () => {
  const window = {ScrcpyGateI18n:{t:s => s}, addEventListener() {}};
  vm.runInNewContext(read('static/shared/alas-native.js'), {window, document:{getElementById() {}}});
  const message = window.ScrcpyGateAlas.connectionMessage;
  assert.equal(message('password_required'), '需要 WebUI 密码');
  assert.equal(message('password_invalid'), 'WebUI 密码错误');
  assert.equal(message('protocol_error'), 'ALAS 协议异常');
  assert.equal(message('unreachable'), '服务不可达');
  assert.equal(message('password'), '');
});

// The browser queues the close event, so a new instance may already own the dialog.
test('a delayed close event cannot tear down a reopened ALAS instance', () => {
  const src = read('static/shared/alas-page.js');
  let closed = 0;
  const dialog = {open:true, addEventListener(type, fn) { this[type] = fn; }};
  const window = {ScrcpyGateAlas:{close() { closed++; }}};
  vm.runInNewContext(src.slice(src.indexOf("$('alasTasks').addEventListener('close'"), src.indexOf('function filterConflictUsers')), {$:() => dialog, window});
  dialog.close();
  assert.equal(closed, 0);
  dialog.open = false;
  dialog.close();
  assert.equal(closed, 1);
});

// The isolated, full WebUI is a separate administrator action on both pages.
test('only administrators get a link to the native ALAS WebUI', () => {
  for (const page of ['alas', 'mirror']) {
    const html = read('static/pages/'+page+'.html');
    assert.match(html, /href="\/api\/admin\/alas\/webui\/" target="_blank" rel="noopener noreferrer" hidden/);
  }
  assert.match(read('static/shared/mirror-page.js'), /'ap-webui'\).hidden\s*=\s*!mirrorIsAdmin\(\)/);
});

// The management payload already includes the public device grants for the editor.
test('one ALAS request covers assigned and unassigned configurations', async () => {
  const requests = [];
  const ctx = {
    state:{}, userStatusOf:()=>'active', dateStr:String, fmtTs:String, deviceConnection:d=>({online:d.adb_state==='device'}),
    dashboardAlasEntry:s=>({code:s.status}), settingBoolean:Boolean,
    apiRequest: async path => {
      requests.push(path);
      return {settings:{enabled:true,hidden_tasks:['Main'],hidden_webui_menus:['Remote']}, users:[{username:'guest',device_ids:['A']}], devices:[{device_id:'A',adb_state:'device'}],
        assignments:[{username:'guest',config_name:'Demo',device_id:'A',can_run:true}],
        status:{config_statuses:[{config:'Other',status:'idle'}],remote_configs:['Other','Demo']}};
    }
  };
  const window = {};
  vm.runInNewContext(read('static/shared/alas-api.js'), {window});
  const api = window.ScrcpyGateAlasApi({...ctx, apiPut:ctx.apiRequest});
  const result = await api['alas.overview']({query:{refresh:true}});
  assert.deepEqual(requests,['/api/admin/alas']);
  assert.deepEqual(result.users[0].deviceIds,['A']);
  assert.equal(result.devices[0].online,true);
  assert.equal(result.configs.length,2);
  assert.equal(result.configs[1].state,'idle');
  assert.equal(result.relations[0].run,true);
  assert.deepEqual(result.hiddenTasks,['Main']);
  assert.deepEqual(result.hiddenWebUIMenus,['Remote']);
  const saved = await api['alas.settings.update']({body:{enabled:true}});
  assert.equal(saved.configs.length,2);
  assert.equal(requests.length,2);
  const page = read('static/shared/alas-page.js');
  const save = page.slice(page.indexOf("$('alasSaveConnBtn').addEventListener"),page.indexOf("$('alasUserSearch').addEventListener"));
  assert.match(save, /applyOverview/);
  assert.doesNotMatch(save, /loadOverview/);
});

// All editors share the same write path. Missing optional fields must leave the default and device intact.
test('ALAS permission writes preserve explicit choices and require confirmation before moving', async () => {
  const window = {}, writes = [];
  vm.runInNewContext(read('static/shared/alas-api.js'), {window});
  const api = window.ScrcpyGateAlasApi({
    requireSuccessful:row => row, unsupportedError:message => new Error(message),
    apiPut:async (path, body) => {
      assert.equal(path,'/api/admin/alas/permissions');
      writes.push({...body});
      if (body.device_id === 'B' && !body.confirm_move) {
        throw {detail:{status:409,payload:{detail:{code:'alas_binding_move_confirm',target_device_id:'B'}}}};
      }
      return {ok:true};
    }
  });
  const save = body => api['alas.permissions.save']({body});
  const base = {userId:'viewer',configId:'Demo',canRun:true,canEdit:false};
  await save(base);
  assert.deepEqual(writes[0],{username:'viewer',config_name:'Demo',can_run:true,can_edit:false});
  await assert.rejects(save({...base,deviceId:'B'}), e => e.move?.target_device_id === 'B');
  assert.equal(writes.length,2);
  await save({...base,deviceId:'B',confirmMove:true,isDefault:false,grantView:true});
  assert.deepEqual(writes[2],{...writes[0],device_id:'B',confirm_move:true,is_default:false,grant_view:true});
  await save({...base,enabled:false});
  assert.deepEqual(writes[3],{username:'viewer',config_name:'Demo',enabled:false});
  await assert.rejects(save({userId:'viewer',enabled:false}));
  assert.equal(writes.length,4);
});

// API modules must be installed before the adapter on every page that calls them.
test('admin and workbench pages load only the adapters their actions use', () => {
  const {scripts} = JSON.parse(read('server/internal/web/pages.json'));
  for (const [page,assets] of Object.entries(scripts)) {
    const main = assets.findIndex(s=>s.includes('v2-adapter.js'));
    if (main < 0) continue;
    const needs = {
      'mirror-transport':['mirror'],
      'alas-api':['admin','devices','mirror','users','alas'],
      'users-api':['devices','users']
    };
    for (const [file, pages] of Object.entries(needs)) {
      const index = assets.findIndex(s=>s.includes('/'+file+'.js'));
      assert.equal(index >= 0 && index < main,pages.includes(page.split('.')[0]),page+' '+file);
    }
  }
});

// An automatic poll reads the existing snapshot and never overwrites editor permissions or guard preferences.
test('ALAS editor polls cached states without reloading the catalog', async () => {
  const window = {};
  vm.runInNewContext(read('static/shared/alas-api.js'), {window});
  const api = window.ScrcpyGateAlasApi({dashboardAlasEntry:row=>({code:row.status}), fmtTs:String,
    apiRequest:async (path, opts)=>{
      assert.equal(path,'/api/admin/overview/alas');
      assert.equal(opts.query?.runtime,undefined);
      assert.equal(opts.cache,false);
      return {enabled:true,config_statuses:[{config:'Demo',status:'running',task:'Test'}]};
    }});
  const configs = [{name:'Demo',guardEnabled:true,available:true},{name:'Unbound',state:'running'}];
  const page = read('static/shared/alas-page.js');
  const start = page.indexOf('async function refreshCachedStatus(');
  assert.ok(start>0);
  const ctx = {window:{ScrcpyGateApi:{configured:key=>api[key]()}}, CONFIGS:configs, serviceEnabled:true,
    overviewRequest:null,statusPoll:null,renderAll(){},stopAlasHeartbeat(){},alasLastRefreshAt:0};
  vm.runInNewContext(page.slice(start,page.indexOf('function startAlasHeartbeat(',start)), ctx);
  await ctx.refreshCachedStatus();
  assert.equal(configs[0].state,'running');
  assert.equal(configs[0].task,'Test');
  assert.equal(configs[0].guardEnabled,true);
  assert.equal(configs[0].available,true);
  assert.equal(configs[1].state,'unknown');
});

// A stale result cannot be used to start a task that may already be running.
test('unknown ALAS status prompts a single refresh before any control action', () => {
  const src = read('static/shared/alas-page.js');
  const actions = [];
  const cfg = {state:'unknown'};
  const ctx = {selectedCfgId:'Demo',cfgById:()=>cfg,performConfigAction:op=>actions.push(op),
    $:id=>({click:()=>actions.push(id)})};
  vm.runInNewContext(src.slice(src.indexOf('function runPrimaryCfg('),src.indexOf('function deleteRelation(')),ctx);
  for (const state of ['unknown','unreachable','stopped','running','error']) {
    cfg.state = state;
    ctx.runPrimaryCfg();
  }
  assert.deepEqual(actions,['alasCfgRefreshState','alasCfgRefreshState','start','stop','restart']);
});
