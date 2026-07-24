import subprocess
import tempfile
import textwrap
import unittest
from pathlib import Path


ROOT = Path(__file__).resolve().parents[1]


class AlasAdminUiContractTests(unittest.TestCase):
    @classmethod
    def setUpClass(cls):
        cls.template = (ROOT / "templates" / "admin.html").read_text(encoding="utf-8")
        cls.script = (ROOT / "static" / "js" / "admin.js").read_text(encoding="utf-8")
        cls.styles = (ROOT / "static" / "css" / "admin.css").read_text(encoding="utf-8")
        cls.catalog = (ROOT / "static" / "i18n" / "zh-CN.json").read_text(encoding="utf-8")

    def test_workspace_separates_user_authorization_and_config_library(self):
        for token in (
            'id="alasUsersTab"',
            'id="alasConfigsTab"',
            'id="alasUsersView"',
            'id="alasConfigsView"',
            'id="alasUserList"',
            'id="alasConfigLibrary"',
            'role="listbox"',
            'aria-orientation="vertical"',
            'id="alasSelectedUser"',
            'id="alasCurrentConfigName"',
        ):
            self.assertIn(token, self.template)
        self.assertNotIn('>操作配置<', self.template)
        self.assertIn("t('admin.ui.drawers.config.current')", self.template)
        self.assertIn("t('admin.ui.alas.config_library')", self.template)
        self.assertIn('"current": "当前配置"', self.catalog)
        self.assertIn('"config_library": "配置库"', self.catalog)

    def test_summary_and_primary_actions_are_explicit(self):
        for token in (
            'id="alasRuntimeSummary"',
            'id="alasConfigCount"',
            'id="alasUserCount"',
            'id="alasAssignmentCount"',
            'id="reloadAlas"',
            'id="alasOpenCurrent"',
            'id="openAlasConnection"',
        ):
            self.assertIn(token, self.template)

    def test_assignments_use_multi_config_payload_and_exact_deletion(self):
        self.assertIn("Array.isArray(state.alas.assignments)", self.script)
        self.assertIn("hasDetailedAssignments ? state.alas.assignments : alasBindings()", self.script)
        self.assertIn("config_name:binding.config_name, enabled:false, is_default:false", self.script)
        for token in (
            "enabled:true",
            "can_run:$('alasBindRun').value==='true'",
            "can_edit:$('alasBindEdit').value==='true'",
            "is_default:$('alasBindDefault').value==='true' ? true : null",
        ):
            self.assertIn(token, self.script)
        self.assertIn("if(editingAlasAssignment) return configKey(editingAlasAssignment.config_name)", self.script)
        self.assertIn("await mutateAlasPermissions(payload)", self.script)
        self.assertIn("await mutateAlasPermissions({username:binding.username", self.script)
        remove_binding = self.script.split("async function removeAlasBinding", 1)[1].split("function renderAlas", 1)[0]
        save_binding = self.script.split("async function saveAlasBinding", 1)[1].split("function activateTab", 1)[0]
        self.assertNotIn("refreshDomains('overview','alas')", remove_binding)
        self.assertNotIn("refreshDomains('overview','alas')", save_binding)
        self.assertIn("refreshDomains('overview','overviewAlas')", remove_binding)
        self.assertIn("refreshDomains('overview','overviewAlas')", save_binding)

    def test_config_catalog_and_status_are_loaded_without_batch_status_requests(self):
        self.assertIn("api('/api/admin/alas/configs',{signal})", self.script)
        self.assertIn("/api/admin/alas?config=${encodeURIComponent(config)}", self.script)
        self.assertIn("requestResource('alasStatus'", self.script)
        self.assertIn("Promise.allSettled", self.script)
        self.assertNotIn("uniqueAlasConfigs().map(loadAlasStatusForConfig", self.script)
        load_alas = self.script.split("async function loadAlas(options={})", 1)[1].split("function loadAlasCatalog", 1)[0]
        self.assertNotIn("/api/admin/alas/configs", load_alas)
        self.assertIn("loadIfNeeded('alasCatalog',loadAlasCatalog)", self.script)

    def test_each_config_has_one_exclusive_owner(self):
        combined = self.template + self.script
        for forbidden in (
            "共享配置",
            "共享实例",
            "同一配置也可以授权给多人",
            "多人获授权",
            "位授权用户",
        ):
            self.assertNotIn(forbidden, combined)

        for token in (
            'id="alasAssignmentOwnerHint"',
            'aria-describedby="alasAssignmentDrawerContext alasAssignmentOwnerHint"',
            "function configOwnership(configName)",
            "group.label=adminT('admin.alas_ui.owned_by_others')",
            "option.disabled=true",
            "otherOwners=configOwnership(configName).owners.filter(owner=>owner!==username)",
            "admin.alas_ui.assignment_blocked",
            "admin.alas_ui.owner",
            "admin.alas_ui.unassigned",
            "admin.alas_ui.needs_attention",
            "admin.alas_ui.assigned",
            "$('alasBindDefault').value='keep'",
        ):
            self.assertIn(token, combined)
        self.assertIn('"owned_by_others": "已归属其他用户（不可选）"', self.catalog)
        self.assertIn("不能直接分配给", self.catalog)
        self.assertIn('.alas-owner-note[data-state="error"]', self.styles)

    def test_assignment_uses_standard_select_with_explicit_manual_entry(self):
        self.assertIn('<select id="alasBindConfig"', self.template)
        self.assertNotIn('list="alasConfigSuggestions"', self.template)
        self.assertNotIn('<datalist', self.template)
        for token in (
            'id="alasBindConfigCustomField" class="col-12" hidden',
            'id="alasBindConfigCustom"',
            "function alasAssignmentConfigName()",
            "function alasAssignmentManualSelected()",
            "function syncAlasAssignmentConfigMode",
            "function renderAlasAssignmentConfigOptions",
            "group.label=adminT('admin.alas_ui.unassigned_configs')",
            "group.label=adminT('admin.alas_ui.current_user_owned')",
            "group.label=adminT('admin.alas_ui.owned_by_others')",
            "manual.dataset.manual='true'",
            "manual.textContent=adminT('admin.alas_ui.manual_config')",
            "customInput.disabled=!manual",
            "$('alasBindConfig').onchange=",
            "$('alasBindConfigCustom').oninput=",
            "$('alasAssignmentDrawer').addEventListener('keydown',event=>",
            "event.stopPropagation();",
            "closeEditorDrawer('alasAssignment');",
        ):
            self.assertIn(token, self.template + self.script)
        self.assertIn('"manual_config": "手动输入配置名称…"', self.catalog)
        self.assertNotIn("ALAS_CONFIG_MANUAL_VALUE", self.script)

    def test_config_identity_errors_and_focus_are_explicit(self):
        for token in (
            "return name.endsWith('.json') ? name.slice(0,-5) : name;",
            "function requireAlasSuccess",
            "let alasConfigDrawerTarget = ''",
            "new AbortController()",
            "request.sequence===alasConfigReadSequence",
            "sequence===alasStatusSequence",
            "if(!resourceRequests.has('alasStatus'))",
            "data=>applyAlasDetails(data,statusSequence)",
            "source:config, target:config",
            "function focusedAlasChoiceKey",
            "function restoreAlasChoiceFocus",
            "button.setAttribute('role','option')",
            "button.setAttribute('aria-selected',String(selected))",
        ):
            self.assertIn(token, self.script)

        status_loader = self.script.split("async function loadAlasStatusForConfig", 1)[1].split(
            "function openAlasConnectionDrawer", 1
        )[0]
        self.assertNotIn("renderAlasUserList()", status_loader)
        self.assertNotIn("renderAlasUserDetail()", status_loader)
        self.assertNotIn("renderAlasConfigList()", status_loader)

    def test_empty_listboxes_long_names_and_copy_use_accessible_contracts(self):
        for token in (
            "function emptyListboxOption(text)",
            "option.setAttribute('role','option')",
            "option.setAttribute('aria-disabled','true')",
            "emptyListboxOption(adminT(query || filter!=='all' ? 'admin.alas_ui.no_user_match' : 'admin.alas_ui.no_assignable_users'))",
            "emptyListboxOption(adminT(query ? 'admin.alas_ui.no_config_match' : 'admin.alas_ui.no_configs'))",
        ):
            self.assertIn(token, self.script)
        self.assertIn('"no_config_match": "没有匹配的配置。"', self.catalog)
        self.assertIn('"no_configs": "Runtime 与归属记录中都没有配置。"', self.catalog)
        self.assertNotIn("Runtime 与授权记录", self.script + self.template)
        strong_rule = self.styles.split(".alas-choice__main strong {", 1)[1].split("}", 1)[0]
        self.assertIn("overflow-wrap: anywhere", strong_rule)
        self.assertIn("white-space: normal", strong_rule)

    def test_assignment_identity_has_clear_visual_hierarchy(self):
        for token in (
            'id="alasAssignmentSummary" class="alas-assignment-summary" role="group" aria-label="{{ t(\'admin.ui.drawers.assignment.summary\') }}"',
            'id="alasAssignmentUserName"',
            'id="alasAssignmentUserMeta"',
            'id="alasAssignmentConfigName"',
            'id="alasAssignmentConfigMeta"',
            "function syncAlasAssignmentSummary()",
            "kind:adminT('admin.alas_ui.user_account')",
            "kind:adminT('admin.alas_ui.runtime_config')",
            "syncAlasAssignmentSummary();",
        ):
            self.assertIn(token, self.template + self.script)
        self.assertIn('"user_account": "用户账号"', self.catalog)
        self.assertIn('"runtime_config": "Runtime 配置"', self.catalog)
        for token in (
            ".alas-assignment-summary",
            "flex: 0 0 auto",
            ".alas-choice__kind",
            "font-size: 15px",
            "font-size: 16px",
            "box-shadow: inset 3px 0 0 var(--ui-color-primary)",
            '.alas-assignment-summary__arrow::before',
            'content: "↓"',
            "grid-template-rows: auto 24px auto",
            ".alas-assignment-summary__item--config",
            "grid-row: 3",
        ):
            self.assertIn(token, self.styles)
        self.assertNotIn("transform: rotate(90deg)", self.styles)

    def test_promise_driven_config_and_toggle_guards(self):
        harness = textwrap.dedent(
            r"""
            const assert = require('assert');
            const fs = require('fs');
            const vm = require('vm');
            const source = fs.readFileSync(process.argv[2], 'utf8');

            function sliceBetween(start, end) {
              const from = source.indexOf(start);
              const to = source.indexOf(end, from + start.length);
              assert(from >= 0, `missing start: ${start}`);
              assert(to > from, `missing end: ${end}`);
              return source.slice(from, to);
            }
            function deferred() {
              let resolve;
              let reject;
              const promise = new Promise((yes, no) => { resolve = yes; reject = no; });
              return {promise, resolve, reject};
            }

            globalThis.__elements = {
              configEditor: {value: ''},
              alasConfigDrawer: {classList: {contains: name => name === 'is-open' && globalThis.__drawerOpen}},
            };
            globalThis.__drawerOpen = true;
            globalThis.__messages = [];
            globalThis.__statusCalls = [];
            globalThis.__refreshCalls = [];
            globalThis.__closed = [];
            globalThis.__selected = '';
            globalThis.__apiImpl = () => Promise.reject(new Error('api mock missing'));
            globalThis.requestAnimationFrame = callback => callback();

            const selectedSource = `
              var alasToggleSequence = 0;
              var alasStatusLoading = false;
              var alasStatusLoadingConfig = '';
              var alasStatusSequence = 0;
              var alasConfigDrawerTarget = '';
              var alasConfigReadSequence = 0;
              var alasConfigReadController = null;
              var state = {alas: {}};
              function adminT(key, values={}){ return key + Object.values(values).map(value => ' ' + value).join(''); }
              function $(id){ return globalThis.__elements[id]; }
              function api(url, options){ return globalThis.__apiImpl(url, options || {}); }
              function show(message){ globalThis.__messages.push(message); }
              function selectedAlasConfig(){ return globalThis.__selected; }
              function assignmentsForConfig(){ return globalThis.__ownershipBindings || []; }
              function requestResource(name, request, apply){ return Promise.resolve(request(new AbortController().signal)).then(data => { apply(data || {}); return data; }); }
              function alasCatalog(){ return {}; }
              function renderAlasConfigDetail(){}
              function renderAlasSummary(){}
              function renderAlasUserList(){}
              function renderAlasUserDetail(){}
              function isAbortError(error){ return error && error.name === 'AbortError'; }
              function refreshDomains(...names){ globalThis.__refreshCalls.push(names); return Promise.resolve(); }
              function closeEditorDrawer(name){ globalThis.__closed.push(name); globalThis.__drawerOpen=false; invalidateAlasConfigRead(true); }
              ${sliceBetween('function configKey', 'function uniqueAlasConfigs')}
              ${sliceBetween('function configOwnership', 'function selectedAlasConfig')}
              ${sliceBetween('function focusedAlasChoiceKey', 'function createAlasChoice')}
              ${sliceBetween('async function loadAlasStatusForConfig', 'function openAlasConnectionDrawer')}
              ${sliceBetween('function requireAlasSuccess', 'function openAlasConfigDrawer')}
              ${sliceBetween('async function toggleAlas', 'async function loadConfig')}
              ${sliceBetween('async function loadConfig', 'async function saveAlasBinding')}
            `;
            vm.runInThisContext(selectedSource, {filename: 'admin-alas-behavior.js'});

            (async () => {
              assert.deepStrictEqual(uniqueNames(['Foo', 'foo', 'Foo']), ['Foo', 'foo']);
              assert.strictEqual(configKey(' Foo '), 'Foo');
              assert.strictEqual(configKey(' Foo.json '), 'Foo');
              assert.strictEqual(configKey('Foo.JSON'), 'Foo.JSON');
              assert.deepStrictEqual(uniqueNames(['Foo', 'Foo.json', 'foo']), ['Foo', 'foo']);
              globalThis.__ownershipBindings = [{username: 'alice'}, {username: 'alice'}];
              assert.deepStrictEqual(configOwnership('Foo'), {
                bindings: globalThis.__ownershipBindings,
                owners: ['alice'],
                owner: 'alice',
                conflict: false,
              });
              globalThis.__ownershipBindings = [{username: 'alice'}, {username: 'bob'}];
              assert.strictEqual(configOwnership('Foo').conflict, true);
              assert.deepStrictEqual(configOwnership('Foo').owners, ['alice', 'bob']);

              const focusLog = [];
              const choices = ['Foo', 'foo'].map((key, index) => ({
                dataset: {choiceKey: key},
                classList: {contains: name => name === 'is-selected' && index === 0},
                focus: () => focusLog.push(key),
              }));
              restoreAlasChoiceFocus({querySelectorAll: () => choices}, 'foo');
              assert.deepStrictEqual(focusLog, ['foo']);

              const statusA1 = deferred();
              const statusB = deferred();
              const statusA2 = deferred();
              const statusQueue = [statusA1, statusB, statusA2];
              globalThis.__apiImpl = () => statusQueue.shift().promise;
              globalThis.__selected = 'Foo';
              const pendingStatusA1 = loadAlasStatusForConfig('Foo');
              globalThis.__selected = 'foo';
              const pendingStatusB = loadAlasStatusForConfig('foo');
              globalThis.__selected = 'Foo';
              const pendingStatusA2 = loadAlasStatusForConfig('Foo');
              statusA1.resolve({status: {config: 'Foo'}});
              await pendingStatusA1;
              assert.strictEqual(globalThis.alasStatusLoading, true);
              statusB.resolve({status: {config: 'foo'}});
              await pendingStatusB;
              assert.strictEqual(globalThis.alasStatusLoading, true);
              statusA2.resolve({status: {config: 'Foo'}});
              await pendingStatusA2;
              assert.strictEqual(globalThis.alasStatusLoading, false);

              const readA = deferred();
              const readB = deferred();
              const readQueue = [readA, readB];
              globalThis.__apiImpl = () => readQueue.shift().promise;
              globalThis.__drawerOpen = true;
              globalThis.alasConfigDrawerTarget = 'Foo';
              const pendingA = loadConfig();
              invalidateAlasConfigRead(true);
              globalThis.alasConfigDrawerTarget = 'foo';
              const pendingB = loadConfig();
              readA.resolve({ok: true, data: {config: 'Foo'}});
              await pendingA;
              assert.strictEqual(globalThis.__elements.configEditor.value, '');
              readB.resolve({ok: true, data: {config: 'foo'}});
              await pendingB;
              assert.strictEqual(globalThis.__elements.configEditor.value, JSON.stringify({config: 'foo'}, null, 2));

              const beforeFailure = globalThis.__elements.configEditor.value;
              globalThis.__apiImpl = async () => ({ok: false, error: 'read denied'});
              globalThis.__drawerOpen = true;
              globalThis.alasConfigDrawerTarget = 'foo';
              await assert.rejects(loadConfig(), /read denied/);
              assert.strictEqual(globalThis.__elements.configEditor.value, beforeFailure);

              let savedRequest = null;
              globalThis.__elements.configEditor.value = JSON.stringify({safe: true});
              globalThis.__drawerOpen = true;
              globalThis.alasConfigDrawerTarget = 'foo';
              globalThis.__apiImpl = async (url, options) => {
                savedRequest = {url, options};
                return {ok: true};
              };
              await saveConfig();
              assert.strictEqual(savedRequest.options.body.source, 'foo');
              assert.strictEqual(savedRequest.options.body.target, 'foo');
              assert.deepStrictEqual(savedRequest.options.body.data, {safe: true});
              assert.deepStrictEqual(globalThis.__closed, ['alasConfig']);

              const toggleA = deferred();
              globalThis.loadAlasStatusForConfig = config => { globalThis.__statusCalls.push(config); return Promise.resolve(); };
              globalThis.__messages.length = 0;
              globalThis.__statusCalls.length = 0;
              globalThis.__refreshCalls.length = 0;
              globalThis.__selected = 'Foo';
              globalThis.__apiImpl = () => toggleA.promise;
              const pendingToggle = toggleAlas();
              globalThis.__selected = 'foo';
              toggleA.resolve({ok: true});
              await pendingToggle;
              assert.deepStrictEqual(globalThis.__statusCalls, []);
              assert.deepStrictEqual(globalThis.__refreshCalls, [['overview', 'overviewAlas']]);
              assert(globalThis.__messages.some(message => message.includes('Foo') && message.includes('foo')));

              globalThis.__messages.length = 0;
              globalThis.__statusCalls.length = 0;
              globalThis.__selected = 'Foo';
              globalThis.__apiImpl = async () => ({ok: false, error: 'toggle denied'});
              await assert.rejects(toggleAlas(), /toggle denied/);
              assert.deepStrictEqual(globalThis.__statusCalls, []);
              assert.deepStrictEqual(globalThis.__messages, []);
            })().catch(error => {
              console.error(error && error.stack || error);
              process.exitCode = 1;
            });
            """
        )
        with tempfile.TemporaryDirectory(prefix="scrcpygate-admin-ui-") as temp_dir:
            harness_path = Path(temp_dir) / "admin-alas-behavior.cjs"
            harness_path.write_text(harness, encoding="utf-8")
            completed = subprocess.run(
                ["node", str(harness_path), str(ROOT / "static" / "js" / "admin.js")],
                capture_output=True,
                text=True,
                encoding="utf-8",
                timeout=20,
                check=False,
            )
        self.assertEqual(completed.returncode, 0, completed.stdout + completed.stderr)

    def test_permission_epoch_rejects_old_reads_and_reconciles_out_of_order_writes(self):
        harness = textwrap.dedent(
            r"""
            const assert = require('assert');
            const fs = require('fs');
            const vm = require('vm');
            const source = fs.readFileSync(process.argv[2], 'utf8');

            function sliceBetween(start, end) {
              const from = source.indexOf(start);
              const to = source.indexOf(end, from + start.length);
              assert(from >= 0, `missing start: ${start}`);
              assert(to > from, `missing end: ${end}`);
              return source.slice(from, to);
            }
            function deferred() {
              let resolve;
              let reject;
              const promise = new Promise((yes, no) => { resolve = yes; reject = no; });
              return {promise, resolve, reject};
            }

            globalThis.__apiImpl = () => Promise.reject(new Error('api mock missing'));
            globalThis.__stale = [];
            globalThis.__errors = [];
            const selectedSource = `
              var alasPermissionsEpoch = 0;
              var alasPermissionsMutations = 0;
              var alasPermissionsNeedsRefresh = false;
              var state = {alas: {}};
              var loadedResources = new Set();
              function adminT(key, values={}){ return key + Object.values(values).map(value => ' ' + value).join(''); }
              function api(url, options){ return globalThis.__apiImpl(url, options || {}); }
              function markResourceStale(name){ globalThis.__stale.push(name); }
              function requestResource(name, request, apply){
                return Promise.resolve(request(new AbortController().signal)).then(data => {
                  apply(data || {});
                  return data;
                });
              }
              function renderAlas(){}
              function renderOverview(){}
              function reportRequestError(error, prefix){ globalThis.__errors.push([prefix, error && error.message]); }
              ${sliceBetween('function applyAlasPermissions', 'function applyAlasCatalog')}
              ${sliceBetween('function loadAlasPermissions', 'function loadAlasDetails')}
            `;
            vm.runInThisContext(selectedSource, {filename: 'admin-alas-permission-epoch.js'});

            (async () => {
              const oldRead = deferred();
              const firstWrite = deferred();
              const firstQueue = [oldRead, firstWrite];
              globalThis.__apiImpl = () => firstQueue.shift().promise;
              const pendingRead = loadAlasPermissions();
              const pendingWrite = mutateAlasPermissions({username: 'alice', config_name: 'Foo'});
              oldRead.resolve({assignments: [{username: 'stale', config_name: 'Foo'}]});
              await pendingRead;
              assert.deepStrictEqual(state.alas.assignments, undefined);
              firstWrite.resolve({assignments: [{username: 'alice', config_name: 'Foo'}]});
              await pendingWrite;
              assert.deepStrictEqual(state.alas.assignments, [{username: 'alice', config_name: 'Foo'}]);

              state.alas = {};
              const writeA = deferred();
              const writeB = deferred();
              const authoritativeRead = deferred();
              const secondQueue = [writeA, writeB, authoritativeRead];
              const calls = [];
              globalThis.__apiImpl = (url, options) => {
                calls.push({url, method: options.method || 'GET'});
                return secondQueue.shift().promise;
              };
              const pendingA = mutateAlasPermissions({username: 'alice', config_name: 'Foo'});
              const pendingB = mutateAlasPermissions({username: 'bob', config_name: 'foo'});
              writeB.resolve({assignments: [{username: 'bob', config_name: 'foo'}]});
              await pendingB;
              assert.deepStrictEqual(state.alas.assignments, [{username: 'bob', config_name: 'foo'}]);
              authoritativeRead.resolve({assignments: [
                {username: 'alice', config_name: 'Foo'},
                {username: 'bob', config_name: 'foo'},
              ]});
              writeA.resolve({assignments: [{username: 'alice', config_name: 'Foo'}]});
              await pendingA;
              assert.deepStrictEqual(state.alas.assignments, [
                {username: 'alice', config_name: 'Foo'},
                {username: 'bob', config_name: 'foo'},
              ]);
              assert.deepStrictEqual(calls.map(call => call.method), ['PUT', 'PUT', 'GET']);
              assert.strictEqual(alasPermissionsMutations, 0);
              assert.strictEqual(alasPermissionsNeedsRefresh, false);
              assert.deepStrictEqual(globalThis.__errors, []);
            })().catch(error => {
              console.error(error && error.stack || error);
              process.exitCode = 1;
            });
            """
        )
        with tempfile.TemporaryDirectory(prefix="scrcpygate-admin-permission-epoch-") as temp_dir:
            harness_path = Path(temp_dir) / "admin-alas-permission-epoch.cjs"
            harness_path.write_text(harness, encoding="utf-8")
            completed = subprocess.run(
                ["node", str(harness_path), str(ROOT / "static" / "js" / "admin.js")],
                capture_output=True,
                text=True,
                encoding="utf-8",
                timeout=20,
                check=False,
            )
        self.assertEqual(completed.returncode, 0, completed.stdout + completed.stderr)

    def test_drawers_and_mobile_layout_keep_accessibility_contract(self):
        for token in (
            'id="alasConnectionDrawer"',
            'id="alasAssignmentDrawer"',
            'id="alasConfigDrawer"',
            'aria-hidden="true" inert',
            'role="dialog"',
            'aria-modal="true"',
        ):
            self.assertIn(token, self.template)
        self.assertIn("const EDITOR_DRAWERS", self.script)
        self.assertIn("openEditorDrawer('alasAssignment'", self.script)
        self.assertIn(".alas-master-detail", self.styles)
        self.assertIn("grid-template-columns: minmax(0, 1fr);", self.styles)
        self.assertIn("min-height: 44px", self.styles)

    def test_backend_mode_selector_and_token_optional_hint(self):
        """后台连接设置包含后端模式选择器和 Token 可选提示。"""
        for token in (
            'id="alasBackendMode"',
            '<option value="overlay"',
            '<option value="websocket"',
            'id="alasTokenOptional"',
        ):
            self.assertIn(token, self.template)
        for token in (
            "syncAlasTokenOptional",
            "$('alasBackendMode').onchange=",
            "$('alasBackendMode').value",
        ):
            self.assertIn(token, self.script)
        self.assertIn("WebSocket 模式下不需要 Token", self.catalog)

    def test_backend_mode_render_summary_respects_websocket_mode(self):
        """renderAlasSummary 在 WebSocket 模式下不强制要求 token_set。"""
        summary_func = self.script.split("function renderAlasSummary(){", 1)[1].split("function renderAlasUserList", 1)[0]
        self.assertIn("alasConfigured(settings)", summary_func)
        self.assertIn("alasBackendMode()==='overlay'", summary_func)

    def test_backend_mode_toggle_button_respects_websocket_mode(self):
        """toggleAlas 按钮在 WebSocket 模式下不要求 token_set。"""
        self.assertIn("mode==='overlay' && !settings.token_set", self.script)
        self.assertIn("mode==='websocket' && !alasRuntimeUrlConfigured(settings)", self.script)

    def test_websocket_summary_does_not_require_token(self):
        """WebSocket 模式 summary 不把 Token 缺失作为错误。"""
        self.assertIn("mode==='websocket'", self.script)
        self.assertIn("alasBackendMode", self.script)
        self.assertIn("alasRuntimeUrlConfigured", self.script)
        self.assertNotIn("!settings.token_set && backendMode==='websocket'", self.script)
        self.assertNotIn("backendMode==='websocket' && !settings.token_set", self.script)

    def test_websocket_scanning_disables_toggle(self):
        """WebSocket 模式 scanning 状态禁用启动按钮。"""
        self.assertIn("toggleAlas", self.script)
        self.assertIn("scanning", self.script)
        self.assertIn("alasRuntimeUrlConfigured", self.script)

    def test_unique_alas_configs_merges_runtime_configs(self):
        """uniqueAlasConfigs() 合并 catalog.runtime_configs。"""
        self.assertIn("function uniqueAlasConfigs", self.script)
        self.assertIn("catalog.runtime_configs", self.script)
        self.assertIn("state.alas.bound_configs", self.script)
        self.assertIn("alasAssignments().map", self.script)

    def test_render_alas_assignment_config_options_uses_unique_alas_configs(self):
        """renderAlasAssignmentConfigOptions() 使用 uniqueAlasConfigs() 生成选项。"""
        start = self.script.index("function renderAlasAssignmentConfigOptions")
        chunk = self.script[start:start + 1600]
        self.assertIn("uniqueAlasConfigs()", chunk)

    def test_websocket_token_missing_does_not_disable_assignment_save(self):
        """WebSocket 模式 token 缺失不禁用分配保存按钮。"""
        self.assertNotIn("backendMode==='websocket' && !settings.token_set", self.script)
        self.assertNotIn("!settings.token_set && backendMode==='websocket'", self.script)

    def test_websocket_config_json_unsupported_ui(self):
        """配置 JSON 编辑存在 WebSocket unsupported 文案。"""
        self.assertIn("WebSocket 模式暂不支持", self.script)
        self.assertIn("配置 JSON", self.script)

    def test_alas_pending_status_labels_and_buttons_are_declared(self):
        """前端声明 WebSocket pending 状态文案、按钮和禁用条件。"""
        combined = self.script + self.catalog
        for token in (
            "admin.status.starting",
            "admin.status.stopping",
            '"idle": "已停止"',
            '"degraded": "状态受限"',
            '"paused": "已暂停"',
            '"starting": "启动中"',
            '"stopping": "停止中"',
            '"starting_alas": "启动中..."',
            '"stopping_alas": "停止中..."',
            '"reading_alas": "读取中..."',
            '"retry_start": "重试启动 ALAS"',
        ):
            self.assertIn(token, combined)
        self.assertIn("statusValue==='starting'", self.script)
        self.assertIn("statusValue==='stopping'", self.script)
        self.assertIn("statusValue==='disconnected'", self.script)

    def test_toggle_alas_uses_queued_pending_response(self):
        """toggleAlas 识别 queued pending 响应，不再显示状态已同步。"""
        toggle_block = self.script.split("async function toggleAlas", 1)[1].split("async function loadConfig", 1)[0]
        for token in (
            "result.pending_status",
            "state.alas={",
            "admin.alas_ui.queued_start",
            "admin.alas_ui.queued_stop",
            "pollAlasPendingStatus",
            "pendingStatus",
        ):
            self.assertIn(token, toggle_block)
        # 确认 status_updated 不在 queued 分支中使用：queued 块不应包含 status_updated
        queued_branch = toggle_block.split("if(result.queued && pendingStatus){", 1)[1].split("const current=selectedAlasConfig()", 1)[0]
        self.assertNotIn("admin.alas_ui.status_updated", queued_branch)

    def test_pending_polling_has_bounded_attempts_and_sequence_guard(self):
        """pending 短周期刷新有次数上限，并使用 alasToggleSequence 防止旧结果覆盖新状态。"""
        self.assertIn("async function pollAlasPendingStatus", self.script)
        polling_block = self.script.split("async function pollAlasPendingStatus", 1)[1].split("async function toggleAlas", 1)[0]
        self.assertIn("attempt < 6", polling_block)
        self.assertIn("sequence===alasToggleSequence", polling_block)
        self.assertIn("pendingStatus", polling_block)
        self.assertIn("!=='scanning'", polling_block)


if __name__ == "__main__":
    unittest.main()
