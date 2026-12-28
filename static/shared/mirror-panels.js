'use strict';

// The four workbench drawers share one active modal and one set of listeners.
window.ScrcpyGateMirrorPanels = function createPanels({tr, isAdmin, onAlasClose}) {
  if (createPanels.instance) return createPanels.instance;
  const {modal} = window.ScrcpyGateUi;
  const record = window.ScrcpyGateV2.videoRecord;
  const byId = id => document.getElementById(id);
  const panelIds = ['vp', 'ap', 'up', 'tl'];
  let active = null;
  let unsubscribe = null;

  // A required password change cannot be dismissed by Escape, resize or another drawer.
  function close(id = active) {
    if (!id || id !== active || byId(id + '-panel').classList.contains('password-required')) return;
    active = null;
    if (id === 'up') byId('up-password-form').reset();
    if (id === 'tl') { unsubscribe(); unsubscribe = null; }
    modal.close(id + '-panel');
    const backdrop = byId(id + '-backdrop');
    backdrop.classList.remove('open');
    backdrop.setAttribute('aria-hidden', 'true');
    if (id === 'ap') onAlasClose();
  }

  // Keep the backdrop clickable while the shared modal owns focus and Escape.
  function open(id, initialFocus = '#' + id + '-close') {
    if (active === id || (id === 'tl' && !isAdmin())) return false;
    close();
    if (active) return false;
    const backdrop = byId(id + '-backdrop');
    document.body.classList.remove('sg-mobile-nav');
    const scrim = byId('mobile-scrim');
    scrim.classList.remove('open');
    scrim.setAttribute('aria-hidden', 'true');
    if (!modal.open(id + '-panel', {initialFocus, companions:[backdrop.id], onEscape:close})) return false;
    active = id;
    backdrop.classList.add('open');
    backdrop.setAttribute('aria-hidden', 'false');
    if (id === 'tl') {
      renderTimeline();
      unsubscribe = record.subscribe(renderTimeline);
    }
    return true;
  }

  // Render browser-local events only while the admin drawer is open.
  function renderTimeline() {
    const stats = record.stats();
    byId('tl-stats').textContent = tr('事件') + ' ' + stats.total + ' · ' + tr('错误') + ' ' + stats.error;
    const entries = record.entries();
    const list = byId('tl-list');
    list.replaceChildren();
    if (!entries.length) {
      const empty = document.createElement('li');
      empty.className = 'tl-empty';
      empty.textContent = tr('暂无连接或播放事件');
      list.appendChild(empty);
    }
    for (const entry of entries) {
      const row = document.createElement('li');
      const time = document.createElement('time');
      const date = new Date(entry.t);
      time.dateTime = date.toISOString();
      time.textContent = date.toLocaleTimeString();
      const text = document.createElement('span');
      text.textContent = '[' + entry.kind + '] ' + entry.text;
      row.className = 'tl-row';
      if (entry.level === 'error' || entry.level === 'warn') row.classList.add(entry.level);
      row.append(time, text);
      list.appendChild(row);
    }
  }

  // Export the same bounded and filtered records as the live list.
  function exportTimeline() {
    const link = document.createElement('a');
    link.href = URL.createObjectURL(new Blob([JSON.stringify(record.json())], {type:'application/json'}));
    link.download = 'scrcpygate-mirror-record.json';
    document.body.appendChild(link);
    link.click();
    link.remove();
    window.setTimeout(() => URL.revokeObjectURL(link.href), 4000);
  }

  for (const id of panelIds) {
    const dismiss = () => close(id);
    byId(id + '-close').addEventListener('click', dismiss);
    byId(id + '-backdrop').addEventListener('click', dismiss);
  }
  byId('record-item').addEventListener('click', event => { event.preventDefault(); open('tl'); });
  byId('tl-export').addEventListener('click', exportTimeline);
  byId('tl-clear').addEventListener('click', () => { record.clear(); renderTimeline(); });
  const stop = byId('tl-stop');
  stop.addEventListener('click', () => {
    const paused = stop.getAttribute('aria-pressed') !== 'true';
    if (record.setPaused(paused)) stop.setAttribute('aria-pressed', String(paused));
  });

  // Disable transitions while the drawer switches between side and bottom layouts.
  window.matchMedia('(max-width:640px)').addEventListener('change', () => {
    const panels = panelIds.map(id => byId(id + '-panel'));
    for (const panel of panels) panel.style.transition = 'none';
    close();
    window.requestAnimationFrame(() => window.requestAnimationFrame(() => {
      for (const panel of panels) panel.style.transition = '';
    }));
  });
  createPanels.instance = {open, close};
  return createPanels.instance;
};
