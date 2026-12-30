'use strict';

/* 工作台管理后台 */
(function () {
  var ICON_ORDER = ['book', 'math', 'flask', 'contacts', 'link', 'code', 'chart', 'doc', 'clock', 'gear'];
  var ICON_LABELS = { book: '书本', math: '数学', flask: '实验', contacts: '通讯录', link: '通用', code: '开发', chart: '数据', doc: '文档', clock: '日程', gear: '工具' };
  var ICON_COLOR = { book: 'blue', math: 'indigo', flask: 'teal', contacts: 'orange', link: 'gray', code: 'purple', chart: 'green', doc: 'rose', clock: 'brown', gear: 'slate' };
  var MAX_GROUPS = 8;
  var MAX_IMPORT_BYTES = 400 * 1024;

  function $(id) { return document.getElementById(id); }
  function esc(v) {
    return String(v == null ? '' : v).replace(/[&<>"']/g, function (c) {
      return { '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c];
    });
  }
  function iconSvg(key) {
    return '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><use href="#i-' + key + '"/></svg>';
  }
  var CHEVRON_UP = iconSvg('chevron-up');
  var CHEVRON_DOWN = iconSvg('chevron-down');

  var loginView = $('loginView'), appView = $('appView');
  var loginForm = $('loginForm'), loginUser = $('loginUser'), loginPwd = $('loginPwd'), loginBtn = $('loginBtn'), loginError = $('loginError');
  var setupHint = $('setupHint'), pwdToggle = $('pwdToggle');
  var listsEl = $('lists'), addBtn = $('addBtn'), exportBtn = $('exportBtn'), logoutBtn = $('logoutBtn');
  var settingsBtn = $('settingsBtn'), importBtn = $('importBtn'), importFile = $('importFile'), trashBtn = $('trashBtn');
  var scrim = $('scrim'), sheet = $('sheet'), siteForm = $('siteForm'), sheetTitle = $('sheetTitle'), sheetClose = $('sheetClose');
  var fName = $('fName'), fUrl = $('fUrl'), fDesc = $('fDesc'), fGroup = $('fGroup'), fIcon = $('fIcon'), fKey = $('fKey'), formError = $('formError');
  var moveUpBtn = $('moveUpBtn'), moveDownBtn = $('moveDownBtn'), deleteBtn = $('deleteBtn'), cancelBtn = $('cancelBtn'), saveBtn = $('saveBtn');

  var settingsSheet = $('settingsSheet'), settingsForm = $('settingsForm'), sTitle = $('sTitle'), sSub = $('sSub');
  var groupsEditor = $('groupsEditor'), addGroupBtn = $('addGroupBtn'), settingsError = $('settingsError');
  var settingsSave = $('settingsSave'), settingsCancel = $('settingsCancel');

  var trashSheet = $('trashSheet'), trashList = $('trashList');

  var usersBtn = $('usersBtn'), usersSheet = $('usersSheet'), userList = $('userList'), addUserBtn = $('addUserBtn');
  var syncUsersBtn = $('syncUsersBtn'), syncHint = $('syncHint');
  var userSheet = $('userSheet'), userForm = $('userForm'), userSheetTitle = $('userSheetTitle'), userSheetClose = $('userSheetClose');
  var uUsername = $('uUsername'), uDisplayName = $('uDisplayName'), uPassword = $('uPassword'), uPwdHint = $('uPwdHint');
  var uRole = $('uRole'), uSitesField = $('uSitesField'), uSites = $('uSites');
  var uDisabledWrap = $('uDisabledWrap'), uDisabled = $('uDisabled');
  var userFormError = $('userFormError'), deleteUserBtn = $('deleteUserBtn'), userCancelBtn = $('userCancelBtn'), userSaveBtn = $('userSaveBtn');

  var dialog = $('dialog'), dialogScrim = $('dialogScrim'), dialogTitle = $('dialogTitle'), dialogMsg = $('dialogMsg');
  var dialogOk = $('dialogOk'), dialogCancel = $('dialogCancel');

  var toastEl = $('toast');

  var settings = {
    title: '工作台',
    subtitle: '',
    groups: [{ key: 'study', title: '学生学习', hint: '', locked: false }]
  };
  var sites = [], trash = [];
  var users = [], systems = [], sitePorts = {};
  var configured = true, authenticated = false, currentUser = null;
  var editingId = null, formGroup = 'study', formIcon = 'book';
  var editingUserId = null, uRoleValue = 'user';
  var draftGroups = [];
  var activeSheet = null, lastFocus = null, toastTimer = 0;
  var dialogResolve = null, dialogReturnFocus = null;

  function setBusy(btn, busy, busyText) {
    if (!btn.dataset.idle) btn.dataset.idle = btn.textContent;
    btn.disabled = !!busy;
    btn.textContent = busy ? busyText : btn.dataset.idle;
  }
  function toast(msg) {
    toastEl.textContent = msg;
    toastEl.classList.add('show');
    clearTimeout(toastTimer);
    toastTimer = setTimeout(function () { toastEl.classList.remove('show'); }, 2400);
  }
  function showError(node, msg) { node.textContent = msg; node.hidden = false; }
  function hideError(node) { node.textContent = ''; node.hidden = true; }

  async function api(path, opts) {
    opts = opts || {};
    var init = {
      method: opts.method || 'GET',
      credentials: 'same-origin',
      headers: { Accept: 'application/json', 'X-Requested-With': 'workbench' },
    };
    if (opts.body !== undefined) {
      init.headers['Content-Type'] = 'application/json';
      init.body = JSON.stringify(opts.body);
    }
    var res;
    try {
      res = await fetch(path, init);
    } catch (err) {
      throw new Error('无法连接服务器，请检查网络后重试');
    }
    var data = null;
    try { data = await res.json(); } catch (err) { data = null; }
    if (!res.ok) {
      var e = new Error((data && data.error) || ('请求失败（' + res.status + '）'));
      e.status = res.status;
      e.code = data && data.code;
      throw e;
    }
    return data;
  }

  async function call(path, opts) {
    try {
      return await api(path, opts);
    } catch (err) {
      if (err.status === 401 && authenticated) {
        authenticated = false;
        currentUser = null;
        showLogin('登录已过期，请重新登录。');
      }
      throw err;
    }
  }

  function showLogin(msg) {
    closeDialog(false);
    closeSheet();
    appView.hidden = true;
    loginView.hidden = false;
    setupHint.hidden = configured;
    loginUser.disabled = !configured;
    loginPwd.disabled = !configured;
    loginBtn.disabled = !configured;
    pwdToggle.disabled = !configured;
    if (msg) showError(loginError, msg); else hideError(loginError);
    if (configured) setTimeout(function () { (loginUser.value ? loginPwd : loginUser).focus(); }, 30);
  }

  function applySystems(list) {
    if (!Array.isArray(list) || !list.length) return;
    systems = list;
    sitePorts = {};
    systems.forEach(function (s) { sitePorts[s.key] = s.port; });
    if (fKey) {
      fKey.innerHTML = '<option value="">不关联（普通外链，登录后按地址打开）</option>' + systems.map(function (s) {
        return '<option value="' + esc(s.key) + '">' + esc(s.name) + '（端口 ' + esc(s.port) + '）</option>';
      }).join('');
    }
  }

  function groupKeys() {
    return settings.groups.map(function (g) { return g.key; });
  }
  function groupTitle(key) {
    var g = settings.groups.find(function (x) { return x.key === key; });
    return g ? g.title : '未分区';
  }
  function updateTrashBtn() {
    trashBtn.textContent = trash.length ? '回收站（' + trash.length + '）' : '回收站';
  }

  function applyState(data) {
    if (!data) return;
    if (data.settings && Array.isArray(data.settings.groups)) {
      var groups = data.settings.groups.filter(function (g) { return g && typeof g.key === 'string' && g.key; }).map(function (g) {
        return {
          key: g.key,
          title: typeof g.title === 'string' && g.title ? g.title : g.key,
          hint: typeof g.hint === 'string' ? g.hint : '',
          locked: g.locked === true,
        };
      });
      if (!groups.length) groups = [{ key: 'study', title: '学生学习', hint: '', locked: false }];
      settings = {
        title: typeof data.settings.title === 'string' && data.settings.title ? data.settings.title : '工作台',
        subtitle: typeof data.settings.subtitle === 'string' ? data.settings.subtitle : '',
        groups: groups,
      };
    }
    if (Array.isArray(data.sites)) sites = data.sites;
    if (Array.isArray(data.trash)) trash = data.trash;
    if (data.systems) applySystems(data.systems);
    updateTrashBtn();
    renderLists();
  }

  async function enterApp() {
    loginView.hidden = true;
    appView.hidden = false;
    listsEl.innerHTML = '<p class="loading">正在载入站点…</p>';
    await loadAll();
  }

  async function loadAll() {
    try {
      var data = await call('/api/admin/sites');
      applyState(data);
    } catch (err) {
      if (err.status === 401 || err.status === 503) return;
      listsEl.innerHTML = '';
      var p = document.createElement('p');
      p.className = 'loading';
      p.textContent = '载入失败：' + err.message;
      listsEl.appendChild(p);
    }
  }

  /* ---------- 列表 ---------- */
  function rowHtml(s, canUp, canDown) {
    var url = s.url || '';
    var host = '';
    if (s.key && sitePorts[s.key]) host = '统一系统 · 端口 ' + sitePorts[s.key];
    else if (url) { try { host = new URL(url).host; } catch (err) { host = url; } }
    var iconKey = s.icon && ICON_LABELS[s.icon] ? s.icon : 'link';
    var meta = [host || '地址待填'];
    if (s.desc) meta.push(s.desc);
    var hidden = s.visible === false;
    var badge = hidden ? '<span class="badge">已隐藏</span>' : '';
    if (s.key && sitePorts[s.key]) badge += '<span class="badge">' + esc(systems.find(function (x) { return x.key === s.key; })?.name || s.key) + '</span>';
    return '<div class="row' + (hidden ? ' is-hidden' : '') + '" data-id="' + esc(s.id) + '">' +
      '<span class="appicon" data-c="' + (ICON_COLOR[iconKey] || 'gray') + '" aria-hidden="true">' + iconSvg(iconKey) + '</span>' +
      '<button type="button" class="row-main" data-edit="' + esc(s.id) + '" aria-label="编辑 ' + esc(s.name) + '">' +
        '<span class="row-name"><span class="row-title">' + esc(s.name) + '</span>' + badge + '</span>' +
        '<span class="row-meta">' + esc(meta.join(' · ')) + '</span>' +
      '</button>' +
      '<div class="row-actions">' +
        '<button type="button" class="icon-btn sm" data-move-up="' + esc(s.id) + '" aria-label="上移 ' + esc(s.name) + '"' + (canUp ? '' : ' disabled') + '>' + CHEVRON_UP + '</button>' +
        '<button type="button" class="icon-btn sm" data-move-down="' + esc(s.id) + '" aria-label="下移 ' + esc(s.name) + '"' + (canDown ? '' : ' disabled') + '>' + CHEVRON_DOWN + '</button>' +
      '</div>' +
      '<label class="switch"><input type="checkbox" data-toggle="' + esc(s.id) + '" aria-label="在工作台显示 ' + esc(s.name) + '"' + (hidden ? '' : ' checked') + '><span class="track" aria-hidden="true"></span></label>' +
    '</div>';
  }

  function renderLists() {
    listsEl.innerHTML = '';
    settings.groups.forEach(function (g) {
      var key = g.key;
      var items = sites.filter(function (s) { return s.group === key; });
      var shown = items.filter(function (s) { return s.visible !== false; }).length;
      var sec = document.createElement('section');
      sec.className = 'group';
      sec.innerHTML =
        '<div class="sec-head">' +
          '<h2>' + esc(g.title) + '</h2>' +
          '<span class="sec-count">' + items.length + ' 个站点' + (items.length ? ' · 显示 ' + shown : '') + (g.locked ? ' · 仅登录可见' : '') + '</span>' +
          '<button type="button" class="btn-link" data-add-group="' + esc(key) + '">' + iconSvg('plus') + '添加</button>' +
        '</div>' +
        '<div class="list' + (items.length ? '' : ' is-empty') + '">' +
          (items.length
            ? items.map(function (s, i) { return rowHtml(s, i > 0, i < items.length - 1); }).join('')
            : '<p class="list-empty">还没有站点，点右上角「新增站点」或这里添加。</p>') +
        '</div>';
      listsEl.appendChild(sec);
    });
  }

  /* ---------- 通用弹出层 ---------- */
  function openSheetEl(el, focusEl) {
    if (activeSheet) activeSheet.hidden = true;
    else lastFocus = document.activeElement;
    activeSheet = el;
    scrim.hidden = false;
    el.hidden = false;
    document.body.classList.add('modal-open');
    setTimeout(function () {
      var target = focusEl || el.querySelector('input:not([type="checkbox"]), button');
      if (!target) return;
      target.focus();
      if (target.tagName === 'INPUT' && target.type !== 'checkbox' && target.type !== 'file') {
        try { target.select(); } catch (e) { /* 忽略 */ }
      }
    }, 40);
  }

  function closeSheet() {
    if (!activeSheet) return;
    activeSheet.hidden = true;
    activeSheet = null;
    scrim.hidden = true;
    document.body.classList.remove('modal-open');
    editingId = null;
    editingUserId = null;
    if (lastFocus && document.contains(lastFocus) && typeof lastFocus.focus === 'function') lastFocus.focus();
    else if (!appView.hidden) addBtn.focus();
    lastFocus = null;
  }

  function askConfirm(opts) {
    opts = opts || {};
    return new Promise(function (resolve) {
      dialogTitle.textContent = opts.title || '确认';
      dialogMsg.textContent = opts.message || '';
      dialogOk.textContent = opts.okText || '确定';
      dialogOk.className = 'btn ' + (opts.danger ? 'btn-danger-solid' : 'btn-primary');
      dialogReturnFocus = document.activeElement;
      dialogResolve = resolve;
      dialogScrim.hidden = false;
      dialog.hidden = false;
      document.body.classList.add('modal-open');
      setTimeout(function () { dialogCancel.focus(); }, 30);
    });
  }
  function closeDialog(result) {
    if (dialog.hidden) return;
    dialog.hidden = true;
    dialogScrim.hidden = true;
    if (!activeSheet) document.body.classList.remove('modal-open');
    var r = dialogResolve;
    dialogResolve = null;
    if (dialogReturnFocus && document.contains(dialogReturnFocus) && typeof dialogReturnFocus.focus === 'function') dialogReturnFocus.focus();
    dialogReturnFocus = null;
    if (r) r(result);
  }

  /* ---------- 站点编辑面板 ---------- */
  function renderGroupPills() {
    if (!settings.groups.some(function (g) { return g.key === formGroup; })) formGroup = settings.groups[0].key;
    fGroup.innerHTML = settings.groups.map(function (g) {
      return '<button type="button" class="seg-btn" data-group="' + esc(g.key) + '" aria-pressed="' + (g.key === formGroup ? 'true' : 'false') + '">' + esc(g.title) + '</button>';
    }).join('');
  }
  function updateGroupButtons() {
    Array.prototype.forEach.call(fGroup.querySelectorAll('[data-group]'), function (btn) {
      btn.setAttribute('aria-pressed', btn.dataset.group === formGroup ? 'true' : 'false');
    });
  }
  function renderIconPicker() {
    fIcon.innerHTML = ICON_ORDER.map(function (key) {
      return '<button type="button" class="icon-opt" data-icon="' + key + '" aria-pressed="' + (key === formIcon ? 'true' : 'false') + '" aria-label="图标：' + ICON_LABELS[key] + '">' +
        '<span class="appicon sm" data-c="' + ICON_COLOR[key] + '" aria-hidden="true">' + iconSvg(key) + '</span>' +
        '<span>' + ICON_LABELS[key] + '</span>' +
      '</button>';
    }).join('');
  }
  function updateMoveButtons() {
    var site = editingId ? sites.find(function (s) { return s.id === editingId; }) : null;
    moveUpBtn.hidden = !site;
    moveDownBtn.hidden = !site;
    deleteBtn.hidden = !site;
    if (!site) return;
    var idx = sites.indexOf(site);
    var group = site.group;
    var i = idx - 1;
    while (i >= 0 && sites[i].group !== group) i--;
    var j = idx + 1;
    while (j < sites.length && sites[j].group !== group) j++;
    moveUpBtn.disabled = i < 0;
    moveDownBtn.disabled = j >= sites.length;
  }
  function openSiteSheet(id, presetGroup) {
    var site = id ? sites.find(function (s) { return s.id === id; }) : null;
    editingId = site ? site.id : null;
    formGroup = site && settings.groups.some(function (g) { return g.key === site.group; })
      ? site.group
      : (presetGroup && settings.groups.some(function (g) { return g.key === presetGroup; }) ? presetGroup : settings.groups[0].key);
    formIcon = site && ICON_LABELS[site.icon] ? site.icon : 'book';
    sheetTitle.textContent = site ? '编辑站点' : '新增站点';
    fName.value = site ? site.name : '';
    fUrl.value = site ? (site.url || '') : '';
    fDesc.value = site ? (site.desc || '') : '';
    if (fKey) fKey.value = site && site.key ? site.key : '';
    hideError(formError);
    renderGroupPills();
    renderIconPicker();
    updateMoveButtons();
    openSheetEl(sheet, fName);
  }

  async function toggleVisible(id, next) {
    try {
      var data = await call('/api/admin/sites/' + encodeURIComponent(id), { method: 'PUT', body: { visible: next } });
      applyState(data);
      toast(next ? '已显示在工作台' : '已从工作台隐藏');
    } catch (err) {
      renderLists();
      if (err.status !== 401 && err.status !== 503) toast(err.message);
    }
  }

  async function rowMove(id, direction) {
    try {
      var data = await call('/api/admin/sites/' + encodeURIComponent(id) + '/move', { method: 'POST', body: { direction: direction } });
      applyState(data);
      toast(direction === 'up' ? '已上移' : '已下移');
    } catch (err) {
      if (err.status !== 401 && err.status !== 503) toast(err.message);
    }
  }

  async function moveEditing(direction) {
    if (!editingId) return;
    try {
      var data = await call('/api/admin/sites/' + encodeURIComponent(editingId) + '/move', { method: 'POST', body: { direction: direction } });
      applyState(data);
      updateMoveButtons();
      toast(direction === 'up' ? '已上移' : '已下移');
    } catch (err) {
      if (err.status !== 401 && err.status !== 503) toast(err.message);
    }
  }

  async function deleteEditing() {
    var site = sites.find(function (s) { return s.id === editingId; });
    if (!site) return;
    var ok = await askConfirm({
      title: '删除站点？',
      message: '「' + site.name + '」会移到回收站，7 天内可以恢复。',
      okText: '删除',
      danger: true,
    });
    if (!ok) return;
    setBusy(deleteBtn, true, '删除中…');
    try {
      var data = await call('/api/admin/sites/' + encodeURIComponent(site.id), { method: 'DELETE' });
      applyState(data);
      closeSheet();
      toast('已移到回收站');
    } catch (err) {
      if (err.status !== 401 && err.status !== 503) toast(err.message);
    } finally {
      setBusy(deleteBtn, false, '删除');
    }
  }

  async function exportSites() {
    setBusy(exportBtn, true, '导出中…');
    try {
      var res = await fetch('/api/admin/export', { credentials: 'same-origin', headers: { 'X-Requested-With': 'workbench' } });
      if (res.status === 401) {
        authenticated = false;
        showLogin('登录已过期，请重新登录。');
        return;
      }
      if (!res.ok) {
        var msg = '导出失败（' + res.status + '）';
        try {
          var d = await res.json();
          if (d && d.error) msg = d.error;
        } catch (e) { /* 忽略解析失败 */ }
        throw new Error(msg);
      }
      var blob = await res.blob();
      var now = new Date();
      var stamp = now.getFullYear() + String(now.getMonth() + 1).padStart(2, '0') + String(now.getDate()).padStart(2, '0');
      var url = URL.createObjectURL(blob);
      var link = document.createElement('a');
      link.href = url;
      link.download = 'workbench-sites-' + stamp + '.json';
      document.body.appendChild(link);
      link.click();
      link.remove();
      setTimeout(function () { URL.revokeObjectURL(url); }, 1500);
      toast('已导出备份文件');
    } catch (err) {
      toast(err.message);
    } finally {
      setBusy(exportBtn, false, '导出备份');
    }
  }

  /* ---------- 导入备份 ---------- */
  importBtn.addEventListener('click', function () {
    importFile.value = '';
    importFile.click();
  });
  importFile.addEventListener('change', async function () {
    var file = importFile.files && importFile.files[0];
    if (!file) return;
    if (file.size > MAX_IMPORT_BYTES) {
      toast('文件太大，不像工作台的备份文件');
      importFile.value = '';
      return;
    }
    var doc;
    try {
      doc = JSON.parse(await file.text());
    } catch (err) {
      toast('文件不是有效的 JSON');
      importFile.value = '';
      return;
    }
    if (!doc || typeof doc !== 'object' || !Array.isArray(doc.sites)) {
      toast('备份文件格式不正确：缺少 sites 列表');
      importFile.value = '';
      return;
    }
    var ok = await askConfirm({
      title: '导入备份？',
      message: '将用「' + file.name + '」替换当前所有站点和设置。当前数据会自动备份到 data/backups。',
      okText: '导入替换',
      danger: true,
    });
    if (!ok) {
      importFile.value = '';
      return;
    }
    setBusy(importBtn, true, '导入中…');
    try {
      var data = await call('/api/admin/import', { method: 'POST', body: doc });
      applyState(data);
      toast('已导入 ' + (data && typeof data.imported === 'number' ? data.imported : data.sites.length) + ' 个站点');
    } catch (err) {
      if (err.status !== 401 && err.status !== 503) toast(err.message);
    } finally {
      setBusy(importBtn, false, '导入备份');
      importFile.value = '';
    }
  });

  /* ---------- 设置面板 ---------- */
  function syncDraftFromDom() {
    Array.prototype.forEach.call(groupsEditor.querySelectorAll('.group-edit'), function (row) {
      var i = Number(row.dataset.idx);
      if (!draftGroups[i]) return;
      var t = row.querySelector('[data-field="title"]');
      var h = row.querySelector('[data-field="hint"]');
      var l = row.querySelector('[data-field="locked"]');
      if (t) draftGroups[i].title = t.value;
      if (h) draftGroups[i].hint = h.value;
      if (l) draftGroups[i].locked = l.checked;
    });
  }
  function renderGroupsEditor() {
    groupsEditor.innerHTML = draftGroups.map(function (g, i) {
      return '<div class="group-edit" data-idx="' + i + '">' +
        '<div class="group-edit-main">' +
          '<input class="ge-title" data-field="title" type="text" maxlength="12" placeholder="分区名称" aria-label="分区名称" value="' + esc(g.title) + '" autocomplete="off">' +
          '<input class="ge-hint" data-field="hint" type="text" maxlength="24" placeholder="分区提示（可选）" aria-label="分区提示" value="' + esc(g.hint) + '" autocomplete="off">' +
        '</div>' +
        '<div class="group-edit-side">' +
          '<label class="mini-check"><input type="checkbox" data-field="locked"' + (g.locked ? ' checked' : '') + '><span>仅登录可见</span></label>' +
          '<div class="ge-actions">' +
            '<button type="button" class="icon-btn sm" data-ge="up" aria-label="上移分区"' + (i === 0 ? ' disabled' : '') + '>' + CHEVRON_UP + '</button>' +
            '<button type="button" class="icon-btn sm" data-ge="down" aria-label="下移分区"' + (i === draftGroups.length - 1 ? ' disabled' : '') + '>' + CHEVRON_DOWN + '</button>' +
            '<button type="button" class="icon-btn sm" data-ge="del" aria-label="删除分区"' + (draftGroups.length <= 1 ? ' disabled' : '') + '>' + iconSvg('trash') + '</button>' +
          '</div>' +
        '</div>' +
      '</div>';
    }).join('');
  }
  function openSettingsSheet() {
    draftGroups = settings.groups.map(function (g) {
      return { key: g.key, title: g.title, hint: g.hint || '', locked: g.locked === true };
    });
    sTitle.value = settings.title || '';
    sSub.value = settings.subtitle || '';
    hideError(settingsError);
    renderGroupsEditor();
    openSheetEl(settingsSheet, sTitle);
  }
  groupsEditor.addEventListener('input', function (e) {
    var field = e.target.closest('[data-field]');
    if (!field) return;
    var row = field.closest('.group-edit');
    if (!row) return;
    var g = draftGroups[Number(row.dataset.idx)];
    if (!g) return;
    var name = field.dataset.field;
    if (name === 'locked') g.locked = field.checked;
    else g[name] = field.value;
  });
  groupsEditor.addEventListener('click', function (e) {
    var btn = e.target.closest('[data-ge]');
    if (!btn || btn.disabled) return;
    syncDraftFromDom();
    var row = btn.closest('.group-edit');
    var i = Number(row.dataset.idx);
    var act = btn.dataset.ge;
    hideError(settingsError);
    if (act === 'up' && i > 0) {
      var tmp = draftGroups[i - 1]; draftGroups[i - 1] = draftGroups[i]; draftGroups[i] = tmp;
      renderGroupsEditor();
    } else if (act === 'down' && i < draftGroups.length - 1) {
      var tmp2 = draftGroups[i + 1]; draftGroups[i + 1] = draftGroups[i]; draftGroups[i] = tmp2;
      renderGroupsEditor();
    } else if (act === 'del') {
      if (draftGroups.length <= 1) return;
      var g = draftGroups[i];
      if (g.key) {
        var used = sites.filter(function (s) { return s.group === g.key; }).length;
        if (used > 0) {
          showError(settingsError, '分区「' + (g.title || groupTitle(g.key)) + '」里还有 ' + used + ' 个站点，请先移走或删除后再试。');
          return;
        }
      }
      draftGroups.splice(i, 1);
      renderGroupsEditor();
    }
  });
  addGroupBtn.addEventListener('click', function () {
    syncDraftFromDom();
    hideError(settingsError);
    if (draftGroups.length >= MAX_GROUPS) {
      showError(settingsError, '分区最多 ' + MAX_GROUPS + ' 个。');
      return;
    }
    draftGroups.push({ key: null, title: '', hint: '', locked: false });
    renderGroupsEditor();
    var rows = groupsEditor.querySelectorAll('.group-edit');
    var last = rows[rows.length - 1];
    if (last) {
      var input = last.querySelector('.ge-title');
      if (input) input.focus();
    }
  });
  settingsForm.addEventListener('submit', async function (e) {
    e.preventDefault();
    hideError(settingsError);
    syncDraftFromDom();
    var title = sTitle.value.trim();
    if (!title) {
      showError(settingsError, '请填写工作台标题。');
      sTitle.focus();
      return;
    }
    for (var i = 0; i < draftGroups.length; i++) {
      if (!draftGroups[i].title.trim()) {
        showError(settingsError, '请填写第 ' + (i + 1) + ' 个分区的名称。');
        var inputs = groupsEditor.querySelectorAll('.ge-title');
        if (inputs[i]) inputs[i].focus();
        return;
      }
    }
    setBusy(settingsSave, true, '保存中…');
    try {
      var data = await call('/api/admin/settings', {
        method: 'PUT',
        body: {
          title: title,
          subtitle: sSub.value.trim(),
          groups: draftGroups.map(function (g) {
            var item = { title: g.title.trim(), hint: (g.hint || '').trim(), locked: !!g.locked };
            if (g.key) item.key = g.key;
            return item;
          }),
        },
      });
      applyState(data);
      closeSheet();
      toast('设置已保存');
    } catch (err) {
      if (err.status !== 401 && err.status !== 503) showError(settingsError, err.message);
    } finally {
      setBusy(settingsSave, false, '保存设置');
    }
  });

  /* ---------- 回收站 ---------- */
  function formatWhen(iso) {
    var d = new Date(iso);
    if (Number.isNaN(d.getTime())) return '';
    var p = function (n) { return String(n).padStart(2, '0'); };
    var now = new Date();
    var date = (d.getFullYear() === now.getFullYear() ? '' : d.getFullYear() + '年') + (d.getMonth() + 1) + '月' + d.getDate() + '日';
    return date + ' ' + p(d.getHours()) + ':' + p(d.getMinutes());
  }
  function renderTrash() {
    updateTrashBtn();
    if (!trash.length) {
      trashList.innerHTML = '<p class="trash-empty">回收站是空的。删除站点后会出现在这里，保留 7 天。</p>';
      return;
    }
    trashList.innerHTML = trash.map(function (s) {
      var iconKey = s.icon && ICON_LABELS[s.icon] ? s.icon : 'link';
      return '<div class="trash-row" data-id="' + esc(s.id) + '">' +
        '<span class="appicon sm" data-c="gray" aria-hidden="true">' + iconSvg(iconKey) + '</span>' +
        '<div class="trash-main">' +
          '<div class="trash-name">' + esc(s.name) + '</div>' +
          '<div class="trash-meta">' + esc(groupTitle(s.group) + ' · 删除于 ' + formatWhen(s.deletedAt)) + '</div>' +
        '</div>' +
        '<div class="trash-actions">' +
          '<button type="button" class="btn btn-secondary btn-xs" data-restore="' + esc(s.id) + '">恢复</button>' +
          '<button type="button" class="btn btn-danger btn-xs" data-purge="' + esc(s.id) + '">彻底删除</button>' +
        '</div>' +
      '</div>';
    }).join('');
  }
  function openTrashSheet() {
    renderTrash();
    openSheetEl(trashSheet, trashSheet.querySelector('[data-close-sheet]'));
  }
  trashList.addEventListener('click', async function (e) {
    var restoreBtn = e.target.closest('[data-restore]');
    var purgeBtn = e.target.closest('[data-purge]');
    if (!restoreBtn && !purgeBtn) return;
    var item = null;
    if (restoreBtn) {
      item = trash.find(function (s) { return s.id === restoreBtn.dataset.restore; });
      if (!item) return;
      restoreBtn.disabled = true;
      try {
        var data = await call('/api/admin/trash/' + encodeURIComponent(item.id) + '/restore', { method: 'POST' });
        applyState(data);
        renderTrash();
        toast('已恢复「' + item.name + '」');
      } catch (err) {
        if (err.status !== 401 && err.status !== 503) toast(err.message);
        renderTrash();
      }
      return;
    }
    if (purgeBtn) {
      item = trash.find(function (s) { return s.id === purgeBtn.dataset.purge; });
      if (!item) return;
      var ok = await askConfirm({
        title: '彻底删除？',
        message: '「' + item.name + '」将被永久删除，无法恢复。',
        okText: '彻底删除',
        danger: true,
      });
      if (!ok) return;
      purgeBtn.disabled = true;
      try {
        var data2 = await call('/api/admin/trash/' + encodeURIComponent(item.id), { method: 'DELETE' });
        applyState(data2);
        renderTrash();
        toast('已彻底删除');
      } catch (err) {
        if (err.status !== 401 && err.status !== 503) toast(err.message);
        renderTrash();
      }
    }
  });

  /* ---------- 用户管理 ---------- */
  function userInitial(u) {
    var s = String((u && (u.displayName || u.username)) || '?').trim();
    return s ? s.charAt(0).toUpperCase() : '?';
  }
  function permSummary(u) {
    if (u.role === 'admin') return '全部系统';
    var keys = Array.isArray(u.sites) ? u.sites : [];
    if (!keys.length) return '未授权系统';
    return keys.map(function (k) {
      var sys = systems.find(function (s) { return s.key === k; });
      var name = sys ? sys.name : k;
      if (u.siteRoles && u.siteRoles[k] === 'admin') name += '（站内管理员）';
      return name;
    }).join('、');
  }
  function conflictLabel(key) {
    if (key === 'workbench') return '工作台';
    var sys = systems.find(function (s) { return s.key === key; });
    return sys ? sys.name : key;
  }
  function pushSummary(push) {
    if (!Array.isArray(push) || !push.length) return '';
    var ok = push.filter(function (r) { return r.ok; });
    var created = ok.filter(function (r) { return r.created; }).map(function (r) { return r.name; });
    var updated = ok.filter(function (r) { return r.updated; }).map(function (r) { return r.name; });
    var failed = push.filter(function (r) { return !r.ok; });
    var parts = [];
    if (created.length) parts.push('新建 ' + created.join('、'));
    if (updated.length) parts.push('更新 ' + updated.join('、'));
    var msg = ok.length ? '已写回 ' + ok.length + ' 个系统' + (parts.length ? '（' + parts.join('；') + '）' : '') + '。' : '';
    if (failed.length) {
      msg += '未写回：' + failed.map(function (r) {
        return r.name + '（' + (r.missing ? '数据目录未挂载' : (r.error || '写入失败')) + '）';
      }).join('；') + '。';
    }
    return msg;
  }
  function pwStateBadge(u) {
    var conflict = Array.isArray(u.pwConflict) ? u.pwConflict : [];
    var sources = Array.isArray(u.sources) ? u.sources : [];
    if (conflict.length) {
      return {
        cls: 'badge is-danger',
        text: '密码不一致',
        tip: '与 ' + conflict.map(conflictLabel).join('、') + ' 的密码不同，请重设统一密码',
      };
    }
    if (u.pwChecked === false && (sources.length >= 2 || (u.hasPassword && sources.length >= 1))) {
      return {
        cls: 'badge is-warn',
        text: '密码待统一',
        tip: '合并自多个系统，原密码可能不同，建议重设一次统一密码',
      };
    }
    return null;
  }
  function renderUsers() {
    if (!users.length) {
      userList.innerHTML = '<p class="trash-empty">还没有用户，点左下角「新增用户」创建。</p>';
      return;
    }
    userList.innerHTML = users.map(function (u) {
      var isSelf = currentUser && currentUser.id === u.id;
      var pwBadge = pwStateBadge(u);
      var badges = '';
      if (u.role === 'admin') badges += '<span class="badge">管理员</span>';
      if (isSelf) badges += '<span class="badge">当前账号</span>';
      if (u.disabled) badges += '<span class="badge">已禁用</span>';
      if (pwBadge) badges += '<span class="' + pwBadge.cls + '">' + esc(pwBadge.text) + '</span>';
      var meta = '@' + u.username + ' · ' + permSummary(u) + (u.lastLoginAt ? ' · 最近登录 ' + formatWhen(u.lastLoginAt) : ' · 尚未登录');
      if (pwBadge) meta += ' · ' + pwBadge.tip;
      return '<button type="button" class="user-row' + (u.disabled ? ' is-disabled' : '') + '" data-edit-user="' + esc(u.id) + '">' +
        '<span class="user-avatar' + (u.role === 'admin' ? ' is-admin' : '') + '" aria-hidden="true">' + esc(userInitial(u)) + '</span>' +
        '<span class="user-main">' +
          '<span class="user-name"><span class="user-title">' + esc(u.displayName || u.username) + '</span>' + badges + '</span>' +
          '<span class="user-meta">' + esc(meta) + '</span>' +
        '</span>' +
      '</button>';
    }).join('');
  }
  async function openUsersSheet(notice) {
    openSheetEl(usersSheet, addUserBtn);
    if (syncHint) { syncHint.hidden = true; syncHint.textContent = ''; }
    userList.innerHTML = '<p class="loading">正在载入用户…</p>';
    try {
      var data = await call('/api/admin/users');
      users = Array.isArray(data.users) ? data.users : [];
      if (data.systems) applySystems(data.systems);
      renderUsers();
      if (notice && syncHint) {
        syncHint.textContent = notice;
        syncHint.hidden = false;
      }
    } catch (err) {
      if (err.status === 401 || err.status === 503) return;
      userList.innerHTML = '<p class="list-empty">载入失败：' + esc(err.message) + '</p>';
    }
  }
  function syncFromSubsystems() {
    var btn = syncUsersBtn;
    if (!btn || btn.disabled) return;
    btn.disabled = true;
    btn.textContent = '正在同步…';
    call('/api/admin/users/sync', { method: 'POST' }).then(function (data) {
      users = Array.isArray(data.users) ? data.users : users;
      if (data.systems) applySystems(data.systems);
      renderUsers();
      var added = data.added || [];
      var updated = data.updated || [];
      var parts = [];
      parts.push('新增 ' + added.length + (added.length ? '（' + added.join('、') + '）' : ''));
      parts.push('更新 ' + updated.length + (updated.length ? '（' + updated.join('、') + '）' : ''));
      if (data.unchanged) parts.push('无变化 ' + data.unchanged + ' 个');
      var lines = ['上次同步：' + parts.join('，') + '。'];
      var readInfo = (data.sources || []).map(function (s) {
        return s.name + ' ' + (s.ok ? s.total + ' 个账号' : '未读到');
      }).join('、');
      if (readInfo) lines.push('读取：' + readInfo + '。');
      var bad = (data.sources || []).filter(function (s) { return !s.ok; });
      if (bad.length) {
        lines.push('未读到：' + bad.map(function (s) { return s.name + '（' + (s.error || '读取失败') + '）'; }).join('；') + '。');
      }
      var skipped = data.skipped || [];
      if (skipped.length) {
        lines.push('跳过 ' + skipped.length + ' 个：' + skipped.map(function (x) { return x.username + '（' + (x.reason || '不符合规则') + '）'; }).join('、') + '。');
      }
      var need = data.needReset || [];
      if (need.length) {
        lines.push('需重设密码：' + need.map(function (x) {
          var tag = (x.conflict && x.conflict.length)
            ? '密码不一致：' + x.conflict.map(conflictLabel).join('、')
            : '合并自多个系统，待统一';
          return x.username + '（' + tag + '）';
        }).join('；') + '。点开该用户填写新密码并保存，会写回各系统统一密码。');
      }
      if (syncHint) {
        syncHint.textContent = lines.join(' ');
        syncHint.hidden = false;
      }
      toast('已同步各系统用户：新增 ' + added.length + '，更新 ' + updated.length);
    }).catch(function (err) {
      if (err.status !== 401 && err.status !== 503) toast(err.message);
    }).then(function () {
      btn.disabled = false;
      btn.textContent = '同步各系统用户';
    });
  }
  function syncRoleUI() {
    var isAdminRole = uRoleValue === 'admin';
    Array.prototype.forEach.call(uRole.querySelectorAll('[data-role]'), function (b) {
      b.setAttribute('aria-pressed', b.dataset.role === uRoleValue ? 'true' : 'false');
    });
    if (uSites) {
      uSites.classList.toggle('perm-disabled', isAdminRole);
      Array.prototype.forEach.call(uSites.querySelectorAll('input[type="checkbox"]'), function (cb) {
        cb.disabled = isAdminRole;
      });
    }
    var hint = uSitesField ? uSitesField.querySelector('.field-hint') : null;
    if (hint) hint.textContent = isAdminRole ? '管理员可访问全部系统，无需单独勾选。' : '不勾选则无法进入任何系统。';
  }
  function renderUSites(selected) {
    var set = {};
    (selected || []).forEach(function (k) { set[k] = true; });
    uSites.innerHTML = systems.map(function (s) {
      return '<label class="perm-item"><input type="checkbox" value="' + esc(s.key) + '"' + (set[s.key] ? ' checked' : '') + '><span>' + esc(s.name) + '</span></label>';
    }).join('');
    syncRoleUI();
  }
  function openUserSheet(id) {
    var u = id ? users.find(function (x) { return x.id === id; }) : null;
    editingUserId = u ? u.id : null;
    var isSelf = !!(u && currentUser && u.id === currentUser.id);
    hideError(userFormError);
    userSheetTitle.textContent = u ? '编辑用户' : '新增用户';
    uUsername.value = u ? u.username : '';
    uUsername.disabled = !!u;
    uDisplayName.value = u ? (u.displayName || '') : '';
    uPassword.value = '';
    uPassword.placeholder = u ? '留空则不修改密码' : '至少 6 位';
    var conflictKeys = u && Array.isArray(u.pwConflict) ? u.pwConflict : [];
    var sourceList = u && Array.isArray(u.sources) ? u.sources : [];
    if (u && conflictKeys.length) {
      uPwdHint.textContent = '该账号与 ' + conflictKeys.map(conflictLabel).join('、') + ' 的密码不一致；填写新密码保存后会写回各已授权系统，统一密码。';
    } else if (u && u.pwChecked === false && (sourceList.length >= 2 || (u.hasPassword && sourceList.length >= 1))) {
      uPwdHint.textContent = '该账号合并自多个系统，原密码可能不同；填写新密码保存后会写回各已授权系统，统一密码；留空则保持不变。';
    } else if (u && sourceList.length) {
      uPwdHint.textContent = '该账号沿用原系统密码登录；留空保持不变，填写则重设为统一密码并写回各已授权系统（至少 6 位）。';
    } else if (u) {
      uPwdHint.textContent = '留空保持不变；填写则重置为该密码（至少 6 位）并写回各已授权系统。';
    } else {
      uPwdHint.textContent = '设置登录密码（至少 6 位），保存后会同步创建到下面勾选的各系统账号库。';
    }
    uRoleValue = u && u.role === 'admin' ? 'admin' : 'user';
    uDisabled.checked = !!(u && u.disabled);
    uDisabledWrap.hidden = !u || isSelf;
    deleteUserBtn.hidden = !u || isSelf;
    Array.prototype.forEach.call(uRole.querySelectorAll('[data-role]'), function (b) {
      b.disabled = isSelf && b.dataset.role !== 'admin';
    });
    renderUSites(u && Array.isArray(u.sites) ? u.sites : []);
    openSheetEl(userSheet, uUsername.disabled ? uDisplayName : uUsername);
  }
  uRole.addEventListener('click', function (e) {
    var btn = e.target.closest('[data-role]');
    if (!btn || btn.disabled) return;
    uRoleValue = btn.dataset.role;
    hideError(userFormError);
    syncRoleUI();
  });
  userList.addEventListener('click', function (e) {
    var row = e.target.closest('[data-edit-user]');
    if (row) openUserSheet(row.dataset.editUser);
  });
  userForm.addEventListener('submit', async function (e) {
    e.preventDefault();
    hideError(userFormError);
    var editing = editingUserId;
    var username = uUsername.value.trim();
    var password = uPassword.value;
    var role = uRoleValue === 'admin' ? 'admin' : 'user';
    var payload = {
      displayName: uDisplayName.value.trim(),
      role: role,
    };
    if (role !== 'admin') {
      payload.sites = Array.prototype.filter.call(
        uSites.querySelectorAll('input[type="checkbox"]'),
        function (cb) { return cb.checked; }
      ).map(function (cb) { return cb.value; });
    }
    if (!editing) {
      if (!/^[\p{L}\p{N}][\p{L}\p{N}_.-]{1,23}$/u.test(username)) {
        showError(userFormError, '用户名需为 2–24 个字符，以字母、数字或中文开头，可用字母、数字、中文、下划线、点、短横线。');
        uUsername.focus();
        return;
      }
      if (password.length < 6) {
        showError(userFormError, '请设置登录密码（至少 6 位）。');
        uPassword.focus();
        return;
      }
      payload.username = username;
      payload.password = password;
    } else {
      if (password) {
        if (password.length < 6) {
          showError(userFormError, '密码至少 6 位。');
          uPassword.focus();
          return;
        }
        payload.password = password;
      }
      if (currentUser && editing !== currentUser.id) payload.disabled = uDisabled.checked;
    }
    setBusy(userSaveBtn, true, '保存中…');
    try {
      var res;
      if (editing) {
        res = await call('/api/admin/users/' + encodeURIComponent(editing), { method: 'PUT', body: payload });
        toast('已保存用户信息');
      } else {
        res = await call('/api/admin/users', { method: 'POST', body: payload });
        toast('已新增用户「' + username + '」');
      }
      users = Array.isArray(res.users) ? res.users : users;
      if (res.systems) applySystems(res.systems);
      if (res.user && currentUser && res.user.id === currentUser.id) currentUser = res.user;
      await openUsersSheet(pushSummary(res.push));
    } catch (err) {
      if (err.status !== 401 && err.status !== 503) showError(userFormError, err.message);
    } finally {
      setBusy(userSaveBtn, false, '保存');
    }
  });
  deleteUserBtn.addEventListener('click', async function () {
    var u = users.find(function (x) { return x.id === editingUserId; });
    if (!u) return;
    var ok = await askConfirm({
      title: '删除用户？',
      message: '「' + (u.displayName || u.username) + '」将无法再登录工作台，已授权的系统也会立即无法访问。',
      okText: '删除',
      danger: true,
    });
    if (!ok) return;
    setBusy(deleteUserBtn, true, '删除中…');
    try {
      var res = await call('/api/admin/users/' + encodeURIComponent(u.id), { method: 'DELETE' });
      users = Array.isArray(res.users) ? res.users : users.filter(function (x) { return x.id !== u.id; });
      toast('已删除用户「' + u.username + '」');
      await openUsersSheet();
    } catch (err) {
      if (err.status !== 401 && err.status !== 503) showError(userFormError, err.message);
    } finally {
      setBusy(deleteUserBtn, false, '删除用户');
    }
  });

  /* ---------- 站点表单事件 ---------- */
  siteForm.addEventListener('submit', async function (e) {
    e.preventDefault();
    hideError(formError);
    var payload = {
      name: fName.value.trim(),
      url: fUrl.value.trim(),
      desc: fDesc.value.trim(),
      group: formGroup,
      icon: formIcon,
      key: fKey ? (fKey.value || '') : '',
    };
    if (!payload.name) {
      showError(formError, '请填写站点名称。');
      fName.focus();
      return;
    }
    if (payload.url && /\s/.test(payload.url)) {
      showError(formError, '地址不能包含空格。');
      fUrl.focus();
      return;
    }
    var editing = editingId;
    setBusy(saveBtn, true, '保存中…');
    try {
      if (editing) {
        var data = await call('/api/admin/sites/' + encodeURIComponent(editing), { method: 'PUT', body: payload });
        applyState(data);
        closeSheet();
        toast('已保存');
      } else {
        var created = await call('/api/admin/sites', { method: 'POST', body: payload });
        applyState(created);
        closeSheet();
        toast('已添加');
      }
    } catch (err) {
      if (err.status !== 401 && err.status !== 503) showError(formError, err.message);
    } finally {
      setBusy(saveBtn, false, '保存');
    }
  });

  listsEl.addEventListener('click', function (e) {
    var add = e.target.closest('[data-add-group]');
    if (add) { openSiteSheet(null, add.dataset.addGroup); return; }
    var edit = e.target.closest('[data-edit]');
    if (edit) { openSiteSheet(edit.dataset.edit, null); return; }
    var up = e.target.closest('[data-move-up]');
    if (up && !up.disabled) { rowMove(up.dataset.moveUp, 'up'); return; }
    var down = e.target.closest('[data-move-down]');
    if (down && !down.disabled) { rowMove(down.dataset.moveDown, 'down'); return; }
  });
  listsEl.addEventListener('change', function (e) {
    var cb = e.target.closest('input[data-toggle]');
    if (cb) toggleVisible(cb.dataset.toggle, cb.checked);
  });

  fGroup.addEventListener('click', function (e) {
    var btn = e.target.closest('[data-group]');
    if (!btn) return;
    formGroup = btn.dataset.group;
    updateGroupButtons();
  });
  fIcon.addEventListener('click', function (e) {
    var btn = e.target.closest('[data-icon]');
    if (!btn) return;
    formIcon = btn.dataset.icon;
    Array.prototype.forEach.call(fIcon.querySelectorAll('[data-icon]'), function (b) {
      b.setAttribute('aria-pressed', b.dataset.icon === formIcon ? 'true' : 'false');
    });
  });

  addBtn.addEventListener('click', function () { openSiteSheet(null, settings.groups[0].key); });
  settingsBtn.addEventListener('click', openSettingsSheet);
  trashBtn.addEventListener('click', openTrashSheet);
  usersBtn.addEventListener('click', function () { openUsersSheet(); });
  addUserBtn.addEventListener('click', function () { openUserSheet(null); });
  if (syncUsersBtn) syncUsersBtn.addEventListener('click', syncFromSubsystems);
  usersSheet.addEventListener('click', function (e) {
    if (e.target.closest('[data-close-sheet]')) closeSheet();
  });
  userSheetClose.addEventListener('click', closeSheet);
  userCancelBtn.addEventListener('click', closeSheet);
  sheetClose.addEventListener('click', closeSheet);
  cancelBtn.addEventListener('click', closeSheet);
  settingsCancel.addEventListener('click', closeSheet);
  scrim.addEventListener('click', closeSheet);
  settingsSheet.addEventListener('click', function (e) {
    if (e.target.closest('[data-close-sheet]')) closeSheet();
  });
  trashSheet.addEventListener('click', function (e) {
    if (e.target.closest('[data-close-sheet]')) closeSheet();
  });
  moveUpBtn.addEventListener('click', function () { moveEditing('up'); });
  moveDownBtn.addEventListener('click', function () { moveEditing('down'); });
  deleteBtn.addEventListener('click', deleteEditing);
  exportBtn.addEventListener('click', exportSites);
  logoutBtn.addEventListener('click', doLogout);

  dialogOk.addEventListener('click', function () { closeDialog(true); });
  dialogCancel.addEventListener('click', function () { closeDialog(false); });
  dialogScrim.addEventListener('click', function () { closeDialog(false); });

  pwdToggle.addEventListener('click', function () {
    var show = loginPwd.type === 'password';
    loginPwd.type = show ? 'text' : 'password';
    pwdToggle.innerHTML = '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><use href="#i-' + (show ? 'eye-off' : 'eye') + '"/></svg>';
    pwdToggle.setAttribute('aria-pressed', show ? 'true' : 'false');
    pwdToggle.setAttribute('aria-label', show ? '隐藏密码' : '显示密码');
    loginPwd.focus();
  });

  async function doLogout() {
    try { await api('/api/admin/logout', { method: 'POST' }); } catch (err) { /* 忽略退出失败 */ }
    authenticated = false;
    currentUser = null;
    sites = [];
    trash = [];
    users = [];
    editingUserId = null;
    listsEl.innerHTML = '';
    showLogin('');
  }

  loginForm.addEventListener('submit', async function (e) {
    e.preventDefault();
    hideError(loginError);
    var username = loginUser.value.trim();
    var pwd = loginPwd.value;
    if (!username) {
      showError(loginError, '请输入用户名。');
      loginUser.focus();
      return;
    }
    if (!pwd) {
      showError(loginError, '请输入密码。');
      loginPwd.focus();
      return;
    }
    setBusy(loginBtn, true, '登录中…');
    try {
      var res = await api('/api/admin/login', { method: 'POST', body: { username: username, password: pwd } });
      loginPwd.value = '';
      if (!res || !res.user || res.user.role !== 'admin') {
        currentUser = null;
        authenticated = false;
        try { await api('/api/admin/logout', { method: 'POST' }); } catch (e2) { /* 忽略 */ }
        showError(loginError, '该账号不是管理员，无法进入管理后台。');
        loginUser.focus();
        return;
      }
      currentUser = res.user;
      authenticated = true;
      await enterApp();
    } catch (err) {
      showError(loginError, err.message);
      loginPwd.focus();
      loginPwd.select();
    } finally {
      setBusy(loginBtn, false, '登录');
    }
  });

  function focusables(container) {
    return Array.prototype.filter.call(
      container.querySelectorAll('button, input, select, textarea, [href]'),
      function (n) { return !n.hidden && !n.disabled && n.offsetParent !== null; }
    );
  }
  document.addEventListener('keydown', function (e) {
    var container = null;
    if (!dialog.hidden) {
      if (e.key === 'Escape') { e.preventDefault(); closeDialog(false); return; }
      container = dialog;
    } else if (activeSheet) {
      if (e.key === 'Escape') { e.preventDefault(); closeSheet(); return; }
      container = activeSheet;
    } else {
      return;
    }
    if (e.key !== 'Tab') return;
    var nodes = focusables(container);
    if (!nodes.length) return;
    var first = nodes[0];
    var last = nodes[nodes.length - 1];
    if (e.shiftKey && document.activeElement === first) {
      e.preventDefault();
      last.focus();
    } else if (!e.shiftKey && document.activeElement === last) {
      e.preventDefault();
      first.focus();
    }
  });

  async function init() {
    pwdToggle.innerHTML = '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><use href="#i-eye"/></svg>';
    try {
      var s = await api('/api/admin/session');
      configured = s.configured !== false;
      authenticated = !!s.authenticated;
      currentUser = s.user || null;
      if (s.systems) applySystems(s.systems);
    } catch (err) {
      configured = true;
      authenticated = false;
      currentUser = null;
    }
    if (configured && !loginUser.value) loginUser.value = 'admin';
    if (authenticated && (!currentUser || currentUser.role !== 'admin')) {
      authenticated = false;
      showLogin('当前登录的账号不是管理员，请用管理员账号登录。');
      return;
    }
    if (authenticated) await enterApp(); else showLogin('');
  }

  init();
})();
