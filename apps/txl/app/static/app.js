/* ===== 通讯录系统 前端逻辑 ===== */
(function () {
  'use strict';

  let currentUser = null;
  let searchTimer = null;
  let confirmAction = null;

  const $ = (id) => document.getElementById(id);

  // ---------- 通用 ----------
  function toast(msg, isError) {
    const el = $('toast');
    el.textContent = msg;
    el.classList.toggle('error', !!isError);
    el.hidden = false;
    clearTimeout(el._t);
    el._t = setTimeout(() => { el.hidden = true; }, 2600);
  }

  async function api(url, options) {
    const res = await fetch(url, options);
    if (res.status === 401) { window.location.href = '/login'; throw new Error('未登录'); }
    const data = await res.json().catch(() => ({}));
    if (!res.ok) throw new Error(data.error || '请求失败');
    return data;
  }

  function openModal(id) { $(id).hidden = false; }
  function closeModal(id) { $(id).hidden = true; }

  // 绑定所有 [data-close]
  document.querySelectorAll('[data-close]').forEach(btn => {
    btn.addEventListener('click', () => closeModal(btn.dataset.close));
  });
  document.querySelectorAll('.modal-mask').forEach(mask => {
    mask.addEventListener('click', e => { if (e.target === mask) mask.hidden = true; });
  });

  // ---------- 初始化 ----------
  async function init() {
    try {
      currentUser = await api('/api/me');
    } catch (e) { return; }

    $('current-user').innerHTML =
      `当前用户：<b>${escapeHtml(currentUser.username)}</b>` +
      (currentUser.is_admin ? '（管理员）' : '（普通用户）');

    const isAdmin = currentUser.is_admin;
    document.body.classList.toggle('is-admin', isAdmin);
    $('tabs').hidden = !isAdmin;
    if (!isAdmin) {
      $('tab-users').style.display = 'none';
      $('tab-logs').style.display = 'none';
    }

    loadContacts();
    loadDepartments();
    if (isAdmin) {
      loadUsers();
      loadLogs();
    }
  }

  function escapeHtml(s) {
    return String(s ?? '').replace(/[&<>"']/g,
      c => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
  }

  // ---------- 通讯录 ----------
  async function loadContacts() {
    const params = new URLSearchParams();
    const q = $('search-input').value.trim();
    const dept = $('dept-select').value;
    if (q) params.set('q', q);
    if (dept) params.set('dept', dept);
    try {
      const rows = await api('/api/contacts?' + params.toString());
      renderContacts(rows);
    } catch (e) {
      toast(e.message, true);
    }
  }

  async function loadDepartments() {
    try {
      const depts = await api('/api/contacts/departments');
      const sel = $('dept-select');
      const current = sel.value;
      sel.innerHTML = '<option value="">全部部门</option>' +
        depts.map(d => `<option value="${escapeHtml(d)}">${escapeHtml(d)}</option>`).join('');
      if (depts.includes(current)) sel.value = current;
      $('dept-list').innerHTML =
        depts.map(d => `<option value="${escapeHtml(d)}"></option>`).join('');
    } catch (e) { /* 忽略，不影响列表 */ }
  }

  let currentRows = [];

  function firstTel(s) {
    return (String(s || '').match(/\d[\d-]*/) || [''])[0];
  }

  // ---------- 头像 ----------
  let avatarVersion = Date.now();  // 照片变更后递增，用于刷新缓存

  function avatarInitial(name) {
    // 取姓名主体（去掉括号备注）的最后一个字，如「余兰（大）」->「兰」
    const m = String(name || '?').match(/^[\u4e00-\u9fffA-Za-z]+/);
    const s = m ? m[0] : String(name || '?').trim();
    return s.slice(-1) || '?';
  }

  function avatarHtml(r) {
    const color = colorFromName(r.name);
    const ph = `<i style="background:${color}">${escapeHtml(avatarInitial(r.name))}</i>`;
    if (r.has_photo) {
      return `<span class="avatar" data-detail="${r.id}" title="查看详情">` +
        `<img loading="lazy" src="/api/contacts/${r.id}/photo?v=${avatarVersion}" alt="" onerror="this.remove()">` +
        ph + '</span>';
    }
    return `<span class="avatar" data-detail="${r.id}" title="查看详情">${ph}</span>`;
  }

  function renderContacts(rows) {
    currentRows = rows;
    const tbody = $('contacts-body');
    const cards = $('contacts-cards');
    const filters = [];
    if ($('dept-select').value) filters.push($('dept-select').value);
    if ($('search-input').value.trim()) filters.push('关键词');
    $('contacts-count').textContent = `共 ${rows.length} 条记录` +
      (filters.length ? `（筛选：${filters.join(' + ')}）` : '');
    if (!rows.length) {
      tbody.innerHTML = '<tr class="empty-row"><td colspan="7">暂无联系人记录</td></tr>';
      cards.innerHTML = '<div class="cards-empty">暂无联系人记录</div>';
      return;
    }
    // 桌面端表格
    tbody.innerHTML = rows.map((r, i) => `
      <tr>
        <td class="idx">${i + 1}</td>
        <td><span class="dept-cell"><span class="dept-dot"></span>${escapeHtml(r.department) || '<span style="color:var(--text-3)">—</span>'}</span></td>
        <td class="name-cell"><div class="avatar-name">${avatarHtml(r)}<button class="name-btn" data-detail="${r.id}" title="查看详情">${escapeHtml(r.name)}</button></div></td>
        <td>${escapeHtml(r.position) || '<span style="color:var(--text-3)">—</span>'}</td>
        <td class="phone-cell">${r.mobile ? `<a href="tel:${escapeHtml(firstTel(r.mobile))}" class="btn-link">${escapeHtml(r.mobile)}</a>` : '<span style="color:var(--text-3)">—</span>'}</td>
        <td class="phone-cell">${escapeHtml(r.office_phone) || '<span style="color:var(--text-3)">—</span>'}</td>
        <td class="admin-only">
          <button class="btn-link" data-edit="${r.id}">编辑</button>
          <button class="btn-link danger" data-del="${r.id}" data-name="${escapeHtml(r.name)}">删除</button>
        </td>
      </tr>`).join('');
    // 移动端卡片
    cards.innerHTML = rows.map(r => `
      <div class="c-card">
        <div class="c-card-top">
          <div class="c-main">
            <div class="c-title-row">${avatarHtml(r)}<button class="c-name" data-detail="${r.id}">${escapeHtml(r.name)}${r.position ? `<span class="c-pos">${escapeHtml(r.position)}</span>` : ''}</button></div>
            <div class="c-dept"><span class="dept-dot"></span>${escapeHtml(r.department) || '未填写部门'}</div>
          </div>
          <div class="c-actions admin-only">
            <button class="btn-link" data-edit="${r.id}">编辑</button>
            <button class="btn-link danger" data-del="${r.id}">删除</button>
          </div>
        </div>
        <div class="c-phones">
          ${r.mobile
            ? `<a class="c-tel" href="tel:${escapeHtml(firstTel(r.mobile))}"><span class="c-tel-label">移动电话</span><span class="c-tel-num">${escapeHtml(r.mobile)}</span></a>`
            : '<div class="c-tel-empty">无移动电话</div>'}
          ${r.office_phone
            ? `<a class="c-tel" href="tel:${escapeHtml(firstTel(r.office_phone))}"><span class="c-tel-label">办公室电话</span><span class="c-tel-num">${escapeHtml(r.office_phone)}</span></a>`
            : '<div class="c-tel-empty">无办公室电话</div>'}
        </div>
      </div>`).join('');
  }

  // 搜索（防抖）
  $('search-input').addEventListener('input', function () {
    $('search-clear').hidden = !this.value;
    clearTimeout(searchTimer);
    searchTimer = setTimeout(loadContacts, 300);
  });
  $('search-clear').addEventListener('click', function () {
    $('search-input').value = '';
    this.hidden = true;
    loadContacts();
  });
  $('dept-select').addEventListener('change', loadContacts);

  // 新增
  $('btn-add').addEventListener('click', function () {
    $('contact-modal-title').textContent = '新增联系人';
    $('contact-form').reset();
    $('contact-id').value = '';
    $('contact-error').hidden = true;
    openModal('contact-modal');
    $('f-name').focus();
  });

  // 编辑 / 删除 / 查看详情（事件委托，表格与卡片共用）
  function fillContactForm(row) {
    $('contact-modal-title').textContent = '编辑联系人';
    $('contact-id').value = row.id;
    $('f-department').value = row.department || '';
    $('f-name').value = row.name || '';
    $('f-position').value = row.position || '';
    $('f-mobile').value = row.mobile || '';
    $('f-office').value = row.office_phone || '';
    $('contact-error').hidden = true;
    openModal('contact-modal');
  }

  function findRow(el) {
    return currentRows.find(r => String(r.id) === String(el.dataset.detail || el.dataset.edit || el.dataset.del));
  }

  function onContactAction(e) {
    const detailBtn = e.target.closest('[data-detail]');
    const editBtn = e.target.closest('[data-edit]');
    const delBtn = e.target.closest('[data-del]');
    if (detailBtn) {
      const row = findRow(detailBtn);
      if (row) openDetail(row);
      return;
    }
    if (editBtn) {
      const row = findRow(editBtn);
      if (row) fillContactForm(row);
    }
    if (delBtn) {
      const row = findRow(delBtn);
      if (!row) return;
      askConfirm(`确定要删除联系人「${row.name}」吗？此操作不可恢复。`, async () => {
        await api('/api/contacts/' + row.id, { method: 'DELETE' });
        toast('删除成功');
        loadContacts();
      });
    }
  }
  $('contacts-body').addEventListener('click', onContactAction);
  $('contacts-cards').addEventListener('click', onContactAction);

  // 保存联系人
  $('contact-form').addEventListener('submit', async function (e) {
    e.preventDefault();
    const errBox = $('contact-error');
    errBox.hidden = true;
    const payload = {
      department: $('f-department').value.trim(),
      name: $('f-name').value.trim(),
      position: $('f-position').value.trim(),
      mobile: $('f-mobile').value.trim(),
      office_phone: $('f-office').value.trim()
    };
    if (!payload.name) { errBox.textContent = '姓名不能为空'; errBox.hidden = false; return; }
    const id = $('contact-id').value;
    const btn = $('contact-save-btn');
    btn.disabled = true;
    try {
      if (id) {
        await api('/api/contacts/' + id, {
          method: 'PUT',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify(payload)
        });
        toast('修改成功');
      } else {
        await api('/api/contacts', {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify(payload)
        });
        toast('新增成功');
      }
      closeModal('contact-modal');
      loadContacts();
      loadDepartments();
    } catch (err) {
      errBox.textContent = err.message;
      errBox.hidden = false;
    } finally {
      btn.disabled = false;
    }
  });

  // ---------- 导入 ----------
  $('btn-import').addEventListener('click', function () {
    $('import-form').reset();
    $('import-file').value = '';
    $('file-name').textContent = '点击选择或拖拽文件到此处';
    $('file-drop').classList.remove('has-file');
    $('import-btn').disabled = true;
    $('import-error').hidden = true;
    $('import-result').hidden = true;
    openModal('import-modal');
  });

  const fileDrop = $('file-drop');
  const fileInput = $('import-file');
  fileDrop.addEventListener('click', () => fileInput.click());
  fileInput.addEventListener('change', () => setFile(fileInput.files[0]));
  ['dragover', 'dragleave', 'drop'].forEach(ev => {
    fileDrop.addEventListener(ev, e => {
      e.preventDefault();
      fileDrop.classList.toggle('dragover', ev === 'dragover');
      if (ev === 'drop') setFile(e.dataTransfer.files[0]);
    });
  });
  function setFile(file) {
    if (!file) return;
    if (!/\.(xlsx|csv)$/i.test(file.name)) {
      $('import-error').textContent = '仅支持 .xlsx 或 .csv 文件';
      $('import-error').hidden = false;
      return;
    }
    $('import-error').hidden = true;
    fileInput.files = null;
    const dt = new DataTransfer();
    dt.items.add(file);
    fileInput.files = dt.files;
    $('file-name').textContent = file.name;
    fileDrop.classList.add('has-file');
    $('import-btn').disabled = false;
  }

  $('import-form').addEventListener('submit', async function (e) {
    e.preventDefault();
    const btn = $('import-btn');
    btn.disabled = true;
    btn.textContent = '导入中...';
    try {
      const fd = new FormData();
      fd.append('file', fileInput.files[0]);
      const res = await fetch('/api/contacts/import', { method: 'POST', body: fd });
      if (res.status === 401) { window.location.href = '/login'; return; }
      const data = await res.json();
      if (!res.ok) throw new Error(data.error || '导入失败');
      const box = $('import-result');
      box.textContent = `导入完成：新增 ${data.inserted} 条，跳过（重复或姓名为空）${data.skipped} 条`;
      box.hidden = false;
      toast(`成功导入 ${data.inserted} 条记录`);
      loadContacts();
      loadDepartments();
    } catch (err) {
      $('import-error').textContent = err.message;
      $('import-error').hidden = false;
    } finally {
      btn.disabled = false;
      btn.textContent = '开始导入';
    }
  });

  // ---------- 导出 ----------
  $('btn-export').addEventListener('click', function () {
    window.location.href = '/api/contacts/export';
  });

  // ---------- 用户管理 ----------
  async function loadUsers() {
    try {
      const rows = await api('/api/users');
      $('users-body').innerHTML = rows.map(u => `
        <tr>
          <td class="idx">${u.id}</td>
          <td class="name-cell">${escapeHtml(u.username)}${u.id === currentUser.id ? ' <span class="badge-me">（当前登录）</span>' : ''}</td>
          <td>${u.is_admin
            ? '<span class="role-badge admin">管理员</span>'
            : '<span class="role-badge">普通用户</span>'}</td>
          <td>${escapeHtml(u.created_at)}</td>
          <td>
            <button class="btn-link" data-reset-pwd="${u.id}" data-username="${escapeHtml(u.username)}">重置密码</button>
            <button class="btn-link" data-toggle-admin="${u.id}" data-now="${u.is_admin ? 1 : 0}" data-username="${escapeHtml(u.username)}">${u.is_admin ? '设为普通用户' : '设为管理员'}</button>
            ${u.id === currentUser.id ? '' : `<button class="btn-link danger" data-del-user="${u.id}" data-username="${escapeHtml(u.username)}">删除</button>`}
          </td>
        </tr>`).join('');
    } catch (e) {
      toast(e.message, true);
    }
  }

  $('btn-add-user').addEventListener('click', function () {
    $('user-modal-title').textContent = '新增用户';
    $('user-form').reset();
    $('user-id').value = '';
    $('u-username').disabled = false;
    $('u-password').value = '123456';  // 默认密码，可修改
    $('u-password-label').textContent = '密码（至少 6 位，默认 123456）';
    $('user-error').hidden = true;
    openModal('user-modal');
    $('u-username').focus();
  });

  $('users-body').addEventListener('click', function (e) {
    const resetBtn = e.target.closest('[data-reset-pwd]');
    const toggleBtn = e.target.closest('[data-toggle-admin]');
    const delBtn = e.target.closest('[data-del-user]');
    if (resetBtn) {
      $('user-modal-title').textContent = `重置密码 - ${resetBtn.dataset.username}`;
      $('user-form').reset();
      $('user-id').value = resetBtn.dataset.resetPwd;
      $('u-username').value = resetBtn.dataset.username;
      $('u-username').disabled = true;
      $('u-password-label').textContent = '新密码（至少 6 位）';
      $('user-error').hidden = true;
      openModal('user-modal');
      $('u-password').focus();
    }
    if (toggleBtn) {
      const uid = toggleBtn.dataset.toggleAdmin;
      const toAdmin = toggleBtn.dataset.now !== '1';
      const label = toAdmin ? '设为管理员' : '设为普通用户';
      askConfirm(`确定要将「${toggleBtn.dataset.username}」${label}吗？`, async () => {
        await api('/api/users/' + uid, {
          method: 'PUT',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ is_admin: toAdmin })
        });
        toast('已更新角色');
        loadUsers();
        if (Number(uid) === currentUser.id) {
          currentUser = await api('/api/me');
          init();
        }
      });
    }
    if (delBtn) {
      const uid = delBtn.dataset.delUser;
      askConfirm(`确定要删除用户「${delBtn.dataset.username}」吗？`, async () => {
        await api('/api/users/' + uid, { method: 'DELETE' });
        toast('用户已删除');
        loadUsers();
      });
    }
  });

  $('user-form').addEventListener('submit', async function (e) {
    e.preventDefault();
    const errBox = $('user-error');
    errBox.hidden = true;
    const uid = $('user-id').value;
    const payload = { password: $('u-password').value };
    if (!uid) {
      payload.username = $('u-username').value.trim();
      payload.is_admin = $('u-is-admin').checked;
      if (!payload.username) { errBox.textContent = '请输入用户名'; errBox.hidden = false; return; }
    }
    if (payload.password.length < 6) { errBox.textContent = '密码至少 6 位'; errBox.hidden = false; return; }
    try {
      if (uid) {
        await api('/api/users/' + uid, {
          method: 'PUT',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify(payload)
        });
        toast('密码已重置');
      } else {
        await api('/api/users', {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify(payload)
        });
        toast('用户创建成功');
      }
      closeModal('user-modal');
      loadUsers();
    } catch (err) {
      errBox.textContent = err.message;
      errBox.hidden = false;
    }
  });

  // ---------- 登录日志（管理员） ----------
  async function loadLogs() {
    try {
      const rows = await api('/api/login-logs');
      const tbody = $('logs-body');
      if (!rows.length) {
        tbody.innerHTML = '<tr class="empty-row"><td colspan="5">暂无登录记录</td></tr>';
      } else {
        tbody.innerHTML = rows.map(l => `
          <tr>
            <td class="log-time">${escapeHtml(l.created_at)}</td>
            <td class="name-cell">${escapeHtml(l.username)}</td>
            <td>${l.success
              ? '<span class="log-ok">成功</span>'
              : '<span class="log-fail">失败</span>'}</td>
            <td class="log-ip">${escapeHtml(l.ip || '—')}</td>
            <td>${escapeHtml(l.detail) || '<span style="color:var(--text-3)">—</span>'}</td>
          </tr>`).join('');
      }
      const okCount = rows.filter(l => l.success).length;
      $('logs-count').textContent = rows.length
        ? `最近 ${rows.length} 条记录（成功 ${okCount}，失败 ${rows.length - okCount}）`
        : '暂无日志';
    } catch (e) {
      toast(e.message, true);
    }
  }

  $('btn-refresh-logs').addEventListener('click', function () {
    loadLogs();
    toast('日志已刷新');
  });

  $('btn-ip-debug').addEventListener('click', async function () {
    try {
      const d = await api('/api/ip-debug');
      const rows = [
        ['日志将记录的登录 IP', d['真实IP'] || '—'],
        ['服务器看到的来源地址', d['服务器看到的来源地址'] || '—'],
        ['信任代理层数 TRUST_PROXY', d['信任代理层数(TRUST_PROXY)']],
      ];
      const hs = Object.entries(d['代理请求头'] || {});
      $('ip-debug-body').innerHTML = `
        <dl class="ip-debug-list">${rows.map(([k, v]) =>
          `<dt>${escapeHtml(k)}</dt><dd>${escapeHtml(v)}</dd>`).join('')}</dl>
        <p class="hint">${escapeHtml(d['说明'])}</p>
        ${hs.length ? `<pre class="ip-debug-headers">${
          escapeHtml(hs.map(([k, v]) => `${k}: ${v}`).join('\n'))}</pre>` : ''}
      `;
      openModal('ip-debug-modal');
    } catch (e) {
      toast(e.message, true);
    }
  });

  $('btn-clear-logs').addEventListener('click', function () {
    askConfirm('确定要清空所有登录日志吗？此操作不可恢复。', async () => {
      await api('/api/login-logs', { method: 'DELETE' });
      toast('日志已清空');
      loadLogs();
    });
  });

  // ---------- 选项卡 ----------
  $('tabs').addEventListener('click', function (e) {
    const tab = e.target.closest('.tab');
    if (!tab) return;
    document.querySelectorAll('.tab').forEach(t => t.classList.toggle('active', t === tab));
    $('panel-contacts').hidden = tab.dataset.tab !== 'contacts';
    $('panel-users').hidden = tab.dataset.tab !== 'users';
    $('panel-logs').hidden = tab.dataset.tab !== 'logs';
    if (tab.dataset.tab === 'logs') loadLogs();  // 切到日志页时刷新
  });

  // ---------- 人员详情 ----------
  let currentDetail = null;

  function colorFromName(name) {
    let h = 0;
    for (let i = 0; i < name.length; i++) h = (h * 31 + name.charCodeAt(i)) % 360;
    return `hsl(${h}, 58%, 50%)`;
  }

  function refreshDetailPhoto() {
    if (!currentDetail) return;
    const img = $('detail-photo');
    const ph = $('detail-photo-placeholder');
    // 姓名占位（无照片或照片加载失败时显示）
    ph.textContent = avatarInitial(currentDetail.name);
    ph.style.background = colorFromName(currentDetail.name);
    img.hidden = true;
    ph.hidden = false;
    // 没有照片就不请求图片接口，避免 404
    if (!currentDetail.has_photo) {
      img.removeAttribute('src');
      return;
    }
    img.onload = () => { img.hidden = false; ph.hidden = true; };
    img.onerror = () => { img.hidden = true; ph.hidden = false; };
    img.src = `/api/contacts/${currentDetail.id}/photo?v=${avatarVersion}`;
  }

  function openDetail(row) {
    currentDetail = row;
    $('d-name').textContent = row.name;
    const posEl = $('d-position');
    posEl.textContent = row.position || '';
    posEl.style.display = row.position ? '' : 'none';
    $('d-department').textContent = row.department || '未填写部门';
    $('d-mobile').innerHTML = row.mobile
      ? `<a href="tel:${escapeHtml(firstTel(row.mobile))}">${escapeHtml(row.mobile)}</a>`
      : '<span class="detail-empty">—</span>';
    $('d-office').innerHTML = row.office_phone
      ? `<a href="tel:${escapeHtml(firstTel(row.office_phone))}">${escapeHtml(row.office_phone)}</a>`
      : '<span class="detail-empty">—</span>';
    refreshDetailPhoto();
    openModal('detail-modal');
  }

  // 详情页 -> 编辑资料
  $('btn-detail-edit').addEventListener('click', function () {
    if (!currentDetail) return;
    closeModal('detail-modal');
    fillContactForm(currentDetail);
  });

  // 照片上传 / 移除（管理员）
  $('btn-photo-upload').addEventListener('click', function () {
    $('photo-file').click();
  });

  $('photo-file').addEventListener('change', async function () {
    if (!this.files.length || !currentDetail) return;
    const fd = new FormData();
    fd.append('file', this.files[0]);
    try {
      await api(`/api/contacts/${currentDetail.id}/photo`, { method: 'POST', body: fd });
      toast('照片已更新');
      currentDetail.has_photo = true;
      avatarVersion = Date.now();
      refreshDetailPhoto();
      loadContacts();
    } catch (e) {
      toast(e.message, true);
    }
    this.value = '';
  });

  $('btn-photo-remove').addEventListener('click', function () {
    if (!currentDetail) return;
    askConfirm(`确定移除「${currentDetail.name}」的照片吗？`, async () => {
      await api(`/api/contacts/${currentDetail.id}/photo`, { method: 'DELETE' });
      toast('照片已移除');
      currentDetail.has_photo = false;
      avatarVersion = Date.now();
      refreshDetailPhoto();
      loadContacts();
    });
  });

  // ---------- 修改密码 / 退出 ----------
  $('btn-changepwd').addEventListener('click', function () {
    $('pwd-form').reset();
    $('pwd-error').hidden = true;
    openModal('pwd-modal');
  });

  $('pwd-form').addEventListener('submit', async function (e) {
    e.preventDefault();
    const errBox = $('pwd-error');
    errBox.hidden = true;
    if ($('p-new').value !== $('p-new2').value) {
      errBox.textContent = '两次输入的新密码不一致';
      errBox.hidden = false;
      return;
    }
    try {
      await api('/api/change-password', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ old_password: $('p-old').value, new_password: $('p-new').value })
      });
      toast('密码修改成功');
      closeModal('pwd-modal');
    } catch (err) {
      errBox.textContent = err.message;
      errBox.hidden = false;
    }
  });

  $('btn-logout').addEventListener('click', async function () {
    await fetch('/api/logout', { method: 'POST' });
    window.location.href = '/login';
  });

  // ---------- 确认弹窗 ----------
  function askConfirm(text, action) {
    $('confirm-text').textContent = text;
    confirmAction = action;
    openModal('confirm-modal');
  }
  $('confirm-ok').addEventListener('click', async function () {
    closeModal('confirm-modal');
    if (confirmAction) {
      try { await confirmAction(); }
      catch (err) { toast(err.message, true); }
      confirmAction = null;
    }
  });

  init();
})();
