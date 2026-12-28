/* Extracted from static/pages/mirror.html. */
document.addEventListener('DOMContentLoaded',function(){
      try{
        localStorage.removeItem('scrcpygate-workbench-motion');
        localStorage.removeItem('scrcpygate-sidebar-motion');
      }catch(error){}
      lucide.createIcons();
      var sidebar=document.getElementById('sidebar');
      var themeToggle=document.getElementById('themeToggle');
      if(themeToggle){
        themeToggle.addEventListener('click',function(){
          document.documentElement.classList.toggle('dark');
          try{ localStorage.setItem('scrcpygate-theme',document.documentElement.classList.contains('dark')?'dark':'light'); }catch(e){}
        });
      }
      try{ var savedTheme=localStorage.getItem('scrcpygate-theme'); if(savedTheme){ document.documentElement.classList.toggle('dark',savedTheme==='dark'); } }catch(e){}
      var toggle=document.getElementById('sidebarToggle');
      var app=document.querySelector('.app');
      var fullscreenActive=false;
      var fullscreenNative=false;
      var fullscreenOrientationTarget='';
      function syncKeyboardViewport(){
        if(!app) return;
        var vv=window.visualViewport;
        var inset=0;
        if(vv){
          var bottom=Number(vv.offsetTop||0)+Number(vv.height||window.innerHeight||0);
          inset=Math.max(0,Math.round(Number(window.innerHeight||0)-bottom));
        }
        app.style.setProperty('--sg-keyboard-inset',inset+'px');
        // Do not resize the layout while the user is pinch-zooming.
        if(vv&&Math.abs(Number(vv.scale||1)-1)<0.01){
          app.style.setProperty('--mirror-viewport-height',Math.floor(vv.height)+'px');
        }else app.style.removeProperty('--mirror-viewport-height');
      }
      if(window.visualViewport&&window.visualViewport.addEventListener){
        window.visualViewport.addEventListener('resize',syncKeyboardViewport);
        window.visualViewport.addEventListener('scroll',syncKeyboardViewport);
      }
      syncKeyboardViewport();
      var deviceList=document.getElementById('device-list');
      var deviceScrollbar=document.getElementById('device-scrollbar');
      if(deviceList){
        var sbTimer=null;
        function updateDeviceScrollbar(){
          if(!deviceScrollbar) return;
          var sh=deviceList.scrollHeight,ch=deviceList.clientHeight;
          var overflow=sh>ch+1;
          if(overflow){
            var thumbH=Math.max(24,Math.round(ch*ch/sh));
            deviceScrollbar.style.height=thumbH+'px';
            deviceScrollbar.style.top=deviceList.offsetTop+Math.round(deviceList.scrollTop*(ch-thumbH)/(sh-ch))+'px';
            deviceScrollbar.classList.add('visible');
          }else{
            deviceScrollbar.classList.remove('visible','bright');
          }
        }
        function showDeviceScrollbar(bright){
          if(!deviceList.classList.contains('device-list-show')) return;
          updateDeviceScrollbar();
          deviceScrollbar.classList.toggle('bright',!!bright);
          window.clearTimeout(sbTimer);
          sbTimer=window.setTimeout(function(){ deviceScrollbar.classList.remove('visible','bright'); },1400);
        }
        deviceList.addEventListener('scroll',function(){ showDeviceScrollbar(true); },{passive:true});
        deviceList.addEventListener('mouseenter',function(){ showDeviceScrollbar(false); });
        deviceList.addEventListener('mouseleave',function(){ window.clearTimeout(sbTimer); deviceScrollbar.classList.remove('visible','bright'); });
        window.addEventListener('resize',updateDeviceScrollbar);
        if(window.ResizeObserver) new ResizeObserver(updateDeviceScrollbar).observe(deviceList);
        updateDeviceScrollbar();
        deviceScrollbar.classList.remove('visible','bright');
      }
      requestAnimationFrame(function(){ if(deviceList){ deviceList.classList.add('device-list-show'); } });
      function setCollapsed(collapsed){
        sidebar.classList.toggle('is-collapsed',collapsed);
        app.classList.toggle('sidebar-collapsed',collapsed);
        toggle.setAttribute('aria-expanded',String(!collapsed));
      }
      var expandSidebar=document.getElementById('mobile-menu-btn');
      var drawerMode=window.matchMedia('(max-width: 767px), (max-height: 500px) and (pointer: coarse)');
      toggle.addEventListener('click',function(){
        if(!drawerMode.matches) setCollapsed(true);
        requestAnimationFrame(function(){ expandSidebar.focus({preventScroll:true}); });
      });
      expandSidebar.addEventListener('click',function(){
        if(!drawerMode.matches) setCollapsed(false);
        requestAnimationFrame(function(){ toggle.focus({preventScroll:true}); });
      });
      window.addEventListener('sg-mobile-nav-open',function(e){
        if(e.detail && e.detail.wasCollapsed) setCollapsed(false);
      });

      /* ---------- 通用工具 ---------- */
      var toast=document.getElementById('toast');
      var toastTimer=null;
      function tr(msg){ return window.ScrcpyGateI18n ? window.ScrcpyGateI18n.t(String(msg == null ? '' : msg)) : String(msg == null ? '' : msg); }
      function showToast(msg){
        if(!toast) return;
        toast.textContent=tr(msg);
        toast.classList.add('show');
        clearTimeout(toastTimer);
        toastTimer=setTimeout(function(){ toast.classList.remove('show'); },2600);
      }
      var moreMenuReturnFocus=null;
      // 服务端报告的目标与本端接收/解码/显示样本不混用。
      var qualityMetaBase='—';
      var qualityTargetMbps=null;
      var videoStats=null;
      var encoderText='';
      var uplinkBudget=null;
      var uplinkBudgetObservedUs=0;
      var uplinkBudgetEpoch='';
      var retiredBudgetEpochs=[];
      function setUplinkBudget(budget,observedUs,epoch,handshake){
        var at=Number.isSafeInteger(observedUs)&&observedUs>0?observedUs:0;
        var scope=at&&typeof epoch==='string'?epoch:'';
        // Video hello, queued presence messages and cached device lists may
        // arrive out of order. A new gateway process is accepted only on a
        // live authenticated socket handshake, never from cached HTTP.
        if(uplinkBudgetEpoch&&scope!==uplinkBudgetEpoch){
          if(!scope||!handshake||retiredBudgetEpochs.indexOf(scope)>=0) return false;
          retiredBudgetEpochs.push(uplinkBudgetEpoch);
          if(retiredBudgetEpochs.length>4) retiredBudgetEpochs.shift();
          uplinkBudgetObservedUs=0;
        }
        if(uplinkBudgetObservedUs&&at<=uplinkBudgetObservedUs) return false;
        uplinkBudget=budget||null;
        uplinkBudgetObservedUs=at;
        uplinkBudgetEpoch=scope;
        return true;
      }
      function uplinkBudgetDetails(budget,showViewers){
        if(!budget) return '';
        var lines=[tr('设备有效视频预算')+' · '+(budget.effective_bps/1000000)+' Mbps'];
        if(showViewers!==false) lines.push(tr('在线观看端')+' · '+budget.active_viewers);
        lines.push(
          tr('单端最低视频目标')+' · '+(budget.minimum_bps/1000000)+' Mbps',
          tr('最低目标下可支撑的观看端')+' · '+budget.max_viewers_at_minimum,
          tr('按目标码率估算，不代表实际流量或硬限速')
        );
        return lines.join('\n');
      }
      function renderUplinkBudget(live){
        var warning=document.getElementById('mirror-uplink-warning');
        var enabled=workbenchFeatureEnabled('status')&&workbenchFeatureEnabled('status_quality');
        var showViewers=workbenchFeatureEnabled('status_viewers');
        var budget=live&&enabled?uplinkBudget:null;
        var detail=uplinkBudgetDetails(budget,showViewers);
        if(warning){
          var insufficient=!!budget&&budget.insufficient===true;
          var label=insufficient?tr('上行预算不足'):'';
          if(insufficient&&showViewers) label+=' · '+budget.active_viewers+'/'+budget.max_viewers_at_minimum;
          if(warning.textContent!==label) warning.textContent=label;
          warning.hidden=!insufficient;
          warning.title=insufficient?detail:'';
        }
        return detail;
      }
      function encoderSummary(quality){
        var e=quality&&quality.encoder;
        if(!e) return '';
        var lines=[(e.name||tr('默认编码器'))+' · '+e.mode.toUpperCase()];
        if(e.max) lines.push(tr('编码器声明上限')+' '+(e.max/1000000)+' Mbps');
        lines.push(tr('配置码率')+' '+quality.requestedMbps+' Mbps');
        lines.push(tr('运行目标')+' '+(e.bitrate/1000000)+' Mbps');
        var source={device:'设备码率上限',global:'全局码率上限',encoder:'编码器声明上限'};
        if(source[e.limit_source]) lines.push(tr(source[e.limit_source]));
        if(quality.requestedSize && (quality.requestedSize!==e.max_size || quality.requestedFps!==e.max_fps)){
          lines.push(tr('预设长边上限')+' '+quality.requestedSize+' px'+(quality.requestedFps?' · ≤'+quality.requestedFps+' fps':''));
          if(e.size_reason) lines.push(tr(e.size_reason==='retry'?'启动失败后使用兼容参数':'编码器声明不支持该组合'));
        }
        if(e.max_size) lines.push(tr('长边上限')+' '+e.max_size+' px'+(e.max_fps?' · ≤'+e.max_fps+' fps':''));
        return '\n'+lines.join('\n');
      }
      function rateText(mbps){
        return mbps>0&&mbps<0.05?'<0.1':mbps.toFixed(1);
      }
      function metric(value,unit,digits){
        if(!Number.isFinite(value)) return '—';
        return (digits===undefined?String(Math.round(value)):value.toFixed(digits))+(unit?' '+unit:'');
      }
      function renderVideoRoute(state){
        var route=document.getElementById('mirror-video-route');
        if(!route) return '';
        route.hidden=watchState!=='playing'||!state||!(state.rtcActive||state.rawV2Transport);
        route.textContent=route.hidden?'':state.rtcActive?tr('WebRTC · 直连'):state.rtcFallback?tr('WebSocket · 已回退'):'WebSocket';
        route.dataset.path=route.hidden?'':state.rtcActive?'direct':state.rtcFallback?'fallback':'ws';
        route.removeAttribute('title');
        return route.textContent;
      }
      function renderQualityMeta(){
        var network=document.getElementById('mirror-network');
        var el=document.getElementById('mirror-quality-meta');
        var fps=document.getElementById('mirror-fps');
        var pill=document.getElementById('pill-quality');
        var state=window.ScrcpyGateV2&&window.ScrcpyGateV2.state;
        var route=renderVideoRoute(state);
        var live=streamLive();
        if(network&&(!live||!route)){
          network.hidden=true;
          network.textContent='';
          network.removeAttribute('title');
        }
        var budgetDetail=renderUplinkBudget(live);
        if(!el||!fps) return;
        fps.hidden=!live;
        if(!live){
          el.textContent=qualityMetaBase;
          fps.textContent='—';
          fps.removeAttribute('title');
          el.removeAttribute('title');
          if(pill) pill.removeAttribute('title');
          return;
        }
        var current=state&&(state.rtcActive?'webrtc':state.rawV2Transport);
        var stats=videoStats&&videoStats.transport===current?videoStats:null;
        var m=stats&&stats.sample||{};
        var loss=current==='webrtc'&&Number.isFinite(m.lossPercent)&&m.lossPercent>=0&&m.lossPercent<=100
          ? (m.lossPercent===0?'0':rateText(m.lossPercent))+'%' : '';
        if(network&&route){
          var metrics=[];
          if(Number.isFinite(m.rttMs)&&m.rttMs>=0) metrics.push(tr('延迟')+' '+metric(m.rttMs,'ms'));
          if(loss) metrics.push(tr('丢包率')+' '+loss);
          network.textContent=metrics.join(' · ');
          network.hidden=!metrics.length;
          if(network.hidden) network.removeAttribute('title');
        }
        var video=state&&state.videoFrameReady&&state.videoEl;
        var decoded=video&&video.readyState>=2&&video.videoWidth&&video.videoHeight
          ?video.videoWidth+'×'+video.videoHeight:'';
        var label=qualityMetaBase==='—'?'':qualityMetaBase;
        if(decoded){
          var separator=label.indexOf(' · ');
          label=Math.min(video.videoWidth,video.videoHeight)+'p'+(separator>=0?label.slice(separator):'');
        }
        var compact=window.matchMedia&&window.matchMedia('(max-width:767px)').matches;
        el.textContent=label?label+' / ':'';
        var receive=document.createElement('span');
        receive.className='pill-rate';
        receive.textContent=Number.isFinite(m.receivedMbps)
          ?rateText(m.receivedMbps)+(compact&&label?'':' Mbps'):'—';
        el.appendChild(receive);
        // Keep the historical Raw reception number; WebRTC leads with decoded
        // FPS, with the independent display/receive measurements in the tooltip.
        var showDecoded=current==='webrtc'&&Number.isFinite(m.decodedFps);
        var headline=showDecoded?m.decodedFps:m.receivedFps;
        fps.textContent=Number.isFinite(headline)?Math.round(headline)+' fps':'— fps';
        var target=stats&&Number.isFinite(stats.targetMbps)?stats.targetMbps:qualityTargetMbps;
        var detail=[
          tr('目标码率 / 接收码率')+' · '+(Number.isFinite(target)?rateText(target)+' Mbps':'—')+' / '+
            (Number.isFinite(m.receivedMbps)?rateText(m.receivedMbps)+' Mbps':'—'),
          tr('目标为服务端最近报告值'),
          tr('实际解码尺寸')+' · '+(decoded||'—'),
          tr('接收帧率')+' · '+metric(m.receivedFps,'fps',1),
          tr('解码帧率')+' · '+metric(m.decodedFps,'fps',1),
          tr('显示帧率')+' · '+metric(m.presentedFps,'fps',1),
          tr(current==='webrtc'?'媒体往返时延':'WebSocket 往返时延')+' (RTT) · '+metric(m.rttMs,'ms'),
          tr('浏览器与网关之间的往返时间，不含触控和解码耗时'),
          current==='webrtc'?tr('本次采样的 RTP 丢包率')+' · '+(loss||'—'):tr('WebSocket 无法统计网络丢包率'),
          tr('浏览器丢帧')+' · '+metric(m.browserDropped)
        ];
        if(route) detail.unshift(route+(current&&current!=='webrtc'?' ('+current+')':''));
        if(state&&state.rtcFallback&&!state.rtcActive){
          var reason=state.rtcFallbackReason;
          if(reason==='upstream_ice_timeout') detail.splice(1,0,tr('设备到网关的 WebRTC 连接超时，请检查两端的 UDP 连通性。'));
          else if(reason==='upstream_ice') detail.splice(1,0,tr('设备到网关的 WebRTC 连接失败。'));
          else if(reason==='upstream_video') detail.splice(1,0,tr('设备已连通，但未接通 scrcpy 视频。'));
          else if(reason==='upstream_prepare') detail.splice(1,0,tr('设备端 WebRTC 启动失败，请检查运行日志。'));
        }
        if(current==='webrtc'){
          if(state.rtcPath) detail.push('ICE · '+state.rtcPath);
          if(Number.isFinite(m.decodeMs)) detail.push(tr('平均解码耗时')+' · '+metric(m.decodeMs,'ms',1));
          if(m.freezeMs>0) detail.push(tr('本次采样冻结时长')+' · '+metric(m.freezeMs,'ms'));
          if(Number.isFinite(m.jitterMs)) detail.push(tr('网络抖动')+' · '+metric(m.jitterMs,'ms'));
          if(Number.isFinite(m.bufferMs)) detail.push(tr('平均抖动缓冲')+' · '+metric(m.bufferMs,'ms'));
          detail.push(tr('WebRTC 丢帧')+' · '+metric(m.rtcDropped));
          detail.push(tr('RTP 丢包')+' · '+metric(m.rtpPacketsLost));
        }
        if(Number.isFinite(m.seconds)) detail.push(tr('采样间隔')+' · '+metric(m.seconds,'s',1));
        if(!stats||!stats.sample) detail.push(tr(stats&&stats.status==='unavailable'?'视频统计不可用':'等待视频统计'));
        if(m.average) detail.push(tr('接收均值')+' ('+m.average.seconds.toFixed(1)+' s) · '+
          m.average.fps.toFixed(1)+' fps · '+rateText(m.average.mbps)+' Mbps');
        if(budgetDetail) detail.push(budgetDetail);
        var path=document.getElementById('mirror-video-route');
        if(path&&route) path.title=detail.join('\n');
        el.title=detail.join('\n')+encoderText;
        if(network&&!network.hidden) network.title=el.title;
        fps.title=tr(showDecoded?'实测解码帧率；静止画面会自动降低帧率，不代表卡顿':
          '实测接收帧率；静止画面会自动降低帧率，不代表卡顿')+'\n'+el.title;
        if(pill) pill.title=el.title;
      }
      document.addEventListener('scrcpygate:videoroute',renderQualityMeta);
      document.addEventListener('scrcpygate:mirror-budget',function(event){
        var detail=event&&event.detail||{};
        if(!selectedDevice||!streamLive()) return;
        var id=String(selectedDevice.id);
        if(!detail.budgets&&String(detail.deviceId||'')!==id) return;
        var sample=detail.budgets&&detail.budgets[id]||detail;
        if(setUplinkBudget(sample.budget,sample.observedUs,sample.epoch,detail.handshake)) renderQualityMeta();
      });
      function closeMoreMenu(restoreFocus){
        var pop=document.getElementById('cb-pop');
        var btn=document.getElementById('cb-more-btn');
        var wasOpen=!!(pop&&pop.classList.contains('open'));
        var focusInside=!!(pop&&pop.contains(document.activeElement));
        if(pop) pop.classList.remove('open');
        if(btn) btn.setAttribute('aria-expanded','false');
        if(restoreFocus && wasOpen && (focusInside||moreMenuReturnFocus===btn)){
          if(btn && !btn.disabled && typeof btn.focus==='function') btn.focus();
          else if(focusInside && document.activeElement && typeof document.activeElement.blur==='function') document.activeElement.blur();
        }
        moreMenuReturnFocus=null;
        if(wasOpen) scheduleDockDensity();
      }
      function closeFixedPops(except){
        var morePop=document.getElementById('cb-pop');
        if(morePop&&morePop!==except) closeMoreMenu(false);
        var notifyPop=document.getElementById('notify-pop');
        if(notifyPop&&notifyPop!==except) notifyPop.classList.remove('open');
        var nb=document.getElementById('notify-btn');
        if(nb) nb.setAttribute('aria-expanded','false');
      }
      document.addEventListener('keydown',function(e){
        if(e.isComposing||e.keyCode===229||textSendComposing) return;
        if(e.key==='Escape'){
          if(gridSettingsDialog&&gridSettingsDialog.classList.contains('open')) return;
          if(tlPanel&&tlPanel.classList.contains('open')) return;
          if((vpPanel&&vpPanel.classList.contains('open'))||(apPanel&&apPanel.classList.contains('open'))||(upPanel&&upPanel.classList.contains('open'))){
            vpClose(); apClose(); upClose();
            return;
          }
          closeFixedPops(); vpClose(); apClose(); upClose(); takeoverClose(); alasFloatClose(); textSendClose();
          if(fullscreenActive){
            e.preventDefault();
            exitFullscreen();
          }
        }
      });

      /* ---------- 通知中心 ---------- */
      var mirrorNotifications = window.ScrcpyGateMirrorNotifications && window.ScrcpyGateMirrorNotifications.create
        ? window.ScrcpyGateMirrorNotifications.create({
          tr: tr,
          escHtml: function(value){ return String(value == null ? '' : value).replace(/[&<>"']/g,function(c){return {'&':'&amp;','<':'&lt;','>':'&gt;','"':'&quot;',"'":'&#39;'}[c];}); },
          api: window.ScrcpyGateApi,
          closeFixedPops: closeFixedPops,
          refreshIcons: function(){ if(window.lucide) lucide.createIcons(); }
        })
        : null;
      function loadNotifications(){ return mirrorNotifications ? mirrorNotifications.load() : Promise.resolve(null); }
      /* ---------- 真实设备与会话状态 ---------- */
      var videoBox=document.getElementById('video-box');
      var videoSurface=document.getElementById('video-surface');
      /* 显示状态层：画面方向（自动摆正）/ 源尺寸与可用空间（static/shared/display-control.js）。
         纯状态模块，DOM 相关的测量仍留在本文件里。 */
      var displayController=window.ScrcpyGateDisplay&&typeof window.ScrcpyGateDisplay.create==='function'
        ?window.ScrcpyGateDisplay.create():null;
      var mirrorPanel=document.getElementById('mirror-panel');
      var workspace=document.getElementById('workspace');
      var overlays=Array.prototype.slice.call(document.querySelectorAll('.conn-overlay'));
      var cdBanner=document.getElementById('countdown-banner');
      var cdBannerText=document.getElementById('cd-banner-text');
      var navBtns=['cb-back','cb-home','cb-tasks'].map(function(id){return document.getElementById(id);});
      var watchBtn=document.getElementById('cb-watch');
      var moreBtn=document.getElementById('cb-more-btn');
      var acquireBtn=document.getElementById('cb-acquire');
      var keyboardBtn=document.getElementById('cb-keyboard');
      var fullscreenBtn=document.getElementById('cb-fullscreen');
      var rotateBtn=document.getElementById('cb-rotate');
      var rotateState=document.getElementById('cb-rotate-state');
      var resetViewBtn=document.getElementById('cb-pop-reset-view');
      var deviceActionBtns=Array.prototype.slice.call(document.querySelectorAll('[data-device-action]'));
      var popShot=document.getElementById('cb-pop-shot');
      var popKeyboard=document.getElementById('cb-pop-keyboard');
      var popAutoControl=document.getElementById('cb-pop-auto-control');
      var watchAutoControlBtn=document.getElementById('watch-auto-control');
      var fullscreenAutoControlBtn=document.getElementById('fullscreen-auto-control');
      var ctrlDock=document.getElementById('ctrl-dock');
      var fullscreenDockToggle=document.getElementById('fullscreen-dock-toggle');
      var occupiedChip=document.getElementById('cb-occupied');
      var ctrlState=document.getElementById('ctrl-state');
      var takeoverLayer=document.getElementById('control-takeover-layer');
      var takeoverDialog=document.getElementById('control-takeover-dialog');
      var takeoverScrim=document.getElementById('control-takeover-scrim');
      var takeoverCloseBtn=document.getElementById('control-takeover-close');
      var takeoverCancelBtn=document.getElementById('control-takeover-cancel');
      var takeoverConfirmBtn=document.getElementById('control-takeover-confirm');
      var takeoverStatus=document.getElementById('control-takeover-status');
      var takeoverReturnFocus=null;
      var takeoverBusy=false;
      /* 「文本输入」对话框：中文等非 ASCII 文本经设备剪贴板 + 粘贴键送达
         （ScrcpyInput.sendText 自动分流），这里只负责取文本与提示状态。 */
      var popText=document.getElementById('cb-pop-text');
      var textSendLayer=document.getElementById('text-send-layer');
      var textSendDialog=document.getElementById('text-send-dialog');
      var textSendScrim=document.getElementById('text-send-scrim');
      var textSendCloseBtn=document.getElementById('text-send-close');
      var textSendCancelBtn=document.getElementById('text-send-cancel');
      var textSendConfirmBtn=document.getElementById('text-send-confirm');
      var textSendField=document.getElementById('text-send-field');
      var keyboardInputMode=document.getElementById('keyboard-input-mode');
      var keyboardInputHint=document.getElementById('keyboard-input-hint');
      var textSendStatus=document.getElementById('text-send-status');
      var textSendReturnFocus=null;
      var textSendBusy=false;
      var controlBusy=false;
      var navBusy=false;
      var moreActionBusy=false;
      var keyboardOn=false;
      var dockHidden=false;
      var windowDockHidden=false;
      var controlState='unknown';
      // 控制权持有者（用户名）：状态栏「控制权」胶囊显示「我 / 某人 / 空闲」。
      var controlOwner='';
      var watchState='idle';
      var warningHome=cdBanner.parentNode;
      var selectedDevice=null;
      var deviceItems=[];
      var deviceLoadError=false;
      var deviceListStale=false;
      var deviceRenderSignature=null;
      var viewMode='single';
      var VIEW_MODE_KEY='scrcpygate-view-mode';
      function savedViewMode(){ try{ return localStorage.getItem(VIEW_MODE_KEY)==='grid'?'grid':'single'; }catch(e){ return 'single'; } }
      function persistViewMode(mode){ try{ localStorage.setItem(VIEW_MODE_KEY,mode); }catch(e){} }
      var gridView=null;
      var currentSession=null;
      var watchRequestGeneration=0;
      var SWITCH_RECONNECT_MS=4000;
      var recentlyWatchedDevices=Object.create(null);
      var mirrorRefreshTimer=null;
      var MIRROR_REFRESH_MS=60000;
      var notificationRefreshTimer=null;
      var apiErrorText=function(error){
        // 适配层的错误（控制通道未连接 / 控制请求超时 / 控制通道已断开 …）只有 message、
        // 没有 HTTP code，以前一律被 errorMessage() 归到通用「请求失败，请稍后重试」，
        // 用户看不到真正原因（「点获取控制还是请求失败」就是这么来的）。
        if(error&&!error.code&&typeof error.message==='string'&&error.message) return tr(error.message);
        return tr(window.ScrcpyGateApi ? window.ScrcpyGateApi.errorMessage(error) : '数据服务不可用');
      };
      function listPayload(payload){ return window.ScrcpyGateApi.list(payload); }
      function escHtml(value){ return String(value == null ? '' : value).replace(/[&<>"']/g,function(c){return {'&':'&amp;','<':'&lt;','>':'&gt;','"':'&quot;',"'":'&#39;'}[c];}); }
      var mirrorDeviceTools=window.ScrcpyGateMirrorDevices&&window.ScrcpyGateMirrorDevices.create
        ? window.ScrcpyGateMirrorDevices.create({
          tr:tr,
          escHtml:escHtml,
          getState:function(){ return { selectedDeviceId:selectedDevice&&selectedDevice.id }; },
          setState:function() {},
          onDeviceSelected:chooseSidebarDevice,
          refreshIcons:function(){ if(window.lucide) lucide.createIcons(); }
        })
        : null;
      var mirrorControlTools=window.ScrcpyGateMirrorControls&&window.ScrcpyGateMirrorControls.create
        ? window.ScrcpyGateMirrorControls.create({
          getState:function(){ return { watchState:watchState, controlState:controlState, controlBusy:controlBusy, navBusy:navBusy, moreActionBusy:moreActionBusy, keyboardOn:keyboardOn, dockHidden:dockHidden }; },
          setState:function(next){
            if(!next) return;
            if(Object.prototype.hasOwnProperty.call(next,'keyboardOn')) keyboardOn=!!next.keyboardOn;
            if(Object.prototype.hasOwnProperty.call(next,'dockHidden')) dockHidden=!!next.dockHidden;
          },
          onControlAction:function() {}
        })
        : null;
      function normalizeMirrorStatus(d){
        if(mirrorDeviceTools) return mirrorDeviceTools.normalizeStatus(d);
        d=d||{};
        var raw=String(d.status||d.state||d.health||'').trim().toLowerCase();
        if(d.enabled===false||raw==='disabled') return 'disabled';
        if(!raw&&typeof d.online==='boolean') return d.online?'online':'offline';
        if(['online','healthy','connected','running','ready','ok'].indexOf(raw)>=0) return 'online';
        if(['offline','disconnected','unreachable','error','failed','check-fail'].indexOf(raw)>=0) return 'offline';
        return 'unknown';
      }
      function mirrorStatusText(d){ return tr(d && d.connectionLabel || (d && d.online===true ? '在线' : (d && d.online===false ? '离线' : '未检查'))); }
      function normalizeMirrorDevice(d){
        if(mirrorDeviceTools) return mirrorDeviceTools.normalize(d);
        var status=normalizeMirrorStatus(d);
        return { id:d.id, name:d.name || d.displayName || d.serial || d.id || '未命名设备', model:d.model || d.product || '—', status:status, connectionLabel:status==='disabled'?'已停用':d.connectionLabel, online:status==='online' ? true : (status==='offline'||status==='disabled' ? false : null), permission:d.permission !== false && d.noPermission !== true, viewers:d.viewerCount == null ? (d.viewers || 0) : d.viewerCount, controller:d.controllerName || d.controller || null, alas:d.alasStatus || d.alas && d.alas.status || '未加载', quality:d.quality || null };
      }
      function deviceListSignature(items, loadError){
        if(mirrorDeviceTools) return mirrorDeviceTools.signature(items,loadError);
        return JSON.stringify({
          error:!!loadError,
          devices:(items || []).map(function(d){
            return [d.id,d.name,d.model,d.status,d.connectionLabel,!!d.online,!!d.permission,d.viewers,d.controller || '',d.alas || '',d.quality && d.quality.name || '',d.quality && d.quality.meta || ''];
          })
        });
      }
      function deviceById(id){ return deviceItems.filter(function(d){ return d.id===id; })[0] || null; }
      function currentMirrorUsername(){
        var u=(window.ScrcpyGateSession&&window.ScrcpyGateSession.current&&window.ScrcpyGateSession.current())||null;
        return u&&u.username ? String(u.username) : '';
      }
      /* 服务端快照里的 control_lock 只有用户名，没有 client_id：
         「持有者是我」并不等于「这条连接持有」——同一账号在别的标签页/浏览器里的锁也会显示成我。
         所以只有在本地控制通道确实持有（controlOwnership）时才认 'self'；
         同账号的另一端也按 'other' 处理，接管前同样需要确认。 */
      function selfHoldsControl(){
        var state=window.ScrcpyGateV2&&window.ScrcpyGateV2.state;
        return !!(selectedDevice&&state&&state.controlOwnership===true&&
          String(state.controlSocketDevice||state.deviceId||'')===String(selectedDevice.id));
      }
      function snapshotControlState(owner){
        if(selfHoldsControl()) return 'self';
        var name=owner?String(owner):'';
        if(!name) return 'free';
        return 'other';
      }
      /* 控制权的持有者用户名（状态栏要显示「谁在控制」）。 */
      function noteControlOwner(owner){
        var name=owner?String(owner):'';
        if(name) controlOwner=name;
        else if(controlState!=='other') controlOwner='';
        return controlOwner;
      }
      function deviceControlState(d){
        return snapshotControlState(d&&d.controller?String(d.controller):'');
      }
      function syncAdminOnly(){
        var u=(window.ScrcpyGateSession&&window.ScrcpyGateSession.current&&window.ScrcpyGateSession.current())||null;
        var admin=!!u&&(u.roleKey==='admin'||u.role==='管理员'||u.isAdmin===true);
        var list=document.getElementById('device-list');
        if(!list) return;
        list.querySelectorAll('[data-admin-only]').forEach(function(el){ el.style.display=admin?'':'none'; });
      }

      /* ---------- 宫格视图（管理员：一次显示全部设备） ---------- */
      function mirrorIsAdmin(){
        var u=(window.ScrcpyGateSession&&window.ScrcpyGateSession.current&&window.ScrcpyGateSession.current())||null;
        return !!u&&(u.roleKey==='admin'||u.role==='管理员'||u.isAdmin===true);
      }
      function ensureGridView(){
        if(gridView) return gridView;
        if(!window.ScrcpyGateMirrorGrid||typeof window.ScrcpyGateMirrorGrid.create!=='function') return null;
        var host=document.getElementById('mg-grid');
        if(!host) return null;
        gridView=window.ScrcpyGateMirrorGrid.create({
          tr:tr,
          escHtml:escHtml,
          refreshIcons:function(){ if(window.lucide) lucide.createIcons(); },
          maxLive:GRID_MAX_LIVE,
          slotCount:GRID_SLOT_COUNT,
          onOpenDevice:function(deviceId,options){ openDeviceFromGrid(deviceId,options); },
          onAddDevice:function(){ addAdbDevice(); },
          onNotice:function(message){ showToast(message); },
          // 卡片实际宽度变化时刷新缩放标签。
          onTileWidth:function(){ refreshGridZoomLabel(); }
        });
        gridView.mount(host,{
          startAll:document.getElementById('mg-start-all'),
          stopAll:document.getElementById('mg-stop-all')
        });
        gridView.setThumbnailFps(pendingGridFps||1);
        gridView.setMaxLive(GRID_MAX_LIVE);
        gridView.setOrientation(pendingGridOrientation||'portrait');
        return gridView;
      }
      function syncViewSwitch(){
        var wrap=document.getElementById('view-switch');
        if(!wrap) return;
        var admin=mirrorIsAdmin();
        wrap.hidden=!admin;
        if(app) app.classList.toggle('has-view-switch',admin);
        if(!admin&&viewMode==='grid') setViewMode('single');
      }
      function setViewMode(mode){
        var next=mode==='grid'?'grid':'single';
        if(next===viewMode) return Promise.resolve();
        closeGridSettings();
        var app=document.querySelector('.app');
        var gridEl=document.getElementById('mirror-grid');
        var stopped=Promise.resolve();
        if(next==='grid'){
          recentlyWatchedDevices=Object.create(null);
          var pending=watchState==='playing'||watchState==='connecting'||watchState==='waiting'||watchState==='websocket'||watchState==='hello'||watchState==='keyframe'||watchState==='resuming';
          if(pending) cancelCurrentWatch();
          viewMode='grid';
          if(app) app.classList.add('is-grid');
          if(gridEl) gridEl.hidden=false;
          var grid=ensureGridView();
          if(grid){ grid.setActive(true); grid.render(deviceItems); }
        }else{
          viewMode='single';
          if(app) app.classList.remove('is-grid');
          if(gridEl) gridEl.hidden=true;
          if(gridView) stopped=gridView.setActive(false);
        }
        document.querySelectorAll('#view-switch [data-view]').forEach(function(btn){
          var on=btn.getAttribute('data-view')===viewMode;
          btn.classList.toggle('active',on);
          btn.setAttribute('aria-pressed',on?'true':'false');
        });
        persistViewMode(viewMode);
        renderControl();
        scheduleAdaptiveFrameRefresh();
        if(window.lucide) lucide.createIcons();
        return stopped;
      }
      /* 深链：/mirror?device=<public id>（管理后台设备列表「打开」用的入口）。
         参数只消费一次并立刻从地址栏清掉，避免刷新/后退重复应用或重复起流；
         它优先于「上次视图」——否则管理员上次用过宫格就会被恢复成宫格（NAV 明确要求不进宫格）。 */
      function readRequestedDeviceRef(){
        try{
          var ref=new URLSearchParams(window.location.search).get('device');
          return ref?String(ref).trim():'';
        }catch(error){
          return '';
        }
      }
      function clearRequestedDeviceRef(){
        try{
          if(window.history&&window.history.replaceState){
            window.history.replaceState(null,'',window.location.pathname);
          }
        }catch(error){}
      }
      var requestedDeviceRef=readRequestedDeviceRef();
      var deviceDeepLink=!!requestedDeviceRef;
      function restoreViewMode(){
        // 刷新后保持管理员上次选择的视图（localStorage，按浏览器保存）。
        if(deviceDeepLink){
          if(viewMode==='grid') setViewMode('single');
          return;
        }
        if(savedViewMode()!=='grid') return;
        if(!mirrorIsAdmin()) return;
        setViewMode('grid');
      }
      // 只有主动选择设备才退出宫格，设备列表后台刷新仍走 selectDevice。
      function chooseSidebarDevice(id){
        if(viewMode==='grid') openDeviceFromGrid(id);
        else selectDevice(id);
        if(document.body.classList.contains('sg-mobile-nav')) toggle.click();
      }
      function openDeviceFromGrid(deviceId,options){
        if(!deviceId) return;
        // 等宫格观看端全部释放后再开单画面，避免沿用缩略图的帧率。
        var stopped=setViewMode('single');
        selectDevice(deviceId);
        var generation=watchRequestGeneration;
        function stillSelected(){
          return viewMode==='single' && selectedDevice && String(selectedDevice.id)===String(deviceId)
            && selectedDevice.online===true && selectedDevice.permission;
        }
        var begin=function(){
          if(!stillSelected() || generation!==watchRequestGeneration || watchState!=='idle') return;
          startWatchFlow();
          generation=watchRequestGeneration;
          if(options&&options.control){
            var tries=0;
            var timer=setInterval(function(){
              if(!stillSelected() || generation!==watchRequestGeneration){ clearInterval(timer); return; }
              tries+=1;
              if(watchState==='playing'){
                clearInterval(timer);
                if(controlState!=='self'){ try{ acquireBtn.click(); }catch(e){} }
              }else if(tries>60){ clearInterval(timer); }
            },500);
          }
        };
        if(stopped&&typeof stopped.then==='function') stopped.catch(function(){}).then(begin);
        else begin();
      }
      /* 宫格底部「添加 ADB 设备」/ 空坑位：跳转设备管理并自动打开新增抽屉（?new=1）。 */
      function addAdbDevice(){
        if(!mirrorIsAdmin()){ showToast('需要管理员权限，请联系管理员添加设备'); return; }
        window.location.href='/devices?new=1';
      }
      function renderDeviceList(){
        var list=document.getElementById('device-list');
        if(!list) return;
        document.getElementById('device-count').textContent=deviceItems.length ? deviceItems.length + ' 台' : '—';
        if(!deviceItems.length){
          var unbound=!deviceLoadError&&!mirrorIsAdmin();
          list.innerHTML=deviceLoadError
            ?'<div class="device-empty"><div class="device-empty-card error"><div class="dev-empty-icon"><i data-lucide="cloud-off"></i></div><b>设备数据加载失败</b><small>数据服务连接异常,请稍后重试</small><div class="dev-empty-actions"><button class="dev-empty-btn primary" type="button" data-dev-refresh>重试</button></div></div></div>'
            :'<div class="device-empty"><div class="device-empty-card"><div class="dev-empty-icon"><i data-lucide="smartphone"></i></div><b>'+escHtml(tr(unbound?'此账户无设备绑定':'暂无可用设备'))+'</b><small>'+escHtml(tr(unbound?'请联系管理员绑定设备后再试':'添加设备并授权后即可在此观看'))+'</small><div class="dev-empty-actions">'+(unbound?'':'<a class="dev-empty-btn primary" data-admin-only href="/devices">前往设备管理</a>')+'<button class="dev-empty-btn" type="button" data-dev-refresh>'+escHtml(tr('刷新'))+'</button></div></div></div>';
          syncAdminOnly();
          list.querySelectorAll('[data-dev-refresh]').forEach(function(btn){ btn.addEventListener('click',function(){ var el=this; el.disabled=true; el.classList.add('loading'); var orig=el.innerHTML; el.innerHTML='<i data-lucide="loader-circle"></i><span>刷新中…</span>'; lucide.createIcons(); loadMirrorDevices().then(done,done); function done(){ el.disabled=false; el.classList.remove('loading'); el.innerHTML=orig; if(window.lucide) lucide.createIcons(); } }); });
          lucide.createIcons(); return;
        }
        if(mirrorDeviceTools){
          mirrorDeviceTools.render(deviceItems,selectedDevice&&selectedDevice.id);
          syncAdminOnly();
          return;
        }
        list.innerHTML=deviceItems.map(function(d){ var state=d.status==='disabled'?'disabled':d.online===true?'online':(d.online===false?'offline':'unknown'); var meta=d.online!==true ? tr('暂不可用') : d.permission && d.canControl!==false ? (d.controller ? '有控制权限' : '可获取控制') : '仅观看'; return '<div class="device-card' + (selectedDevice && selectedDevice.id===d.id ? ' selected' : '') + '" role="button" aria-pressed="'+String(!!selectedDevice && selectedDevice.id===d.id)+'" tabindex="0" data-device-id="'+escHtml(d.id)+'"><span class="dev-icon" aria-hidden="true"><i data-lucide="smartphone"></i></span><span class="dev-name">'+escHtml(d.name)+'</span><span class="dev-status '+state+'">'+escHtml(mirrorStatusText(d))+'</span><span class="dev-meta">'+escHtml(meta)+'</span></div>'; }).join('');
        list.querySelectorAll('[data-device-id]').forEach(function(card){
          function choose(){
            chooseSidebarDevice(card.getAttribute('data-device-id'));
          }
          card.addEventListener('click',choose);
          card.addEventListener('keydown',function(e){
            if(e.key==='Enter'||e.key===' '){ e.preventDefault(); choose(); }
          });
        });
        lucide.createIcons();
        syncViewSwitch();
        if(viewMode==='grid'&&gridView) gridView.render(deviceItems);
      }
      /* ---------- 顶部 ALAS 状态项（有绑定才显示） ---------- */
      /* ALAS「异常」家族：运行出错、已断开、不可达、连接超时。顶部状态点、面板状态胶囊
         与底部工具栏按钮共用这一份判定，避免再次出现「上面点红、下面按钮灰」的不一致。 */
      var ALAS_FAULT_STATES=['error','disconnected','unreachable','timeout','unknown','invalid_config'];
      var ALAS_TRANSIENT_STATES=['loading','starting','stopping','restarting','updating','update','maintenance','installing'];
      function alasStateKey(state){ return String(state==null?'':state).trim().toLowerCase(); }
      function alasStateIsFault(state){ return ALAS_FAULT_STATES.indexOf(alasStateKey(state))>=0; }
      function alasStateIsTransient(state){ return ALAS_TRANSIENT_STATES.indexOf(alasStateKey(state))>=0; }
      function alasStateClass(state){
        var key=alasStateKey(state);
        return key==='running'?'running':(alasStateIsTransient(key)?'updating':(alasStateIsFault(key)?'error':'stopped'));
      }
      function renderAlasPill(configName,state){
        var block=document.getElementById('mirror-alas-status-block');
        var sep=document.getElementById('mirror-alas-sep');
        if(!block||!sep) return;
        var show=workbenchAlasVisible!==false && workbenchAlasEnabled && !!configName;
        block.hidden=!show;
        sep.hidden=!show;
        if(!show) return;
        var raw=String(state||'');
        var text=document.getElementById('mirror-alas-status');
        if(text) text.textContent=tr(apStateText(raw));
        var dot=document.getElementById('mirror-alas-dot');
        if(dot){
          dot.classList.remove('off','err');
          if(alasStateIsFault(raw)) dot.classList.add('err');
          else if(raw!=='running') dot.classList.add('off');
        }
        var blockEl=document.getElementById('mirror-alas-status-block');
        if(blockEl) blockEl.title=configName?('ALAS · '+configName):'';
        normalizeStatusPill();
      }
      function selectDevice(id,options){
        options=options||{};
        var previousId=selectedDevice&&selectedDevice.id;
        var sameDevice=previousId!=null&&String(previousId)===String(id);
        if(!sameDevice) clearControlNotice();
        var preserveSession=options.preserveSession!==false&&sameDevice&&streamLive();
        if(!sameDevice&&previousId!=null) suspendCurrentWatchForSwitch();
        selectedDevice=deviceById(id); renderDeviceList();
        var d=selectedDevice; if(!d) return;
        document.getElementById('mirror-device-name').textContent=d.name; document.getElementById('mirror-device-status').textContent=mirrorStatusText(d);
        var offlineTitle=document.querySelector('[data-cstate="offline"] h2');
        if(offlineTitle) offlineTitle.textContent=d.online===false ? mirrorStatusText(d) : tr('设备离线');
        var offlineHint=document.querySelector('[data-cstate="offline"] p');
        var disabled=d.status==='disabled';
        if(offlineHint) offlineHint.textContent=disabled ? tr(mirrorIsAdmin()?'可在设备管理中重新启用，或选择其他设备。':'请选择其他设备，或联系管理员启用。') : tr('请检查设备连接及 ADB 授权状态');
        document.getElementById('offline-retry').hidden=disabled;
        document.getElementById('offline-manage').hidden=!disabled||!mirrorIsAdmin();
        var ddot=document.getElementById('mirror-device-dot');
        if(ddot){ ddot.classList.remove('off','err','unknown'); if(d.online===false) ddot.classList.add('off'); else if(d.online==null) ddot.classList.add('unknown'); }
        document.getElementById('start-watch').disabled=d.online!==true || !d.permission;
        // Catalog refreshes must not overwrite newer live session events.
        if(!preserveSession){
          document.getElementById('mirror-viewers').textContent=d.viewers == null ? '—' : d.viewers;
          document.getElementById('mirror-quality-name').textContent=d.quality && d.quality.name || '未加载';
          encoderText=encoderSummary(d.quality);
          qualityMetaBase=d.quality && d.quality.meta || '—';
          qualityTargetMbps=d.quality?d.quality.targetMbps:null;
          renderQualityMeta();
          controlState=deviceControlState(d);
          controlOwner=controlState==='self'?currentMirrorUsername():String(d.controller||'');
        }
        if(preserveSession){
          renderControl();
        }else{
          setWatchState(d.online === true && d.permission ? 'idle' : (d.permission ? (d.online === false ? 'offline' : 'idle') : 'noperm'));
        }
        if(sameDevice) apRefreshStatus(); else apOnDeviceChange();
        if(!sameDevice&&viewMode==='single'&&d.online===true&&d.permission&&recentlyWatchedDevices[String(d.id)]>Date.now()){
          delete recentlyWatchedDevices[String(d.id)];
          startWatchFlow();
        }
      }
      function clearSelectedDevice(){
        recentlyWatchedDevices=Object.create(null);
        if(selectedDevice) cancelCurrentWatch();
        selectedDevice=null;
        controlState='unknown';
        controlOwner='';
        document.getElementById('mirror-device-name').textContent=tr('未选择设备');
        document.getElementById('mirror-device-status').textContent=tr('未加载');
        document.getElementById('mirror-device-dot').className='dot off';
        document.getElementById('mirror-viewers').textContent='—';
        document.getElementById('mirror-quality-name').textContent=tr('未加载');
        qualityMetaBase='—';
        qualityTargetMbps=null;
        setWatchState('idle');
        renderQualityMeta();
        apOnDeviceChange();
      }
      function loadMirrorDevices(options){
        options=options || {};
        var budgetDevice=selectedDevice&&selectedDevice.id;
        var budgetWatch=watchRequestGeneration;
        return window.ScrcpyGateApi.configured('devices.list',{query:{permission:'watch'},cache:options.fresh?false:undefined}).then(function(payload){
          var previousId=selectedDevice && selectedDevice.id;
          var nextItems=listPayload(payload).map(normalizeMirrorDevice).filter(function(d){return d.id;});
          var nextSignature=deviceListSignature(nextItems,false);
          var shouldRender=nextSignature!==deviceRenderSignature;
          deviceListStale=!!(payload && payload.stale);
          if(options.fresh&&deviceListStale) throw new Error(tr('设备列表可能已过期,将在下一次刷新时重试'));
          deviceLoadError=deviceListStale && !nextItems.length;
          deviceItems=nextItems;
          deviceRenderSignature=nextSignature;
          if(deviceListStale && !options.silent) showToast('设备列表可能已过期,将在下一次刷新时重试');
          if(deviceItems.length){
            /* 深链目标优先；解析不到（已删除/无权限/标识过期）时给出可理解提示并回落到默认设备。 */
            var requestedId=requestedDeviceRef && deviceById(requestedDeviceRef) ? requestedDeviceRef : '';
            if(requestedDeviceRef && !requestedId){
              showToast('未找到该设备，可能已被删除或你没有访问权限');
              requestedDeviceRef='';
              clearRequestedDeviceRef();
            }
            var nextId=requestedId ? requestedId : (deviceById(previousId) ? previousId : deviceItems[0].id);
            if(shouldRender) selectDevice(nextId);
            else selectedDevice=deviceById(nextId);
            // Warm only the first visible, permitted direct target. No media or signaling.
            if(previousId==null && !deviceListStale && viewMode==='single' && !streamLive() &&
               selectedDevice && selectedDevice.online && selectedDevice.permission && window.ScrcpyGateRTC &&
               listPayload(payload).some(function(item){return item.id===nextId && item.rtcAvailable;})){
              window.ScrcpyGateRTC.warm(nextId);
            }
            if(requestedId){
              if(viewMode==='grid') setViewMode('single');
              requestedDeviceRef='';
              clearRequestedDeviceRef();
            }
          }else{
            clearSelectedDevice();
            if(shouldRender) renderDeviceList();
            if(requestedDeviceRef){
              showToast('未找到该设备，可能已被删除或你没有访问权限');
              requestedDeviceRef='';
              clearRequestedDeviceRef();
            }
          }
          // Reuse the existing catalog refresh, even if presence is offline.
          // Its observed version prevents a delayed or cached older response
          // from undoing a newer live event.
          if(!deviceListStale&&selectedDevice&&selectedDevice.id===budgetDevice&&streamLive()&&
              budgetWatch===watchRequestGeneration){
            var quality=selectedDevice.quality;
            if(setUplinkBudget(quality&&quality.encoder&&quality.encoder.auto_budget,
                quality&&quality.autoBudgetObservedUs,quality&&quality.autoBudgetEpoch)) renderQualityMeta();
          }
          // 列表签名未变化时 selectDevice/renderDeviceList 不会执行，这里补一次视图同步。
          syncViewSwitch();
          if(viewMode==='grid'&&gridView) gridView.render(deviceItems);
        }).catch(function(error){
          deviceLoadError=true;
          if(options.propagate) throw error;
          if(deviceItems.length){
            if(!options.silent) showToast(apiErrorText(error));
            return;
          }
          var nextSignature=deviceListSignature([],true);
          var shouldRender=nextSignature!==deviceRenderSignature;
          deviceItems=[];
          clearSelectedDevice();
          deviceRenderSignature=nextSignature;
          if(shouldRender) renderDeviceList();
          if(!options.silent || shouldRender) showToast(apiErrorText(error));
        });
      }
      function sessionAction(action, successText, extra){
        if(!currentSession){ showToast('请先开始观看会话'); return Promise.reject(new Error('no active session')); }
        var generation=watchRequestGeneration;
        var deviceId=selectedDevice&&selectedDevice.id;
        var body=Object.assign({action:action, deviceId:selectedDevice && selectedDevice.id}, extra || {});
        return window.ScrcpyGateApi.configured('sessions.action',{params:{id:currentSession.id},method:'POST',body:body}).then(function(payload){
          if(generation!==watchRequestGeneration||!selectedDevice||deviceId!==selectedDevice.id) return payload;
          currentSession=payload && (payload.session || payload.data && payload.data.session || currentSession) || currentSession;
          if(successText) showToast(successText);
          return payload;
        }).catch(function(error){ showToast(apiErrorText(error)); throw error; });
      }

      /* 投屏进行中（含连接/等关键帧）：旋转按钮的可用条件，也是「画框」在拿到真实
         尺寸前是否已经进入投屏布局的判断依据（避免开始投屏时才从 16:9 大框缩回画面大小）。 */
      var LIVE_WATCH_STATES=['connecting','waiting','websocket','hello','keyframe','resuming','playing'];
      function streamLive(){ return LIVE_WATCH_STATES.indexOf(watchState)>=0; }
      function renderControl(){
        var watching=watchState==='playing';
        var pending=watchState==='connecting'||watchState==='waiting'||watchState==='websocket'||watchState==='hello'||watchState==='keyframe'||watchState==='resuming';        var self=controlState==='self';
        var menuAllowed=mirrorControlTools ? mirrorControlTools.canUseMenu() : (watching&&!controlBusy&&!navBusy&&!moreActionBusy);        var controlMenuAllowed=mirrorControlTools ? mirrorControlTools.canUseControlMenu() : (menuAllowed&&self);
        // 方向状态对外可见（CSS/测试/排障都读它）：画面方向完全自动，这里只报当前角度。
        if(app) app.setAttribute('data-view-rotation',String(displayRotation()));
        var canStart=!!(selectedDevice&&selectedDevice.online===true&&selectedDevice.permission);
        document.getElementById('start-watch').disabled=!canStart||pending||watching;
        var watchLabel=pending?'取消连接':(watching?'停止观看':'开始投屏');
        var watchIcon=pending?'x':(watching?'circle-stop':'play');
        watchBtn.disabled=!(pending||watching||canStart);
        watchBtn.classList.toggle('held',watching);
        watchBtn.title=watchLabel;
        watchBtn.setAttribute('aria-label',watchLabel);
        watchBtn.innerHTML='<i data-lucide="'+watchIcon+'"></i><span id="cb-watch-label">'+watchLabel+'</span>';
        var canControl=canControlNow();
        acquireBtn.disabled=!watching || controlBusy || !canControl;
        acquireBtn.setAttribute('aria-busy',controlBusy?'true':'false');
        var label=!canControl?'仅观看':(self?'释放控制':(controlState==='other'?'接管控制':'获取控制'));
        acquireBtn.classList.toggle('held',self&&canControl);
        acquireBtn.title=!canControl?'没有该设备的控制权限，请联系管理员授权':label;
        acquireBtn.setAttribute('aria-label',acquireBtn.title);
        acquireBtn.innerHTML='<i data-lucide="'+(!canControl?'eye':(self?'shield-check':'mouse-pointer-click'))+'"></i><span id="cb-acquire-label">'+label+'</span>';
        if(keyboardBtn){
          var keyboardLabel='键盘';
          keyboardBtn.disabled=!controlMenuAllowed;
          keyboardBtn.classList.toggle('held',keyboardOn);
          keyboardBtn.title=keyboardOn?'关闭键盘':'开启键盘输入';
          keyboardBtn.setAttribute('aria-label',keyboardOn?'关闭键盘':'开启键盘输入');
          setDockTogglePressed(keyboardBtn,keyboardOn);
          keyboardBtn.setAttribute('aria-busy',moreActionBusy?'true':'false');
          keyboardBtn.innerHTML='<i data-lucide="keyboard"></i><span id="cb-keyboard-label">'+keyboardLabel+'</span>';
        }
        occupiedChip.classList.toggle('show',controlState==='other'&&watching);
        if(moreActionBusy) closeMoreMenu(true);
        navBtns.forEach(function(b){ b.disabled=!controlMenuAllowed || navBusy; b.setAttribute('aria-busy',navBusy?'true':'false'); });
        deviceActionBtns.forEach(function(b){
          b.disabled=!controlMenuAllowed;
          b.setAttribute('aria-busy',moreActionBusy?'true':'false');
        });
        if(resetViewBtn) resetViewBtn.disabled=!menuAllowed;
        // More also contains local and start-viewing actions after responsive overflow.
        // Each item keeps its own permission and playback requirements.
        moreBtn.disabled=moreActionBusy;
        moreBtn.setAttribute('aria-busy',moreActionBusy?'true':'false');
        // 全屏是纯显示层操作，不依赖投屏会话，始终可用。
        if(fullscreenBtn) fullscreenBtn.disabled=false;
        // 旋转也是纯显示层操作（不需要控制权），但要有画面可转：投屏中/连接中可用。
        if(rotateBtn){
          rotateBtn.disabled=!streamLive();
          rotateBtn.title=streamLive()?'顺时针旋转 90°':'开始投屏后可用';
          rotateBtn.setAttribute('aria-label',rotateBtn.title);
        }
        if(rotateState) rotateState.textContent=viewRotationDegrees()+'°';
        if(popShot) popShot.disabled=!menuAllowed;
        // 「全屏后默认获取控制」是本浏览器偏好，只要有菜单权限就能改。
        if(popAutoControl) popAutoControl.disabled=!menuAllowed;
        if(popKeyboard){
          popKeyboard.disabled=!controlMenuAllowed || moreActionBusy;
          popKeyboard.classList.toggle('held',keyboardOn);
          setDockTogglePressed(popKeyboard,keyboardOn);
          popKeyboard.setAttribute('aria-label',tr(keyboardOn?'重新打开备用键盘':'开启备用键盘'));
        }
        var keyboardState=document.getElementById('cb-pop-keyboard-state');
        if(keyboardState) keyboardState.textContent=tr(keyboardOn?'已开启':'备用');
        // 「文本输入」与键盘同类：发送文本同样需要控制权。
        if(popText) popText.disabled=!controlMenuAllowed || moreActionBusy;
        var ctext=selectedDevice && selectedDevice.online!==true && !self ? tr('暂不可用') : self?'我 · 控制中':(controlState==='other'?(controlOwner?(controlOwner+' 控制中'):'其他用户占用中'):(controlState==='free'?'空闲（可获取）':'未加载'));
        // 控制权胶囊（用户要求恢复，老项目里就有）：必须显示**谁**在控制，
        // 只写"其他用户占用中"没法判断是不是自己被别的端顶掉了。
        if(ctrlState){
          ctrlState.className='ctrl-state '+(self?'self':(controlState==='other'?'other':'free'));
          ctrlState.innerHTML='<i data-lucide="'+(self?'shield-check':(controlState==='other'?'lock':'shield'))+'"></i>'+escHtml(ctext);
        }
        if(window.lucide) lucide.createIcons();
        // 按钮文案/可见性改变后，重新分配单排工具栏和更多菜单。
        syncDockDensity();
        // 全屏里「获取控制」可能就藏在收起的把手后面，把手要跟着状态点亮。
        updateFullscreenDockToggle();
      }
      function renderIdleWatchState(){
        var overlay=document.querySelector('.conn-overlay[data-cstate="idle"]');
        if(!overlay) return;
        var title='尚未开始观看';
        var description='从设备列表选择设备后，点击「开始观看」';
        if(!selectedDevice){
          if(deviceLoadError){
            title='设备数据加载失败';
            description='数据服务连接异常,请稍后重试';
          }else if(deviceRenderSignature===null){
            title='等待设备数据';
            description='正在连接数据服务…';
          }else{
            title=mirrorIsAdmin()?'暂无可用设备':'此账户无设备绑定';
            description=mirrorIsAdmin()?'添加设备并授权后即可在此观看':'请联系管理员绑定设备后再试';
          }
        }
        overlay.querySelector('h2').textContent=tr(title);
        overlay.querySelector('p').textContent=tr(description);
        document.getElementById('start-watch').hidden=!selectedDevice;
      }
      function setWatchState(s){
        watchState=s;
        if(s==='idle') renderIdleWatchState();
        var overlayState=(s==='websocket'||s==='hello')?'waiting':s;
        overlays.forEach(function(o){ o.classList.toggle('show',o.getAttribute('data-cstate')===overlayState); });
        var watching=s==='playing';
        videoSurface.classList.toggle('show',watching);
        // 实测码率：投屏中（含连接/重连）一直占着这一格，停止投屏才收起并清零。
        var live=LIVE_WATCH_STATES.indexOf(s)>=0;
        if(!live){
          clearControlNotice();
          keyboardOn=false;
          if(controlState==='self'){ controlState='unknown'; controlOwner=''; }
        }
        if(!live){
          encoderText='';
          uplinkBudget=null;
          uplinkBudgetObservedUs=0;
          uplinkBudgetEpoch='';
          retiredBudgetEpochs=[];
        }
        if(!watching) videoStats=null;
        renderQualityMeta();
        if(watching){
          setFullscreenQuality(fullscreenActive,!fullscreenActive);
        }
        renderControl();
        scheduleAdaptiveFrameRefresh();
      }
      function startWatchFlow(){
        if(!selectedDevice) { showToast('请先选择设备'); return; }
        if(selectedDevice.status==='disabled')return;
        // 新会话从正向开始，随后由自动摆正按设备方向调整（手动旋转基准一并解冻）。
        videoBox.classList.remove('rotated','rotated-180');
        manualRotationOffset=0;
        manualBaseRotation=null;
        if(window.ScrcpyGateV2&&typeof window.ScrcpyGateV2.setVideoRotation==='function') window.ScrcpyGateV2.setVideoRotation(0);
        if(displayController) displayController.setRotation(0);
        // 先进入「连接中」再算布局：这样画框会按投屏布局（含 16:9 兜底）一次到位，
        // 而不是先撑成整宽的 16:9 大框、等第一帧到了再缩回画面大小。
        setWatchState('connecting');
        syncVideoOrientation();
        var requestGeneration=++watchRequestGeneration;
        var requestDeviceId=selectedDevice.id;
        window.ScrcpyGateApi.configured('sessions.create',{method:'POST',body:{deviceId:requestDeviceId}}).then(function(payload){
          if(payload&&payload.stale) return;
          if(requestGeneration!==watchRequestGeneration || !selectedDevice || String(selectedDevice.id)!==String(requestDeviceId)){
            if(payload&&payload.viewer_token) return window.ScrcpyGateApi.configured('sessions.viewer.stop',{body:{deviceId:requestDeviceId,viewerToken:payload.viewer_token},method:'POST'}).catch(function(){});
            return;
          }
          currentSession=payload && (payload.session || payload.data || payload);
          // controller 是「持有者用户名 / self / other / free」的混合口径：这里统一走
          // snapshotControlState + 持有者名，别把用户名直接塞进 controlState（否则
          // 状态栏会显示成用户名、按钮判定也会错）。
          if(currentSession&&currentSession.controller){
            var ctrlRef=String(currentSession.controller);
            if(ctrlRef==='self'){ controlState='self'; controlOwner=currentMirrorUsername()||'我'; }
            else if(ctrlRef==='other'){ controlState='other'; }
            else if(ctrlRef==='free'){ controlState='free'; controlOwner=''; }
            else { noteControlOwner(ctrlRef); controlState=snapshotControlState(ctrlRef); }
            renderControl();
          }
        }).catch(function(error){ if(requestGeneration===watchRequestGeneration){ setWatchState('fail'); showToast(apiErrorText(error)); } });
      }
      function cancelCurrentWatch(){
        watchRequestGeneration++;
        if(fullscreenActive) exitFullscreen();
        var deviceId=selectedDevice&&selectedDevice.id;
        if(deviceId) delete recentlyWatchedDevices[String(deviceId)];
        var cancelledGeneration=watchRequestGeneration;
        currentSession=null;
        controlState='free';
        controlOwner='';
        setWatchState('idle');
        if(!deviceId) return;
        window.ScrcpyGateApi.configured('sessions.stop',{params:{deviceId:deviceId},method:'POST'}).catch(function(error){
          if(cancelledGeneration===watchRequestGeneration) showToast(apiErrorText(error));
        });
      }
      function suspendCurrentWatchForSwitch(){
        watchRequestGeneration++;
        if(fullscreenActive) exitFullscreen();
        var deviceId=selectedDevice&&selectedDevice.id;
        if(deviceId&&currentSession&&streamLive()) recentlyWatchedDevices[String(deviceId)]=Date.now()+SWITCH_RECONNECT_MS;
        if(window.ScrcpyGateV2&&typeof window.ScrcpyGateV2.suspendWatchForSwitch==='function'){
          window.ScrcpyGateV2.suspendWatchForSwitch();
        }else{
          cancelCurrentWatch();
          return;
        }
        currentSession=null;
        controlState='free';
        controlOwner='';
        setWatchState('idle');
      }

      document.getElementById('start-watch').addEventListener('click',startWatchFlow);
      watchBtn.addEventListener('click',function(){
        if(mirrorControlTools) mirrorControlTools.action('watch_toggle',{state:watchState});
        if(watchState==='playing'||watchState==='connecting'||watchState==='waiting'||watchState==='websocket'||watchState==='hello'||watchState==='keyframe'||watchState==='resuming'){
          cancelCurrentWatch();
          return;
        }
        startWatchFlow();
      });
      document.getElementById('cancel-watch').addEventListener('click',cancelCurrentWatch);
      /* 视图切换（管理员）与宫格刷新 */
      document.querySelectorAll('#view-switch [data-view]').forEach(function(btn){
        btn.addEventListener('click',function(){ setViewMode(btn.getAttribute('data-view')); });
      });
      var mgRefreshBtn=document.getElementById('mg-refresh');
      if(mgRefreshBtn){
        mgRefreshBtn.addEventListener('click',function(){
          if(mgRefreshBtn.disabled) return;
          var grid=ensureGridView();
          if(!grid) return;
          var status=document.getElementById('mg-refresh-status');
          mgRefreshBtn.disabled=true;
          mgRefreshBtn.setAttribute('aria-busy','true');
          status.hidden=false;
          status.dataset.tone='busy';
          status.textContent=tr('刷新中…');
          grid.refreshDevices(function(){ return loadMirrorDevices({fresh:true,propagate:true,silent:true}); }).then(function(result){
            status.dataset.tone=result.failed?'error':'success';
            status.textContent=tr(result.cancelled?'刷新已取消':result.failed?'部分状态不可用，请重试':'刷新完成');
          }).catch(function(error){
            status.dataset.tone='error';
            status.textContent=tr('刷新失败')+' · '+apiErrorText(error);
          }).finally(function(){
            mgRefreshBtn.disabled=false;
            mgRefreshBtn.removeAttribute('aria-busy');
          });
        });
      }
      var mgStartAllBtn=document.getElementById('mg-start-all');
      if(mgStartAllBtn){
        mgStartAllBtn.addEventListener('click',function(){
          var grid=ensureGridView();
          if(grid) grid.startAll();
        });
      }
      var mgStopAllBtn=document.getElementById('mg-stop-all');
      if(mgStopAllBtn){
        mgStopAllBtn.addEventListener('click',function(){
          var grid=ensureGridView();
          if(grid) grid.stopAll();
        });
      }
      var gridSettingsDialog=document.getElementById('mg-settings-dialog');
      var gridSettingsBackdrop=document.getElementById('mg-settings-backdrop');
      var gridSettingsTrigger=document.getElementById('mg-settings');
      var gridControls=document.getElementById('mg-controls');
      var gridCompactQuery=window.matchMedia('(max-width:767px), (pointer:coarse) and (max-height:500px)');
      function closeGridSettings(){
        if(!gridSettingsDialog) return;
        if(openGridMenu) openGridMenu.close();
        gridSettingsDialog.classList.remove('open');
        gridSettingsBackdrop.classList.remove('open');
        releasePanelFocus(gridSettingsDialog);
        gridSettingsDialog.setAttribute('aria-hidden','true');
        gridSettingsDialog.inert=true;
        gridSettingsBackdrop.setAttribute('aria-hidden','true');
      }
      function syncGridSettings(){
        if(!gridSettingsDialog||!gridControls) return;
        var wasOpen=gridSettingsDialog.classList.contains('open');
        closeGridSettings();
        var compact=gridCompactQuery.matches;
        gridSettingsTrigger.hidden=!compact;
        document.getElementById(compact?'mg-settings-body':'mg-controls-home').appendChild(gridControls);
        if(wasOpen&&!compact) gridControls.querySelector('input').focus({preventScroll:true});
      }
      gridSettingsTrigger.addEventListener('click',function(){
        rememberPanelOpener(gridSettingsDialog);
        gridSettingsDialog.classList.add('open');
        gridSettingsBackdrop.classList.add('open');
        gridSettingsDialog.setAttribute('aria-hidden','false');
        gridSettingsDialog.inert=false;
        gridSettingsBackdrop.setAttribute('aria-hidden','false');
        document.getElementById('mg-settings-close').focus();
      });
      document.getElementById('mg-settings-close').addEventListener('click',closeGridSettings);
      gridSettingsBackdrop.addEventListener('click',closeGridSettings);
      gridSettingsDialog.addEventListener('keydown',function(event){
        if(event.key==='Escape'&&!event.defaultPrevented&&!openGridMenu){ event.preventDefault(); closeGridSettings(); }
      });
      gridCompactQuery.addEventListener('change',syncGridSettings);
      syncGridSettings();
      if(window.ScrcpyGateI18n&&typeof window.ScrcpyGateI18n.on==='function'){
        window.ScrcpyGateI18n.on(function(){ if(gridView) gridView.render(deviceItems); });
      }
      /* 宫格画面缩放：滑块按百分比调格子宽度（100% = 300px），列数仍由宽度自适应。
         范围 40%–150%（默认 80%）：最小 120px，保留两个完整的触控按钮。 */
      var GRID_ZOOM_KEY='scrcpygate-grid-zoom';
      var GRID_ZOOM_BASE=300;
      var GRID_ZOOM_MIN=40;
      var GRID_ZOOM_MAX=150;
      var GRID_ZOOM_STEP=5;
      var GRID_ZOOM_DEFAULT=80;
      var gridZoomRange=document.getElementById('mg-zoom-range');
      var gridZoomValue=document.getElementById('mg-zoom-value');
      function clampGridZoom(value){
        var pct=Number(value);
        if(!isFinite(pct)) pct=GRID_ZOOM_DEFAULT;
        pct=Math.round(pct/GRID_ZOOM_STEP)*GRID_ZOOM_STEP;
        return Math.min(GRID_ZOOM_MAX,Math.max(GRID_ZOOM_MIN,pct));
      }
      function gridZoomPx(pct){ return Math.round(GRID_ZOOM_BASE*clampGridZoom(pct)/100); }
      function savedGridZoom(){
        try{
          var saved=localStorage.getItem(GRID_ZOOM_KEY);
          if(saved!==null&&saved!==''){
            var savedNumber=Number(saved);
            // 旧版本存的是像素值（>200），按 300px=100% 换算后沿用。
            if(isFinite(savedNumber)) return clampGridZoom(savedNumber>GRID_ZOOM_MAX?savedNumber/GRID_ZOOM_BASE*100:savedNumber);
          }
        }catch(e){}
        return GRID_ZOOM_DEFAULT;
      }
      function applyGridZoom(pct){
        var value=clampGridZoom(pct);
        var host=document.getElementById('mg-grid');
        if(host) host.style.setProperty('--mg-tile-min',gridZoomPx(value)+'px');
        if(gridView) gridView.syncTileWidths();
        if(gridZoomRange&&Number(gridZoomRange.value)!==value) gridZoomRange.value=String(value);
        refreshGridZoomLabel();
        return value;
      }
      // 卡片仅在超过容器宽度时受限；较高的卡片通过宫格滚动查看。
      function refreshGridZoomLabel(){
        if(!gridZoomValue) return;
        var value=clampGridZoom(gridZoomRange?gridZoomRange.value:savedGridZoom());
        var info=gridView&&typeof gridView.tileWidth==='function'?gridView.tileWidth():null;
        var requested=gridZoomPx(value);
        var effective=info&&info.effective?Number(info.effective):requested;
        gridZoomValue.textContent=Math.abs(effective-requested)>1
          ?(value+'%'+tr('（实际 {0}px）').replace('{0}',effective))
          :(value+'%');
        if(gridZoomValue.title!==undefined){
          gridZoomValue.title=tr(effective<requested-1
            ?'当前卡片宽 {0}px（受可用宽度限制，滑块请求 {1}px）'
            :'当前卡片宽 {0}px').replace('{0}',effective).replace('{1}',requested);
        }
      }
      if(gridZoomRange){
        gridZoomRange.addEventListener('input',function(){ applyGridZoom(gridZoomRange.value); });
        gridZoomRange.addEventListener('change',function(){
          var size=applyGridZoom(gridZoomRange.value);
          try{ localStorage.setItem(GRID_ZOOM_KEY,String(size)); }catch(e){}
        });
      }
      applyGridZoom(savedGridZoom());
      /* 宫格截图设置：帧率（记在本浏览器）。同时显示数量固定 12 路、坑位固定 12 个，
         不再让管理员选择 —— 上限与服务端每用户视频连接上限一致（MAX_VIDEO_CONNECTIONS_PER_USER）。 */
      var GRID_FPS_KEY='scrcpygate-grid-fps';
      var GRID_FPS_VALUES=[1,2,5,10];
      var GRID_MAX_LIVE=12;
      var GRID_SLOT_COUNT=12;
      var pendingGridFps=1;
      var openGridMenu=null;
      function pickGridValue(options,value,fallback){
        var next=Number(value);
        for(var i=0;i<options.length;i++){ if(options[i]===next) return next; }
        return fallback;
      }
      function savedGridNumber(key,options,fallback){
        try{ return pickGridValue(options,localStorage.getItem(key),fallback); }catch(e){ return fallback; }
      }
      /* 自定义下拉菜单：原生 select 的弹出层由系统绘制（深色下是刺眼的白底），
         这里用按钮 + 菜单复刻 Apple 风格的浮层（圆角、发丝边、柔和阴影、勾选态）。 */
      function mgCreateMenu(config){
        var wrap=document.getElementById(config.wrap);
        var trigger=document.getElementById(config.trigger);
        var menu=document.getElementById(config.menu);
        var valueEl=document.getElementById(config.value);
        if(!wrap||!trigger||!menu) return null;
        var items=Array.prototype.slice.call(menu.querySelectorAll('[data-value]'));
        menu.inert=true;
        var api={
          value:null,
          set:function(value,notify){
            var next=String(value);
            api.value=next;
            var label=next;
            items.forEach(function(item){
              var on=item.getAttribute('data-value')===next;
              item.setAttribute('aria-checked',on?'true':'false');
              if(on) label=(item.querySelector('span')||item).textContent.trim();
            });
            if(valueEl) valueEl.textContent=label;
            if(notify&&typeof config.onChange==='function') config.onChange(Number(next),next);
            return Number(next);
          },
          close:function(){
            if(!menu.classList.contains('open')) return;
            menu.classList.remove('open');
            if(menu.contains(document.activeElement)) trigger.focus({preventScroll:true});
            menu.inert=true;
            trigger.setAttribute('aria-expanded','false');
            if(openGridMenu===api) openGridMenu=null;
          },
          open:function(){
            if(openGridMenu&&openGridMenu!==api) openGridMenu.close();
            menu.classList.add('open');
            menu.inert=false;
            trigger.setAttribute('aria-expanded','true');
            openGridMenu=api;
            var checked=items.filter(function(item){ return item.getAttribute('aria-checked')==='true'; })[0];
            (checked||items[0]).focus();
          },
          toggle:function(){ if(menu.classList.contains('open')) api.close(); else api.open(); }
        };
        trigger.addEventListener('click',function(){ api.toggle(); });
        trigger.addEventListener('keydown',function(e){
          if(e.key==='ArrowDown'||e.key==='ArrowUp'){ e.preventDefault(); api.open(); }
        });
        menu.addEventListener('keydown',function(e){
          if(e.key==='Escape'){ e.preventDefault(); api.close(); trigger.focus(); return; }
          if(['ArrowDown','ArrowUp','Home','End'].indexOf(e.key)<0) return;
          e.preventDefault();
          var current=items.indexOf(document.activeElement);
          var next=current;
          if(e.key==='ArrowDown') next=current<0?0:(current+1)%items.length;
          else if(e.key==='ArrowUp') next=current<=0?items.length-1:current-1;
          else if(e.key==='Home') next=0;
          else if(e.key==='End') next=items.length-1;
          items[next].focus();
        });
        items.forEach(function(item){
          item.addEventListener('click',function(){
            api.set(item.getAttribute('data-value'),true);
            api.close();
            trigger.focus();
          });
        });
        api.set(config.initial,false);
        return api;
      }
      document.addEventListener('pointerdown',function(e){
        if(!openGridMenu) return;
        if(e.target&&e.target.closest&&e.target.closest('.mg-menu-wrap')) return;
        openGridMenu.close();
      });
      window.addEventListener('resize',function(){ if(openGridMenu) openGridMenu.close(); });
      var gridFpsMenu=mgCreateMenu({
        wrap:'mg-fps', trigger:'mg-fps-trigger', menu:'mg-fps-menu', value:'mg-fps-value',
        initial:savedGridNumber(GRID_FPS_KEY,GRID_FPS_VALUES,GRID_FPS_VALUES[0]),
        onChange:function(next){
          applyGridFps(next);
          try{ localStorage.setItem(GRID_FPS_KEY,String(next)); }catch(e){}
          if(gridView&&gridView.liveCount()>0){ gridView.refreshAll(); showToast('截图帧率已改为 '+next+' fps，正在重新开始截图'); }
        }
      });
      function applyGridFps(value){
        var next=pickGridValue(GRID_FPS_VALUES,value,GRID_FPS_VALUES[0]);
        pendingGridFps=next;
        if(gridView) gridView.setThumbnailFps(next);
        return next;
      }
      /* 宫格画面方向：统一竖屏（默认，所有格子 9:16）/ 跟随设备（横屏设备=横格）。 */
      var GRID_ORIENTATION_KEY='scrcpygate-grid-orientation';
      var GRID_ORIENTATION_VALUES=['portrait','device'];
      var pendingGridOrientation='portrait';
      function pickGridOrientation(value){
        var next=String(value==null?'':value);
        for(var i=0;i<GRID_ORIENTATION_VALUES.length;i++){ if(GRID_ORIENTATION_VALUES[i]===next) return next; }
        return GRID_ORIENTATION_VALUES[0];
      }
      function savedGridOrientation(){
        try{ return pickGridOrientation(localStorage.getItem(GRID_ORIENTATION_KEY)); }catch(e){ return GRID_ORIENTATION_VALUES[0]; }
      }
      function applyGridOrientation(value){
        var next=pickGridOrientation(value);
        pendingGridOrientation=next;
        if(gridView) gridView.setOrientation(next);
        return next;
      }
      var gridOrientationMenu=mgCreateMenu({
        wrap:'mg-orientation', trigger:'mg-orientation-trigger', menu:'mg-orientation-menu', value:'mg-orientation-value',
        initial:savedGridOrientation(),
        onChange:function(_numeric,raw){
          var next=applyGridOrientation(raw);
          try{ localStorage.setItem(GRID_ORIENTATION_KEY,next); }catch(e){}
        }
      });
      applyGridOrientation(gridOrientationMenu?gridOrientationMenu.value:GRID_ORIENTATION_VALUES[0]);
      applyGridFps(gridFpsMenu?gridFpsMenu.value:GRID_FPS_VALUES[0]);
      var addDeviceBtn=document.getElementById('mg-add-device');
      if(addDeviceBtn){
        addDeviceBtn.addEventListener('click',function(){ addAdbDevice(); });
      }
      if(window.lucide) lucide.createIcons();
      document.getElementById('cancel-watch2').addEventListener('click',cancelCurrentWatch);
      document.getElementById('resume-retry').addEventListener('click',startWatchFlow);
      document.getElementById('offline-retry').addEventListener('click',startWatchFlow);
      document.getElementById('offline-pick').addEventListener('click',function(){
        // Let the outside-click handler finish before opening the mobile drawer.
        requestAnimationFrame(function(){
          var closed=drawerMode.matches ? !document.body.classList.contains('sg-mobile-nav') : sidebar.classList.contains('is-collapsed');
          if(closed) expandSidebar.click();
          requestAnimationFrame(function(){
            var item=deviceList.querySelector('[data-device-id]:not(.selected)') || deviceList.querySelector('[data-device-id]');
            if(item)item.focus();
          });
        });
      });
      document.getElementById('fail-retry').addEventListener('click',startWatchFlow);
      document.getElementById('fail-log').addEventListener('click',function(){
        var params=[];
        if(currentSession && currentSession.id) params.push('sessionId='+encodeURIComponent(currentSession.id));
        if(selectedDevice && selectedDevice.id) params.push('deviceId='+encodeURIComponent(selectedDevice.id));
        window.location.href='/logs'+(params.length?'?'+params.join('&'):'');
      });
      // 视频管道生命周期(adapter 派发):断线进入"正在恢复",重连成功回到观看,彻底失败进入失败态。
      ['scrcpygate:videodrop','scrcpygate:videoopen','scrcpygate:videohello','scrcpygate:videokeyframe','scrcpygate:videoplaying','scrcpygate:videofailed'].forEach(function(name){
        document.addEventListener(name,function(){
          if(name==='scrcpygate:videodrop'){ fullscreenRequest=null; if(watchState==='playing'||watchState==='keyframe'||watchState==='hello') setWatchState('resuming'); }
          else if(name==='scrcpygate:videoopen'){ if(watchState==='connecting'||watchState==='resuming') setWatchState('websocket'); }
          else if(name==='scrcpygate:videohello'){ if(watchState==='websocket'||watchState==='connecting') setWatchState('hello'); syncVideoOrientation(); }
          else if(name==='scrcpygate:videokeyframe'){ if(watchState==='hello'||watchState==='websocket'||watchState==='resuming') setWatchState('keyframe'); }
          else if(name==='scrcpygate:videoplaying'){ if(watchState==='keyframe'||watchState==='hello'||watchState==='websocket'||watchState==='resuming') setWatchState('playing'); else renderQualityMeta(); syncVideoOrientation(); renderControl(); autoAcquireControlOnWatch(); autoAcquireControlOnFullscreen(); }
          else if(name==='scrcpygate:videofailed'){ if(watchState!=='idle'&&watchState!=='fail') setWatchState('fail'); }
        });
      });
      document.addEventListener('scrcpygate:quality',function(event){
        var detail=event&&event.detail||{};
        if(!selectedDevice||String(detail.deviceId||'')!==String(selectedDevice.id)||!streamLive()) return;
        encoderText=encoderSummary(detail);
        setUplinkBudget(detail.encoder&&detail.encoder.auto_budget,detail.autoBudgetObservedUs,
          detail.autoBudgetEpoch,detail.budgetHandshake);
        if(detail.meta) qualityMetaBase=String(detail.meta);
        qualityTargetMbps=detail.targetMbps;
        var nameEl=document.getElementById('mirror-quality-name');
        if(nameEl&&detail.name) nameEl.textContent=String(detail.name);
        renderQualityMeta();
      });
      document.addEventListener('scrcpygate:videostats',function(event){
        var detail=event&&event.detail||{};
        if(!selectedDevice||String(detail.deviceId||'')!==String(selectedDevice.id)||!streamLive()) return;
        videoStats=detail;
        renderQualityMeta();
      });
      var resumeButton=document.getElementById('viewer-resume');
      document.addEventListener('scrcpygate:viewer-countdown',function(event){
        var detail=event.detail;
        var host=detail.grid?document.getElementById('mirror-grid'):warningHome;
        if(cdBanner.parentNode!==host) host.appendChild(cdBanner);
        cdBannerText.textContent=detail.text;
        resumeButton.hidden=detail.mode!=='idle';
        document.getElementById('viewer-stop-now').hidden=detail.grid && detail.mode==='limit';
        cdBanner.classList.add('show');
      });
      document.addEventListener('scrcpygate:viewer-stop-cancelled',function(){
        cdBanner.classList.remove('show');
      });
      document.addEventListener('scrcpygate:control-idle',function(){
        showToast(tr('长时间未控制设备，已释放控制权'));
      });
      resumeButton.addEventListener('click',function(){ window.ViewerPolicy.resume(); });
      document.getElementById('viewer-stop-now').addEventListener('click',function(){ window.ViewerPolicy.stop('manual'); });
      document.addEventListener('scrcpygate:viewer-stopped',function(event){
        var detail=event&&event.detail||{};
        watchRequestGeneration++;
        currentSession=null;
        controlState='free';
        if(fullscreenActive) exitFullscreen();
        setWatchState(detail.reason==='auth_invalid'?'fail':'idle');
        if(detail.mode && detail.mode!=='manual' && selectedDevice){
          delete recentlyWatchedDevices[String(selectedDevice.id)];
          var idleOverlay=document.querySelector('.conn-overlay[data-cstate="idle"]');
          idleOverlay.querySelector('h2').textContent=tr('已自动停止观看');
          idleOverlay.querySelector('p').textContent=tr(window.ViewerPolicy.labels[detail.mode]);
        }
      });
      document.addEventListener('scrcpygate:account-expired',function(){
        showToast(tr('账户已到期：投屏与 ALAS 已停用，请联系管理员续期'));
      });
      document.addEventListener('scrcpygate:auth-invalid',function(){
        watchRequestGeneration++;
        currentSession=null;
        controlState='free';
        if(fullscreenActive) exitFullscreen();
        setWatchState('fail');
      });
      document.addEventListener('scrcpygate:viewers',function(event){
        var detail=event&&event.detail||{};
        if(!selectedDevice || String(detail.deviceId||'')!==String(selectedDevice.id||'')) return;
        var count=Number(detail.count);
        document.getElementById('mirror-viewers').textContent=isFinite(count)?String(Math.max(0,count)):'—';
        var session=detail.session||{};
        var lock=session.control_lock||null;
        // 服务端快照是权威：快照里没有 lock（或 lock 是别人）就不能继续显示「我有控制权」。
        // 旧代码在「没有 lock」时保留 self，导致画面重连后按钮显示有控制权但指令全被丢弃。
        if(lock&&lock.username){
          noteControlOwner(lock.username);
          controlState=snapshotControlState(lock.username);
        }else if(watchState==='playing'){
          controlOwner='';
          controlState='free';
        }
        renderControl();
      });
      document.addEventListener('scrcpygate:session-stopped',function(event){
        var detail=event&&event.detail||{};
        if(selectedDevice && detail.deviceId && String(detail.deviceId)!==String(selectedDevice.id)) return;
        if(fullscreenActive) exitFullscreen();
        currentSession=null;
        controlState='free';
        controlOwner='';
        setWatchState('idle');
        document.getElementById('mirror-viewers').textContent='0';
      });
      document.addEventListener('scrcpygate:logout-failed',function(){ showToast('退出失败，请重试'); });
      document.addEventListener('scrcpygate:controlerror',function(event){
        var detail=event&&event.detail||{};
        showToast(detail.message||'控制指令发送失败');
      });
      document.addEventListener('scrcpygate:controlstate',function(event){
        var detail=event&&event.detail||{};
        // A delayed event from the previous control socket must never change
        // control ownership for the newly selected device.
        if(!selectedDevice||!detail.deviceId||String(detail.deviceId)!==String(selectedDevice.id)) return;
        var active=!!(event&&event.detail&&event.detail.active);
        var owner=event&&event.detail&&event.detail.owner?String(event.detail.owner):'';
        if(active){ controlState='self'; controlOwner=currentMirrorUsername()||'我'; clearControlNotice(); }
        else controlState=owner?'other':'free';
        if(owner) noteControlOwner(owner);
        else if(controlState==='free') controlOwner='';
        renderControl();
      });
      function clearControlNotice(){
        var notice=document.getElementById('control-loss-notice');
        if(notice) notice.hidden=true;
      }
      document.addEventListener('scrcpygate:control-lost',function(event){
        var detail=event.detail||{};
        if(!selectedDevice||String(detail.deviceId)!==String(selectedDevice.id)||!streamLive()) return;
        var message=detail.owner===currentMirrorUsername()
          ?tr('控制权已被此账号的另一端接管，当前仍可观看。')
          :tr('控制权已被 {0} 接管，当前仍可观看。').replace('{0}',detail.owner||tr('其他用户'));
        var notice=document.getElementById('control-loss-notice');
        notice.hidden=false;
        document.getElementById('control-loss-text').textContent=message;
        setFullscreenDockHidden(false);
      });
      document.getElementById('control-loss-dismiss').addEventListener('click',clearControlNotice);
      document.addEventListener('scrcpygate:viewer-stopped',clearControlNotice);
      document.addEventListener('scrcpygate:session-stopped',clearControlNotice);
      function takeoverSetStatus(message,isError){
        if(!takeoverStatus) return;
        takeoverStatus.textContent=message ? tr(message) : '';
        takeoverStatus.hidden=!message;
        takeoverStatus.classList.toggle('error',!!isError);
      }
      function takeoverFocusables(){
        if(!takeoverDialog) return [];
        return Array.prototype.slice.call(takeoverDialog.querySelectorAll('button:not([disabled]),a[href],input:not([disabled]),select:not([disabled]),textarea:not([disabled]),[tabindex]:not([tabindex="-1"])')).filter(function(el){ return !el.hidden && el.offsetParent!==null; });
      }
      function takeoverOpen(){
        if(!takeoverLayer||!takeoverDialog||takeoverBusy) return;
        takeoverReturnFocus=document.activeElement;
        closeFixedPops();
        vpClose();
        apClose();
        upClose();
        takeoverSetStatus('',false);
        if(takeoverConfirmBtn){ takeoverConfirmBtn.disabled=false; takeoverConfirmBtn.removeAttribute('aria-busy'); }
        takeoverLayer.classList.add('open');
        takeoverDialog.classList.add('open');
        takeoverLayer.setAttribute('aria-hidden','false');
        takeoverDialog.setAttribute('aria-hidden','false');
        takeoverDialog.removeAttribute('inert');
        document.body.classList.remove('sg-mobile-nav');
        var mobileScrim=document.getElementById('mobile-scrim');
        if(mobileScrim){ mobileScrim.classList.remove('open'); mobileScrim.setAttribute('aria-hidden','true'); }
        if(window.lucide) lucide.createIcons();
        if(takeoverCancelBtn) takeoverCancelBtn.focus();
      }
      function takeoverClose(){
        if(!takeoverLayer||!takeoverDialog||takeoverBusy) return;
        takeoverLayer.classList.remove('open');
        takeoverDialog.classList.remove('open');
        takeoverLayer.setAttribute('aria-hidden','true');
        takeoverDialog.setAttribute('aria-hidden','true');
        takeoverDialog.setAttribute('inert','');
        takeoverSetStatus('',false);
        if(takeoverConfirmBtn){ takeoverConfirmBtn.disabled=false; takeoverConfirmBtn.removeAttribute('aria-busy'); }
        var returnFocus=takeoverReturnFocus;
        takeoverReturnFocus=null;
        if(returnFocus && document.contains(returnFocus) && typeof returnFocus.focus==='function') returnFocus.focus();
      }
      function takeoverSubmit(){
        if(takeoverBusy) return;
        if(watchState!=='playing'||controlState!=='other'){ takeoverClose(); return; }
        takeoverBusy=true;
        if(takeoverConfirmBtn){ takeoverConfirmBtn.disabled=true; takeoverConfirmBtn.setAttribute('aria-busy','true'); }
        takeoverSetStatus('正在接管控制…',false);
        controlRequest('sessions.control.takeover').then(function(payload){
          var d=payload && (payload.session || payload.data || payload) || {};
          if(String(d.controller||'')!=='self') throw new Error('控制权接管失败');
          takeoverBusy=false;
          takeoverClose();
          showToast('控制权已接管');
        }).catch(function(error){
          var message=apiErrorText(error);
          takeoverBusy=false;
          if(takeoverConfirmBtn){ takeoverConfirmBtn.disabled=false; takeoverConfirmBtn.removeAttribute('aria-busy'); }
          takeoverSetStatus(message,true);
          showToast(message);
          if(takeoverConfirmBtn) takeoverConfirmBtn.focus();
        });
      }

      /* ---------- 文本输入（中文 / 表情走设备剪贴板粘贴） ---------- */
      var textSendComposing=false;
      var textSendCompositionTimer=null;
      function textSendSetStatus(message,isError){
        if(!textSendStatus) return;
        textSendStatus.textContent=message ? tr(message) : '';
        textSendStatus.hidden=!message;
        textSendStatus.classList.toggle('error',!!isError);
      }
      function textSendFocusables(){
        if(!textSendDialog) return [];
        return Array.prototype.slice.call(textSendDialog.querySelectorAll('button:not([disabled]),textarea:not([disabled]),select:not([disabled]),[tabindex]:not([tabindex="-1"])')).filter(function(el){ return !el.hidden && el.offsetParent!==null; });
      }
      function textSendRestoreFocus(){
        var candidates=[textSendReturnFocus,document.getElementById('cb-more-btn'),document.getElementById('sg-raw-v2-video'),document.getElementById('raw-v2-surface')];
        textSendReturnFocus=null;
        for(var i=0;i<candidates.length;i++){
          var node=candidates[i];
          if(!node||!document.contains(node)||typeof node.focus!=='function'||node.disabled||node.hidden) continue;
          try{ node.focus({preventScroll:true}); }catch(e){ try{ node.focus(); }catch(_){} }
          if(document.activeElement===node) return;
        }
      }
      function textSendOpen(){
        if(!textSendLayer||!textSendDialog||!workbenchFeatureEnabled('text_input')) return;
        if(textSendDialog.classList.contains('open')) return;
        textSendReturnFocus=document.activeElement;
        closeFixedPops();
        vpClose();
        apClose();
        upClose();
        textSendSetStatus('',false);
        syncKeyboardInputMode();
        textSendLayer.classList.add('open');
        textSendDialog.classList.add('open');
        textSendLayer.setAttribute('aria-hidden','false');
        textSendDialog.setAttribute('aria-hidden','false');
        textSendDialog.removeAttribute('inert');
        if(window.lucide) lucide.createIcons();
        if(textSendField) textSendField.focus();
      }
      function textSendClose(){
        if(!textSendLayer||!textSendDialog||textSendBusy) return;
        if(!textSendDialog.classList.contains('open')) return;
        textSendLayer.classList.remove('open');
        textSendDialog.classList.remove('open');
        textSendLayer.setAttribute('aria-hidden','true');
        textSendDialog.setAttribute('aria-hidden','true');
        textSendDialog.setAttribute('inert','');
        textSendSetStatus('',false);
        if(textSendField) textSendField.value='';
        if(textSendCompositionTimer!==null) window.clearTimeout(textSendCompositionTimer);
        textSendCompositionTimer=null;
        textSendComposing=false;
        textSendRestoreFocus();
      }
      function textSendSubmit(){
        if(textSendBusy||textSendComposing||!workbenchFeatureEnabled('text_input')) return;
        if(watchState!=='playing'||controlState!=='self'||!currentSession){ showToast('请先获取控制权'); return; }
        var text=textSendField ? String(textSendField.value||'') : '';
        if(!text){ textSendSetStatus('请输入要发送的文本',true); if(textSendField) textSendField.focus(); return; }
        textSendBusy=true;
        if(textSendConfirmBtn){ textSendConfirmBtn.disabled=true; textSendConfirmBtn.setAttribute('aria-busy','true'); }
        textSendSetStatus('正在发送…',false);
        sessionAction('send_text','文本已发送到控制通道，请确认设备输入结果',{text:text}).then(function(){
          textSendBusy=false;
          if(textSendConfirmBtn){ textSendConfirmBtn.disabled=false; textSendConfirmBtn.removeAttribute('aria-busy'); }
          textSendSetStatus('',false);
          if(textSendField) textSendField.value='';
          textSendClose();
        },function(error){
          textSendBusy=false;
          if(textSendConfirmBtn){ textSendConfirmBtn.disabled=false; textSendConfirmBtn.removeAttribute('aria-busy'); }
          textSendSetStatus(apiErrorText(error),true);
          if(textSendField) textSendField.focus();
        });
      }
      if(popText) popText.addEventListener('click',function(){ closeMoreMenu(false); textSendOpen(); });
      if(textSendCloseBtn) textSendCloseBtn.addEventListener('click',textSendClose);
      if(textSendCancelBtn) textSendCancelBtn.addEventListener('click',textSendClose);
      if(textSendScrim) textSendScrim.addEventListener('click',textSendClose);
      if(textSendConfirmBtn) textSendConfirmBtn.addEventListener('click',textSendSubmit);
      if(textSendField){
        textSendField.addEventListener('compositionstart',function(){
          if(textSendCompositionTimer!==null) window.clearTimeout(textSendCompositionTimer);
          textSendCompositionTimer=null;
          textSendComposing=true;
        });
        textSendField.addEventListener('compositionend',function(){
          // Keep the candidate-confirming Enter out of the submit path.
          textSendCompositionTimer=window.setTimeout(function(){
            textSendCompositionTimer=null;
            textSendComposing=false;
          },0);
        });
      }
      if(textSendField) textSendField.addEventListener('keydown',function(e){
        if(e.key!=='Enter'||e.shiftKey||e.isComposing||e.keyCode===229||textSendComposing) return;
        e.preventDefault();
        textSendSubmit();
      });
      if(textSendDialog) textSendDialog.addEventListener('keydown',function(e){
        if(e.key!=='Tab') return;
        var items=textSendFocusables();
        if(!items.length){ e.preventDefault(); return; }
        var first=items[0];
        var last=items[items.length-1];
        if(e.shiftKey&&document.activeElement===first){ e.preventDefault(); last.focus(); }
        else if(!e.shiftKey&&document.activeElement===last){ e.preventDefault(); first.focus(); }
      });
      /* i18n 引擎整体跳过 TEXTAREA（保护用户输入），所以文本框自己的 placeholder 与
         aria-label 必须由页面按当前语言写入，并在切换语言时重写。 */
      var TEXT_SEND_PLACEHOLDER='用系统输入法打字或粘贴，回车发送';
      var TEXT_SEND_FIELD_LABEL='要发送到设备的文本';
      function syncKeyboardInputMode(){
        if(!keyboardInputMode) return;
        var mode=window.ScrcpyGateV2&&ScrcpyGateV2.state.keyboardInputMode==='device'?'device':'local';
        keyboardInputMode.value=mode;
        keyboardInputMode.querySelector('option[value="device"]').disabled=!window.matchMedia('(hover: hover) and (pointer: fine)').matches;
        if(keyboardInputHint) keyboardInputHint.textContent=tr(mode==='device'
          ?'关闭此窗口后点击投屏，用电脑英文键盘输入拼音，在手机端选词。手机需启用兼容的输入法；下方文本框仍按整段文本发送。'
          :'本机选好中文后发送；手机输入框需支持粘贴。');
      }
      if(keyboardInputMode) keyboardInputMode.addEventListener('change',function(){
        keyboardInputMode.disabled=true;
        sessionAction('keyboard_input_mode','键盘输入方式已切换',{mode:keyboardInputMode.value}).then(function(){
          textSendSetStatus('',false);
        },function(error){ textSendSetStatus(apiErrorText(error),true); }).finally(function(){
          keyboardInputMode.disabled=false;
          syncKeyboardInputMode();
        });
      });
      function applyTextSendI18n(){
        if(!textSendField) return;
        textSendField.setAttribute('placeholder',tr(TEXT_SEND_PLACEHOLDER));
        textSendField.setAttribute('aria-label',tr(TEXT_SEND_FIELD_LABEL));
        syncKeyboardInputMode();
      }
      applyTextSendI18n();
      if(window.ScrcpyGateI18n&&typeof window.ScrcpyGateI18n.on==='function') window.ScrcpyGateI18n.on(applyTextSendI18n);

      /* ---------- 控制权 ---------- */
      function applyControlResult(endpoint,payload){
        var d=payload && (payload.session || payload.data || payload) || {};
        if(endpoint.indexOf('release')>=0){
          controlState='free';
        }else{
          var controller=String(d.controller||'');
          controlState=selfHoldsControl()?'self':(controller==='other'?'other':'free');
        }
        if(controlState==='self') controlOwner=currentMirrorUsername();
        else if(controlState==='free') controlOwner='';
        renderControl();
        return payload;
      }
      function controlRequest(endpoint,onlyIfFree){
        if(controlBusy) return Promise.resolve(null);
        if(!currentSession || watchState!=='playing') return Promise.reject(new Error('请先开始观看会话'));
        var generation=watchRequestGeneration;
        var deviceId=selectedDevice&&selectedDevice.id;
        var sessionId=currentSession.id;
        controlBusy=true;
        renderControl();
        return Promise.resolve().then(function(){
          if(generation!==watchRequestGeneration) return null;
          if(onlyIfFree && (!watchingNow()||!canControlNow()||controlState!=='free'||selfHoldsControl())) return null;
          return window.ScrcpyGateApi.configured(endpoint,{
            params:{id:sessionId,deviceId:deviceId,onlyIfFree:onlyIfFree===true},method:'POST'
          });
        }).then(function(payload){
          if(!payload||generation!==watchRequestGeneration||!selectedDevice||deviceId!==selectedDevice.id) return payload;
          return applyControlResult(endpoint,payload);
        }).then(function(payload){
          controlBusy=false;
          renderControl();
          return payload;
        },function(error){
          controlBusy=false;
          renderControl();
          throw error;
        });
      }
      acquireBtn.addEventListener('click',function(){
        if(watchState!=='playing') return;
        // 只有观看权限：控制通道一定会被服务端拒（4403），直接给明确原因。
        if(!canControlNow()){ showToast('没有该设备的控制权限，请联系管理员授权'); return; }
        if(mirrorControlTools) mirrorControlTools.action('control_toggle',{state:controlState});
        if(controlState==='other'){
          takeoverOpen();
          return;
        }
        controlRequest(controlState==='self'?'sessions.control.release':'sessions.control.acquire').catch(function(error){ showToast(apiErrorText(error)); });
      });
      if(takeoverCloseBtn) takeoverCloseBtn.addEventListener('click',takeoverClose);
      if(takeoverCancelBtn) takeoverCancelBtn.addEventListener('click',takeoverClose);
      if(takeoverScrim) takeoverScrim.addEventListener('click',takeoverClose);
      if(takeoverConfirmBtn) takeoverConfirmBtn.addEventListener('click',takeoverSubmit);
      if(takeoverDialog) takeoverDialog.addEventListener('keydown',function(e){
        if(e.key!=='Tab') return;
        var items=takeoverFocusables();
        if(!items.length){ e.preventDefault(); return; }
        var first=items[0];
        var last=items[items.length-1];
        if(e.shiftKey&&document.activeElement===first){ e.preventDefault(); last.focus(); }
        else if(!e.shiftKey&&document.activeElement===last){ e.preventDefault(); first.focus(); }
      });

      /* ---------- 安卓导航键 ---------- */
      document.addEventListener('scrcpygate:keyboard',function(event){
        var detail=event&&event.detail||{};
        // Keyboard state is device-scoped. Missing IDs are stale/legacy
        // notifications and must not overwrite the current device state.
        if(!selectedDevice||!detail.deviceId||String(detail.deviceId)!==String(selectedDevice.id)) return;
        keyboardOn=detail.active===true;
        renderControl();
        syncKeyboardViewport();
      });
      function sendNavigationAction(action){
        if(navBusy || !currentSession || watchState!=='playing' || controlState!=='self') return Promise.resolve(null);
        var deviceId=selectedDevice&&selectedDevice.id;
        var sessionId=currentSession.id;
        var generation=watchRequestGeneration;
        if(mirrorControlTools) mirrorControlTools.action('navigation',{action:action});
        navBusy=true;
        renderControl();
        return Promise.resolve().then(function(){
          if(generation!==watchRequestGeneration||!selectedDevice||selectedDevice.id!==deviceId) throw new Error('控制设备已变化，请重新获取控制权');
          return window.ScrcpyGateApi.configured('sessions.action',{params:{id:sessionId},method:'POST',body:{action:action,deviceId:deviceId}});
        }).then(function(payload){
          showToast('操作已发送');
          return payload;
        },function(error){
          showToast(apiErrorText(error));
          throw error;
        }).then(function(payload){
          navBusy=false;
          renderControl();
          return payload;
        },function(error){
          navBusy=false;
          renderControl();
          throw error;
        });
      }
      ['back','home','tasks'].forEach(function(action){ document.getElementById('cb-'+action).addEventListener('click',function(){ sendNavigationAction(action).catch(function(){}); }); });

      /* ---------- 更多菜单：全屏、旋转和键盘 ---------- */
      var cbPop=document.getElementById('cb-pop');
      if(cbPop && cbPop.parentElement) document.body.appendChild(cbPop);

      function fullscreenSourceSize(detail){
        var width=Number(detail&&detail.width)||0;
        var height=Number(detail&&detail.height)||0;
        if(detail&&detail.authoritative===false){ width=0; height=0; }
        var v2=window.ScrcpyGateV2;
        if(!(width>0&&height>0)&&v2&&v2.state){
          if(v2.state.videoDimensionsAuthoritative){
            width=Number(v2.state.videoWidth)||0;
            height=Number(v2.state.videoHeight)||0;
          }
          if(!(width>0&&height>0)&&v2.state.videoEl){
            width=Number(v2.state.videoEl.videoWidth)||0;
            height=Number(v2.state.videoEl.videoHeight)||0;
          }
        }
        return {width:width,height:height};
      }
      function refreshVideoLayout(){
        // 旋转后自适应画框会改变面板尺寸；必须让适配器按新容器重新计算画面尺寸，
        // 否则画面会停留在按旧容器算出的尺寸（黑屏中间一个小框）。
        var v2=window.ScrcpyGateV2;
        if(v2&&typeof v2.refreshVideoLayout==='function') v2.refreshVideoLayout();
      }
      function clearAdaptiveVideoFrame(){
        if(!mirrorPanel) return;
        mirrorPanel.classList.remove('video-frame-adaptive');
        mirrorPanel.style.removeProperty('width');
        mirrorPanel.style.removeProperty('height');
        mirrorPanel.style.removeProperty('max-width');
        mirrorPanel.style.removeProperty('max-height');
        mirrorPanel.style.removeProperty('flex');
        mirrorPanel.style.removeProperty('--mirror-frame-gutter');
        mirrorPanel.style.removeProperty('--mirror-surface-radius');
        refreshVideoLayout();
      }
      /* 手机上「媒体查询」比窗口宽度更可靠：横竖屏切换时 innerWidth 已经变了。 */
      function narrowViewport(){
        try{
          if(window.matchMedia&&window.matchMedia('(max-width:640px)').matches) return true;
        }catch(e){}
        return (Number(window.innerWidth)||0)<=640;
      }
      var layoutPressure=false;
      var layoutChromeRevealed=false;
      function adaptiveVideoFrameBounds(expanded){
        if(!workspace) return {width:0,height:0};
        // Measure only the parent and fixed chrome, never the fitted frame.
        // This keeps repeated resize/rotation passes idempotent.
        var style=window.getComputedStyle(workspace);
        var width=workspace.clientWidth-(parseFloat(style.paddingLeft)||0)-(parseFloat(style.paddingRight)||0);
        var height=workspace.clientHeight-(parseFloat(style.paddingTop)||0)-(parseFloat(style.paddingBottom)||0);
        if(!fullscreenActive){
          var pill=document.getElementById('status-pill');
          var statusEnabled=pill&&!pill.hasAttribute('data-feature-off');
          if(statusEnabled&&(expanded||!layoutPressure||layoutChromeRevealed)){
            height-=(parseFloat(window.getComputedStyle(pill).height)||38)+8;
          }
          if(expanded?!windowDockHidden:!dockHidden){
            height-=Math.max(52,ctrlDock?ctrlDock.offsetHeight:0)+8;
          }
        }
        return {width:Math.max(0,width),height:Math.max(0,height)};
      }
      function syncLayoutPressure(size){
        var next=false;
        if(!fullscreenActive&&viewMode!=='grid'&&streamLive()&&size.width>0&&size.height>0){
          var bounds=adaptiveVideoFrameBounds(true);
          var rotated=viewRotationTransposed();
          var width=rotated?size.height:size.width;
          var height=rotated?size.width:size.height;
          var shortSide=Math.min(width,height)*Math.min(Math.max(0,bounds.width-10)/width,Math.max(0,bounds.height-10)/height);
          // Width-limited content cannot benefit from hiding vertical chrome.
          var heightLimited=bounds.height/height<bounds.width/width;
          next=heightLimited&&shortSide<(layoutPressure?224:200);
        }
        if(next!==layoutPressure){
          layoutPressure=next;
          layoutChromeRevealed=false;
          if(!fullscreenActive) setFullscreenDockHidden(next?true:windowDockHidden,true);
        }
        var collapsed=layoutPressure&&!layoutChromeRevealed;
        app.classList.toggle('layout-pressure',layoutPressure);
        app.classList.toggle('layout-chrome-collapsed',collapsed);
        var pill=document.getElementById('status-pill');
        if(pill){
          if(collapsed&&pill.contains(document.activeElement)&&fullscreenDockToggle) fullscreenDockToggle.focus({preventScroll:true});
          pill.inert=collapsed;
          if(collapsed) pill.setAttribute('aria-hidden','true'); else pill.removeAttribute('aria-hidden');
        }
        updateFullscreenDockToggle();
      }
      function applyAdaptiveVideoFrame(detail){
        if(!mirrorPanel||viewMode==='grid') return;
        if(fullscreenActive){
          syncLayoutPressure({width:0,height:0});
          clearAdaptiveVideoFrame();
          return;
        }
        mirrorPanel.classList.toggle('video-frame-empty',!streamLive());
        if(!streamLive()){
          syncLayoutPressure({width:0,height:0});
          clearAdaptiveVideoFrame();
          return;
        }
        var size=streamLive()?fullscreenSourceSize(detail):{width:16,height:9};
        if(!(size.width>0&&size.height>0)){
          // 还没拿到真实尺寸：投屏中（刚点开始/重连）用 16:9 兜底先按投屏布局落位，
          // 否则会退回 CSS 的整宽 16:9 大框，等第一帧到了再缩回去 —— 用户看到的就是
          // 「开始投屏的一瞬间边框变得很大再缩回画面大小」。
          size={width:16,height:9};
        }
        syncLayoutPressure(size);
        var rotated=streamLive()&&viewRotationTransposed();
        var sourceWidth=rotated?size.height:size.width;
        var sourceHeight=rotated?size.width:size.height;
        var sourceAspect=sourceWidth/sourceHeight;
        if(!(sourceAspect>0&&isFinite(sourceAspect))) return;
        var bounds=adaptiveVideoFrameBounds();
        // 手机上把画框内边距收到 4px：边框每少 1px，旋转后的横屏画面就多 2px 宽
        // （390 宽的手机上 8px→4px 等于画面宽 354→362），视觉上就是「边框没那么大」。
        var gutter=Math.max(0,Math.min(narrowViewport()||layoutPressure?4:8,(Math.min(bounds.width,bounds.height)-4)/2));
        var maxContentWidth=Math.max(1,bounds.width-gutter*2-2);
        var maxContentHeight=Math.max(1,bounds.height-gutter*2-2);
        var scale=Math.min(maxContentWidth/sourceWidth,maxContentHeight/sourceHeight);
        if(!(scale>0&&isFinite(scale))) return;
        var contentWidth=Math.max(1,Math.floor(sourceWidth*scale));
        var contentHeight=Math.max(1,Math.floor(sourceHeight*scale));
        var frameWidth=contentWidth+gutter*2+2;
        var frameHeight=contentHeight+gutter*2+2;
        mirrorPanel.classList.add('video-frame-adaptive');
        mirrorPanel.style.setProperty('--mirror-frame-gutter',gutter+'px');
        // Scale with the displayed short edge, including portrait devices on wide desktops.
        var radius=Math.max(5,Math.min(10,Math.round(Math.min(contentWidth,contentHeight)/64)));
        mirrorPanel.style.setProperty('--mirror-surface-radius',radius+'px');
        mirrorPanel.style.width=frameWidth+'px';
        mirrorPanel.style.height=frameHeight+'px';
        mirrorPanel.style.maxWidth='100%';
        mirrorPanel.style.maxHeight='100%';
        mirrorPanel.style.flex='0 0 auto';
        refreshVideoLayout();
      }
      /* ---------- 方向：自动摆正 + 手动顺时针叠加 ----------
         画面方向由「设备真实方向 + 当前可用空间」自动决定（display-control.js 的纯状态层，
         0/90 两档）；「旋转」按钮在此基础上叠加一个 0/90/180/270 的偏移，每点一次 +90°，
         点满四次 offset 归零、回到自动角度 —— 既满足「每次点击顺时针转 90°」，又不会
         让用户转进一个回不去的角度。偏移只作用于当前会话，重新开始投屏时清零。 */
      var manualRotationOffset=0;
      // 手动旋转期间的「自动基准」（冻结值）；null = 未冻结，按当前可用空间算。
      var manualBaseRotation=null;
      var lastDeviceLandscape=null;
      function displaySnapshot(){
        return displayController?displayController.snapshot():null;
      }
      function displayRotation(){
        var snapshot=displaySnapshot();
        if(snapshot) return snapshot.rotation;
        var v2=window.ScrcpyGateV2;
        var value=v2&&v2.state?Number(v2.state.videoRotation):0;
        if(!isFinite(value)) return 0;
        var normalized=((value%360)+360)%360;
        return normalized===90||normalized===180||normalized===270?normalized:0;
      }
      function viewRotationDegrees(){
        return displayRotation();
      }
      function viewRotationTransposed(){
        var deg=viewRotationDegrees();
        return deg===90||deg===270;
      }
      function setViewRotation(degrees){
        var value=Number(degrees)||0;
        var normalized=((value%360)+360)%360;
        if(normalized!==0&&normalized!==90&&normalized!==180&&normalized!==270) normalized=0;
        if(displayController) displayController.setRotation(normalized);
        if(videoBox){
          videoBox.classList.toggle('rotated',normalized===90||normalized===270);
          videoBox.classList.toggle('rotated-180',normalized===180);
        }
        if(app) app.setAttribute('data-view-rotation',String(normalized));
        if(window.ScrcpyGateV2&&typeof window.ScrcpyGateV2.setVideoRotation==='function'){
          window.ScrcpyGateV2.setVideoRotation(normalized);
        }
      }
      /* ---------- 全屏方向锁：目标方向按「最终显示方向」算 ----------
         设备横屏 → 锁横屏；但用户在竖屏手机上手动把画面转成竖的（横屏源被转置）之后，
         再锁横屏就等于把「竖着的画面」塞进横屏，画面只能缩成中间一条窄带 ——
         这正是用户反馈的「旋转后边框很大画面很小」。所以目标方向必须跟着**当前显示的
         画面方向**走：显示是竖的就锁竖屏，显示是横的就锁横屏。 */
      function fullscreenOrientationFor(deviceLandscape){
        var displayedLandscape=viewRotationTransposed()?!deviceLandscape:deviceLandscape;
        return displayedLandscape?'landscape':'portrait';
      }
      function lockFullscreenOrientation(orientation){
        if(!fullscreenActive) return;
        var screenOrientation=window.screen&&window.screen.orientation;
        if(!screenOrientation||typeof screenOrientation.lock!=='function') return;
        if(fullscreenOrientationTarget===orientation) return;
        fullscreenOrientationTarget=orientation;
        try{
          var lockResult=screenOrientation.lock(orientation);
          if(lockResult&&typeof lockResult.catch==='function'){
            lockResult.catch(function(){ fullscreenOrientationTarget=''; });
          }
        }catch(e){ fullscreenOrientationTarget=''; }
      }
      /* 手动旋转之后立刻按新方向重新申请一次（手机上就是让屏幕跟着转，画面才能铺满）。 */
      function applyFullscreenOrientationLock(){
        if(!fullscreenActive) return;
        var size=fullscreenSourceSize(lastVideoSizeDetail);
        if(!(size.width>0&&size.height>0)) return;
        lockFullscreenOrientation(fullscreenOrientationFor(size.width>=size.height));
      }
      /* ---------- 跟随设备：画面方向跟着设备本身走 ----------
         默认不转：设备竖屏就竖着显示（宽屏窗口里也不再为了「面积更大」把竖屏画面掰横，
         ISSUE-157：那会让工作台默认画面看起来是横向的）。
         只在一种情况下转 90°：竖屏窗口（手机竖屏、桌面窄窗）里看横屏设备（竖屏游戏切成
         横屏等），此时横带会变成铺满高度；面积增益不足 1.2 倍仍不动，避免接近正方形时抖。
         方向本身由 display-control.js 的纯状态层算。 */
      function autoFitRotationDegrees(){
        if(!displayController) return null;
        // Use the expanded envelope for orientation so auto-collapsing chrome
        // cannot reverse the rotation decision and cause a layout loop.
        var size=fullscreenSourceSize(lastVideoSizeDetail);
        if(!(size.width>0&&size.height>0)) return null;
        displayController.setSource(size.width,size.height);
        var bounds=adaptiveVideoFrameBounds(true);
        displayController.setViewport(Number(bounds.width)||0,Number(bounds.height)||0);
        // 全屏和窗口用同一套判断，**不做特例**：
        //  - 手机真的横过来了（screen.orientation.lock 生效，可用空间变横）→ 这里返回 0，
        //    画面正着铺满整块横屏；
        //  - 手机没能横过来（浏览器不支持/拒绝锁屏）→ 可用空间仍是竖的 → 返回 90°，
        //    画面铺满高度（横屏内容被转 90°，观感是「歪着但尽量大」，见
        //    ISSUE-159 的用户反馈：全屏后横屏设备画面变小）。
        return displayController.resolveAuto();
      }
      /* 按当前源尺寸 + 可用空间自动摆正，再叠加手动偏移；返回本次是否改变了方向。
         手动旋转期间自动基准会被**冻结**：否则全屏里旋转会让屏幕跟着转，屏幕一转可用空间
         就变了，自动摆正又算出另一个基准，画面会被「自动 + 偏移」连转两次（用户看到的
         是「转一下画面反而又转回去/缩成一条」）。冻结后：偏移 0→90→180→270→0 就是四次
         顺时针回原位，屏幕也跟着转回原方向。会话重新开始时解冻（见 reset 处）。 */
      function autoRotationWithOffset(){
        if(manualBaseRotation===null){
          var base=autoFitRotationDegrees();
          if(base===null) return null;
          if(!manualRotationOffset) return base;
          manualBaseRotation=base;
        }
        if(manualBaseRotation===null) return null;
        return ((manualBaseRotation+manualRotationOffset)%360+360)%360;
      }
      function applyAutoFitRotation(){
        var desired=autoRotationWithOffset();
        if(desired===null||desired===viewRotationDegrees()) return false;
        setViewRotation(desired);
        return true;
      }
      /* 顺时针 90°：偏移 +90 后重新按「自动角度 + 偏移」落位。 */
      function rotateViewClockwise(){
        manualRotationOffset=(manualRotationOffset+90)%360;
        var desired=autoRotationWithOffset();
        if(desired===null){
          // 还没有源尺寸（未投屏/刚连接）：纯顺时针转，等尺寸到位后由自动摆正接管。
          desired=((viewRotationDegrees()+90)%360+360)%360;
          if(displayController) displayController.setRotation(desired);
          manualRotationOffset=0;
        }
        setViewRotation(desired);
        applyAdaptiveVideoFrame(lastVideoSizeDetail);
        // 全屏里旋转会改变「最终显示方向」：立刻按新方向重新申请屏幕方向锁，
        // 让手机跟着转（否则竖着的画面被留在横屏里，只能缩成中间一条）。
        applyFullscreenOrientationLock();
        syncVideoOrientation(lastVideoSizeDetail);
        showToast('画面已顺时针旋转 90°（当前 '+viewRotationDegrees()+'°）');
        renderControl();
      }
      function resetViewOrientation(){
        manualRotationOffset=0;
        manualBaseRotation=null;
        setViewRotation(autoFitRotationDegrees()||0);
        syncVideoOrientation(lastVideoSizeDetail);
        applyFullscreenOrientationLock();
        renderControl();
        showToast('已恢复自动方向');
      }
      /**
       * 设备自己转了方向（横竖互换）= 重新按新方向自动摆正（不一定是正向）。
       */
      function applyAutoVideoRotation(){
        return applyAutoFitRotation();
      }
      function syncVideoOrientation(detail){
        if(!app) return;
        // 不带尺寸的调用（进/出全屏、窗口缩放）也要能用上一次的真实画面尺寸：
        // 否则刚进全屏时还没有新的一帧，方向锁这一段会被跳过（手机上就不会自动横过来）。
        if(!(detail&&Number(detail.width)>0&&Number(detail.height)>0)) detail=lastVideoSizeDetail;
        var size=fullscreenSourceSize(detail);
        // 只在事件真的带来尺寸时记住：resize/orientationchange 触发的空调用
        // 不会冲掉上一次的真实画面尺寸。
        if(detail&&Number(detail.width)>0&&Number(detail.height)>0) lastVideoSizeDetail=detail;
        applyAdaptiveVideoFrame(detail);
        if(!(size.width>0&&size.height>0)) return;
        var deviceLandscape=size.width>=size.height;
        if(lastDeviceLandscape===null) lastDeviceLandscape=deviceLandscape;
        var rotationChanged=false;
        if(deviceLandscape!==lastDeviceLandscape){
          lastDeviceLandscape=deviceLandscape;
          rotationChanged=applyAutoVideoRotation();
          if(rotationChanged){
            var autoDegrees=viewRotationDegrees();
            showToast('设备已切换为'+(deviceLandscape?'横屏':'竖屏')+' · '+(autoDegrees?'画面已自动旋转 '+autoDegrees+'°':'画面方向已自动复位'));
          }
        }else{
          // 屏幕方向变化（手机横竖切换、进出全屏）也重新算一次自动方向。
          rotationChanged=applyAutoFitRotation();
        }
        // Refit once more after resolving the final display orientation.
        applyAdaptiveVideoFrame(lastVideoSizeDetail);
        // 屏幕方向锁按「画面内容方向」算，不按摆正后的视图算：横屏设备在竖屏手机上
        // 宁可让手机真的横过来（画面自然铺满），也不能算成 portrait 把手机锁在竖屏 ——
        // 那正是「手机端全屏下没有自动横向」（用户反馈）。手动旋转叠加后，画面显示方向
        // 可能已经反过来，此时目标方向也跟着反过来（否则旋转后画面缩成窄条）。
        var orientation=fullscreenOrientationFor(deviceLandscape);
        app.setAttribute('data-video-orientation',orientation);
        // 画面尺寸/方向变了，顶部留白也跟着变 —— 让位位移要重算。
        syncFullscreenDockLift();
        lockFullscreenOrientation(orientation);
      }
      /* ---------- 自适应画框：跟随窗口尺寸重算 ----------
         自适应画框是按「当时可用空间」算出的像素尺寸。窗口从小变大（小窗口起流后
         最大化浏览器、旋转屏幕、拖拽窗口）时必须重算，否则画面停在旧尺寸，周围留下
         很大一块空背景——这正是「最大化后投屏边缘变很大」的成因。
         已有的 resize 处理器在同一帧里就算过一次，但那一刻布局可能还没稳定；
         这里再补一次 rAF 收尾（帧内完成，不会闪烁）。 */
      var lastVideoSizeDetail=undefined;
      var adaptiveFrameRaf=0;
      var adaptiveFrameTimer=0;
      function adaptiveFrameWanted(){
        return !!(workspace&&mirrorPanel&&viewMode!=='grid');
      }
      function runAdaptiveFrameRefresh(){
        if(!adaptiveFrameWanted()) return;
        syncVideoOrientation();
        refreshVideoLayout();
        applyDockAnchor();
      }
      function scheduleAdaptiveFrameRefresh(){
        if(!adaptiveFrameWanted()) return;
        if(adaptiveFrameTimer){ window.clearTimeout(adaptiveFrameTimer); adaptiveFrameTimer=0; }
        if(adaptiveFrameRaf) return;
        var raf=window.requestAnimationFrame?window.requestAnimationFrame.bind(window):function(fn){ return window.setTimeout(fn,16); };
        adaptiveFrameRaf=raf(function(){
          adaptiveFrameRaf=0;
          runAdaptiveFrameRefresh();
          // 再补一次：媒体查询切换 / 过渡动画结束后布局才最终稳定。
          adaptiveFrameTimer=window.setTimeout(function(){
            adaptiveFrameTimer=0;
            runAdaptiveFrameRefresh();
          },180);
        });
      }
      window.addEventListener('resize',scheduleAdaptiveFrameRefresh,{passive:true});
      window.addEventListener('orientationchange',scheduleAdaptiveFrameRefresh,{passive:true});
      if(window.visualViewport&&window.visualViewport.addEventListener){
        window.visualViewport.addEventListener('resize',scheduleAdaptiveFrameRefresh,{passive:true});
        window.visualViewport.addEventListener('scroll',scheduleAdaptiveFrameRefresh,{passive:true});
      }
      document.addEventListener('fullscreenchange',scheduleAdaptiveFrameRefresh);
      if(window.ResizeObserver){
        // Observe inputs, not the fitted panel, to avoid resize feedback loops.
        var frameObserver=new ResizeObserver(scheduleAdaptiveFrameRefresh);
        [workspace,ctrlDock,document.getElementById('status-pill')].forEach(function(el){ if(el) frameObserver.observe(el); });
      }
      function updateFullscreenButton(){
        if(!fullscreenBtn) return;
        var label=fullscreenActive?'退出全屏':'全屏显示';
        var state=fullscreenActive?'全屏':'窗口';
        setDockTogglePressed(fullscreenBtn,fullscreenActive);
        fullscreenBtn.setAttribute('aria-label',label);
        fullscreenBtn.title=label;
        fullscreenBtn.classList.toggle('held',fullscreenActive);
        fullscreenBtn.innerHTML='<i data-lucide="'+(fullscreenActive?'minimize':'maximize')+'"></i><span>全屏</span><small id="cb-fullscreen-state">'+state+'</small>';
        if(window.lucide) lucide.createIcons();
      }
      function placeMoreMenuForFullscreen(active){
        if(!cbPop||!app) return;
        var target=active?app:document.body;
        if(cbPop.parentNode===target) return;
        target.appendChild(cbPop);
      }
      /* ---------- 全屏画质：进全屏切「全屏预设」，退出全屏恢复 ---------- */
      // Serialize fullscreen changes within one watch. An older response cannot
      // update a new device, even when the same device is selected again.
      var fullscreenRequest=null;
      function setFullscreenQuality(enabled,silent){
        var generation=watchRequestGeneration;
        if(fullscreenRequest && fullscreenRequest.generation===generation){
          if(fullscreenRequest.busy || fullscreenRequest.enabled===enabled) return;
        }else if(!enabled) return;
        // 没有正在播放的会话时不打扰后端：进全屏但还没开始观看时，画质切换没有意义。
        if(watchState!=='playing') return Promise.resolve(null);
        var api=window.ScrcpyGateApi;
        if(!api||!api.isConfigured||!api.isConfigured('mirror.fullscreen')) return Promise.resolve(null);
        var deviceId=(window.ScrcpyGateV2&&window.ScrcpyGateV2.state&&window.ScrcpyGateV2.state.deviceId)||'';
        if(!deviceId) return Promise.resolve(null);
        var request=fullscreenRequest={generation:generation,enabled:enabled,busy:true};
        function current(){
          return request===fullscreenRequest && generation===watchRequestGeneration &&
            selectedDevice && String(selectedDevice.id)===String(deviceId);
        }
        return api.configured('mirror.fullscreen',{method:'PUT',params:{deviceId:deviceId},body:{fullscreen:!!enabled,deviceId:deviceId}})
          .then(function(result){
            if(!current() || enabled!==fullscreenActive) return;
            var d=result&&(result.data&&typeof result.data==='object'?result.data:result)||{};
            if(silent) return d;
            var session=d.sessions && d.sessions[deviceId];
            var effective=session && session.video || d.effective || {};
            var encoder=effective.encoder || {};
            var fps=Number(encoder.max_fps || effective.max_fps)||0;
            var bitrate=Number(encoder.bitrate || effective.video_bit_rate)||0;
            var quality=[bitrate?rateText(bitrate/1000000)+' Mbps':'',fps?'≤'+fps+' fps':''].filter(Boolean).join(' · ');
            if(!enabled){
              showToast('已退出全屏 · 恢复原画质');
            }else if(d.deferred){
              showToast('有其他观看端，全屏画质将在你独享时切换');
            }else if(d.fullscreen_profile){
              showToast('全屏画质已提升'+(quality?(' · '+quality):''));
            }else{
              showToast('后台未配置可用的全屏画质，保持当前设置');
            }
            return d;
          },function(error){
            if(!current()) return;
            if(!silent && enabled===fullscreenActive) showToast('全屏画质切换失败 · '+apiErrorText(error));
            return null;
          }).finally(function(){
            request.busy=false;
            if(current() && enabled!==fullscreenActive) setFullscreenQuality(fullscreenActive,!fullscreenActive);
          });
      }
      function applyFullscreenState(active,nativeMode){
        if(!app) return;
        var next=!!active;
        var wasActive=fullscreenActive;
        if(!next&&fullscreenNative&&window.screen&&window.screen.orientation&&typeof window.screen.orientation.unlock==='function'){
          try{ window.screen.orientation.unlock(); }catch(e){}
        }
        fullscreenActive=next;
        fullscreenNative=next&&!!nativeMode;
        // 进/出全屏都重新尝试一次方向锁：进全屏那一刻调用 lock 会被浏览器拒绝（页面还没真正
        // 进入全屏），真正生效的是 fullscreenchange 之后这次；不复位目标就会因为「已经请求过
        // 同一个方向」而跳过，手机于是永远停在竖屏（用户反馈：全屏下没有自动横向）。
        fullscreenOrientationTarget='';
        if(!next){
          fullscreenOrientationTarget='';
          dockHidden=windowDockHidden;
        }
        // 全屏是沉浸式播放：控制栏默认收进边缘，只留一条细把手，点一下才展开
        // （需要手动点「获取控制」的情况由 autoAcquireControlOnFullscreen 兜底摊开）。
        if(next&&!wasActive){ if(!layoutPressure) windowDockHidden=dockHidden; dockHidden=true; }
        app.classList.toggle('is-fullscreen',next);
        app.classList.toggle('dock-menu-collapsed',dockHidden);
        app.setAttribute('data-fullscreen',String(next));
        if(ctrlDock){ ctrlDock.classList.toggle('dock-hidden',dockHidden); ctrlDock.inert=dockHidden; }
        placeMoreMenuForFullscreen(next);
        // 全屏里控制栏只留图标（见 CSS），宽度变了要重新分配更多菜单 —— 放在切换
        // is-fullscreen 之后，密度判定读到的才是切换后的真实宽度。
        syncDockDensity();
        // 全屏留白就是纯黑（#000）：不拉伸、不裁切，也不加任何背景层。
        // 全屏默认获取控制（可在「更多」里关掉）：进入全屏后自动 acquire，非强制接管。
        if(!next) fullscreenControlAttempt=-1;
        if(next&&!wasActive) autoAcquireControlOnFullscreen();
        if(next&&!dockHidden) scheduleDockAutoHide();
        if(window.ScrcpyGateV2&&typeof window.ScrcpyGateV2.setFullscreenMode==='function'){
          window.ScrcpyGateV2.setFullscreenMode(next);
        }
        if(next!==wasActive) setFullscreenQuality(next,!next);
        updateFullscreenButton();
        updateFullscreenDockToggle();
        applyDockAnchor();
        syncKeyboardViewport();
        syncVideoOrientation();
        syncFullscreenDockLift();
      }

      function updateFullscreenDockToggle(){
        if(!fullscreenDockToggle) return;
        var visible=viewMode!=='grid';
        fullscreenDockToggle.setAttribute('aria-hidden',String(!visible));
        fullscreenDockToggle.tabIndex=visible?0:-1;
        fullscreenDockToggle.setAttribute('aria-expanded',String(!dockHidden));
        var attention=visible&&dockHidden&&controlAttentionNeeded();
        // 贴边的细条只用 CSS ::before 画一条亮线（见 mirror-page.css）：不再写图标/文字，
        // 可读名称与提示走 aria-label / title，状态用 .is-attention 点亮。
        var label=attention?'展开控制栏并获取控制':'展开控制栏';
        if(!dockHidden) label='收起控制栏';
        if(layoutPressure) label=dockHidden?'展开状态栏与控制栏':'收起状态栏与控制栏';
        fullscreenDockToggle.setAttribute('aria-controls',layoutPressure?'status-pill ctrl-dock':'ctrl-dock');
        var hint=fullscreenActive?label+'（拖动可沿屏幕左右侧移动，双击或按 0 回到右侧中间）':label;
        fullscreenDockToggle.setAttribute('aria-label',tr(hint));
        fullscreenDockToggle.title=tr(hint);
        fullscreenDockToggle.classList.toggle('is-attention',attention);
        var toggleIcon=fullscreenActive?'':(dockHidden?'chevron-up':'chevron-down');
        if(fullscreenDockToggle.dataset.icon!==toggleIcon){
          fullscreenDockToggle.dataset.icon=toggleIcon;
          fullscreenDockToggle.innerHTML=toggleIcon?'<i data-lucide="'+toggleIcon+'" aria-hidden="true"></i>':'';
          if(window.lucide) lucide.createIcons();
        }
      }

      var DOCK_AUTO_HIDE_MS=4000;
      var dockAutoHideTimer=null;
      var dockLastActivityAt=0;
      /* 全屏后是否自动获取控制（本浏览器偏好，默认开）。
         开关在「更多」菜单里；开启时进全屏直接尝试 acquire（非强制接管），
         关掉后回到「手动点获取控制」。 */
      var FULLSCREEN_AUTO_CONTROL_KEY='scrcpygate-fullscreen-auto-control';
      var fullscreenAutoControl=true;
      var WATCH_AUTO_CONTROL_KEY='scrcpygate-watch-auto-control';
      var watchAutoControl=false;
      var watchAutoControlAttemptGeneration=-1;
      var fullscreenControlAttempt=-1;
      function savedWatchAutoControl(){
        try{ return localStorage.getItem(WATCH_AUTO_CONTROL_KEY)==='1'; }catch(e){ return false; }
      }
      function renderWatchAutoControlToggle(){
        if(!watchAutoControlBtn) return;
        watchAutoControlBtn.classList.toggle('is-on',watchAutoControl);
        watchAutoControlBtn.setAttribute('aria-checked',watchAutoControl?'true':'false');
        watchAutoControlBtn.disabled=!workbenchFeatureEnabled('auto_control');
      }
      // Automatic requests never use the toggle button, which also releases or takes over control.
      function acquireOnlyIfFree(){
        if(!watchingNow()||!currentSession||!canControlNow()||controlBusy||controlState!=='free'||selfHoldsControl()) return;
        controlRequest('sessions.control.acquire',true).catch(function(error){ showToast(apiErrorText(error)); });
      }
      function autoAcquireControlOnWatch(){
        if(!watchAutoControl||!workbenchFeatureEnabled('auto_control')||watchAutoControlAttemptGeneration===watchRequestGeneration) return;
        if(!watchingNow()||!currentSession) return;
        // An occupied device is a completed attempt. Replaying a frame must not queue another try.
        watchAutoControlAttemptGeneration=watchRequestGeneration;
        acquireOnlyIfFree();
      }
      function savedFullscreenAutoControl(){
        try{
          var raw=localStorage.getItem(FULLSCREEN_AUTO_CONTROL_KEY);
          if(raw==='0') return false;
          if(raw==='1') return true;
        }catch(e){}
        return true;
      }
      function renderAutoControlToggle(){
        if(fullscreenAutoControlBtn){
          fullscreenAutoControlBtn.classList.toggle('is-on',fullscreenAutoControl);
          fullscreenAutoControlBtn.setAttribute('aria-checked',String(fullscreenAutoControl));
          fullscreenAutoControlBtn.disabled=!workbenchFeatureEnabled('auto_control');
        }
        if(!popAutoControl) return;
        var label=fullscreenAutoControl?'全屏后默认获取控制（已开启）':'全屏后默认获取控制（已关闭）';
        setDockTogglePressed(popAutoControl,fullscreenAutoControl);
        popAutoControl.classList.toggle('held',fullscreenAutoControl);
        popAutoControl.setAttribute('aria-label',label);
        popAutoControl.title=label;
        var state=document.getElementById('cb-pop-auto-control-state');
        if(state) state.textContent=fullscreenAutoControl?'开':'关';
      }
      function watchingNow(){ return watchState==='playing'; }
      /* 当前账号对该设备是否有控制权限（后端 can_control）。只有观看权限时不要让他点
         「获取控制」——控制通道会被服务端以 4403 拒掉，用户只会看到「连接失败」。 */
      function canControlNow(){ return !!(selectedDevice&&selectedDevice.canControl!==false); }
      /* 还在播放但控制权不在自己手上：底部「获取控制 / 接管控制」是此刻唯一该点的按钮。
         这种状态下控制栏不参与自动收起 —— 手机上 4s 就滑走会让人以为按钮点不动。
         只有观看权限时没有待办动作，仍然走沉浸式自动收起。 */
      function controlAttentionNeeded(){ return watchingNow()&&controlState!=='self'&&canControlNow(); }
      function autoAcquireControlOnFullscreen(){
        if(!fullscreenAutoControl||!fullscreenActive||!workbenchFeatureEnabled('auto_control')) return;
        if(!watchingNow()||!currentSession||fullscreenControlAttempt===watchRequestGeneration) return;
        fullscreenControlAttempt=watchRequestGeneration;
        if(!controlAttentionNeeded()) return;
        if(controlState!=='free'){ revealFullscreenDockForControl(); return; }
        acquireOnlyIfFree();
        var generation=watchRequestGeneration;
        window.setTimeout(function(){
          if(generation===watchRequestGeneration&&fullscreenActive&&dockHidden&&controlAttentionNeeded()) revealFullscreenDockForControl();
        },1800);
      }
      /* 全屏收起时把手是唯一入口：确认拿不到控制权就把控制栏摊开。 */
      function revealFullscreenDockForControl(){
        if(!fullscreenActive||!dockHidden) return;
        setFullscreenDockHidden(false);
      }
      function cancelDockAutoHide(){
        if(dockAutoHideTimer){ clearInterval(dockAutoHideTimer); dockAutoHideTimer=null; }
      }
      function noteDockActivity(){
        if(!fullscreenActive||dockHidden) return;
        dockLastActivityAt=Date.now();
      }
      function dockShouldStayOpen(){
        if(dockDrag) return true;
        // 正在发起的动作（旋转/键盘/导航/获取控制）期间不要把控制栏收走，
        // 否则点了按钮的 1s 内菜单自己滑没了，看起来像「点一下菜单就消失」。
        if(moreActionBusy||navBusy||controlBusy) return true;
        var active=document.activeElement;
        if(active&&active!==fullscreenDockToggle&&ctrlDock&&ctrlDock.contains&&ctrlDock.contains(active)) return true;
        if(active&&cbPop&&cbPop.contains&&cbPop.contains(active)) return true;
        return false;
      }
      function scheduleDockAutoHide(){
        cancelDockAutoHide();
        if(!fullscreenActive||dockHidden) return;
        dockLastActivityAt=Date.now();
        // 每秒看一眼「最近有没有动作」：鼠标移动/点击/滚轮/按键都会续期，
        // 只是把指针停在那里不动不算 —— 否则控制栏滑到光标下面时就再也收不回去了。
        dockAutoHideTimer=setInterval(function(){
          if(!fullscreenActive||dockHidden){ cancelDockAutoHide(); return; }
          if(dockShouldStayOpen()){ dockLastActivityAt=Date.now(); return; }
          if(controlAttentionNeeded()){ dockLastActivityAt=Date.now(); return; }
          if(Date.now()-dockLastActivityAt<DOCK_AUTO_HIDE_MS) return;
          setFullscreenDockHidden(true);
        },1000);
      }
      document.addEventListener('pointermove',noteDockActivity,true);
      document.addEventListener('pointerdown',noteDockActivity,true);
      document.addEventListener('keydown',noteDockActivity,true);
      document.addEventListener('wheel',noteDockActivity,{capture:true,passive:true});

      function setFullscreenDockHidden(hidden,automatic){
        if(hidden){
          closeMoreMenu(false);
          if(ctrlDock&&ctrlDock.contains(document.activeElement)&&fullscreenDockToggle) fullscreenDockToggle.focus({preventScroll:true});
        }
        if(mirrorControlTools) mirrorControlTools.setDockHidden(!!hidden); else dockHidden=!!hidden;
        if(!fullscreenActive&&!automatic){
          if(layoutPressure){
            layoutChromeRevealed=!dockHidden;
            app.classList.toggle('layout-chrome-collapsed',dockHidden);
          }else windowDockHidden=dockHidden;
        }
        if(ctrlDock){ ctrlDock.classList.toggle('dock-hidden',dockHidden); ctrlDock.inert=dockHidden; }
        app.classList.toggle('dock-menu-collapsed',dockHidden);
        updateFullscreenDockToggle();
        applyDockAnchor();
        scheduleDockDensity();
        scheduleAdaptiveFrameRefresh();
        // 展开/收起会改变「画面该不该让位」，等布局稳定后再算位移（见下面的让位逻辑）。
        scheduleFullscreenDockLift();
        // 展开后空闲一段时间自动收回边缘；收起时不再计时。
        if(dockHidden) cancelDockAutoHide(); else scheduleDockAutoHide();
      }

      /* ---------- 全屏：展开控制栏时画面向上让位 ----------
         全屏里控制栏浮在画面之上，展开时会盖住画面底部。这里把画面整体上移
         「控制栏高度 + 它离屏幕底部的距离」，用顶部本来就空着的留白换出底部空间，
         收起后归位（纯 CSS transform + 过渡，见 mirror-page.css 的 .dock-lifted）。
         位移量取「需要让出的高度」与「画面顶部现有留白」的较小值：画面本来就铺满
         高度（例如横屏全屏）时留白为 0，于是不动 —— 绝不裁掉画面。
         只对停在屏幕下半部分的控制栏生效：拖到画面中间的锚点不该把画面顶走。
         行为由后台「投屏管理 → 投屏行为 → 全屏打开控制栏时画面上移」控制（默认开）。 */
      var FULLSCREEN_DOCK_LIFT_FEATURE='fullscreen_dock_lift';
      function fullscreenDockLiftEnabled(){
        if(!workbenchFeatures) return true;
        return workbenchFeatureEnabled(FULLSCREEN_DOCK_LIFT_FEATURE);
      }
      function dockLiftRoom(){
        if(!ctrlDock||!ctrlDock.getBoundingClientRect) return 0;
        var dockRect=ctrlDock.getBoundingClientRect();
        if(!(dockRect.height>0)) return 0;
        var viewportHeight=Number(window.innerHeight)||0;
        if(viewportHeight>0&&dockRect.top<viewportHeight/2) return 0;
        var below=viewportHeight>0?Math.max(0,viewportHeight-dockRect.bottom):0;
        return Math.round(dockRect.height+below);
      }
      function pictureTopSlack(){
        // 画面在面板里居中：顶部留白 =（面板高 - 画面高）/ 2。用高度差而不是位置差：
        // 位置会随本次让位改变，用位置反推会自反馈（位移越算越小）。
        if(!mirrorPanel||!mirrorPanel.getBoundingClientRect) return 0;
        var panelRect=mirrorPanel.getBoundingClientRect();
        var height=0;
        ['sg-raw-v2-video','raw-v2-surface'].forEach(function(id){
          var el=document.getElementById(id);
          if(!el||!el.getBoundingClientRect) return;
          var rect=el.getBoundingClientRect();
          if(Number(rect.height)>height) height=Number(rect.height);
        });
        if(!(height>0)) return 0;
        return Math.max(0,Math.round((panelRect.height-height)/2));
      }
      function syncFullscreenDockLift(){
        if(!app) return;
        var lift=0;
        if(fullscreenActive&&!dockHidden&&fullscreenDockLiftEnabled()){
          lift=Math.min(dockLiftRoom(),pictureTopSlack());
        }
        app.style.setProperty('--mirror-dock-lift',(lift>0?lift:0)+'px');
        app.classList.toggle('dock-lifted',lift>0);
      }
      var dockLiftRaf=0;
      var dockLiftTimer=0;
      function scheduleFullscreenDockLift(){
        if(!fullscreenActive){ syncFullscreenDockLift(); return; }
        if(dockLiftTimer){ window.clearTimeout(dockLiftTimer); dockLiftTimer=0; }
        if(dockLiftRaf) return;
        var raf=window.requestAnimationFrame?window.requestAnimationFrame.bind(window):function(fn){ return window.setTimeout(fn,16); };
        dockLiftRaf=raf(function(){
          dockLiftRaf=0;
          syncFullscreenDockLift();
          // 再补一次：媒体查询切换 / 控制栏过渡结束后布局才最终稳定。
          dockLiftTimer=window.setTimeout(function(){
            dockLiftTimer=0;
            syncFullscreenDockLift();
          },180);
        });
      }
      window.addEventListener('resize',scheduleFullscreenDockLift,{passive:true});
      window.addEventListener('orientationchange',scheduleFullscreenDockLift,{passive:true});
      if(window.visualViewport&&window.visualViewport.addEventListener){
        window.visualViewport.addEventListener('resize',scheduleFullscreenDockLift,{passive:true});
      }
      document.addEventListener('fullscreenchange',scheduleFullscreenDockLift);

      /* 单排工具栏：先收文字，仍放不下时将次要操作移入「更多」。 */
      function dockOverflow(){
        if(!ctrlDock) return 0;
        return Math.max(0,(Number(ctrlDock.scrollWidth)||0)-(Number(ctrlDock.clientWidth)||0));
      }
      function setDockTogglePressed(button,pressed){
        button.setAttribute(button.getAttribute('role')==='menuitemcheckbox'?'aria-checked':'aria-pressed',String(pressed));
      }
      function syncDockDensity(){
        if(!ctrlDock||dockHidden||!ctrlDock.offsetWidth||(cbPop&&cbPop.classList.contains('open'))) return;
        restoreDockOverflow();
        ctrlDock.classList.remove('dock-compact','dock-primary-tight');
        // Compact view keeps the live controls visible; the existing button
        // nodes move into More so their handlers and permission state persist.
        var narrow=window.matchMedia('(max-width:767px), (pointer:coarse) and (max-height:500px)').matches;
        if(narrow||dockOverflow()>0) ctrlDock.classList.add('dock-compact');
        var candidates=window.ScrcpyGateWorkbenchDock.overflowCandidates(ctrlDock);
        candidates.forEach(function(el){
          // The admin page stores the level; only a real width overflow may
          // temporarily move a level-one action into More at runtime.
          if(dockOverflow()<=0) return;
          if(!el||el.parentNode!==ctrlDock||!el.getBoundingClientRect().width) return;
          var anchor=document.createComment('dock action');
          el.before(anchor);
          var toggle=el.hasAttribute('aria-pressed');
          dockOverflowItems.push({element:el,anchor:anchor,role:el.getAttribute('role'),toggle:toggle});
          el.setAttribute('role',toggle?'menuitemcheckbox':'menuitem');
          if(toggle){ el.setAttribute('aria-checked',el.getAttribute('aria-pressed')); el.removeAttribute('aria-pressed'); }
          cbPop.appendChild(el);
          var moreWrap=document.getElementById('cb-more');
          if(dockOverflowItems.length===1) dockMoreWasOff=moreWrap.hasAttribute('data-feature-off');
          moreWrap.removeAttribute('data-feature-off');
          moreBtn.disabled=moreActionBusy;
        });
        // On the narrowest phones, use the spare left margin so the core
        // buttons and the collapse handle keep separate 44px hit targets.
        if(narrow&&dockOverflow()>0) ctrlDock.classList.add('dock-primary-tight');
        normalizeDockSeparators();
      }
      var dockOverflowItems=[];
      var dockMoreWasOff=false;
      function restoreDockOverflow(){
        if(dockOverflowItems&&dockOverflowItems.length&&dockMoreWasOff) document.getElementById('cb-more').setAttribute('data-feature-off','');
        (dockOverflowItems||[]).forEach(function(item){
          item.anchor.replaceWith(item.element);
          if(item.role) item.element.setAttribute('role',item.role); else item.element.removeAttribute('role');
          if(item.toggle){ item.element.setAttribute('aria-pressed',item.element.getAttribute('aria-checked')); item.element.removeAttribute('aria-checked'); }
        });
        dockOverflowItems=[];
      }
      var dockDensityRaf=0;
      function scheduleDockDensity(){
        if(dockDensityRaf) return;
        var raf=window.requestAnimationFrame?window.requestAnimationFrame.bind(window):function(fn){ return window.setTimeout(fn,16); };
        dockDensityRaf=raf(function(){ dockDensityRaf=0; syncDockDensity(); scheduleFullscreenDockLift(); });
      }
      window.addEventListener('resize',scheduleDockDensity,{passive:true});
      window.addEventListener('orientationchange',scheduleDockDensity,{passive:true});

      /* ---------- 全屏：控制栏可拖动（收起的把手与整条控制栏共用锚点） ----------
         需求：全屏后菜单不该被钉在底部，按钮和控制栏都要能拖。这里用视口比例存锚点
         （旋转/缩放窗口后位置仍然合理）。收起的「边缘把手」是贴着屏幕左侧/右侧的
         一条细条：它有自己的位置（哪一侧 + 竖直比例），拖它只沿边移动/换边，
         控制栏的位置仍由它自己的锚点决定（拖控制栏本体调整）。
         双击把手或按钮上的 Home/0 让把手回到右侧居中。 */
      var DOCK_POS_KEY='scrcpygate-fullscreen-dock-pos';
      var DOCK_HANDLE_KEY='scrcpygate-fullscreen-dock-handle';
      var dockAnchor={fx:0.5,fy:1};
      var dockHandle={side:'right',fy:0.5};
      var dockDrag=null;
      var dockDragEndedAt=0;
      var DOCK_EDGE=8;
      function clampNumber(value,min,max){ if(max<min) return min; return Math.min(max,Math.max(min,value)); }
      function dockGrip(){ return document.getElementById('dock-grip'); }
      function loadDockAnchor(){
        try{
          var raw=window.localStorage?window.localStorage.getItem(DOCK_POS_KEY):'';
          if(raw){
            var parsed=JSON.parse(raw);
            if(parsed&&isFinite(parsed.fx)&&isFinite(parsed.fy)){
              dockAnchor.fx=clampNumber(Number(parsed.fx),0,1);
              dockAnchor.fy=clampNumber(Number(parsed.fy),0,1);
            }
          }
          var rawHandle=window.localStorage?window.localStorage.getItem(DOCK_HANDLE_KEY):'';
          if(rawHandle){
            var parsedHandle=JSON.parse(rawHandle);
            if(parsedHandle&&parsedHandle.side==='left') dockHandle.side='left';
            if(parsedHandle&&isFinite(parsedHandle.fy)) dockHandle.fy=clampNumber(Number(parsedHandle.fy),0,1);
          }
        }catch(e){}
      }
      function saveDockAnchor(){
        try{
          if(!window.localStorage) return;
          window.localStorage.setItem(DOCK_POS_KEY,JSON.stringify({
            fx:Math.round(dockAnchor.fx*1000)/1000,
            fy:Math.round(dockAnchor.fy*1000)/1000
          }));
        }catch(e){}
      }
      function saveDockHandle(){
        try{
          if(!window.localStorage) return;
          window.localStorage.setItem(DOCK_HANDLE_KEY,JSON.stringify({
            side:dockHandle.side==='left'?'left':'right',
            fy:Math.round(dockHandle.fy*1000)/1000
          }));
        }catch(e){}
      }
      function dockMetrics(){
        var vw=window.innerWidth||document.documentElement.clientWidth||0;
        var vh=window.innerHeight||document.documentElement.clientHeight||0;
        var viewport=window.visualViewport;
        if(viewport&&Math.abs(Number(viewport.scale||1)-1)<0.01){
          vw=Math.min(vw,viewport.width);
          vh=Math.min(vh,viewport.height);
        }
        var dockRect=ctrlDock&&ctrlDock.getBoundingClientRect?ctrlDock.getBoundingClientRect():null;
        var toggleRect=fullscreenDockToggle&&fullscreenDockToggle.getBoundingClientRect?fullscreenDockToggle.getBoundingClientRect():null;
        return {
          vw:vw,vh:vh,
          dockW:Math.round(Number(dockRect&&dockRect.width)||0)||240,
          dockH:Math.round(Number(dockRect&&dockRect.height)||0)||40,
          toggleW:Math.round(Number(toggleRect&&toggleRect.width)||0)||96,
          toggleH:Math.round(Number(toggleRect&&toggleRect.height)||0)||44
        };
      }
      function applyDockAnchor(){
        if(!ctrlDock||!app) return;
        if(!fullscreenActive){
          app.classList.remove('dock-dragging');
          ctrlDock.classList.remove('dock-placed');
          ctrlDock.style.removeProperty('left');
          ctrlDock.style.removeProperty('top');
          if(fullscreenDockToggle){
            fullscreenDockToggle.classList.remove('dock-placed');
            fullscreenDockToggle.classList.remove('dock-edge-left','dock-edge-right');
            fullscreenDockToggle.style.removeProperty('left');
            fullscreenDockToggle.style.removeProperty('top');
          }
          return;
        }
        var m=dockMetrics();
        var halfW=Math.max(m.dockW,m.toggleW)/2;
        var x=clampNumber(dockAnchor.fx*m.vw,halfW+DOCK_EDGE,Math.max(halfW+DOCK_EDGE,m.vw-halfW-DOCK_EDGE));
        var y=clampNumber(dockAnchor.fy*m.vh,m.dockH/2+DOCK_EDGE,Math.max(m.dockH/2+DOCK_EDGE,m.vh-m.dockH/2-DOCK_EDGE));
        ctrlDock.classList.add('dock-placed');
        ctrlDock.style.left=x+'px';
        ctrlDock.style.top=y+'px';
        if(fullscreenDockToggle){
          // 细条贴边：右侧 → 元素中心在 vw - w/2（右边缘正好压住屏幕边），左侧对称。
          var side=dockHandle.side==='left'?'left':'right';
          var handleW=Math.max(1,m.toggleW);
          var hx=side==='right'?(m.vw-handleW/2):(handleW/2);
          var hy=clampNumber(dockHandle.fy*m.vh,m.toggleH/2+DOCK_EDGE,Math.max(m.toggleH/2+DOCK_EDGE,m.vh-m.toggleH/2-DOCK_EDGE));
          fullscreenDockToggle.classList.add('dock-placed');
          fullscreenDockToggle.classList.toggle('dock-edge-left',side==='left');
          fullscreenDockToggle.classList.toggle('dock-edge-right',side==='right');
          fullscreenDockToggle.style.left=Math.round(hx)+'px';
          fullscreenDockToggle.style.top=Math.round(hy)+'px';
        }
        // 控制栏换位置后「画面要不要让位」可能变了（拖到上半屏就不让位）。
        scheduleFullscreenDockLift();
      }
      function resetDockAnchor(announce){
        dockAnchor={fx:0.5,fy:1};
        saveDockAnchor();
        applyDockAnchor();
        if(announce) showToast('菜单位置已复位');
      }
      function resetDockHandle(announce){
        dockHandle={side:'right',fy:0.5};
        saveDockHandle();
        applyDockAnchor();
        if(announce) showToast('把手已回到屏幕右侧中间');
      }
      function startDockDrag(event,target){
        if(!fullscreenActive||dockDrag) return;
        if(typeof event.button==='number'&&event.button!==0) return;
        var m=dockMetrics();
        dockDrag={
          id:event.pointerId,
          startX:event.clientX,
          startY:event.clientY,
          originX:dockAnchor.fx*m.vw,
          originY:dockAnchor.fy*m.vh,
          handle:target===fullscreenDockToggle,
          moved:false,
          target:target||null
        };
        app.classList.add('dock-dragging');
        noteDockActivity();
        if(target&&target.setPointerCapture&&event.pointerId!==undefined){
          try{ target.setPointerCapture(event.pointerId); }catch(e){}
        }
        // preventDefault 会阻止默认聚焦，而「焦点不在控制栏里」正是自动收起的前提；
        // 拖把手时手动把焦点放到把手上（收起逻辑把把手排除在外）。
        if(target===fullscreenDockToggle&&typeof target.focus==='function'){
          try{ target.focus({preventScroll:true}); }catch(e){ target.focus(); }
        }
        event.preventDefault();
      }
      function moveDockDrag(event){
        if(!dockDrag) return;
        if(dockDrag.id!==undefined&&event.pointerId!==undefined&&event.pointerId!==dockDrag.id) return;
        var m=dockMetrics();
        if(!m.vw||!m.vh) return;
        var dx=event.clientX-dockDrag.startX;
        var dy=event.clientY-dockDrag.startY;
        if(Math.abs(dx)+Math.abs(dy)>4) dockDrag.moved=true;
        if(dockDrag.handle){
          // 把手：竖直方向沿边移动（用指针绝对位置，避免原点比例与像素混算），
          // 水平方向过屏幕中线就换到另一侧。
          dockHandle.fy=clampNumber(event.clientY/m.vh,0,1);
          if(event.clientX<m.vw*0.5) dockHandle.side='left';
          else dockHandle.side='right';
        }else{
          dockAnchor.fx=clampNumber((dockDrag.originX+dx)/m.vw,0,1);
          dockAnchor.fy=clampNumber((dockDrag.originY+dy)/m.vh,0,1);
        }
        applyDockAnchor();
        noteDockActivity();
      }
      function endDockDrag(){
        if(!dockDrag) return;
        var moved=dockDrag.moved;
        var target=dockDrag.target;
        var wasHandle=dockDrag.handle;
        dockDrag=null;
        app.classList.remove('dock-dragging');
        if(target&&target.releasePointerCapture&&target.hasPointerCapture){
          try{ target.releasePointerCapture(); }catch(e){}
        }
        dockDragEndedAt=moved?Date.now():0;
        if(moved){ if(wasHandle) saveDockHandle(); else saveDockAnchor(); }
        noteDockActivity();
      }
      function nudgeDockHandle(dx,dy){
        var m=dockMetrics();
        if(!m.vw||!m.vh) return;
        if(dx<0) dockHandle.side='left';
        else if(dx>0) dockHandle.side='right';
        if(dy) dockHandle.fy=clampNumber(dockHandle.fy+dy/m.vh,0,1);
        applyDockAnchor();
        saveDockHandle();
        noteDockActivity();
      }
      // Windowed mode uses the workspace bounds, independent of fullscreen anchors.
      function bindFloatingToggle(button){
        var drag=null;
        button.addEventListener('pointerdown',function(e){
          if(fullscreenActive || drag || !e.isPrimary || e.button!==0) return;
          drag={id:e.pointerId,x:e.clientX,y:e.clientY,moved:false};
          button.setPointerCapture(e.pointerId);
        });
        button.addEventListener('pointermove',function(e){
          if(!drag || drag.id!==e.pointerId || fullscreenActive) return;
          if(!drag.moved && Math.hypot(e.clientX-drag.x,e.clientY-drag.y)<5) return;
          var parent=button.offsetParent;
          if(!parent) return;
          var rect=parent.getBoundingClientRect();
          var x=e.clientX-rect.left, y=e.clientY-rect.top;
          drag.moved=true;
          button.dataset.floatSide=x<rect.width/2?'left':'right';
          button.style.setProperty('--float-x',clampNumber(x-22,0,rect.width-44)+'px');
          button.style.setProperty('--float-y',clampNumber(y-22,0,rect.height-44)/rect.height*100+'%');
          button.classList.add('floating');
        });
        function finish(e){
          if(!drag || drag.id!==e.pointerId) return;
          if(drag.moved){
            button.classList.remove('floating');
            dockDragEndedAt=Date.now();
          }
          drag=null;
        }
        ['pointerup','pointercancel','lostpointercapture'].forEach(function(type){
          button.addEventListener(type,finish);
        });
      }
      if(fullscreenDockToggle) bindFloatingToggle(fullscreenDockToggle);
      function bindDockDragTargets(){
        var grip=dockGrip();
        [fullscreenDockToggle,grip].forEach(function(el){
          if(!el) return;
          el.addEventListener('pointerdown',function(event){ startDockDrag(event,el); });
          // 把手双击 = 回到右侧居中；控制栏握把双击 = 控制栏复位到底部居中。
          el.addEventListener('dblclick',function(event){
            event.preventDefault();
            if(!fullscreenActive) return;
            if(el===fullscreenDockToggle) resetDockHandle(true); else resetDockAnchor(true);
          });
        });
        if(ctrlDock){
          // 控制栏本体也能拖：只认空白处/分隔线，按钮与弹出菜单照旧各自响应。
          ctrlDock.addEventListener('pointerdown',function(event){
            if(!fullscreenActive) return;
            var target=event.target;
            if(target&&target.closest&&target.closest('button,.cb-pop,.dock-grip')) return;
            startDockDrag(event,grip||ctrlDock);
          });
        }
        window.addEventListener('pointermove',moveDockDrag,{passive:false});
        window.addEventListener('pointerup',endDockDrag);
        window.addEventListener('pointercancel',endDockDrag);
        if(fullscreenDockToggle){
          fullscreenDockToggle.addEventListener('keydown',function(event){
            if(!fullscreenActive) return;
            var step=event.shiftKey?8:32;
            // 把手只在边上：左右 = 换边，上下 = 沿边移动。
            if(event.key==='ArrowLeft'){ nudgeDockHandle(-1,0); }
            else if(event.key==='ArrowRight'){ nudgeDockHandle(1,0); }
            else if(event.key==='ArrowUp'){ nudgeDockHandle(0,-step); }
            else if(event.key==='ArrowDown'){ nudgeDockHandle(0,step); }
            else if(event.key==='Home'||event.key==='0'){ resetDockHandle(true); }
            else return;
            event.preventDefault();
          });
        }
      }
      loadDockAnchor();
      bindDockDragTargets();
      /* 当前的全屏元素：带 webkit 前缀的旧内核也要认（认不出来就会把「真全屏」当成
         「没进全屏」，屏幕方向锁也拿不到许可）。 */
      function nativeFullscreenElement(){
        return document.fullscreenElement||document.webkitFullscreenElement||null;
      }
      /* 真·全屏要多试几种写法：{navigationUI:'hide'} 是 Chrome 专有选项，个别内核会
         连整个请求一起拒掉；拒了就退回不带参数的调用，再退到 webkit 前缀。全都失败
         时保留纯 CSS 全屏（.app.is-fullscreen），但那样浏览器地址栏还在、屏幕方向锁
         也被浏览器拒绝——用户看到的「全屏后画面变小」正是这种情况。 */
      function requestNativeFullscreen(){
        var requests=[];
        if(typeof app.requestFullscreen==='function'){
          requests.push(function(){ return app.requestFullscreen({navigationUI:'hide'}); });
          requests.push(function(){ return app.requestFullscreen(); });
        }
        if(typeof app.webkitRequestFullscreen==='function'){
          requests.push(function(){ return app.webkitRequestFullscreen(); });
        }
        if(!requests.length) return;
        var index=0;
        function attempt(){
          if(index>=requests.length) return;
          var call=requests[index];
          index+=1;
          var result=null;
          try{ result=call(); }catch(e){ attempt(); return; }
          if(result&&typeof result.then==='function'){
            result.then(function(){
              if(nativeFullscreenElement()===app) applyFullscreenState(true,true);
            },function(){ attempt(); });
            return;
          }
          if(nativeFullscreenElement()===app) applyFullscreenState(true,true);
        }
        attempt();
      }
      function enterFullscreen(){
        if(fullscreenActive||!app) return;
        closeMoreMenu(true);
        applyFullscreenState(true,false);
        requestNativeFullscreen();
      }
      function exitFullscreen(){
        var nativeMode=nativeFullscreenElement()===app;
        if(nativeMode){
          try{
            var exit=typeof document.exitFullscreen==='function'
              ? document.exitFullscreen()
              : (typeof document.webkitExitFullscreen==='function'?document.webkitExitFullscreen():null);
            if(exit&&typeof exit.catch==='function') exit.catch(function(){});
          }catch(e){}
        }
        applyFullscreenState(false,false);
      }
      document.addEventListener('fullscreenchange',function(){
        var nativeMode=nativeFullscreenElement()===app;
        applyFullscreenState(nativeMode,nativeMode);
      });
      document.addEventListener('webkitfullscreenchange',function(){
        var nativeMode=nativeFullscreenElement()===app;
        applyFullscreenState(nativeMode,nativeMode);
      });
      document.addEventListener('scrcpygate:videosize',function(event){ syncVideoOrientation(event&&event.detail); renderQualityMeta(); });
      window.addEventListener('orientationchange',function(){ syncVideoOrientation(); syncKeyboardViewport(); applyDockAnchor(); });
      window.addEventListener('resize',function(){ syncVideoOrientation(); applyDockAnchor(); });

      function moreMenuItems(){
        return Array.prototype.slice.call(cbPop ? cbPop.querySelectorAll('[role^="menuitem"]') : []).filter(function(item){ return !item.disabled&&item.getBoundingClientRect().width>0; });
      }
      function openMoreMenu(){
        if(!cbPop || moreBtn.disabled) return;
        moreMenuReturnFocus=document.activeElement===moreBtn?moreBtn:null;
        closeFixedPops(cbPop);
        cbPop.classList.add('open');
        moreBtn.setAttribute('aria-expanded','true');
        var r=moreBtn.getBoundingClientRect();
        var w=cbPop.offsetWidth||172;
        var viewportBottom=window.innerHeight;
        if(window.visualViewport){ viewportBottom=Math.min(viewportBottom,(Number(window.visualViewport.offsetTop)||0)+(Number(window.visualViewport.height)||viewportBottom)); }
        cbPop.style.maxHeight=Math.max(80,viewportBottom-16)+'px';
        var h=cbPop.offsetHeight||104;
        cbPop.style.left=Math.max(8,Math.min(r.right-w,window.innerWidth-w-8))+'px';
        var top=r.bottom+6;
        if(top+h>viewportBottom-8){ top=Math.max(8,r.top-h-6); }
        cbPop.style.top=top+'px';
        var first=moreMenuItems()[0];
        // preventScroll 必须带上：默认的 focus() 会把刚打开的面板滚进视野，
        // 触发 capture 阶段的 scroll 监听 → closeFixedPops() 立刻把它关掉，
        // 表现就是「第一次点更多没反应、第二次才出来」（手机上尤其明显）。
        if(first){ try{ first.focus({preventScroll:true}); }catch(e){ first.focus(); } }
      }
      moreBtn.addEventListener('click',function(e){
        e.stopPropagation();
        var was=cbPop.classList.contains('open');
        if(mirrorControlTools) mirrorControlTools.action('menu_toggle',{open:!was});
        if(was) closeMoreMenu(true);
        else openMoreMenu();
      });
      if(cbPop) cbPop.addEventListener('click',function(e){
        if(e.target.closest('button')) closeMoreMenu(true);
      },true);
      if(cbPop) cbPop.addEventListener('keydown',function(e){
        var items=moreMenuItems();
        if(e.key==='Escape'){
          e.preventDefault();
          e.stopPropagation();
          closeMoreMenu(true);
          return;
        }
        if(!items.length) return;
        var index=items.indexOf(document.activeElement);
        var next=-1;
        if(e.key==='ArrowDown'||e.key==='ArrowRight') next=(index+1+items.length)%items.length;
        else if(e.key==='ArrowUp'||e.key==='ArrowLeft') next=(index-1+items.length)%items.length;
        else if(e.key==='Home') next=0;
        else if(e.key==='End') next=items.length-1;
        if(next>=0){ e.preventDefault(); try{ items[next].focus({preventScroll:true}); }catch(err){ items[next].focus(); } }
      });
      if(fullscreenBtn) fullscreenBtn.addEventListener('click',function(){
        if(moreActionBusy) return;
        if(mirrorControlTools) mirrorControlTools.action('fullscreen_toggle',{active:!fullscreenActive});
        moreActionBusy=true;
        if(fullscreenActive) exitFullscreen(); else enterFullscreen();
        moreActionBusy=false;
        renderControl();
      });
      // 旋转：每次点击在自动摆正的基础上顺时针 +90°（点满四次回到自动角度）。
      if(rotateBtn) rotateBtn.addEventListener('click',function(){
        if(rotateBtn.disabled) return;
        rotateViewClockwise();
      });
      if(resetViewBtn) resetViewBtn.addEventListener('click',function(){
        if(resetViewBtn.disabled) return;
        closeMoreMenu(true);
        resetViewOrientation();
      });
      deviceActionBtns.forEach(function(button){
        button.addEventListener('click',function(){
          if(button.disabled||moreActionBusy) return;
          var action=button.getAttribute('data-device-action');
          closeMoreMenu(true);
          moreActionBusy=true;
          renderControl();
          sessionAction(action,'控制指令已发送，请确认设备响应').catch(function(){
            // sessionAction already shows the transport failure.
          }).finally(function(){ moreActionBusy=false; renderControl(); });
        });
      });
      if(fullscreenDockToggle) fullscreenDockToggle.addEventListener('click',function(event){        // 刚拖过 / 双击复位：都不要当成「展开-收起」。
        if(Date.now()-dockDragEndedAt<250) return;
        if(event&&event.detail>1) return;
        setFullscreenDockHidden(!dockHidden);
      });

      function toggleKeyboard(source){
        if(moreActionBusy) return;
        // The menu entry is the recovery path: focus the proxy again even if
        // the previous attempt reported an active state without showing IME.
        var next=source==='menu'?true:!keyboardOn;
        moreActionBusy=true;
        closeMoreMenu(true);
        renderControl();
        var successText=source==='menu'
          ? (keyboardOn?'备用键盘已重新打开':'备用键盘已开启')
          : (next?'键盘已开启':'键盘已关闭');
        sessionAction('keyboard',successText,{enabled:next}).then(function(){ moreActionBusy=false; renderControl(); },function(error){
          moreActionBusy=false;
          renderControl();
          if(source==='direct') showToast('键盘未响应，请在更多菜单中重试');
          return null;
        });
      }
      if(keyboardBtn) keyboardBtn.addEventListener('click',function(){ toggleKeyboard('direct'); });
      if(popKeyboard) popKeyboard.addEventListener('click',function(){ toggleKeyboard('menu'); });
      function toggleFullscreenControl(){
        if(!workbenchFeatureEnabled('auto_control'))return;
        fullscreenAutoControl=!fullscreenAutoControl;
        try{ localStorage.setItem(FULLSCREEN_AUTO_CONTROL_KEY,fullscreenAutoControl?'1':'0'); }catch(e){}
        renderAutoControlToggle();
        showToast(fullscreenAutoControl?'全屏后默认获取控制已开启':'全屏后默认获取控制已关闭');
        fullscreenControlAttempt=-1;
        if(fullscreenAutoControl) autoAcquireControlOnFullscreen();
      }
      if(popAutoControl) popAutoControl.addEventListener('click',toggleFullscreenControl);
      if(fullscreenAutoControlBtn) fullscreenAutoControlBtn.addEventListener('click',toggleFullscreenControl);
      if(watchAutoControlBtn) watchAutoControlBtn.addEventListener('click',function(){
        watchAutoControl=!watchAutoControl;
        try{ localStorage.setItem(WATCH_AUTO_CONTROL_KEY,watchAutoControl?'1':'0'); }catch(e){}
        renderWatchAutoControlToggle();
        showToast(watchAutoControl?'投屏自动获取控制已开启':'投屏自动获取控制已关闭');
        watchAutoControlAttemptGeneration=-1;
        if(watchAutoControl) autoAcquireControlOnWatch();
      });
      /* ---------- 截图：复制到剪贴板，不支持时回退下载 ---------- */
      function screenshotCanvas(){
        var v2=window.ScrcpyGateV2;
        var source=v2&&v2.state&&v2.state.videoEl?v2.state.videoEl:null;
        var width=0,height=0;
        if(source&&Number(source.videoWidth)>0&&Number(source.videoHeight)>0){
          width=Number(source.videoWidth);
          height=Number(source.videoHeight);
        }else{
          var fallback=document.getElementById('raw-v2-surface');
          if(fallback&&Number(fallback.width)>0&&Number(fallback.height)>0){
            source=fallback;
            width=Number(fallback.width);
            height=Number(fallback.height);
          }
        }
        if(!source||!(width>0&&height>0)) return null;
        // Keep the current display orientation first, then normalize the
        // exported image to landscape. A portrait phone screenshot is rotated
        // clockwise once in the PNG only; the live view and touch mapping stay
        // unchanged.
        var rotation=viewRotationDegrees();
        var transposed=rotation===90||rotation===270;
        var displayWidth=transposed?height:width;
        var displayHeight=transposed?width:height;
        if(displayHeight>displayWidth) rotation=(rotation+90)%360;
        transposed=rotation===90||rotation===270;
        var canvas=document.createElement('canvas');
        canvas.width=transposed?height:width;
        canvas.height=transposed?width:height;
        var ctx=canvas.getContext('2d');
        if(!ctx) return null;
        try{
          if(rotation===0){
            ctx.drawImage(source,0,0,width,height);
          }else{
            ctx.translate(canvas.width/2,canvas.height/2);
            ctx.rotate(rotation*Math.PI/180);
            ctx.drawImage(source,-width/2,-height/2,width,height);
          }
        }catch(e){ return null; }
        return canvas;
      }
      function dataUrlToBlob(dataUrl){
        var parts=String(dataUrl||'').split(',');
        if(parts.length<2) return null;
        var mime=(parts[0].match(/:(.*?);/)||[])[1]||'image/png';
        try{
          var binary=atob(parts[1]);
          var bytes=new Uint8Array(binary.length);
          for(var i=0;i<binary.length;i+=1) bytes[i]=binary.charCodeAt(i);
          return new Blob([bytes],{type:mime});
        }catch(e){ return null; }
      }
      function screenshotFileName(){
        var name=selectedDevice&&selectedDevice.name?String(selectedDevice.name):'shot';
        name=name.replace(/[^\w\u4e00-\u9fa5-]+/g,'_').slice(0,40)||'shot';
        return 'scrcpygate-'+name+'-'+Date.now()+'.png';
      }
      function downloadScreenshot(blob,fileName){
        var url=URL.createObjectURL(blob);
        var link=document.createElement('a');
        link.href=url;
        link.download=fileName;
        link.rel='noopener';
        document.body.appendChild(link);
        link.click();
        link.remove();
        window.setTimeout(function(){ try{ URL.revokeObjectURL(url); }catch(e){} },4000);
      }
      function takeScreenshot(){
        var canvas=screenshotCanvas();
        if(!canvas){ showToast('当前没有可截取的画面'); return; }
        var blob=null;
        try{ blob=dataUrlToBlob(canvas.toDataURL('image/png')); }catch(e){ blob=null; }
        if(!blob){ showToast('截图失败，请重试'); return; }
        var fileName=screenshotFileName();
        var clipboard=navigator.clipboard;
        if(clipboard&&typeof clipboard.write==='function'&&typeof window.ClipboardItem==='function'){
          try{
            clipboard.write([new ClipboardItem({'image/png':blob})]).then(function(){
              showToast('截图已复制到剪贴板');
            },function(){
              downloadScreenshot(blob,fileName);
              showToast('浏览器未授权复制图片，已改为下载');
            });
            return;
          }catch(e){}
        }
        downloadScreenshot(blob,fileName);
        showToast('浏览器不支持复制图片，已改为下载');
      }
      if(popShot) popShot.addEventListener('click',function(){
        if(moreActionBusy) return;
        moreActionBusy=true;
        closeMoreMenu(true);
        try{ takeScreenshot(); }catch(e){ showToast('截图失败，请重试'); }
        moreActionBusy=false;
        renderControl();
      });

      /* ---------- 关闭弹层 ---------- */
      document.addEventListener('click',function(e){
        if(e.target.closest('#cb-more')||e.target.closest('#cb-pop')||e.target.closest('#notify-pop')||e.target.closest('#notify-btn')) return;
        closeFixedPops();
      });
      window.addEventListener('scroll',function(e){
        // 「更多」面板打开时浏览器会把聚焦项滚进视野，这会让控制栏本身滚一下；
        // 那不是用户滚动页面，不能因此把面板关掉（否则第一次点更多看着像没反应）。
        var target=e&&e.target;
        if(target&&target.closest&&(target.closest('#ctrl-dock')||target.closest('#cb-pop'))) return;
        closeFixedPops();
      },true);
      window.addEventListener('resize',function(){ closeFixedPops(); });

      /* ---------- 画面菜单（显示与画质 · Apple 风格,与后台"画质与传输"对齐） ---------- */
      var vpPanel=document.getElementById('vp-panel');
      var vpBackdrop=document.getElementById('vp-backdrop');
      var vpPresetsBox=document.getElementById('vp-presets');
      var vpFitSeg=document.getElementById('vp-fit');
      var vpModeSeg=document.getElementById('vp-mode');
      var vpStatus=document.getElementById('vp-status');
      var vpStatusDot=document.getElementById('vp-status-dot');
      var vpStatusText=document.getElementById('vp-status-text');
      var vpFullscreen=document.getElementById('vp-fullscreen');
      var vpLoaded=false;
      var vpBusy=false;
      var vpPresets=[];
      var vpSelectedPresetId='';
      var vpParams={ resMode:'1280x720', customW:1280, customH:720, fps:30, bitrate:3 };
      var vpMode='rawV2';
      var vpModeOptions=['rawV2'];
      var vpFit='contain';
      var vpApplyPending=false;
      function vpPresetById(id){ for(var i=0;i<vpPresets.length;i++){ if(vpPresets[i].id===id) return vpPresets[i]; } return null; }
      function vpQualitySpec(width,height,fps,bitrate){
        var edge=Math.max(Number(width),Number(height));
        var adapter=window.ScrcpyGateV2;
        var resolution=adapter&&typeof adapter.resolutionCapLabel==='function'
          ? tr(adapter.resolutionCapLabel(edge)) : tr('长边上限')+' '+edge+'px';
        return resolution+' · ≤'+fps+'fps · '+bitrate+'Mbps';
      }
      function vpParamsSpec(){
        var dims=vpParams.resMode==='custom' ? [vpParams.customW,vpParams.customH] : String(vpParams.resMode).split('x');
        return vpQualitySpec(dims[0],dims[1],vpParams.fps,vpParams.bitrate);
      }
      function vpSyncSeg(seg){
        if(!seg) return;
        var thumb=seg.querySelector('.vp-seg-thumb');
        var active=seg.querySelector('button[aria-pressed="true"],button[aria-selected="true"]');
        if(!thumb||!active) return;
        thumb.style.width=active.offsetWidth+'px';
        thumb.style.transform='translateX('+(active.offsetLeft-parseFloat(getComputedStyle(thumb).left))+'px)';
      }
      function vpSyncSegs(){ vpSyncSeg(vpFitSeg); vpSyncSeg(vpModeSeg); }
      function vpSetStatus(text,state){
        vpStatus.classList.remove('busy','error','draft');
        if(state) vpStatus.classList.add(state);
        vpStatusDot.innerHTML=state==='busy' ? '<span class="vp-status-spinner" aria-hidden="true"></span>' : '<i data-lucide="'+(state==='draft'?'pencil':state==='error'?'alert-circle':'check')+'"></i>';
        vpStatusText.textContent=text;
        if(window.lucide) lucide.createIcons();
      }
      function vpRenderPresets(){
        if(!vpPresetsBox) return;
        var html=vpPresets.map(function(p){
          var on=p.id===vpSelectedPresetId;
          return '<button class="vp-profile-card'+(on?' active':'')+'" type="button" role="radio" aria-checked="'+(on?'true':'false')+'" data-preset-id="'+escHtml(p.id)+'">'
            +'<span class="vp-p-main"><span class="vp-p-name">'+escHtml(p.name)+'</span><span class="vp-p-desc" title="'+escHtml(tr('长边上限')+' '+Math.max(p.width,p.height)+' px')+'">'+escHtml(vpQualitySpec(p.width,p.height,p.fps,p.bitrate))+'</span></span>'
            +'<span class="vp-p-check" aria-hidden="true"><i data-lucide="check"></i></span></button>';
        }).join('');
        vpPresetsBox.innerHTML=html||'<p class="vp-note">'+escHtml(tr('管理员尚未启用任何画质预设'))+'</p>';
        vpPresetsBox.querySelectorAll('[data-preset-id]').forEach(function(card){
          card.addEventListener('click',function(){
            var id=card.getAttribute('data-preset-id');
            vpSelectedPresetId=id;
            var preset=vpPresetById(id);
            if(preset){
              vpParams={ resMode:preset.width+'x'+preset.height, customW:preset.width, customH:preset.height, fps:preset.fps, bitrate:preset.bitrate };
            }
            vpRenderPresets();
            vpApply();
          });
        });
        if(window.lucide) lucide.createIcons();
      }
      function vpRenderModes(){
        // 传输模式已从工作台移除(协议属于后台「传输链路」);保留状态以便保存时不丢失该字段。
        if(!vpModeSeg) return;
        var modes=vpModeOptions.length?vpModeOptions:['rawV2'];
        if(modes.indexOf(vpMode)<0) vpMode=modes[0];
        vpModeSeg.querySelectorAll('button').forEach(function(b){ b.remove(); });
        var thumb=vpModeSeg.querySelector('.vp-seg-thumb');
        modes.forEach(function(mode){
          var btn=document.createElement('button');
          btn.type='button';
          btn.setAttribute('data-mode',mode);
          btn.setAttribute('aria-pressed',String(mode===vpMode));
          btn.textContent=mode==='rawV2'?'Raw v2':(mode==='legacy'?'legacy · 诊断':mode);
          btn.addEventListener('click',function(){
            if(vpMode===mode) return;
            vpMode=mode;
            vpModeSeg.querySelectorAll('button').forEach(function(b){ b.setAttribute('aria-pressed',String(b===btn)); });
            vpSyncSeg(vpModeSeg);
            vpApply();
          });
          vpModeSeg.insertBefore(btn,thumb);
        });
        vpSyncSeg(vpModeSeg);
      }
      function vpPayload(){
        return { deviceId:selectedDevice&&selectedDevice.id||'', presetId:vpSelectedPresetId, defaultMode:vpMode };
      }
      function vpUpdatePill(confirmed){
        var preset=vpPresetById(vpSelectedPresetId);
        var name=preset?preset.name:tr('默认画质');
        var el=document.getElementById('mirror-quality-name');
        // Keep unsaved preferences out of the live stream status.
        if(confirmed&&!streamLive()){
          if(el) el.textContent=name;
          qualityMetaBase=vpParamsSpec();
          renderQualityMeta();
        }
        var summary=document.getElementById('vp-summary-text');
        if(summary) summary.textContent=name+' · '+vpParamsSpec();
      }
      function vpAdoptQualityResult(result){
        if(!result) return;
        var applied=result.applyResult||result.applied||result;
        var effective=applied&&applied.effective||applied&&applied.preferences;
        var config=result.config||result.settings||result.params;
        if(config){
          vpParams={
            resMode:String(config.resMode||vpParams.resMode),
            customW:Number(config.customW||vpParams.customW),
            customH:Number(config.customH||vpParams.customH),
            fps:Number(config.fps||vpParams.fps),
            bitrate:Number(config.bitrate||vpParams.bitrate)
          };
          if(config.defaultMode) vpMode=String(config.defaultMode);
        }
        var selected=String(result.selectedPresetId||result.presetId||'');
        if(selected && vpPresetById(selected)) vpSelectedPresetId=selected;
        else if(effective && effective.profile && vpPresetById(String(effective.profile))) vpSelectedPresetId=String(effective.profile);
        else if(effective && effective.profile==='custom') vpSelectedPresetId='';
        vpRenderPresets();
        vpUpdatePill(true);
      }
      function vpApply(){
        if(vpBusy){ vpApplyPending=true; return; }
        if(!vpPresetById(vpSelectedPresetId)) return;
        vpBusy=true;
        vpApplyPending=false;
        vpSetStatus('正在应用…','busy');
        var payload=vpPayload();
        var submitted=JSON.stringify(payload);
        var p=(window.ScrcpyGateApi&&window.ScrcpyGateApi.isConfigured('quality.update'))
          ? window.ScrcpyGateApi.configured('quality.update',{method:'PUT',body:payload})
          : Promise.reject(new Error('画质服务未连接'));
        p.then(function(result){
          if(result&&result.stale||payload.deviceId!==(selectedDevice&&selectedDevice.id||'')) return;
          if(submitted!==JSON.stringify(vpPayload())) return;
          vpAdoptQualityResult(result);
          vpSetStatus(result&&result.deferred?'已保存 · 当前有多个观看端，视频重启已延后':(result&&result.restarted?'已应用 · 视频流已重启':'已应用'));
        }).catch(function(error){
          if(payload.deviceId===(selectedDevice&&selectedDevice.id||'')) vpSetStatus('应用失败 · '+apiErrorText(error),'error');
        }).finally(function(){
          vpBusy=false;
          if(vpApplyPending&&payload.deviceId===(selectedDevice&&selectedDevice.id||'')) vpApply();
          else vpApplyPending=false;
        });
      }
      function vpLoad(){
        vpLoaded=true;
        var p=(window.ScrcpyGateApi&&window.ScrcpyGateApi.isConfigured('quality.config'))
          ? window.ScrcpyGateApi.configured('quality.config',{})
          : Promise.resolve(null);
        p.then(function(payload){
          var d=payload&&(payload.data&&typeof payload.data==='object'?payload.data:payload)||null;
          if(d){
            var rawPresets=(d.presets&&d.presets.items)?d.presets.items:(d.presets||[]);
            vpPresets=(Array.isArray(rawPresets)?rawPresets:[]).map(function(p){
              return { id:String(p.id||p.presetId||''), name:String(p.name||p.displayName||'未命名预设'), width:Number(p.width||0), height:Number(p.height||0), fps:Number(p.fps||p.frameRate||30), bitrate:Number(p.bitrate||p.bitrateMbps||3), builtin:!!(p.builtin||p.system), enabled:p.enabled!==false, projectionAllowed:p.projectionAllowed!==false && p.projection_allowed!==false, fullscreenAllowed:p.fullscreenAllowed!==false && p.fullscreen_allowed!==false, fullscreenOnly:p.fullscreenOnly===true || p.fullscreen_only===true };
            }).filter(function(p){ return p.id; });
            var _enabledPresets=Array.isArray(d.enabled_presets)?d.enabled_presets.map(function(id){ return String(id); }):[];
            var _selectedForFilter=String(d.selectedPresetId||d.presetId||'');
            // 后台预设卡片上的「工作台可选」开关对所有人生效（含管理员的工作台）：
            // 关掉的预设不在这里出现，但保留当前正在使用的那个，避免选中的预设消失。
            var fullscreenId=String(d.fullscreenQuality||(d.config||{}).fullscreenQuality||'');
            var fullscreenPreset=vpPresetById(fullscreenId);
            vpFullscreen.textContent=fullscreenPreset?fullscreenPreset.name:tr('跟随当前预设');
            document.getElementById('vp-fullscreen-field').hidden=false;
            vpPresets=vpPresets.filter(function(p){
              if(p.projectionAllowed===false) return false;
              if(!_enabledPresets.length) return true;
              return _enabledPresets.indexOf(p.id)>=0||p.id===_selectedForFilter;
            });
            var params=d.config||d.settings||d.params||d.current||{};
            vpParams={ resMode:String(params.resMode||'1280x720'), customW:Number(params.customW||1280), customH:Number(params.customH||720), fps:Number(params.fps||30), bitrate:Number(params.bitrate||3) };
            vpSelectedPresetId=String(d.selectedPresetId||d.presetId||'');
            var modes=[];
            if(d.rawV2===true||params.rawV2===true) modes.push('rawV2');
            if(d.protoAvail===true||params.protoAvail===true) modes.push('protocol');
            if(d.legacyAvail===true||params.legacyAvail===true) modes.push('legacy');
            if(!modes.length) modes.push('rawV2');
            vpModeOptions=modes;
            vpMode=String(d.defaultMode||params.defaultMode||'rawV2');
          }
          vpRenderPresets();
          vpRenderModes();
          vpSyncSegs();
          vpUpdatePill(true);
          vpSetStatus(d?'画质设置已同步':'画质服务未连接,使用内置默认值');
        }).catch(function(){
          vpRenderPresets();
          vpRenderModes();
          vpSyncSegs();
          vpSetStatus('画质数据不可用,当前为内置默认值','error');
        });
      }
      var panelOpeners=new WeakMap();
      function rememberPanelOpener(panel){
        if(panel&&!panel.classList.contains('open')) panelOpeners.set(panel,document.activeElement);
      }
      function releasePanelFocus(panel){
        if(!panel||!panel.contains) return;
        var active=document.activeElement;
        if(active&&active!==document.body&&panel.contains(active)){
          var opener=panelOpeners.get(panel);
          if(opener&&opener.isConnected&&!opener.closest('[inert]')&&!opener.disabled) opener.focus({preventScroll:true});
          else if(typeof active.blur==='function') active.blur();
        }
      }
      document.addEventListener('keydown',function(event){
        if(event.key!=='Tab') return;
        var panel=[gridSettingsDialog,upPanel,tlPanel,apPanel,vpPanel].find(function(item){
          return item&&item.classList.contains('open');
        });
        if(!panel) return;
        var nodes=Array.prototype.filter.call(panel.querySelectorAll('button, [href], input, select, textarea, [tabindex]'),function(node){
          return !node.disabled&&!node.closest('[hidden], [inert]')&&node.tabIndex>=0&&node.getClientRects().length&&getComputedStyle(node).visibility==='visible';
        });
        if(!nodes.length) return;
        var first=nodes[0],last=nodes[nodes.length-1],active=document.activeElement;
        if(!panel.contains(active)||(event.shiftKey?active===first:active===last)){
          event.preventDefault();
          (event.shiftKey?last:first).focus();
        }
      },true);
      function vpOpen(){
        rememberPanelOpener(vpPanel);
        if(!vpLoaded) vpLoad();
        apClose();
        upClose();
        tlClose();
        vpPanel.classList.add('open');
        vpBackdrop.classList.add('open');
        vpPanel.setAttribute('aria-hidden','false');
        vpPanel.removeAttribute('inert');
        vpBackdrop.setAttribute('aria-hidden','false');
        document.body.classList.remove('sg-mobile-nav');
        var scrim=document.getElementById('mobile-scrim');
        if(scrim){ scrim.classList.remove('open'); scrim.setAttribute('aria-hidden','true'); }
        vpPanel.classList.add('segment-initializing');
        vpSyncSegs();
        void vpPanel.offsetWidth;
        vpPanel.classList.remove('segment-initializing');
        var closeBtn=document.getElementById('vp-close');
        if(closeBtn) closeBtn.focus();
      }
      function vpClose(){
        vpPanel.classList.remove('open');
        vpBackdrop.classList.remove('open');
        releasePanelFocus(vpPanel);
        vpPanel.setAttribute('aria-hidden','true');
        vpPanel.setAttribute('inert','');
        vpBackdrop.setAttribute('aria-hidden','true');
      }
      document.getElementById('visual-item').addEventListener('click',function(e){
        e.preventDefault();
        vpOpen();
      });
      document.getElementById('vp-close').addEventListener('click',vpClose);
      vpBackdrop.addEventListener('click',vpClose);
      vpFitSeg.querySelectorAll('button').forEach(function(btn){
        btn.addEventListener('click',function(){
          vpFit=btn.getAttribute('data-fit');
          vpFitSeg.querySelectorAll('button').forEach(function(b){ b.setAttribute('aria-pressed',String(b===btn)); });
          vpSyncSeg(vpFitSeg);
          var box=document.getElementById('video-box');
          if(box) box.classList.toggle('fit-original',vpFit==='original');
          try{ localStorage.setItem('scrcpygate-fit',vpFit); }catch(e){}
        });
      });
      try{
        var savedFit=localStorage.getItem('scrcpygate-fit');
        if(savedFit==='original'){
          vpFit='original';
          var oBtn=vpFitSeg.querySelector('[data-fit="original"]');
          var cBtn=vpFitSeg.querySelector('[data-fit="contain"]');
          if(oBtn) oBtn.setAttribute('aria-pressed','true');
          if(cBtn) cBtn.setAttribute('aria-pressed','false');
          var fitBox=document.getElementById('video-box');
          if(fitBox) fitBox.classList.add('fit-original');
        }
      }catch(e){}
      window.addEventListener('resize',function(){ if(vpPanel.classList.contains('open')) vpSyncSegs(); });

      /* ---------- ALAS 菜单（与后台"ALAS 管理"对齐 · Apple 风格） ---------- */
      var apPanel=document.getElementById('ap-panel');
      var apBackdrop=document.getElementById('ap-backdrop');
      var apDeviceName=document.getElementById('ap-device-name');
      var apDeviceMeta=document.getElementById('ap-device-meta');
      var apConfigSingle=document.getElementById('ap-config-single');
      var apConfigName=document.getElementById('ap-config-name');
      var apConfigTask=document.getElementById('ap-config-task');
      var apConfigChip=document.getElementById('ap-config-chip');
      var apEmpty=document.getElementById('ap-empty');
      var apState=document.getElementById('ap-state');
      var apStateLabel=document.getElementById('ap-state-label');
      var apStateDetail=document.getElementById('ap-state-detail');
      var apStatus=document.getElementById('ap-status');
      var apStatusDot=document.getElementById('ap-status-dot');
      var apStatusText=document.getElementById('ap-status-text');
      var apToggle=document.getElementById('ap-toggle');
      var apToggleLabel=document.getElementById('ap-toggle-label');
      var apBottomToggle=document.getElementById('cb-alas');
      var apBottomLabel=document.getElementById('cb-alas-label');
      var apBottomState=document.getElementById('cb-alas-state');
      var apRefresh=document.getElementById('ap-refresh');
      var apOpenLink=document.getElementById('ap-open');
      var alasFloatWindow=document.getElementById('alas-float-window');
      var alasFloatAnimation=null;
      var alasFloatMotionEpoch=0;
      var alasFloatHead=document.getElementById('alas-float-head');
      var alasFloatRefresh=document.getElementById('alas-float-refresh');
      var alasFloatCloseButton=document.getElementById('alas-float-close');
      var alasFloatMaximizeButton=document.getElementById('alas-float-maximize');
      var alasFloatReturnFocus=null;
      var alasFloatGeometryReady=false;
      var alasFloatDrag=null;
      var alasFloatRestoreGeometry=null;
      var apBusy=false;
      var apConfig=null;
      var apStateData={ state:'idle', label:'未运行', detail:'选择配置后查看运行状态', stopReason:null };
      var apTransientUntil=0;
      var apLastKnownDevice='';
      var apLastKnownState='unknown';
      var apSyncSeq=0;
      var apStatusSeq=0;
      var apStatusPending=null;
      var apOperationSeq=0;
      var apPollTimer=null;
      var apPageHidden=false;
      var AP_POLL_MS=5000;
      var apCache=Object.create(null);
      var AP_CACHE_TTL=120000;
      var workbenchAlasVisible=true;
      var workbenchAlasEnabled=false;
      function syncWorkbenchAlasVisibility(visible, enabled){
        workbenchAlasVisible=visible!==false;
        if(enabled!==undefined) workbenchAlasEnabled=enabled!==false;
        var showAlas=workbenchAlasVisible&&workbenchAlasEnabled;
        var targets=[
          document.getElementById('alas-item'),
          document.getElementById('cb-alas'),
          document.getElementById('mirror-alas-status-block'),
          document.getElementById('mirror-alas-sep'),
          document.getElementById('mirror-alas-dock-sep-before'),
          document.getElementById('mirror-alas-dock-sep-after')
        ];
        targets.forEach(function(el){
          if(!el) return;
          el.hidden=!showAlas;
          el.setAttribute('aria-hidden',showAlas?'false':'true');
          if(showAlas) el.removeAttribute('inert');
          else el.setAttribute('inert','');
        });
        if(!showAlas){
          apClose();
          alasFloatClose();
        }
        normalizeDockSeparators();
        scheduleDockDensity();
        renderAlasPill(apConfig&&apConfig.name,apStateData.state);
        if(showAlas){
          apRefreshStatus();
        }
        else apStopPolling();
      }
      window.addEventListener('scrcpygate:workbench-alas-visibility',function(e){
        syncWorkbenchAlasVisibility(e.detail&&e.detail.visible,workbenchAlasEnabled);
      });
      window.addEventListener('scrcpygate:workbench-alas-availability',function(e){
        syncWorkbenchAlasVisibility(workbenchAlasVisible,e.detail&&e.detail.enabled);
      });
      if(window.ScrcpyGateV2&&typeof window.ScrcpyGateV2.getWorkbenchAlasVisible==='function'){
        syncWorkbenchAlasVisibility(window.ScrcpyGateV2.getWorkbenchAlasVisible());
      }
      if(window.ScrcpyGateV2&&window.ScrcpyGateV2.state){
        syncWorkbenchAlasVisibility(workbenchAlasVisible,window.ScrcpyGateV2.state.alasEnabled===true);
      }
      /* ---------- 投屏管理：按角色下发的工作台功能开关 + 底部菜单编排 ---------- */
      // 只控制显示与可用性；权限判定仍在服务端。缺省（未下发/未知）一律启用。
      // 状态条按**功能块**各一个开关（设备连接 / 观看端 / 控制权 / ALAS / 画质）。
      // 「剩余时长」按用户要求下线：改由「控制权」块显示谁在控制。
      var WORKBENCH_FEATURE_TARGETS={
        status:['status-pill'],
        status_device:['mirror-device-name','mirror-device-dot','mirror-device-status'],
        status_viewers:['mirror-viewers-label','mirror-viewers-block'],
        status_control:['mirror-control-label','ctrl-state'],
        status_alas:['mirror-alas-label','mirror-alas-dot','mirror-alas-status'],
        status_quality:['mirror-quality-label','mirror-quality-name','mirror-fps','mirror-quality-meta','mirror-video-route','mirror-network','mirror-uplink-warning'],
        notifications:['notify-btn','notify-pop']
      };
      // 画面上的「开始观看」不属于控制栏，仍随 watch 开关一起隐藏。
      var WORKBENCH_EXTRA_TARGETS={ watch:['start-watch'] };
      // 状态条里每个分区（.pill-block）含哪些条目：分区内条目全部关闭时，
      // 分区本身也不再显示（否则会留下一个空的间距或孤立的分隔线）。
      var STATUS_PILL_GROUPS=[
        ['pill-device',['mirror-device-label','mirror-device-name','mirror-device-dot','mirror-device-status']],
        ['pill-viewers',['mirror-viewers-label','mirror-viewers-block']],
        ['pill-control',['mirror-control-label','ctrl-state']],
        ['mirror-alas-status-block',['mirror-alas-label','mirror-alas-dot','mirror-alas-status']],
        ['pill-quality',['mirror-quality-label','mirror-quality-name','mirror-fps','mirror-quality-meta','mirror-uplink-warning']]
      ];
      var workbenchFeatures={};
      function workbenchFeatureEnabled(id){ return !workbenchFeatures||workbenchFeatures[id]!==false; }
      function dockButtonVisible(el){
        if(!el||el.hidden) return false;
        var node=el;
        while(node&&node!==document.body){
          if(node.hidden||(node.hasAttribute&&node.hasAttribute('data-feature-off'))) return false;
          node=node.parentElement;
        }
        return true;
      }
      // 按钮被隐藏后，夹在两组之间的分隔条会留下孤立的竖线：按「两侧还有可见按钮」
      // 重新计算 ctrl-dock 里每条 .ctrl-sep 的可见性。
      function normalizeDockSeparators(){
        var dock=document.getElementById('ctrl-dock');
        if(!dock) return;
        var children=Array.prototype.slice.call(dock.children);
        children.forEach(function(child,index){
          if(!child.classList||!child.classList.contains('ctrl-sep')) return;
          var visibleBefore=false,visibleAfter=false,node;
          for(node=index-1;node>=0;node-=1){
            if(children[node].classList&&children[node].classList.contains('ctrl-sep')) break;
            if(dockButtonVisible(children[node])){ visibleBefore=true; break; }
          }
          for(node=index+1;node<children.length;node+=1){
            if(children[node].classList&&children[node].classList.contains('ctrl-sep')) break;
            if(dockButtonVisible(children[node])){ visibleAfter=true; break; }
          }
          child.hidden=!(visibleBefore&&visibleAfter);
        });
        if(window.ScrcpyGateWorkbenchDock) window.ScrcpyGateWorkbenchDock.syncEdges(dock);
      }
      // 状态条：分区内条目全关 → 分区隐藏；两侧分区都不可见 → 分隔线隐藏。
      // 这里统一用 data-feature-off（只会「加隐藏」，不会把倒计时/ALAS 逻辑
      // 自己要隐藏的分区显示出来），避免和它们互相覆盖。
      function statusNodeHidden(el){
        if(!el) return true;
        for(var node=el;node&&node!==document.body;node=node.parentElement){
          if(node.hidden||(node.hasAttribute&&node.hasAttribute('data-feature-off'))) return true;
        }
        return false;
      }
      function normalizeStatusPill(){
        var pill=document.getElementById('status-pill');
        if(!pill) return;
        STATUS_PILL_GROUPS.forEach(function(entry){
          var block=document.getElementById(entry[0]);
          if(!block) return;
          var allOff=entry[1].every(function(id){
            var el=document.getElementById(id);
            return !el||el.hidden||el.hasAttribute('data-feature-off');
          });
          if(allOff) block.setAttribute('data-feature-off','');
          else block.removeAttribute('data-feature-off');
        });
        var children=Array.prototype.slice.call(pill.children);
        children.forEach(function(child,index){
          if(!child.classList||!child.classList.contains('pill-sep')) return;
          var before=false,after=false,node;
          for(node=index-1;node>=0;node-=1){
            if(children[node].classList&&children[node].classList.contains('pill-sep')) break;
            if(!statusNodeHidden(children[node])){ before=true; break; }
          }
          for(node=index+1;node<children.length;node+=1){
            if(children[node].classList&&children[node].classList.contains('pill-sep')) break;
            if(!statusNodeHidden(children[node])){ after=true; break; }
          }
          if(before&&after) child.removeAttribute('data-feature-off');
          else child.setAttribute('data-feature-off','');
        });
      }

      /* ---------- 本机投屏诊断时间线 ---------- */
      var tlPanel=document.getElementById('tl-panel');
      var tlBackdrop=document.getElementById('tl-backdrop');
      var tlList=document.getElementById('tl-list');
      var tlStats=document.getElementById('tl-stats');
      var tlUnsubscribe=null;
      // timelineApi returns the browser-local timeline exposed by the transport.
      function timelineApi(){ return window.ScrcpyGateV2&&window.ScrcpyGateV2.videoRecord; }
      // renderRecordTimeline refreshes the bounded event list and summary counts.
      function renderRecordTimeline(){
        var api=timelineApi();
        var entries=api?api.entries():[];
        if(tlStats){ var stats=api?api.stats():{}; tlStats.textContent=tr('事件')+' '+Number(stats.total||0)+' · '+tr('错误')+' '+Number(stats.error||0); }
        if(!tlList) return;
        tlList.replaceChildren();
        if(!entries.length){
          var empty=document.createElement('li');
          empty.className='tl-empty';
          empty.textContent=tr('暂无连接或播放事件');
          tlList.appendChild(empty);
        }
        entries.forEach(function(entry){
          var row=document.createElement('li');
          var time=document.createElement('time');
          time.dateTime=new Date(entry.t).toISOString();
          time.textContent=new Date(entry.t).toLocaleTimeString();
          var text=document.createElement('span');
          text.textContent='['+entry.kind+'] '+entry.text;
          row.className='tl-row'+(entry.level==='error'?' error':entry.level==='warn'?' warn':'');
          row.append(time,text);
          tlList.appendChild(row);
        });
      }
      // tlOpen opens the admin panel and subscribes only while it is visible.
      function tlOpen(){
        if(!mirrorIsAdmin()||!tlPanel) return;
        rememberPanelOpener(tlPanel); vpClose(); apClose(); upClose();
        renderRecordTimeline();
        tlPanel.classList.add('open'); tlBackdrop.classList.add('open');
        tlPanel.setAttribute('aria-hidden','false'); tlPanel.removeAttribute('inert');
        tlBackdrop.setAttribute('aria-hidden','false');
        var api=timelineApi();
        if(api&&!tlUnsubscribe) tlUnsubscribe=api.subscribe(renderRecordTimeline);
        var closeBtn=document.getElementById('tl-close'); if(closeBtn) closeBtn.focus();
      }
      // tlClose removes the temporary event subscription and restores focus.
      function tlClose(){
        if(typeof tlUnsubscribe==='function'){ tlUnsubscribe(); tlUnsubscribe=null; }
        if(!tlPanel) return;
        tlPanel.classList.remove('open'); tlBackdrop.classList.remove('open');
        releasePanelFocus(tlPanel); tlPanel.setAttribute('aria-hidden','true');
        tlPanel.setAttribute('inert',''); tlBackdrop.setAttribute('aria-hidden','true');
      }
      // tlExport downloads the current compact timeline as JSON.
      function tlExport(){
        var api=timelineApi(); if(!api) return;
        var url=URL.createObjectURL(new Blob([JSON.stringify(api.json())],{type:'application/json'}));
        var link=document.createElement('a');
        link.href=url; link.download='scrcpygate-mirror-record.json';
        document.body.appendChild(link); link.click(); document.body.removeChild(link);
        window.setTimeout(function(){ URL.revokeObjectURL(url); },4000);
      }
      (function initTimelinePanel(){
        var trigger=document.getElementById('record-item');
        if(trigger) trigger.addEventListener('click',function(event){
          event.preventDefault(); if(!mirrorIsAdmin()) return;
          tlOpen();
        });
        var closeBtn=document.getElementById('tl-close'); if(closeBtn) closeBtn.addEventListener('click',tlClose);
        if(tlBackdrop) tlBackdrop.addEventListener('click',tlClose);
        var exportBtn=document.getElementById('tl-export'); if(exportBtn) exportBtn.addEventListener('click',tlExport);
        var clearBtn=document.getElementById('tl-clear');
        if(clearBtn) clearBtn.addEventListener('click',function(){ var api=timelineApi(); if(api){api.clear();renderRecordTimeline();} });
        var stopBtn=document.getElementById('tl-stop');
        if(stopBtn) stopBtn.addEventListener('click',function(){
          var paused=stopBtn.getAttribute('aria-pressed')!=='true';
          if(timelineApi().setPaused(paused)) stopBtn.setAttribute('aria-pressed',String(paused));
        });
        document.addEventListener('keydown',function(event){ if(event.key==='Escape'&&tlPanel&&tlPanel.classList.contains('open')) tlClose(); });
      })();
      /* ---------- 底部菜单编排（一级 / 二级 + 顺序） ----------
         一级 = 画面下方控制栏，二级 = 「更多」弹出菜单。拖到哪一级就渲染到哪一级：
         元素本身不动代码、只在两个容器之间搬移，外观由所在容器决定（见 mirror-page.css
         里的 .ctrl-dock .cb-item / .cb-pop .cb-btn），因此不会出现"两份表示"不同步。 */
      var DOCK_MENU_IDS={
        watch:['cb-watch'],
        acquire:['cb-acquire'],
        keyboard:['cb-keyboard'],
        nav:['cb-back','cb-home','cb-tasks'],
        fullscreen:['cb-fullscreen'],
        rotate:['cb-rotate'],
        shot:['cb-pop-shot'],
        alt_keyboard:['cb-pop-keyboard'],
        auto_control:['cb-pop-auto-control'],
        text_input:['cb-pop-text'],
        reset_view:['cb-pop-reset-view'],
        volume_up:['cb-pop-volume-up'],
        volume_down:['cb-pop-volume-down'],
        notification_panel:['cb-pop-notification-panel'],
        settings_panel:['cb-pop-settings-panel'],
        collapse_panels:['cb-pop-collapse-panels'],
        more:['cb-more'],
        '@alas':['mirror-alas-dock-sep-before','cb-alas','mirror-alas-dock-sep-after']
      };
      var DOCK_MENU_GROUPS={
        watch:'session',
        acquire:'control',
        keyboard:'control',
        nav:'nav',
        fullscreen:'view',
        rotate:'view',
        shot:'more',
        alt_keyboard:'more',
        auto_control:'control',
        text_input:'control',
        reset_view:'view',
        volume_up:'device',
        volume_down:'device',
        notification_panel:'device',
        settings_panel:'device',
        collapse_panels:'device',
        more:'more',
        '@alas':'alas'
      };
      // 与后端 workbench_features.default_layout() 保持一致：默认排布 = 现有工作台。
      // 画面方向默认自动摆正（跟随设备 + 可用空间），「旋转」按钮在其基础上按 90° 叠加，
      // 点满四次回到自动角度（offset 归零）。
      var DOCK_MENU_DEFAULT={
        level1:['watch','acquire','@alas','nav','keyboard','fullscreen','rotate','more'],
        level2:['shot','alt_keyboard','auto_control','text_input','reset_view','volume_up','volume_down']
      };
      var dockLayout=null;
      function dockMenuLayout(){
        var layout=dockLayout&&typeof dockLayout==='object'?dockLayout:null;
        var level1=layout&&layout.level1?layout.level1.slice():DOCK_MENU_DEFAULT.level1.slice();
        var level2=layout&&layout.level2?layout.level2.slice():DOCK_MENU_DEFAULT.level2.slice();
        // Migrate navigation only when an old layout actually placed it in More.
        var moveNav=level2.indexOf('nav')>=0;
        level2=level2.filter(function(id){ return id!=='nav'&&id!=='@alas'&&DOCK_MENU_IDS[id]; });
        if(level1.indexOf('@alas')<0){
          var alasInsertAt=level1.indexOf('acquire');
          level1.splice(alasInsertAt<0?0:alasInsertAt+1,0,'@alas');
        }
        if(moveNav&&level1.indexOf('nav')<0){
          var navInsertAt=level1.indexOf('fullscreen');
          if(navInsertAt<0) navInsertAt=level1.indexOf('rotate');
          if(navInsertAt<0) navInsertAt=level1.length;
          level1.splice(navInsertAt,0,'nav');
        }
        return {level1:level1.filter(function(id){ return !!DOCK_MENU_IDS[id]; }),level2:level2};
      }
      function dockFeatureEnabled(id){
        // 锚点没有开关：@alas 的显隐由「工作台显示」控制，rotate 始终显示（只可调顺序）。
        return (id==='@alas'||id==='rotate')?true:workbenchFeatureEnabled(id);
      }
      function dockMenuRender(){
        var dock=document.getElementById('ctrl-dock');
        var pop=document.getElementById('cb-pop');
        if(!dock||!pop) return;
        restoreDockOverflow();
        var layout=dockMenuLayout();
        var level1=layout.level1.filter(dockFeatureEnabled);
        var level2=layout.level2.filter(dockFeatureEnabled);
        // 1) 没被编排到任何一级的功能一律隐藏（拖出到"未启用"区即停用）。
        Object.keys(DOCK_MENU_IDS).forEach(function(id){
          var level=level1.indexOf(id)>=0?1:(level2.indexOf(id)>=0?2:0);
          DOCK_MENU_IDS[id].forEach(function(elementId){
            var el=document.getElementById(elementId);
            if(!el) return;
            el.setAttribute('data-dock-feature',id);
            if(id==='more'&&moreBtn) moreBtn.setAttribute('data-dock-feature',id);
            if(level) el.removeAttribute('data-feature-off');
            else el.setAttribute('data-feature-off','');
            el.hidden=id==='@alas'&&(workbenchAlasVisible===false||!workbenchAlasEnabled);
            if(el.tagName==='BUTTON'){
              var toggle=el.hasAttribute('aria-pressed')||el.hasAttribute('aria-checked');
              var pressed=el.getAttribute('aria-checked')||el.getAttribute('aria-pressed')||'false';
              if(level===2){
                el.setAttribute('role',toggle?'menuitemcheckbox':'menuitem');
                if(toggle){ el.setAttribute('aria-checked',pressed); el.removeAttribute('aria-pressed'); }
              }else{
                el.removeAttribute('role');
                if(toggle){ el.setAttribute('aria-pressed',pressed); el.removeAttribute('aria-checked'); }
              }
            }
          });
        });
        // 2) 一级：按顺序搬进控制栏，并在分组变化处插入分隔线。
        Array.prototype.slice.call(dock.querySelectorAll('.ctrl-sep')).forEach(function(sep){
          if(sep.id==='mirror-alas-dock-sep-before'||sep.id==='mirror-alas-dock-sep-after') return;
          sep.remove();
        });
        var occupied=document.getElementById('cb-occupied');
        var previousGroup='';
        level1.forEach(function(id){
          var group=DOCK_MENU_GROUPS[id]||'';
          // ALAS 分组自带前后两条分隔线，不再额外插入（否则会出现双线）。
          if(previousGroup&&group&&previousGroup!==group&&previousGroup!=='alas'&&id!=='@alas'){
            var sep=document.createElement('span');
            sep.className='ctrl-sep dock-derived';
            dock.appendChild(sep);
          }
          DOCK_MENU_IDS[id].forEach(function(elementId){
            var el=document.getElementById(elementId);
            if(el) dock.appendChild(el);
          });
          previousGroup=group;
        });
        if(occupied) dock.appendChild(occupied);
        // 3) 二级：按顺序收进「更多」菜单。
        level2.forEach(function(id){
          DOCK_MENU_IDS[id].forEach(function(elementId){
            var el=document.getElementById(elementId);
            if(el) pop.appendChild(el);
          });
        });
        // Every popup action is catalogued; an empty secondary menu has no trigger.
        var moreWrap=document.getElementById('cb-more');
        var hasPopupItems=level2.length>0;
        if(moreWrap){
          if(!dockFeatureEnabled('more')||!hasPopupItems) moreWrap.setAttribute('data-feature-off','');
          else moreWrap.removeAttribute('data-feature-off');
        }
        if(!hasPopupItems||!dockFeatureEnabled('more')) closeMoreMenu(false);
        if(window.lucide) lucide.createIcons();
        normalizeDockSeparators();
        // 编排变了，控制栏宽度也变了：重新判定密度。
        syncDockDensity();
      }
      function syncWorkbenchFeatures(features, layout){
        if(features&&typeof features==='object') workbenchFeatures=features;
        Object.keys(WORKBENCH_FEATURE_TARGETS).forEach(function(id){
          var hidden=!workbenchFeatureEnabled(id);
          WORKBENCH_FEATURE_TARGETS[id].forEach(function(elementId){
            var el=document.getElementById(elementId);
            if(!el) return;
            el.hidden=hidden;
            el.setAttribute('aria-hidden',hidden?'true':'false');
            if(hidden) el.setAttribute('inert',''); else el.removeAttribute('inert');
          });
        });
        Object.keys(WORKBENCH_EXTRA_TARGETS).forEach(function(id){
          var hidden=!workbenchFeatureEnabled(id);
          WORKBENCH_EXTRA_TARGETS[id].forEach(function(elementId){
            var el=document.getElementById(elementId);
            if(!el) return;
            el.hidden=hidden;
          });
        });
        if(layout&&typeof layout==='object') dockLayout=layout;
        dockMenuRender();
        if(!workbenchFeatureEnabled('notifications')){
          var notifyPop=document.getElementById('notify-pop');
          if(notifyPop) notifyPop.classList.remove('open');
          var notifyBtn=document.getElementById('notify-btn');
          if(notifyBtn) notifyBtn.setAttribute('aria-expanded','false');
        }
        if(!workbenchFeatureEnabled('text_input')) textSendClose();
        renderWatchAutoControlToggle();
        renderAutoControlToggle();
        if(!workbenchFeatureEnabled('fullscreen')&&fullscreenActive) exitFullscreen();
        // 「全屏打开控制栏时画面上移」开关可能刚被改过：立刻按新值收/放位移。
        syncFullscreenDockLift();
        if(!workbenchFeatureEnabled('keyboard')&&keyboardOn){
          // 关掉开关时把已经打开的键盘一并释放，避免隐藏后仍在发送按键。
          var releaseKeyboard=function(){
            if(!workbenchFeatureEnabled('keyboard')&&keyboardOn) toggleKeyboard('direct');
          };
          if(moreActionBusy) window.setTimeout(releaseKeyboard,600); else releaseKeyboard();
        }
        if(workbenchFeatureEnabled('status_quality')) renderQualityMeta();
        else renderUplinkBudget(false);
        normalizeStatusPill();
      }
      window.addEventListener('scrcpygate:workbench-features',function(e){
        syncWorkbenchFeatures(e.detail&&e.detail.features,e.detail&&e.detail.layout);
      });
      window.addEventListener('scrcpygate:workbench-layout',function(e){
        syncWorkbenchFeatures(null,e.detail&&e.detail.layout);
      });
      if(window.ScrcpyGateV2&&typeof window.ScrcpyGateV2.getWorkbenchFeatures==='function'){
        syncWorkbenchFeatures(
          window.ScrcpyGateV2.getWorkbenchFeatures(),
          typeof window.ScrcpyGateV2.getWorkbenchLayout==='function'?window.ScrcpyGateV2.getWorkbenchLayout():null
        );
      }
      dockMenuRender();
      function apDevice(){ return selectedDevice && selectedDevice.id || ''; }
      function apSelectedConfig(){ return apConfig; }
      function apSetStatus(text,state){
        apStatus.classList.remove('busy','error');
        if(state) apStatus.classList.add(state);
        apStatusDot.innerHTML=state==='busy' ? '<span class="vp-status-spinner" aria-hidden="true"></span>' : '<i data-lucide="check"></i>';
        apStatusText.textContent=text;
        if(window.lucide) lucide.createIcons();
      }
      function apRenderDevice(){
        var dev=selectedDevice;
        if(dev){
          apDeviceName.textContent=dev.name;
          apDeviceMeta.textContent=mirrorStatusText(dev)+' · ALAS '+tr(apStateText(apStateData.state));
        }else{
          apDeviceName.textContent='未选择设备';
          apDeviceMeta.textContent='请先在左侧选择设备';
        }
      }
      function apStateText(state){
        if(alasStateIsTransient(state)) return '更新中';
        var labels={ running:'运行中', error:'异常', unbound:'未绑定', stopped:'已停止', idle:'已停止', loading:'检查中', disabled:'已禁用', unconfigured:'未配置', disconnected:'已断开', unreachable:'不可达', timeout:'连接超时', invalid_config:'配置无效', unknown:'未检查' };
        return labels[state]||'未检查';
      }
      function apSyncBottomToggle(){
        if(!apBottomToggle) return;
        var state=String(apStateData&&apStateData.state||'unknown');
        var failed=alasStateIsFault(state);
        apBottomToggle.disabled=!apCanToggle();
        apBottomToggle.setAttribute('aria-busy',String(apBusy||state==='loading'||alasStateIsTransient(state)));
        apBottomToggle.setAttribute('data-state',state);
        setDockTogglePressed(apBottomToggle,state==='running');
        apBottomToggle.classList.toggle('is-active',state==='running');
        // 异常状态用红色标出来：以前这里只有「运行中」有颜色，error/unreachable 落到默认灰。
        apBottomToggle.classList.toggle('is-error',failed);
        var label=apToggleText();
        apBottomToggle.title=tr(label)+' · '+tr(apStateText(state));
        apBottomToggle.setAttribute('aria-label',tr(label));
        if(apBottomLabel) apBottomLabel.textContent='ALAS';
        if(apBottomState) apBottomState.textContent=tr(apStateText(state));
      }
      function apRenderConfig(){
        var c=apConfig;
        apConfigSingle.hidden=!c;
        apEmpty.hidden=!!c;
        if(!c){
          apConfigName.textContent='—';
          apConfigTask.textContent='—';
          apConfigChip.textContent='未绑定';
          apConfigChip.className='ap-config-state unbound';
          return;
        }
        apConfigName.textContent=c.name;
        apConfigTask.textContent=c.task||'自动化任务';
        var stateCls=alasStateClass(apStateData.state);
        var stateTxt=apStateText(apStateData.state);
        apConfigChip.textContent=tr(stateTxt);
        apConfigChip.className='ap-config-state '+stateCls;
      }
      function apRenderState(){
        var s=apStateData;
        var cfg=apSelectedConfig();
        apState.setAttribute('data-state',s.state);
        apStateLabel.textContent=tr(apStateText(s.state));
        var detailFallback={ running:'配置正在运行', stopped:'当前未运行', idle:'当前未运行', loading:'正在获取当前设备状态', starting:'ALAS 正在启动', stopping:'ALAS 正在停止', restarting:'ALAS 正在重启', updating:'ALAS 正在更新或重启，完成后会自动恢复', update:'ALAS 正在更新或重启，完成后会自动恢复', maintenance:'ALAS 正在维护，完成后会自动恢复', installing:'ALAS 正在安装更新，完成后会自动恢复', disabled:'ALAS 服务已禁用', unconfigured:'ALAS Runtime 未配置', disconnected:'ALAS Runtime 已断开', unreachable:'ALAS Runtime 不可达', timeout:'ALAS Runtime 连接超时', invalid_config:'ALAS 配置无效', unknown:'ALAS 状态未检查', unbound:'该设备未绑定 ALAS 配置' };
        var stateDetail=s.detail||detailFallback[s.state]||'ALAS 状态已加载';
        apStateDetail.textContent=stateDetail+(s.stopReason?(' · '+s.stopReason):'');
        apRefresh.disabled=apBusy;
        apToggle.disabled=!apCanToggle();
        apToggle.setAttribute('aria-busy',String(apBusy||s.state==='loading'||alasStateIsTransient(s.state)));
        apToggle.classList.toggle('ap-btn-danger',!!(cfg&&s.state==='running'));
        apToggleLabel.textContent=tr(apToggleText());
        var icon=apToggle.querySelector('[data-lucide]');
        if(icon){
          icon.setAttribute('data-lucide',s.state==='running'?'square':(alasStateIsTransient(s.state)?'loader-circle':(s.state==='error'?'rotate-cw':'play')));
        }
        if(window.lucide) lucide.createIcons();
        if(cfg){
          apConfigChip.textContent=tr(apStateText(s.state));
          apConfigChip.className='ap-config-state '+alasStateClass(s.state);
        }
        document.getElementById('ap-webui').hidden = !mirrorIsAdmin() || !workbenchAlasEnabled;
        apOpenLink.disabled = !cfg || !apDevice();
        apOpenLink.classList.toggle('disabled', apOpenLink.disabled);
        apSyncBottomToggle();
        renderAlasPill(cfg&&cfg.name,s.state);
        if(cfg&&cfg.admin_fallback){
          var block=document.getElementById('mirror-alas-status-block');
          if(block) block.title='ALAS · '+cfg.name+tr('（默认配置，未单独绑定该设备）');
        }
        apRenderDevice();
      }
      function apCanToggle(){
        return !!(apConfig&&apDevice()&&apConfig.can_run!==false&&!apBusy&&
          ['running','stopped','idle','error'].indexOf(apStateData.state)>=0);
      }
      function apToggleText(){
        var state=apStateData.state;
        if(apBusy) return '正在执行…';
        if(state==='loading') return '检查中';
        if(alasStateIsTransient(state)) return 'ALAS 更新中';
        if(!apConfig) return state==='unbound'?'ALAS 未绑定':'ALAS '+apStateText(state);
        if(state==='running') return '停止 ALAS';
        if(state==='error') return '重启 ALAS';
        if(state==='stopped'||state==='idle') return '启动 ALAS';
        return 'ALAS '+apStateText(state);
      }
      function apStopPolling(){
        window.clearTimeout(apPollTimer);
        apPollTimer=null;
      }
      function apSchedulePolling(){
        apStopPolling();
        if(apPageHidden||document.hidden||!workbenchAlasVisible||!workbenchAlasEnabled||!apDevice()) return;
        apPollTimer=window.setTimeout(apRefreshStatus,alasStateIsTransient(apStateData.state)?2000:AP_POLL_MS);
      }
      function apRefreshStatus(){
        apStopPolling();
        if(apPageHidden||document.hidden||!workbenchAlasVisible||!workbenchAlasEnabled||!apDevice()) return Promise.resolve(null);
        if(apBusy){ apSchedulePolling(); return Promise.resolve(null); }
        return apLoadConfigs(false);
      }
      function apLoadConfigs(force){
        var deviceId=apDevice();
        if(!deviceId||!workbenchAlasVisible||!workbenchAlasEnabled) return Promise.resolve(null);
        if(apLastKnownDevice!==deviceId){
          apLastKnownDevice=deviceId;
          apLastKnownState='unknown';
          apTransientUntil=0;
        }
        var cached=apCache[deviceId];
        if(!force&&cached&&cached.promise&&cached.seq===apSyncSeq) return cached.promise;
        if(!force&&cached&&!cached.promise&&Date.now()-cached.at<AP_CACHE_TTL){
          // Cache configuration discovery, never a runtime status snapshot.
          apConfig=cached.config;
          apRenderConfig();
          apRenderState();
          return apLoadStatus();
        }
        var seq=++apSyncSeq;
        ++apStatusSeq;
        apStatusPending=null;
        apStopPolling();
        apStateData={ state:'loading', detail:'正在获取当前设备 ALAS 状态', stopReason:null };
        apRenderState();
        var p=(window.ScrcpyGateApi&&window.ScrcpyGateApi.isConfigured('alas.configs'))
          ? window.ScrcpyGateApi.configured('alas.configs',{ query:{ device_id:deviceId } })
          : Promise.reject(new Error('ALAS 服务未连接'));
        var request=p.then(function(payload){
          if(seq!==apSyncSeq||deviceId!==apDevice()) return null;
          var d=payload&&(payload.data&&typeof payload.data==='object'?payload.data:payload)||{};
          var raw=d.configs||d.configurations||d.items||d.list||(Array.isArray(d)?d:[]);
          var configs=(Array.isArray(raw)?raw:[]).filter(function(c){ return c&&(c.admin_fallback!==true||mirrorIsAdmin()); });
          var defaultName=String(d.default_config||'');
          var c=configs.find(function(item){ return defaultName&&String(item.config_name||item.name||item.id)===defaultName; })||
            configs.find(function(item){ return item.is_default===true; })||configs[0];
          apConfig=c?{
            id:String(c.id||c.config_id||c.configId||c.config_name||c.name||''),
            name:String(c.name||c.config_name||c.displayName||'未命名配置'),
            task:String(c.task||c.taskName||'自动化任务'),
            can_run:c.can_run!==false,
            admin_fallback:c.admin_fallback===true,
          }:null;
          apCache[deviceId]={ at:Date.now(), config:apConfig };
          apRenderConfig();
          apRenderState();
          return apLoadStatus({force:true});
        }).catch(function(error){
          if(seq===apSyncSeq&&deviceId===apDevice()){
            var previousConfig=apConfig;
            var previousState=alasStateKey(apLastKnownState);
            var transient=!!previousConfig && (Date.now()<apTransientUntil || ['running','starting','stopping','restarting','updating','update'].indexOf(previousState)>=0);
            if(transient){
              apTransientUntil=Date.now()+30000;
              apConfig=previousConfig;
              apCache[deviceId]={ at:Date.now(), config:previousConfig };
              apStateData={ state:'updating', detail:'ALAS 正在更新或重启，完成后会自动恢复', stopReason:null };
            }else{
              delete apCache[deviceId];
              apConfig=null;
              apStateData={ state:'unreachable', detail:apiErrorText(error), stopReason:null };
            }
            apRenderConfig();
            apRenderState();
            apSetStatus(transient?'ALAS 更新中 · 稍后自动恢复':'ALAS 配置不可用 · '+apiErrorText(error),transient?'busy':'error');
          }
          return null;
        }).then(function(result){
          if(seq===apSyncSeq&&deviceId===apDevice()) apSchedulePolling();
          return result;
        });
        apCache[deviceId]={ at:0, config:null, promise:request, seq:seq };
        return request;
      }
      function apLoadStatus(options){
        options=options||{};
        var silent=options.silent===true;
        var deviceId=apDevice();
        var seq=apSyncSeq;
        var cfg=apSelectedConfig();
        if(!cfg){
          apStateData={ state:'unbound', detail:'该设备未绑定 ALAS 配置,请联系管理员在后台绑定', stopReason:null };
          apRenderState();
          apSetStatus('该设备未绑定 ALAS 配置');
          apSchedulePolling();
          return Promise.resolve(null);
        }
        if(!options.force&&apStatusPending) return apStatusPending;
        var statusSeq=++apStatusSeq;
        apStopPolling();
        function current(){ return seq===apSyncSeq&&statusSeq===apStatusSeq&&deviceId===apDevice()&&cfg===apConfig; }
        var p=(window.ScrcpyGateApi&&window.ScrcpyGateApi.isConfigured('alas.status'))
          ? window.ScrcpyGateApi.configured('alas.status',{ force:options.force, query:{ config:cfg.id||cfg.name, device_id:deviceId } })
          : Promise.reject(new Error('ALAS 服务未连接'));
        var request=p.then(function(payload){
          if(!current()) return null;
          var d=payload&&(payload.data&&typeof payload.data==='object'?payload.data:payload)||{};
          var state=String(d.state||d.status||'unknown').toLowerCase();
          if(alasStateIsTransient(state)) apTransientUntil=Date.now()+30000;
          else if(state==='running') apTransientUntil=0;
          if(state!=='unknown'&&!alasStateIsTransient(state)&&state!=='unreachable'&&state!=='disconnected') apLastKnownState=state;
          apStateData={ state:state, detail:String(d.detail||d.message||''), stopReason:d.stopReason||d.stop_reason||null };
          if(typeof d.can_run==='boolean') cfg.can_run=d.can_run;
          apRenderState();
          var failed=alasStateIsFault(state)||state==='unknown';
          var transientState=alasStateIsTransient(state);
          if(transientState){
            if(!silent) apSetStatus('ALAS 更新中 · 稍后自动恢复','busy');
            return payload;
          }
          if(!silent) apSetStatus(failed?'状态获取失败':'ALAS 状态已同步',failed?'error':'');
          return failed?null:payload;
        }).catch(function(error){
          if(current()){
            var previousState=alasStateKey(apLastKnownState||apStateData.state);
            var transient=Date.now()<apTransientUntil || ['running','starting','stopping','restarting','updating','update'].indexOf(previousState)>=0;
            if(transient){
              apTransientUntil=Date.now()+30000;
              apStateData={ state:'updating', detail:'ALAS 正在更新或重启，完成后会自动恢复', stopReason:null };
            }else{
              apStateData={ state:error&&error.code==='TIMEOUT'?'timeout':'unreachable', detail:apiErrorText(error), stopReason:null };
            }
            apRenderState();
            if(!silent) apSetStatus(transient?'ALAS 更新中 · 稍后自动恢复':'状态获取失败 · '+apiErrorText(error),transient?'busy':'error');
          }
          return null;
        }).then(function(result){
          if(current()){
            apStatusPending=null;
            apSchedulePolling();
          }
          return result;
        });
        apStatusPending=request;
        return request;
      }
      function apToggleRun(){
        if(!apCanToggle()) return;
        var cfg=apSelectedConfig();
        var deviceId=apDevice();
        var operation=++apOperationSeq;
        var action=apStateData.state==='running'?'stop':(apStateData.state==='error'?'restart':'start');
        apBusy=true;
        // Invalidate reads started before the command; they may finish after it.
        ++apStatusSeq;
        apStatusPending=null;
        apStopPolling();
        apRenderState();
        apSetStatus('正在执行…','busy');
        function current(){ return operation===apOperationSeq&&deviceId===apDevice()&&cfg===apConfig; }
        var expected=action==='stop'?'stopped':'running';
        function verify(attempt){
          return apLoadStatus({force:true,silent:true}).then(function(){
            if(!current()||apStateData.state===expected||attempt>=3) return apStateData.state;
            return new Promise(function(resolve){ window.setTimeout(resolve,300*Math.pow(2,attempt)); })
              .then(function(){ return verify(attempt+1); });
          });
        }
        var p=(window.ScrcpyGateApi&&window.ScrcpyGateApi.isConfigured('alas.toggle'))
          ? window.ScrcpyGateApi.configured('alas.toggle',{ method:'POST', body:{ config_name:cfg.name, config_id:cfg.id, device_id:deviceId, action:action } })
          : Promise.reject(new Error('ALAS 服务未连接'));
        p.then(function(){
          if(!current()) return null;
          return verify(0);
        }).then(function(result){
          if(!current()) return;
          apBusy=false;
          apRenderState();
          apSetStatus(result===expected?'操作已提交 · ALAS 状态已刷新':'操作已提交 · 运行时仍在同步',result===expected?'':'busy');
        }).catch(function(error){
          if(!current()) return;
          apBusy=false;
          // A timed-out command may still have reached the runtime.
          apLoadStatus({force:true,silent:true}).then(function(){
            if(current()){
              apRenderState();
              apSetStatus('操作失败 · '+apiErrorText(error),'error');
            }
          });
        });
      }
      function apOnDeviceChange(){
        if(alasFloatWindow && alasFloatWindow.open) alasFloatClose();
        ++apSyncSeq;
        ++apStatusSeq;
        ++apOperationSeq;
        apStatusPending=null;
        apBusy=false;
        apStopPolling();
        apConfig=null;
        apStateData={ state:apDevice()?'loading':'unbound', detail:apDevice()?'正在获取当前设备 ALAS 状态':'请先在左侧选择设备', stopReason:null };
        apRenderConfig();
        apRenderState();
        apLoadConfigs(false);
      }
      function apOpen(){
        if(!workbenchAlasVisible||!workbenchAlasEnabled) return;
        rememberPanelOpener(apPanel);
        apRefreshStatus();
        vpClose();
        upClose();
        tlClose();
        apPanel.classList.add('open');
        apBackdrop.classList.add('open');
        apPanel.setAttribute('aria-hidden','false');
        apPanel.removeAttribute('inert');
        apBackdrop.setAttribute('aria-hidden','false');
        document.body.classList.remove('sg-mobile-nav');
        var scrim=document.getElementById('mobile-scrim');
        if(scrim){ scrim.classList.remove('open'); scrim.setAttribute('aria-hidden','true'); }
        apRenderDevice();
        var closeBtn=document.getElementById('ap-close');
        if(closeBtn) closeBtn.focus();
      }
      function apClose(){
        var wasOpen=apPanel.classList.contains('open');
        apPanel.classList.remove('open');
        apBackdrop.classList.remove('open');
        releasePanelFocus(apPanel);
        apPanel.setAttribute('aria-hidden','true');
        apPanel.setAttribute('inert','');
        apBackdrop.setAttribute('aria-hidden','true');
        if(wasOpen) apRefreshStatus();
      }
      function alasIsMobileViewport(){
        if(!window.matchMedia) return window.innerWidth<=640;
        return window.matchMedia('(max-width: 640px)').matches || window.matchMedia('(pointer: coarse)').matches;
      }
      function alasFloatClamp(){
        if(!alasFloatWindow||!alasFloatWindow.open||alasFloatWindow.classList.contains('is-maximized')) return;
        var rect=alasFloatWindow.getBoundingClientRect();
        var margin=12;
        var maxLeft=Math.max(margin,window.innerWidth-rect.width-margin);
        var maxTop=Math.max(margin,window.innerHeight-rect.height-margin);
        var left=parseFloat(alasFloatWindow.style.left);
        var top=parseFloat(alasFloatWindow.style.top);
        if(!Number.isFinite(left)) left=rect.left;
        if(!Number.isFinite(top)) top=rect.top;
        alasFloatWindow.style.left=Math.round(Math.min(maxLeft,Math.max(margin,left)))+'px';
        alasFloatWindow.style.top=Math.round(Math.min(maxTop,Math.max(margin,top)))+'px';
      }
      function alasFloatCenter(){
        if(!alasFloatWindow) return;
        var rect=alasFloatWindow.getBoundingClientRect();
        alasFloatWindow.style.transform='none';
        alasFloatWindow.style.left=Math.max(12,Math.round((window.innerWidth-rect.width)/2))+'px';
        alasFloatWindow.style.top=Math.max(12,Math.round((window.innerHeight-rect.height)/2))+'px';
        alasFloatGeometryReady=true;
      }
      function alasFloatSetMaximizeIcon(active){
        if(!alasFloatMaximizeButton) return;
        alasFloatMaximizeButton.setAttribute('aria-pressed',String(active));
        alasFloatMaximizeButton.setAttribute('aria-label',active?'还原 ALAS 窗口':'最大化 ALAS 窗口');
        alasFloatMaximizeButton.title=active?'还原':'最大化';
        alasFloatMaximizeButton.innerHTML='<i data-lucide="'+(active?'minimize-2':'maximize-2')+'"></i>';
        if(window.lucide) lucide.createIcons();
      }
      function alasFloatToggleMaximize(){
        if(!alasFloatWindow||!alasFloatWindow.open) return;
        var active=!alasFloatWindow.classList.contains('is-maximized');
        if(active){
          alasFloatRestoreGeometry={
            left:alasFloatWindow.style.left,
            top:alasFloatWindow.style.top,
            width:alasFloatWindow.style.width,
            height:alasFloatWindow.style.height,
            transform:alasFloatWindow.style.transform
          };
          alasFloatWindow.classList.add('is-maximized');
        }else{
          alasFloatWindow.classList.remove('is-maximized');
          if(alasFloatRestoreGeometry){
            alasFloatWindow.style.left=alasFloatRestoreGeometry.left;
            alasFloatWindow.style.top=alasFloatRestoreGeometry.top;
            alasFloatWindow.style.width=alasFloatRestoreGeometry.width;
            alasFloatWindow.style.height=alasFloatRestoreGeometry.height;
            alasFloatWindow.style.transform=alasFloatRestoreGeometry.transform;
          }
        }
        alasFloatSetMaximizeIcon(active);
        alasFloatClamp();
      }
      function alasFloatFinishClose(){
        if(!alasFloatWindow||alasFloatWindow.open) return;
        alasFloatMotionEpoch++;
        if(alasFloatAnimation){ alasFloatAnimation.cancel(); alasFloatAnimation=null; }
        alasFloatWindow.classList.remove('is-dragging');
        alasFloatWindow.setAttribute('aria-hidden','true');
        alasFloatWindow.setAttribute('inert','');
        window.ScrcpyGateAlas.close();
        alasFloatDrag=null;
        apRefreshStatus();
        var target=alasFloatReturnFocus;
        alasFloatReturnFocus=null;
        if(target&&target.isConnected&&!target.closest('[inert]')&&target.getAttribute('aria-hidden')!=='true'){
          target.focus();
        }
      }
      function alasFloatClose(){
        if(!alasFloatWindow||!alasFloatWindow.open) return;
        alasFloatWindow.setAttribute('inert','');
        alasFloatWindow.setAttribute('aria-hidden','true');
        animateAlasFloat(false);
      }
      function animateAlasFloat(visible,fresh){
        var epoch=++alasFloatMotionEpoch;
        var opacity=fresh?0:Number(getComputedStyle(alasFloatWindow).opacity);
        if(alasFloatAnimation){ alasFloatAnimation.cancel(); alasFloatAnimation=null; }
        function finish(){
          if(epoch!==alasFloatMotionEpoch) return;
          if(!visible) alasFloatWindow.close();
          if(alasFloatAnimation){ alasFloatAnimation.cancel(); alasFloatAnimation=null; }
        }
        if(typeof alasFloatWindow.animate!=='function'){ finish(); return; }
        alasFloatAnimation=alasFloatWindow.animate([{opacity:opacity},{opacity:visible?1:0}],{
          duration:180,easing:'ease-out',fill:'both'
        });
        alasFloatAnimation.finished.then(finish,function(){});
      }
      function alasFloatOpen(trigger){
        if(!workbenchAlasVisible||!workbenchAlasEnabled) return false;
        if(!apConfig || !apDevice()) return false;
        alasFloatReturnFocus=document.getElementById('alas-item')||trigger||null;
        vpClose();
        apClose();
        upClose();
        var subtitle=document.getElementById('alas-float-subtitle');
        subtitle.textContent=[selectedDevice?.name,apConfig?.name].filter(Boolean).join(' · ');
        subtitle.title=subtitle.textContent;
        window.ScrcpyGateAlas.open(apConfig.name, apDevice());
        alasFloatWindow.removeAttribute('inert');
        alasFloatWindow.setAttribute('aria-hidden','false');
        var fresh=!alasFloatWindow.open;
        if(fresh) alasFloatWindow.show();
        if(!alasFloatGeometryReady) alasFloatCenter();
        if(alasIsMobileViewport()&&!alasFloatWindow.classList.contains('is-maximized')) alasFloatToggleMaximize();
        alasFloatClamp();
        animateAlasFloat(true,fresh);
        if(alasFloatCloseButton) alasFloatCloseButton.focus();
        return true;
      }
      if(alasFloatWindow){
        alasFloatWindow.addEventListener('close',alasFloatFinishClose);
        alasFloatWindow.addEventListener('cancel',function(e){ e.preventDefault(); alasFloatClose(); });
        alasFloatWindow.addEventListener('pointermove',function(e){
          if(!alasFloatDrag||e.pointerId!==alasFloatDrag.pointerId) return;
          e.preventDefault();
          alasFloatWindow.style.left=Math.round(e.clientX-alasFloatDrag.offsetX)+'px';
          alasFloatWindow.style.top=Math.round(e.clientY-alasFloatDrag.offsetY)+'px';
          alasFloatClamp();
        });
        alasFloatWindow.addEventListener('pointerup',function(e){
          if(!alasFloatDrag||e.pointerId!==alasFloatDrag.pointerId) return;
          alasFloatDrag=null;
          alasFloatWindow.classList.remove('is-dragging');
          try{ alasFloatWindow.releasePointerCapture(e.pointerId); }catch(err){}
        });
        alasFloatWindow.addEventListener('pointercancel',function(){
          alasFloatDrag=null;
          alasFloatWindow.classList.remove('is-dragging');
        });
      }
      if(alasFloatHead&&alasFloatWindow){
        alasFloatHead.addEventListener('pointerdown',function(e){
          if(!alasFloatWindow.open||alasFloatWindow.classList.contains('is-maximized')||(e.button!==undefined&&e.button!==0)) return;
          if(e.target.closest('button,a,input,select,textarea')) return;
          var rect=alasFloatWindow.getBoundingClientRect();
          alasFloatDrag={ pointerId:e.pointerId, offsetX:e.clientX-rect.left, offsetY:e.clientY-rect.top };
          alasFloatWindow.classList.add('is-dragging');
          try{ alasFloatWindow.setPointerCapture(e.pointerId); }catch(err){}
          e.preventDefault();
        });
      }
      if(alasFloatRefresh) alasFloatRefresh.addEventListener('click',function(){
        if (alasFloatWindow.open) window.ScrcpyGateAlas.refresh();
      });
      if(alasFloatCloseButton) alasFloatCloseButton.addEventListener('click',alasFloatClose);
      if(alasFloatMaximizeButton) alasFloatMaximizeButton.addEventListener('click',alasFloatToggleMaximize);
      apOpenLink.addEventListener('click', function () { alasFloatOpen(apOpenLink); });
      window.addEventListener('resize',alasFloatClamp);
      window.addEventListener('focus',function(){
        if(!alasFloatWindow || !alasFloatWindow.open) apRefreshStatus();
      });
      window.addEventListener('pagehide',function(){ apPageHidden=true; apStopPolling(); });
      window.addEventListener('pageshow',function(){ apPageHidden=false; apRefreshStatus(); });
      document.addEventListener('visibilitychange',function(){
        if(document.hidden) apStopPolling(); else apRefreshStatus();
      });
      document.getElementById('alas-item').addEventListener('click',function(e){
        e.preventDefault();
        if(!workbenchAlasVisible||!workbenchAlasEnabled) return;
        apOpen();
      });
      document.getElementById('ap-close').addEventListener('click',apClose);
      apBackdrop.addEventListener('click',apClose);
      apToggle.addEventListener('click',apToggleRun);
      if(apBottomToggle) apBottomToggle.addEventListener('click',function(){ apToggleRun(); });
      apRefresh.addEventListener('click',function(){ if(!apBusy) apLoadConfigs(true); });

      /* ---------- 账户菜单（资料、偏好与安全 · Apple 风格） ---------- */
      var upPanel=document.getElementById('up-panel');
      var upBackdrop=document.getElementById('up-backdrop');
      var upAvatar=document.getElementById('up-avatar');
      var upName=document.getElementById('up-name');
      var upUsername=document.getElementById('up-username');
      var upRole=document.getElementById('up-role');
      var upCur=document.getElementById('up-cur');
      var upNew=document.getElementById('up-new');
      var upConfirm=document.getElementById('up-confirm');
      var upSave=document.getElementById('up-save');
      var upStatus=document.getElementById('up-status');
      var upStatusDot=document.getElementById('up-status-dot');
      var upStatusText=document.getElementById('up-status-text');
      var upReminder=document.getElementById('up-password-reminder');
      var upBusy=false;
      var forcedPasswordChange=false;
      function upUser(){
        var u=null;
        try{ u=(window.ScrcpyGateSession&&window.ScrcpyGateSession.current&&window.ScrcpyGateSession.current())||null; }catch(e){}
        if(!u){
          var nm=document.querySelector('.user-meta strong');
          var sm=document.querySelector('.user-meta small');
          if(nm) u={ displayName:nm.textContent, role:sm?sm.textContent:'' };
        }
        return u;
      }
      function upRenderIdentity(){
        var u=upUser();
        var name=u&&(u.displayName||u.name||u.username)||'当前账户';
        var username=u&&(u.username||u.email)||'—';
        var role=u&&(u.roleLabel||u.role)||(u&&u.roleKey==='admin'?'管理员':(u?'普通用户':''));
        upAvatar.textContent=(name||'A').charAt(0).toUpperCase();
        upName.textContent=name;
        upUsername.textContent=username;
        upUsername.hidden=name===username;
        upRole.textContent=role;
        upRole.hidden=!role;
        upRole.classList.toggle('user',!!role&&role.indexOf('管理员')<0);
      }
      function upRenderExpiry(){
        var u=upUser();
        var lastLogin=u&&u.lastLoginAt||'';
        var lastClient=u&&u.lastLoginClient||'';
        var lastSpan=document.getElementById('up-last-login');
        if(lastSpan) lastSpan.textContent=lastLogin?('上次登录 '+lastLogin+(lastClient?' · '+lastClient:'')):'上次登录 —';
        var expires=u&&u.expiresAt||'';
        var expiresMs=u&&Number(u.expires_at)*1000;
        var box=document.getElementById('up-expiry');
        var textEl=document.getElementById('up-expiry-text');
        var label;
        if(!expires){
          box.setAttribute('data-state','permanent');
          label=tr('长期有效');
        }else{
          var remaining=(expiresMs||new Date(expires+'T00:00:00').getTime())-Date.now();
          var days=Math.ceil(remaining/86400000);
          var state=days<=3?'expired':(days<=7?'warn':'ok');
          box.setAttribute('data-state',state);
          label=days===0 ? tr('已过期') : days<0
            ? tr(days===-1?'已过期 1 天':'已过期 {0} 天').replace('{0}',String(Math.abs(days)))
            : tr(days===1?'剩余 1 天':'剩余 {0} 天').replace('{0}',String(days));
        }
        textEl.textContent=label;
        box.title=expiresMs?new Date(expiresMs).toLocaleString():expires||label;
        document.getElementById('up-expiry-info').textContent=tr('账户有效期')+' · '+box.title;
        box.setAttribute('aria-label',tr('账号有效期')+'：'+label);
      }
      function upSetStatus(text,state){
        upStatus.classList.remove('busy','error');
        if(state) upStatus.classList.add(state);
        upStatusDot.innerHTML=state==='busy' ? '<span class="vp-status-spinner" aria-hidden="true"></span>' : '<i data-lucide="check"></i>';
        upStatusText.textContent=text;
        if(window.lucide) lucide.createIcons();
      }
      function upChangePassword(){
        if(upBusy) return;
        var cur=upCur.value;
        var nw=upNew.value;
        var cf=upConfirm.value;
        if(!cur){ upSetStatus('请输入当前密码','error'); return; }
        if(!nw||nw.length<12){ upSetStatus('新密码至少 12 位','error'); return; }
        if(nw!==cf){ upSetStatus('两次输入的新密码不一致','error'); return; }
        upBusy=true;
        upSave.disabled=true;
        upSetStatus('正在保存…','busy');
        var p=(window.ScrcpyGateApi&&window.ScrcpyGateApi.isConfigured('account.password'))
          ? window.ScrcpyGateApi.configured('account.password',{ method:'PUT', body:{ current:cur, password:nw, confirm:cf } })
          : Promise.reject(new Error('账户服务未连接'));
        p.then(function(){
          upBusy=false;
          upSave.disabled=false;
          upCur.value='';
          upNew.value='';
          upConfirm.value='';
          upReminder.hidden=true;
          window.location.replace('/mirror');
        }).catch(function(error){
          upBusy=false;
          upSave.disabled=false;
          upSetStatus('保存失败 · '+apiErrorText(error),'error');
        });
      }
      function upLogout(){
        var done=function(){ try{ window.location.href='/login'; }catch(e){} };
        if(window.ScrcpyGateApi&&window.ScrcpyGateApi.isConfigured('auth.logout')){
          window.ScrcpyGateApi.configured('auth.logout',{ method:'POST' }).then(done).catch(function(){ showToast('退出失败，请重试'); });
        }else{
          showToast('退出服务不可用，请重试');
        }
      }
      function upOpen(){
        rememberPanelOpener(upPanel);
        vpClose();
        apClose();
        tlClose();
        upPanel.classList.add('open');
        upBackdrop.classList.add('open');
        upPanel.setAttribute('aria-hidden','false');
        upPanel.removeAttribute('inert');
        upBackdrop.setAttribute('aria-hidden','false');
        document.body.classList.remove('sg-mobile-nav');
        var scrim=document.getElementById('mobile-scrim');
        if(scrim){ scrim.classList.remove('open'); scrim.setAttribute('aria-hidden','true'); }
        upRenderIdentity();
        upRenderExpiry();
        var closeBtn=document.getElementById('up-close');
        if(forcedPasswordChange) upCur.focus();
        else if(closeBtn) closeBtn.focus();
      }
      function upClose(){
        if(forcedPasswordChange) return;
        if(upPasswordForm) upPasswordForm.reset();
        upPanel.classList.remove('open');
        upBackdrop.classList.remove('open');
        releasePanelFocus(upPanel);
        upPanel.setAttribute('aria-hidden','true');
        upPanel.setAttribute('inert','');
        upBackdrop.setAttribute('aria-hidden','true');
      }
      function showForcedPasswordChange(){
        forcedPasswordChange=true;
        upPanel.classList.add('password-required');
        upPanel.setAttribute('aria-label',tr('必须修改密码'));
        document.getElementById('up-title').textContent=tr('请修改密码');
        document.getElementById('up-subtitle').textContent=tr('修改密码后才能继续使用工作台');
        document.getElementById('up-required-note').hidden=false;
        upReminder.hidden=true;
        upOpen();
      }
      upPanel.addEventListener('keydown',function(e){
        if(!forcedPasswordChange||e.key!=='Tab') return;
        var controls=Array.prototype.filter.call(upPanel.querySelectorAll('input,button'),function(el){
          return !el.disabled && !el.hidden && el.getClientRects().length>0;
        });
        if(!controls.length) return;
        var first=controls[0],last=controls[controls.length-1];
        if(e.shiftKey && document.activeElement===first){ e.preventDefault(); last.focus(); }
        else if(!e.shiftKey && document.activeElement===last){ e.preventDefault(); first.focus(); }
      });
      document.getElementById('up-reminder-change').addEventListener('click',function(){
        upReminder.hidden=true;
        upCur.focus();
      });
      document.getElementById('up-reminder-dismiss').addEventListener('click',function(){
        var button=this;
        button.disabled=true;
        window.ScrcpyGateApi.configured('account.password-reminder.dismiss',{ method:'POST' })
          .then(function(){ upReminder.hidden=true; upSetStatus('已跳过密码提醒'); })
          .catch(function(error){ upSetStatus('操作失败 · '+apiErrorText(error),'error'); })
          .finally(function(){ button.disabled=false; });
      });
      if(new URLSearchParams(window.location.search).get('password_reminder')==='1'){
        var reminderUrl=new URL(window.location.href);
        reminderUrl.searchParams.delete('password_reminder');
        window.history.replaceState(null,'',reminderUrl.pathname+reminderUrl.search+reminderUrl.hash);
        window.ScrcpyGateSession.start().then(function(user){
          if(user && user.password_reminder_pending && !user.must_change_password
              && user.expiration_state !== 'expiring' && user.expiration_state !== 'expired'){
            upReminder.hidden=false;
            upOpen();
          }
        }).catch(function(){});
      }
      document.getElementById('topnav-account').addEventListener('click',upOpen);
      document.getElementById('up-close').addEventListener('click',upClose);
      upBackdrop.addEventListener('click',upClose);
      var upPasswordForm=document.getElementById('up-password-form');
      if(upPasswordForm){
        upPasswordForm.addEventListener('submit',function(e){ e.preventDefault(); upChangePassword(); });
      }
      if(window.ScrcpyGateI18n&&typeof window.ScrcpyGateI18n.on==='function') window.ScrcpyGateI18n.on(upRenderExpiry);
      document.getElementById('up-revoke-others').addEventListener('click',function(){
        if(upBusy) return;
        if(!upCur.value){ upSetStatus('请输入当前密码','error'); upCur.focus(); return; }
        var button=this;
        upBusy=true;
        button.disabled=true;
        upSetStatus('正在处理…','busy');
        window.ScrcpyGateApi.request('/api/security/sessions/revoke-others',{
          method:'POST', body:{ current_password:upCur.value }
        }).then(function(result){
          upSetStatus(result.removed?'其他设备已退出':'没有其他登录会话');
        }).catch(function(error){ upSetStatus(apiErrorText(error),'error'); })
          .finally(function(){upBusy=false;button.disabled=false;upCur.value='';});
      });
      document.getElementById('up-logout').addEventListener('click',upLogout);

      /* 断点切换会同时改变面板的停靠方向与隐藏方向（>640px 为右侧抽屉、关闭时
         停在 translateX(105%)；≤640px 为底部抽屉、关闭时停在 translateY(105%)）。
         若保留 transform 过渡，关闭状态的面板会在矩阵插值下沿对角线扫过整个
         画面（实测 x=1220→0、y=0→937，约 300ms），因此切换瞬间临时禁用过渡。 */
      var panelLayoutQuery=window.matchMedia?window.matchMedia('(max-width:640px)'):null;
      function closePanelsOnLayoutChange(){
        var panels=[vpPanel,apPanel,upPanel,tlPanel];
        panels.forEach(function(panel){ if(panel&&panel.style) panel.style.transition='none'; });
        vpClose();
        apClose();
        upClose();
        tlClose();
        var restore=function(){
          panels.forEach(function(panel){ if(panel&&panel.style) panel.style.transition=''; });
        };
        if(window.requestAnimationFrame){
          window.requestAnimationFrame(function(){ window.requestAnimationFrame(restore); });
        }else{
          window.setTimeout(restore,32);
        }
      }
      if(panelLayoutQuery){
        if(typeof panelLayoutQuery.addEventListener==='function') panelLayoutQuery.addEventListener('change',closePanelsOnLayoutChange);
        else if(typeof panelLayoutQuery.addListener==='function') panelLayoutQuery.addListener(closePanelsOnLayoutChange);
      }

      /* ---------- 初始渲染 ---------- */
      setWatchState('idle');
      var initialSession=window.ScrcpyGateSession?window.ScrcpyGateSession.start():Promise.resolve(null);
      initialSession.catch(function(){ return null; }).then(function(user){
        if(user&&user.must_change_password){
          var passwordUrl=new URL(window.location.href);
          passwordUrl.searchParams.delete('password_change');
          window.history.replaceState(null,'',passwordUrl.pathname+passwordUrl.search+passwordUrl.hash);
          showForcedPasswordChange();
          return;
        }
        if(user){
          upRenderExpiry();
          if(user.expires_at) window.setInterval(upRenderExpiry,60000);
        }
        watchAutoControl=savedWatchAutoControl();
        renderWatchAutoControlToggle();
        loadMirrorDevices();
        mirrorRefreshTimer=window.setInterval(function(){
          if(document.visibilityState==='visible' && !document.hidden) loadMirrorDevices({silent:true});
        },MIRROR_REFRESH_MS);
        /* Notification requests are blocked until a required password change completes. */
        loadNotifications();
        notificationRefreshTimer=window.setInterval(function(){
          if(document.visibilityState==='visible' && !document.hidden) loadNotifications();
        },MIRROR_REFRESH_MS);
        document.addEventListener('visibilitychange',function(){
          if(document.visibilityState==='visible') loadNotifications();
        });
        // 会话就绪后再判定管理员视图开关（首次设备列表渲染时可能还没有会话信息）。
        syncViewSwitch();
        restoreViewMode();
        // 全屏自动获取控制：读取本浏览器偏好并同步开关外观。
        fullscreenAutoControl=savedFullscreenAutoControl();
        renderAutoControlToggle();
      });
    });
