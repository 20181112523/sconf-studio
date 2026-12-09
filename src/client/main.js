import { EditorState, Compartment } from '@codemirror/state';
import { EditorView, keymap } from '@codemirror/view';
import { basicSetup } from 'codemirror';
import { indentWithTab } from '@codemirror/commands';
import { yaml } from '@codemirror/lang-yaml';
import { json } from '@codemirror/lang-json';
import { linter, lintGutter } from '@codemirror/lint';
import { oneDark } from '@codemirror/theme-one-dark';

const $ = (id) => document.getElementById(id);

const state = {
  sessionId: null,
  hostLabel: '',
  hostDisplayName: '',
  currentDir: '~',
  parentDir: null,
  dirItems: [],
  tabs: [], // { id, title, sourceLabel, label, path, isRemote, format, originalContent, content }
  activeTabId: null,
  isProgrammaticUpdate: false,
  editingProfileId: null,
  contextHost: null,
  importCandidates: [],
  lastValidation: { valid: true, errorCount: 0, warningCount: 0, diagnostics: [] },
  authMode: 'password'
};

const languageCompartment = new Compartment();

function getActiveTab() {
  return state.tabs.find((t) => t.id === state.activeTabId) || null;
}

async function api(url, options = {}) {
  const res = await fetch(url, {
    headers: { 'Content-Type': 'application/json' },
    ...options
  });
  const data = await res.json().catch(() => ({}));
  if (!res.ok) {
    throw new Error(data.error || `请求失败 (${res.status})`);
  }
  return data;
}

function toast(message, type = 'ok') {
  const el = document.createElement('div');
  el.className = `toast ${type}`;
  el.textContent = message;
  $('toastContainer').appendChild(el);
  setTimeout(() => el.remove(), 3500);
}

function getLangExtension(fmt) {
  if (fmt === 'yaml') return yaml();
  if (fmt === 'json') return json();
  return [];
}

function lineColToPos(doc, line, col) {
  const safeLine = Math.max(1, Math.min(line || 1, doc.lines));
  const lineObj = doc.line(safeLine);
  const safeCol = Math.max(1, Math.min(col || 1, lineObj.length + 1));
  return lineObj.from + safeCol - 1;
}

function renderDiagnostics(validation) {
  state.lastValidation = validation;
  const badge = $('diagStatusBadge');
  const counts = $('diagCounts');
  const list = $('diagnosticsList');

  counts.textContent = `${validation.errorCount} 错误 · ${validation.warningCount} 警告`;

  if (validation.errorCount > 0) {
    badge.className = 'status-badge status-err';
    badge.textContent = '✕ 存在语法错误';
  } else if (validation.warningCount > 0) {
    badge.className = 'status-badge status-warn';
    badge.textContent = '⚠ 校验通过（有警告）';
  } else {
    badge.className = 'status-badge status-ok';
    badge.textContent = '✓ 语法校验通过';
  }

  if (!validation.diagnostics || validation.diagnostics.length === 0) {
    list.innerHTML = '<div class="diag-empty">当前配置无语法错误，可放心保存。</div>';
    return;
  }

  list.innerHTML = '';
  for (const d of validation.diagnostics) {
    const row = document.createElement('div');
    row.className = 'diag-item';
    row.innerHTML = `
      <span class="diag-sev ${d.severity}">${d.severity === 'error' ? '错误' : '警告'}</span>
      <span class="diag-loc">L${d.line}:${d.col}</span>
      <span class="diag-msg"></span>
    `;
    row.querySelector('.diag-msg').textContent = d.message;
    row.addEventListener('click', () => {
      const pos = lineColToPos(editorView.state.doc, d.line, d.col);
      editorView.dispatch({
        selection: { anchor: pos },
        scrollIntoView: true
      });
      editorView.focus();
    });
    list.appendChild(row);
  }
}

const serverLinter = linter(
  async (view) => {
    const tab = getActiveTab();
    if (!tab) return [];
    const content = view.state.doc.toString();
    try {
      const result = await api('/api/validate', {
        method: 'POST',
        body: JSON.stringify({ content, format: tab.format })
      });
      renderDiagnostics(result);
      return (result.diagnostics || []).map((d) => {
        const from = lineColToPos(view.state.doc, d.line, d.col);
        const toRaw = lineColToPos(view.state.doc, d.endLine || d.line, d.endCol || d.col + 1);
        const to = Math.max(from, Math.min(view.state.doc.length, toRaw > from ? toRaw : from + 1));
        return {
          from,
          to,
          severity: d.severity === 'error' ? 'error' : 'warning',
          message: d.message
        };
      });
    } catch {
      return [];
    }
  },
  { delay: 280 }
);

function updateDirtyIndicator() {
  const tab = getActiveTab();
  if (!tab) {
    $('dirtyBadge').classList.add('hidden');
    return;
  }
  const isDirty = tab.content !== tab.originalContent;
  $('dirtyBadge').classList.toggle('hidden', !isDirty);
}

const editorView = new EditorView({
  state: EditorState.create({
    doc: '',
    extensions: [
      basicSetup,
      oneDark,
      languageCompartment.of(yaml()),
      lintGutter(),
      serverLinter,
      keymap.of([
        indentWithTab,
        {
          key: 'Mod-s',
          run: () => {
            const tab = getActiveTab();
            if (!tab) return true;
            if (tab.isRemote) openSafeSaveModal();
            else exportLocalTab();
            return true;
          }
        },
        {
          key: 'Mod-Shift-f',
          run: () => {
            doFormat();
            return true;
          }
        }
      ]),
      EditorView.updateListener.of((update) => {
        if (update.docChanged && !state.isProgrammaticUpdate) {
          const tab = getActiveTab();
          if (tab) {
            tab.content = update.state.doc.toString();
            updateDirtyIndicator();
            renderTabBar();
          }
        }
      })
    ]
  }),
  parent: $('editorContainer')
});

// --- Tab Management ---

function renderTabBar() {
  const bar = $('tabBar');
  const emptyEl = $('emptyEditorState');
  const workspaceEl = $('editorWorkspace');

  if (state.tabs.length === 0) {
    bar.classList.add('hidden');
    workspaceEl.classList.add('hidden');
    emptyEl.classList.remove('hidden');
    return;
  }

  bar.classList.remove('hidden');
  workspaceEl.classList.remove('hidden');
  emptyEl.classList.add('hidden');
  bar.innerHTML = '';

  for (const tab of state.tabs) {
    const isDirty = tab.content !== tab.originalContent;
    const isActive = tab.id === state.activeTabId;
    const el = document.createElement('div');
    el.className = `editor-tab ${isActive ? 'active' : ''}`;
    el.title = tab.label;

    const sourceType = tab.isRemote ? 'remote' : 'local';
    const sourceText = tab.sourceLabel || (tab.isRemote ? state.hostDisplayName || '服务器' : '本地');
    const dirtyHtml = isDirty ? '<span class="tab-dirty" title="有未保存修改">●</span>' : '';

    el.innerHTML = `
      <span class="tab-source ${sourceType}"></span>
      <span class="tab-title"></span>
      ${dirtyHtml}
      <button class="tab-close" title="关闭文件">×</button>
    `;
    el.querySelector('.tab-source').textContent = sourceText;
    el.querySelector('.tab-title').textContent = tab.title;
    el.title = `[${sourceText}] ${tab.label}`;

    el.addEventListener('click', (e) => {
      if (e.target.closest('.tab-close')) return;
      activateTab(tab.id);
    });

    // Middle-click closes tab
    el.addEventListener('auxclick', (e) => {
      if (e.button === 1) {
        e.preventDefault();
        closeTab(tab.id);
      }
    });

    el.querySelector('.tab-close').addEventListener('click', (e) => {
      e.stopPropagation();
      closeTab(tab.id);
    });

    bar.appendChild(el);
  }

  if (state.tabs.length >= 2) {
    const actions = document.createElement('div');
    actions.className = 'tab-bar-actions';
    actions.innerHTML = '<button class="tab-close-all" title="关闭所有已打开文件">全部关闭</button>';
    actions.querySelector('button').addEventListener('click', closeAllTabs);
    bar.appendChild(actions);
  }
}

function activateTab(tabId) {
  const tab = state.tabs.find((t) => t.id === tabId);
  if (!tab) return;
  state.activeTabId = tab.id;

  $('formatSelect').value = tab.format || 'text';
  const srcPrefix = tab.sourceLabel || (tab.isRemote ? state.hostDisplayName || '服务器' : '本地');
  $('currentFilePath').textContent = `[${srcPrefix}] ${tab.label}`;
  $('btnBackups').classList.toggle('hidden', !tab.isRemote);
  $('btnSyncServer').classList.toggle('hidden', !tab.isRemote);
  $('btnExportLocal').classList.toggle('hidden', tab.isRemote);

  state.isProgrammaticUpdate = true;
  editorView.dispatch({
    changes: { from: 0, to: editorView.state.doc.length, insert: tab.content },
    effects: languageCompartment.reconfigure(getLangExtension(tab.format))
  });
  state.isProgrammaticUpdate = false;

  updateDirtyIndicator();
  renderTabBar();
  renderFileList();
  triggerImmediateValidate();
}

function openTab({ id, title, sourceLabel, label, path = null, isRemote = false, format = 'text', content = '' }) {
  const existing = state.tabs.find((t) => t.id === id);
  if (existing) {
    // If reopening a remote file that has no unsaved edits, refresh its content
    if (isRemote && existing.content === existing.originalContent) {
      existing.content = content;
      existing.originalContent = content;
      existing.format = format;
    }
    activateTab(existing.id);
    return;
  }

  state.tabs.push({
    id,
    title,
    sourceLabel: sourceLabel || (isRemote ? state.hostDisplayName || '服务器' : '本地'),
    label,
    path,
    isRemote,
    format,
    originalContent: content,
    content
  });
  activateTab(id);
}

function closeTab(tabId) {
  const idx = state.tabs.findIndex((t) => t.id === tabId);
  if (idx === -1) return;
  const tab = state.tabs[idx];

  if (tab.content !== tab.originalContent) {
    if (!confirm(`"${tab.title}" 有未保存的修改，确定关闭吗？`)) {
      return;
    }
  }

  state.tabs.splice(idx, 1);

  if (state.activeTabId === tabId) {
    if (state.tabs.length > 0) {
      const nextTab = state.tabs[Math.min(idx, state.tabs.length - 1)];
      activateTab(nextTab.id);
    } else {
      state.activeTabId = null;
      renderTabBar();
      renderFileList();
    }
  } else {
    renderTabBar();
  }
}

function closeAllTabs() {
  const dirtyTabs = state.tabs.filter((t) => t.content !== t.originalContent);
  if (dirtyTabs.length > 0) {
    if (!confirm(`有 ${dirtyTabs.length} 个文件存在未保存的修改，确定全部关闭吗？`)) {
      return;
    }
  }
  state.tabs = [];
  state.activeTabId = null;
  renderTabBar();
  renderFileList();
}

async function triggerImmediateValidate() {
  const tab = getActiveTab();
  if (!tab) return;
  try {
    const result = await api('/api/validate', {
      method: 'POST',
      body: JSON.stringify({
        content: editorView.state.doc.toString(),
        format: tab.format
      })
    });
    renderDiagnostics(result);
  } catch {}
}

// --- Standalone Format Converter ---

const convState = {
  from: 'yaml',
  to: 'properties',
  suggestedExt: '.properties',
  timer: null
};

function switchMainView(viewName) {
  const isConverter = viewName === 'converter';
  $('editorAppView').classList.toggle('hidden', isConverter);
  $('converterAppView').classList.toggle('hidden', !isConverter);
  $('navEditor').classList.toggle('active', !isConverter);
  $('navConverter').classList.toggle('active', isConverter);
}

function setConvMode(from, to, { clear = false } = {}) {
  convState.from = from;
  convState.to = to;
  document.querySelectorAll('.conv-mode-btn').forEach((btn) => {
    btn.classList.toggle('active', btn.dataset.from === from && btn.dataset.to === to);
  });

  const badgeClass = (fmt) => (fmt === 'yaml' ? 'fmt-yaml' : fmt === 'json' ? 'fmt-json' : 'fmt-ini');
  const srcBadge = $('convSourceBadge');
  const tgtBadge = $('convTargetBadge');
  srcBadge.className = `fmt-tag ${badgeClass(from)}`;
  srcBadge.textContent = from.toUpperCase();
  tgtBadge.className = `fmt-tag ${badgeClass(to)}`;
  tgtBadge.textContent = to.toUpperCase();

  if (clear) {
    $('convInput').value = '';
    $('convOutput').value = '';
    $('convErrorBox').classList.add('hidden');
    $('convStatusBadge').className = 'conv-status';
    $('convStatusBadge').textContent = '等待输入';
    return;
  }

  if ($('convInput').value.trim()) {
    runStandaloneConvert();
  } else {
    $('convOutput').value = '';
    $('convErrorBox').classList.add('hidden');
    $('convStatusBadge').className = 'conv-status';
    $('convStatusBadge').textContent = '等待输入';
  }
}

async function runStandaloneConvert() {
  const content = $('convInput').value;
  const errBox = $('convErrorBox');
  const statusEl = $('convStatusBadge');

  if (!content.trim()) {
    $('convOutput').value = '';
    errBox.classList.add('hidden');
    statusEl.className = 'conv-status';
    statusEl.textContent = '等待输入';
    return;
  }

  try {
    const indent = Number($('convIndentSelect').value) || 2;
    const res = await api('/api/convert', {
      method: 'POST',
      body: JSON.stringify({
        content,
        fromFormat: convState.from,
        toFormat: convState.to,
        indent
      })
    });
    convState.suggestedExt = res.suggestedExt || '.txt';
    $('convOutput').value = res.content;
    errBox.classList.add('hidden');
    statusEl.className = 'conv-status ok';
    statusEl.textContent = '✓ 转换成功';
  } catch (err) {
    errBox.textContent = err.message;
    errBox.classList.remove('hidden');
    statusEl.className = 'conv-status err';
    statusEl.textContent = '✕ 转换失败';
  }
}

async function doFormat() {
  const tab = getActiveTab();
  if (!tab) return;
  const content = editorView.state.doc.toString();
  const indent = Number($('indentSelect').value) || 2;
  const sortKeys = $('sortKeysCheck').checked;
  try {
    const res = await api('/api/format', {
      method: 'POST',
      body: JSON.stringify({ content, format: tab.format, indent, sortKeys })
    });
    tab.content = res.content;
    state.isProgrammaticUpdate = true;
    editorView.dispatch({
      changes: { from: 0, to: editorView.state.doc.length, insert: res.content }
    });
    state.isProgrammaticUpdate = false;
    updateDirtyIndicator();
    renderTabBar();
    renderDiagnostics(res.validation);
    toast('格式化完成', 'ok');
  } catch (err) {
    toast(err.message, 'err');
  }
}

// --- Hosts & Connection ---

async function loadSavedHosts() {
  const container = $('savedHostsList');
  try {
    const { sshConfigHosts, profiles } = await api('/api/ssh-config');
    container.innerHTML = '';

    if (profiles.length === 0 && sshConfigHosts.length === 0) {
      container.innerHTML = '<div class="diag-empty">暂无保存的主机，点击左上角「连接服务器」开始。</div>';
      return;
    }

    for (const p of profiles) {
      const card = document.createElement('div');
      card.className = 'host-card';
      const canQuickConnect = p.hasSavedPassword || (p.authType === 'key' && p.privateKeyPath);
      card.title = canQuickConnect
        ? '左键一键直连，右键可编辑或删除'
        : '左键连接（需输入密码），右键可编辑或删除';
      card.innerHTML = `
        <div>
          <div class="host-card-title"></div>
          <div class="host-card-sub"></div>
        </div>
        <span class="host-badge">${p.hasSavedPassword ? '已记密码' : '已保存'}</span>
      `;
      card.querySelector('.host-card-title').textContent = p.name;
      card.querySelector('.host-card-sub').textContent = `${p.username}@${p.host}:${p.port}`;
      card.addEventListener('click', () => {
        if (canQuickConnect) {
          quickConnectProfile(p);
        } else {
          openConnectModalWith(p, false);
        }
      });
      card.addEventListener('contextmenu', (e) => showHostContextMenu(e, p, true));
      container.appendChild(card);
    }

    for (const h of sshConfigHosts) {
      const card = document.createElement('div');
      card.className = 'host-card';
      card.title = '来自 ~/.ssh/config，左键连接，右键可编辑保存';
      card.innerHTML = `
        <div>
          <div class="host-card-title"></div>
          <div class="host-card-sub"></div>
        </div>
        <span class="host-badge">ssh/config</span>
      `;
      card.querySelector('.host-card-title').textContent = h.alias;
      card.querySelector('.host-card-sub').textContent = `${h.username}@${h.host}:${h.port}`;
      const preset = {
        name: h.alias,
        host: h.host,
        port: h.port,
        username: h.username,
        privateKeyPath: h.privateKeyPath,
        authType: h.privateKeyPath ? 'key' : 'password'
      };
      card.addEventListener('click', () => openConnectModalWith(preset, false));
      card.addEventListener('contextmenu', (e) => showHostContextMenu(e, preset, false));
      container.appendChild(card);
    }
  } catch {
    container.innerHTML = '<div class="diag-empty">读取本地 SSH 配置失败</div>';
  }
}

function setAuthMode(mode) {
  state.authMode = mode;
  document.querySelectorAll('.auth-tab').forEach((btn) => {
    btn.classList.toggle('active', btn.dataset.auth === mode);
  });
  $('authPasswordPane').classList.toggle('hidden', mode !== 'password');
  $('authKeyPathPane').classList.toggle('hidden', mode !== 'keyPath');
  $('authKeyContentPane').classList.toggle('hidden', mode !== 'keyContent');
}

function hideHostContextMenu() {
  $('hostContextMenu').classList.add('hidden');
  state.contextHost = null;
}

function showHostContextMenu(e, hostObj, isSavedProfile) {
  e.preventDefault();
  e.stopPropagation();
  state.contextHost = { data: hostObj, isSavedProfile };

  const menu = $('hostContextMenu');
  $('ctxDivider').classList.toggle('hidden', !isSavedProfile);
  $('ctxDeleteHost').classList.toggle('hidden', !isSavedProfile);
  $('ctxEditHost').textContent = isSavedProfile ? '编辑连接' : '另存为常用连接并编辑';

  menu.classList.remove('hidden');
  const maxX = window.innerWidth - menu.offsetWidth - 8;
  const maxY = window.innerHeight - menu.offsetHeight - 8;
  menu.style.left = `${Math.max(8, Math.min(e.clientX, maxX))}px`;
  menu.style.top = `${Math.max(8, Math.min(e.clientY, maxY))}px`;
}

function openConnectModalWith(preset = null, isEditMode = false, errorMsg = '') {
  if (errorMsg) {
    $('connectError').textContent = errorMsg;
    $('connectError').classList.remove('hidden');
  } else {
    $('connectError').classList.add('hidden');
  }
  state.editingProfileId = preset && preset.id ? preset.id : null;
  $('connectModalTitle').textContent = isEditMode ? '编辑 SSH 连接' : '连接 SSH 服务器';
  $('btnSaveProfileOnly').classList.toggle('hidden', !isEditMode);

  if (preset) {
    $('sshProfileName').value = preset.name || '';
    $('sshHost').value = preset.host || '';
    $('sshPort').value = preset.port || 22;
    $('sshUser').value = preset.username || 'root';
    $('sshDefaultPath').value = preset.defaultPath || '~';
    $('sshKeyPath').value = preset.privateKeyPath || '';
    $('sshPassword').value = '';
    $('sshPassword').placeholder = preset.hasSavedPassword
      ? '已记住密码（留空直接登录，输入新密码可更新）'
      : '输入密码（留空则自动尝试 ~/.ssh/id_ed25519 或 id_rsa）';
    setAuthMode(preset.privateKeyPath ? 'keyPath' : 'password');
  } else {
    $('sshProfileName').value = '';
    $('sshHost').value = '';
    $('sshPort').value = 22;
    $('sshUser').value = 'root';
    $('sshDefaultPath').value = '~';
    $('sshKeyPath').value = '';
    $('sshPassword').value = '';
    $('sshPassword').placeholder = '输入密码（留空则自动尝试 ~/.ssh/id_ed25519 或 id_rsa）';
    setAuthMode('password');
  }
  $('connectModal').classList.remove('hidden');
  if (preset && !isEditMode && !preset.privateKeyPath) {
    $('sshPassword').focus();
  } else {
    $('sshHost').focus();
  }
}

async function applyConnectedSession(res, displayName, defaultPath) {
  state.sessionId = res.sessionId;
  state.hostLabel = `${res.username}@${res.host}:${res.port}`;
  state.hostDisplayName = displayName || res.host;

  $('connStatusPill').classList.remove('disconnected');
  $('connStatusPill').classList.add('connected');
  $('connStatusText').textContent = `已连接：${state.hostLabel}`;
  $('btnDisconnect').classList.remove('hidden');
  $('welcomeSidebar').classList.add('hidden');
  $('explorerPane').classList.remove('hidden');
  $('connectModal').classList.add('hidden');

  toast(`已连接到 ${state.hostLabel}`, 'ok');
  await loadDirectory(defaultPath || '~');
  loadSavedHosts();
}

async function quickConnectProfile(profile) {
  toast(`正在连接 ${profile.name}...`, 'ok');
  try {
    const res = await api('/api/connect', {
      method: 'POST',
      body: JSON.stringify({
        profileId: profile.id,
        profileName: profile.name,
        host: profile.host,
        port: profile.port,
        username: profile.username,
        privateKeyPath: profile.privateKeyPath || '',
        defaultPath: profile.defaultPath || '~',
        saveProfile: true
      })
    });
    await applyConnectedSession(res, profile.name || res.host, profile.defaultPath || '~');
  } catch (err) {
    await loadSavedHosts();
    // Password failed or connection error -> open login modal to let user re-enter password
    openConnectModalWith(
      { ...profile, hasSavedPassword: false },
      false,
      err.message || '连接失败，请重新输入密码'
    );
  }
}

async function saveProfileOnly() {
  const host = $('sshHost').value.trim();
  const port = Number($('sshPort').value) || 22;
  const username = $('sshUser').value.trim();
  const defaultPath = $('sshDefaultPath').value.trim() || '~';
  const profileName = $('sshProfileName').value.trim();

  if (!host || !username) {
    $('connectError').textContent = '请填写服务器地址和用户名';
    $('connectError').classList.remove('hidden');
    return;
  }

  try {
    await api('/api/profiles', {
      method: 'POST',
      body: JSON.stringify({
        id: state.editingProfileId || undefined,
        name: profileName || `${username}@${host}`,
        host,
        port,
        username,
        authType: state.authMode === 'keyPath' || state.authMode === 'keyContent' ? 'key' : 'password',
        privateKeyPath: state.authMode === 'keyPath' ? $('sshKeyPath').value.trim() : '',
        defaultPath
      })
    });
    $('connectModal').classList.add('hidden');
    await loadSavedHosts();
    toast('连接配置已保存', 'ok');
  } catch (err) {
    $('connectError').textContent = err.message;
    $('connectError').classList.remove('hidden');
  }
}

async function performConnect() {
  const host = $('sshHost').value.trim();
  const port = Number($('sshPort').value) || 22;
  const username = $('sshUser').value.trim();
  const defaultPath = $('sshDefaultPath').value.trim() || '~';
  const profileName = $('sshProfileName').value.trim();

  if (!host || !username) {
    $('connectError').textContent = '请填写服务器地址和用户名';
    $('connectError').classList.remove('hidden');
    return;
  }

  const payload = {
    profileId: state.editingProfileId || undefined,
    profileName: profileName || undefined,
    host,
    port,
    username,
    defaultPath,
    saveProfile: $('sshSaveProfile').checked
  };

  if (state.authMode === 'password') {
    payload.password = $('sshPassword').value;
  } else if (state.authMode === 'keyPath') {
    payload.privateKeyPath = $('sshKeyPath').value.trim();
    payload.passphrase = $('sshPassphrase1').value;
  } else {
    payload.privateKeyContent = $('sshKeyContent').value;
    payload.passphrase = $('sshPassphrase2').value;
  }

  const btn = $('btnDoConnect');
  btn.disabled = true;
  btn.textContent = '连接中...';
  $('connectError').classList.add('hidden');

  try {
    const res = await api('/api/connect', {
      method: 'POST',
      body: JSON.stringify(payload)
    });
    await applyConnectedSession(res, profileName || res.host, defaultPath);
  } catch (err) {
    $('connectError').textContent = err.message;
    $('connectError').classList.remove('hidden');
    loadSavedHosts();
  } finally {
    btn.disabled = false;
    btn.textContent = '连接';
  }
}

async function performDisconnect() {
  if (state.sessionId) {
    await api('/api/disconnect', {
      method: 'POST',
      body: JSON.stringify({ sessionId: state.sessionId })
    }).catch(() => {});
  }
  state.sessionId = null;
  state.tabs = state.tabs.filter((t) => !t.isRemote);
  if (!state.tabs.find((t) => t.id === state.activeTabId)) {
    state.activeTabId = state.tabs.length > 0 ? state.tabs[0].id : null;
  }

  $('connStatusPill').classList.remove('connected');
  $('connStatusPill').classList.add('disconnected');
  $('connStatusText').textContent = '未连接服务器（本地草稿模式）';
  $('btnDisconnect').classList.add('hidden');
  $('explorerPane').classList.add('hidden');
  $('welcomeSidebar').classList.remove('hidden');

  if (state.activeTabId) {
    activateTab(state.activeTabId);
  } else {
    renderTabBar();
  }
  toast('已断开 SSH 连接', 'warn');
}

// --- Remote File Explorer ---

async function loadDirectory(remotePath) {
  if (!state.sessionId) return;
  try {
    const data = await api(
      `/api/fs/list?sessionId=${encodeURIComponent(state.sessionId)}&path=${encodeURIComponent(remotePath)}`
    );
    state.currentDir = data.path;
    state.parentDir = data.parent;
    state.dirItems = data.items;
    $('remotePathInput').value = data.path;
    renderFileList();
  } catch (err) {
    toast(`读取目录失败: ${err.message}`, 'err');
  }
}

function renderFileList() {
  if (!state.sessionId) return;
  const filter = $('fileFilterInput').value.trim().toLowerCase();
  const listEl = $('fileList');
  listEl.innerHTML = '';

  const activeTab = getActiveTab();
  const activeRemotePath = activeTab && activeTab.isRemote ? activeTab.path : null;

  const filtered = state.dirItems.filter((item) =>
    !filter ? true : item.name.toLowerCase().includes(filter)
  );

  if (filtered.length === 0) {
    listEl.innerHTML = '<div class="diag-empty">当前目录无匹配文件</div>';
    return;
  }

  for (const item of filtered) {
    const isHidden = item.name.startsWith('.');
    const el = document.createElement('div');
    el.className = `file-item ${item.isDir ? 'is-dir' : ''} ${isHidden ? 'is-hidden' : ''} ${activeRemotePath === item.path ? 'active' : ''}`;
    const icon = item.isDir ? '📁' : item.isConfig ? '⚙' : '📄';
    const badge = item.isConfig ? `<span class="fmt-tag fmt-${item.format}">${item.format.toUpperCase()}</span>` : '';

    el.innerHTML = `
      <div class="file-item-left">
        <span>${icon}</span>
        <span class="file-name"></span>
      </div>
      ${badge}
    `;
    el.querySelector('.file-name').textContent = item.name;
    el.addEventListener('click', () => {
      if (item.isDir) {
        loadDirectory(item.path);
      } else {
        openRemoteFile(item.path);
      }
    });
    listEl.appendChild(el);
  }
}

async function openRemoteFile(remotePath) {
  if (!state.sessionId) return;
  try {
    const file = await api(
      `/api/fs/read?sessionId=${encodeURIComponent(state.sessionId)}&path=${encodeURIComponent(remotePath)}`
    );
    openTab({
      id: `remote:${state.hostDisplayName}:${file.path}`,
      title: file.name,
      sourceLabel: state.hostDisplayName,
      label: file.path,
      path: file.path,
      isRemote: true,
      format: file.format,
      content: file.content
    });
  } catch (err) {
    toast(`打开文件失败: ${err.message}`, 'err');
  }
}

async function createNewRemoteFile() {
  if (!state.sessionId) return;
  const name = prompt('请输入新建配置文件名（如 app.yml 或 .env）：');
  if (!name || !name.trim()) return;
  const fullPath = `${state.currentDir.replace(/\/$/, '')}/${name.trim()}`;
  try {
    const file = await api('/api/fs/create', {
      method: 'POST',
      body: JSON.stringify({ sessionId: state.sessionId, path: fullPath, content: '' })
    });
    await loadDirectory(state.currentDir);
    openTab({
      id: `remote:${state.hostDisplayName}:${file.path}`,
      title: file.name,
      sourceLabel: state.hostDisplayName,
      label: file.path,
      path: file.path,
      isRemote: true,
      format: file.format,
      content: ''
    });
    toast(`已创建 ${file.name}`, 'ok');
  } catch (err) {
    toast(`创建失败: ${err.message}`, 'err');
  }
}

// --- Direct Sync to Server & Diff Preview ---

function detectClientFormat(filename = '') {
  const base = filename.toLowerCase();
  if (base === '.env' || base.startsWith('.env.') || base.endsWith('.env')) return 'env';
  if (base.endsWith('.yml') || base.endsWith('.yaml')) return 'yaml';
  if (base.endsWith('.json')) return 'json';
  if (base.endsWith('.toml')) return 'toml';
  if (base.endsWith('.ini') || base.endsWith('.properties') || base.endsWith('.cfg')) return 'ini';
  if (base.endsWith('.conf') || base.endsWith('.nginx')) return 'conf';
  return 'text';
}

async function exportLocalTab() {
  const tab = getActiveTab();
  if (!tab || tab.isRemote) return;
  const content = editorView.state.doc.toString();

  const validation = await api('/api/validate', {
    method: 'POST',
    body: JSON.stringify({ content, format: tab.format })
  });
  renderDiagnostics(validation);

  if (!validation.valid) {
    if (!confirm(`当前文件存在 ${validation.errorCount} 个语法错误，仍要导出到本地吗？`)) {
      return;
    }
  }

  const blob = new Blob([content], { type: 'text/plain;charset=utf-8' });
  const url = URL.createObjectURL(blob);
  const a = document.createElement('a');
  a.href = url;
  a.download = tab.title || 'config.txt';
  document.body.appendChild(a);
  a.click();
  a.remove();
  URL.revokeObjectURL(url);

  tab.originalContent = content;
  tab.content = content;
  updateDirtyIndicator();
  renderTabBar();
  toast(`已导出到本地：${tab.title}`, 'ok');
}

async function openSafeSaveModal() {
  const tab = getActiveTab();
  if (!tab || !tab.isRemote || !state.sessionId) return;
  const modified = editorView.state.doc.toString();

  const validation = await api('/api/validate', {
    method: 'POST',
    body: JSON.stringify({ content: modified, format: tab.format })
  });
  renderDiagnostics(validation);

  const diff = await api('/api/diff', {
    method: 'POST',
    body: JSON.stringify({ original: tab.originalContent, modified })
  });

  const srcPrefix = tab.sourceLabel || state.hostDisplayName || '服务器';
  $('diffFileLabel').textContent = `[${srcPrefix}] ${tab.path}`;
  const banner = $('diffValidationBanner');
  const forceRow = $('forceSaveRow');
  const forceCheck = $('diffForceSave');
  const confirmBtn = $('btnConfirmSave');

  forceCheck.checked = false;

  if (validation.valid) {
    banner.className = 'diff-banner ok';
    banner.textContent =
      validation.warningCount > 0
        ? `✓ 语法校验通过（包含 ${validation.warningCount} 条建议警告）`
        : '✓ 语法校验通过，未发现语法错误。';
    forceRow.classList.add('hidden');
    confirmBtn.disabled = !diff.changed;
  } else {
    banner.className = 'diff-banner err';
    banner.textContent = `✕ 检测到 ${validation.errorCount} 个语法错误！直接同步可能导致线上服务启动失败。`;
    forceRow.classList.remove('hidden');
    confirmBtn.disabled = true;
  }

  $('diffStats').textContent = diff.changed
    ? `变更统计：+${diff.stats.added} 行新增，-${diff.stats.removed} 行删除`
    : '当前文件内容与服务器一致，无需同步。';

  const diffView = $('diffView');
  diffView.innerHTML = '';
  for (const line of diff.lines) {
    const row = document.createElement('div');
    row.className = `diff-line ${line.type}`;
    const sign = line.type === 'add' ? '+' : line.type === 'del' ? '-' : ' ';
    row.innerHTML = `
      <span class="diff-ln">${line.oldLine ?? ''}</span>
      <span class="diff-ln">${line.newLine ?? ''}</span>
      <span class="diff-sign">${sign}</span>
      <span class="diff-text"></span>
    `;
    row.querySelector('.diff-text').textContent = line.text;
    diffView.appendChild(row);
  }

  $('diffModal').classList.remove('hidden');
}

async function confirmWriteToServer() {
  const tab = getActiveTab();
  if (!tab || !tab.isRemote) return;
  const content = editorView.state.doc.toString();
  const backup = $('diffAutoBackup').checked;
  const btn = $('btnConfirmSave');
  btn.disabled = true;
  btn.textContent = '同步中...';

  try {
    const res = await api('/api/fs/write', {
      method: 'POST',
      body: JSON.stringify({
        sessionId: state.sessionId,
        path: tab.path,
        content,
        backup
      })
    });
    tab.originalContent = content;
    tab.content = content;
    updateDirtyIndicator();
    renderTabBar();
    $('diffModal').classList.add('hidden');
    toast(res.backupPath ? `已同步到服务器：${tab.path}（已自动备份）` : `已同步到服务器：${tab.path}`, 'ok');
  } catch (err) {
    toast(`同步失败: ${err.message}`, 'err');
  } finally {
    btn.disabled = false;
    btn.textContent = '确认同步到服务器';
  }
}

// --- Backups & Rollback ---

async function openBackupsModal() {
  const tab = getActiveTab();
  if (!state.sessionId || !tab || !tab.isRemote) return;
  $('backupsFileLabel').textContent = tab.path;
  const listEl = $('backupsList');
  listEl.innerHTML = '<div class="diag-empty">正在读取远端备份...</div>';
  $('backupsModal').classList.remove('hidden');

  try {
    const { backups } = await api(
      `/api/fs/backups?sessionId=${encodeURIComponent(state.sessionId)}&path=${encodeURIComponent(tab.path)}`
    );
    if (!backups || backups.length === 0) {
      listEl.innerHTML = '<div class="diag-empty">该文件暂无历史备份（保存修改时将自动创建）。</div>';
      return;
    }
    listEl.innerHTML = '';
    for (const b of backups) {
      const row = document.createElement('div');
      row.className = 'backup-item';
      const timeStr = new Date(b.mtime).toLocaleString();
      row.innerHTML = `
        <div>
          <div class="backup-name"></div>
          <div class="backup-meta">${timeStr} · ${b.size} B</div>
        </div>
        <button class="btn btn-secondary btn-sm">恢复此版本</button>
      `;
      row.querySelector('.backup-name').textContent = b.name;
      row.querySelector('button').addEventListener('click', async () => {
        if (!confirm(`确定将 ${tab.path} 回滚到备份 ${b.name} 吗？（当前版本也会自动留一份备份）`)) {
          return;
        }
        try {
          const restored = await api('/api/fs/restore', {
            method: 'POST',
            body: JSON.stringify({
              sessionId: state.sessionId,
              path: tab.path,
              backupPath: b.path
            })
          });
          tab.content = restored.content;
          tab.originalContent = restored.content;
          tab.format = restored.format;
          activateTab(tab.id);
          $('backupsModal').classList.add('hidden');
          toast('已成功回滚到选定备份版本', 'ok');
        } catch (err) {
          toast(`回滚失败: ${err.message}`, 'err');
        }
      });
      listEl.appendChild(row);
    }
  } catch (err) {
    listEl.innerHTML = `<div class="alert-error">${err.message}</div>`;
  }
}

// --- Detect & Import Other SSH Clients ---

function openImportModal() {
  $('importError').classList.add('hidden');
  $('importModal').classList.remove('hidden');
}

function updateImportSelectionCount() {
  const checked = document.querySelectorAll('#importList input[type="checkbox"]:checked').length;
  const total = state.importCandidates.length;
  const btn = $('btnConfirmImport');
  btn.textContent = `导入选中连接 (${checked})`;
  btn.disabled = checked === 0;
  $('importSelectAll').checked = total > 0 && checked === total;
  $('importSummaryText').textContent = `共发现 ${total} 个连接，已选 ${checked} 个`;
}

async function runSshClientDetection() {
  const btn = $('btnRunDetect');
  btn.disabled = true;
  btn.textContent = '探测中...';
  $('importError').classList.add('hidden');
  $('importList').innerHTML = '<div class="diag-empty">正在扫描本机 SSH 客户端配置...</div>';
  $('importToolbar').classList.add('hidden');
  state.importCandidates = [];

  try {
    const customPath = $('importCustomPath').value.trim();
    const res = await api('/api/ssh-detect', {
      method: 'POST',
      body: JSON.stringify({ customPath })
    });

    const sourcesEl = $('importSources');
    sourcesEl.innerHTML = '';
    for (const s of res.sources || []) {
      const pill = document.createElement('span');
      pill.className = `source-pill ${s.count > 0 ? 'has-items' : ''}`;
      pill.textContent = `${s.tool}: ${s.count}`;
      sourcesEl.appendChild(pill);
    }

    state.importCandidates = res.candidates || [];
    const listEl = $('importList');
    listEl.innerHTML = '';

    if (state.importCandidates.length === 0) {
      listEl.innerHTML =
        '<div class="diag-empty">未在默认路径探测到其他 SSH 软件的连接配置。若你使用的是绿色版/便携版，可在上方输入配置目录或文件路径后重试。</div>';
      updateImportSelectionCount();
      return;
    }

    $('importToolbar').classList.remove('hidden');
    state.importCandidates.forEach((item, idx) => {
      const row = document.createElement('label');
      row.className = 'import-item';
      const checkedAttr = item.alreadySaved ? '' : 'checked';
      const dupBadge = item.alreadySaved ? '<span class="host-badge">已存在</span>' : '';
      row.innerHTML = `
        <div class="import-item-left">
          <input type="checkbox" data-idx="${idx}" ${checkedAttr} />
          <div class="import-item-info">
            <div class="import-item-name"></div>
            <div class="import-item-sub"></div>
          </div>
        </div>
        <div class="import-item-tags">
          ${dupBadge}
          <span class="fmt-tag fmt-toml"></span>
        </div>
      `;
      row.querySelector('.import-item-name').textContent = item.name;
      row.querySelector('.import-item-sub').textContent = `${item.username}@${item.host}:${item.port}`;
      row.querySelector('.fmt-tag').textContent = item.source;
      row.querySelector('input').addEventListener('change', updateImportSelectionCount);
      listEl.appendChild(row);
    });

    updateImportSelectionCount();
  } catch (err) {
    $('importError').textContent = err.message;
    $('importError').classList.remove('hidden');
    $('importList').innerHTML = '';
  } finally {
    btn.disabled = false;
    btn.textContent = '开始探测';
  }
}

async function confirmImportSelectedHosts() {
  const checkboxes = document.querySelectorAll('#importList input[type="checkbox"]:checked');
  const selected = [];
  checkboxes.forEach((cb) => {
    const item = state.importCandidates[Number(cb.dataset.idx)];
    if (item) selected.push(item);
  });
  if (selected.length === 0) return;

  const btn = $('btnConfirmImport');
  btn.disabled = true;
  btn.textContent = '导入中...';

  try {
    const res = await api('/api/profiles/batch', {
      method: 'POST',
      body: JSON.stringify({ items: selected })
    });
    $('importModal').classList.add('hidden');
    await loadSavedHosts();
    toast(`成功导入 ${res.importedCount} 个 SSH 连接配置`, 'ok');
  } catch (err) {
    $('importError').textContent = err.message;
    $('importError').classList.remove('hidden');
  } finally {
    btn.disabled = false;
    updateImportSelectionCount();
  }
}

// --- App Meta, GitHub Link & Update Check ---

async function loadAppMeta() {
  try {
    const meta = await api('/api/health');
    const ver = meta.version || '1.0.0';
    $('btnCheckUpdate').textContent = `v${ver}`;
    if (meta.repoUrl) {
      const gh = $('btnGithubRepo');
      gh.href = meta.repoUrl;
      gh.classList.remove('hidden');
      $('updateRepoLabel').textContent = meta.repo;
    } else {
      $('updateRepoLabel').textContent = '本地构建版本';
    }
    // Quiet background update check (non-blocking, ignores offline errors)
    if (meta.repoUrl) {
      setTimeout(() => runUpdateCheck(true), 1500);
    }
  } catch {}
}

async function runUpdateCheck(silent = false) {
  const banner = $('updateStatusBanner');
  const verRow = $('updateVersionRow');
  const notesBox = $('updateNotesBox');
  const openRelBtn = $('btnOpenRelease');
  const dlBtn = $('btnDownloadUpdate');
  const verBtn = $('btnCheckUpdate');

  if (!silent) {
    $('updateModal').classList.remove('hidden');
    banner.className = 'diff-banner ok';
    banner.textContent = '正在连接 GitHub 检测最新版本...';
    verRow.textContent = '';
    notesBox.classList.add('hidden');
    openRelBtn.classList.add('hidden');
    dlBtn.classList.add('hidden');
  }

  try {
    const res = await api('/api/check-update');

    if (res.hasUpdate) {
      verBtn.classList.add('has-update');
      verBtn.textContent = `新版本 v${res.latestVersion}`;
      verBtn.title = `发现新版本 v${res.latestVersion}（当前 v${res.currentVersion}），点击查看`;
    } else if (res.currentVersion) {
      verBtn.classList.remove('has-update');
      verBtn.textContent = `v${res.currentVersion}`;
    }

    if (silent) return;

    if (!res.configured) {
      banner.className = 'diff-banner err';
      banner.textContent = res.message || '尚未配置 GitHub 仓库地址';
      verRow.textContent = `当前版本：v${res.currentVersion}`;
      return;
    }

    if (res.error) {
      banner.className = 'diff-banner err';
      banner.textContent = res.error;
      verRow.textContent = `当前版本：v${res.currentVersion}`;
      if (res.repoUrl) {
        openRelBtn.href = `${res.repoUrl}/releases`;
        openRelBtn.classList.remove('hidden');
      }
      return;
    }

    verRow.textContent = `当前版本：v${res.currentVersion}    |    最新版本：v${res.latestVersion}`;

    if (res.hasUpdate) {
      banner.className = 'diff-banner ok';
      banner.textContent = `🎉 发现新版本 v${res.latestVersion}，可直接下载最新安装包覆盖升级！`;
      if (res.releaseUrl) {
        openRelBtn.href = res.releaseUrl;
        openRelBtn.classList.remove('hidden');
      }
      if (res.downloadUrl) {
        dlBtn.href = res.downloadUrl;
        dlBtn.classList.remove('hidden');
      }
    } else {
      banner.className = 'diff-banner ok';
      banner.textContent = res.message || '✓ 当前已是最新版本！';
      if (res.releaseUrl) {
        openRelBtn.href = res.releaseUrl;
        openRelBtn.classList.remove('hidden');
      }
    }

    if (res.notes && res.notes.trim()) {
      notesBox.textContent = res.notes.trim();
      notesBox.classList.remove('hidden');
    }
  } catch (err) {
    if (!silent) {
      banner.className = 'diff-banner err';
      banner.textContent = `检测失败: ${err.message}`;
    }
  }
}

// --- Event Wiring ---

$('btnOpenConnect').addEventListener('click', () => openConnectModalWith(null, false));
$('btnEmptyConnect').addEventListener('click', () => openConnectModalWith(null, false));
$('btnEmptyNewScratch').addEventListener('click', () => {
  openTab({
    id: `scratch:${Date.now()}`,
    title: 'untitled.yml',
    sourceLabel: '本地',
    label: 'untitled.yml',
    isRemote: false,
    format: 'yaml',
    content: ''
  });
});

$('btnDisconnect').addEventListener('click', performDisconnect);
$('btnDoConnect').addEventListener('click', performConnect);
$('btnSaveProfileOnly').addEventListener('click', saveProfileOnly);
$('btnRefreshHosts').addEventListener('click', loadSavedHosts);
$('btnOpenImport').addEventListener('click', openImportModal);
$('btnRunDetect').addEventListener('click', runSshClientDetection);
$('btnConfirmImport').addEventListener('click', confirmImportSelectedHosts);
$('importCustomPath').addEventListener('keydown', (e) => {
  if (e.key === 'Enter') runSshClientDetection();
});
$('importSelectAll').addEventListener('change', (e) => {
  const checked = e.target.checked;
  document.querySelectorAll('#importList input[type="checkbox"]').forEach((cb) => {
    cb.checked = checked;
  });
  updateImportSelectionCount();
});

// Context menu actions
document.addEventListener('click', hideHostContextMenu);
$('btnCheckUpdate').addEventListener('click', () => runUpdateCheck(false));
$('btnRecheckUpdate').addEventListener('click', () => runUpdateCheck(false));

document.addEventListener('keydown', (e) => {
  if (e.key === 'Escape') {
    hideHostContextMenu();
    $('diffModal').classList.add('hidden');
    $('backupsModal').classList.add('hidden');
    $('importModal').classList.add('hidden');
    $('updateModal').classList.add('hidden');
  }
});

// Top-level view navigation
$('navEditor').addEventListener('click', () => switchMainView('editor'));
$('navConverter').addEventListener('click', () => switchMainView('converter'));

// Standalone Format Converter wiring
document.querySelectorAll('.conv-mode-btn').forEach((btn) => {
  btn.addEventListener('click', () => setConvMode(btn.dataset.from, btn.dataset.to, { clear: true }));
});

$('btnConvRun').addEventListener('click', runStandaloneConvert);
$('convIndentSelect').addEventListener('change', runStandaloneConvert);

$('convInput').addEventListener('input', () => {
  if (!$('convAutoCheck').checked) return;
  clearTimeout(convState.timer);
  convState.timer = setTimeout(runStandaloneConvert, 220);
});

// Support Tab key inside converter textarea for 2-space indentation
$('convInput').addEventListener('keydown', (e) => {
  if (e.key === 'Tab') {
    e.preventDefault();
    const el = e.target;
    const start = el.selectionStart;
    const end = el.selectionEnd;
    el.value = el.value.slice(0, start) + '  ' + el.value.slice(end);
    el.selectionStart = el.selectionEnd = start + 2;
    if ($('convAutoCheck').checked) {
      clearTimeout(convState.timer);
      convState.timer = setTimeout(runStandaloneConvert, 220);
    }
  }
});

$('btnConvClear').addEventListener('click', () => {
  $('convInput').value = '';
  $('convOutput').value = '';
  $('convErrorBox').classList.add('hidden');
  $('convStatusBadge').className = 'conv-status';
  $('convStatusBadge').textContent = '等待输入';
  $('convInput').focus();
});

$('btnConvSwap').addEventListener('click', () => {
  const prevOut = $('convOutput').value;
  const oldFrom = convState.from;
  const oldTo = convState.to;
  if (prevOut.trim()) {
    $('convInput').value = prevOut;
  }
  setConvMode(oldTo, oldFrom);
});

$('btnConvCopy').addEventListener('click', async () => {
  const out = $('convOutput').value;
  if (!out) {
    toast('暂无可复制的转换结果', 'warn');
    return;
  }
  try {
    await navigator.clipboard.writeText(out);
    toast('转换结果已复制到剪贴板', 'ok');
  } catch {
    $('convOutput').select();
    document.execCommand('copy');
    toast('转换结果已复制', 'ok');
  }
});

$('btnConvDownload').addEventListener('click', () => {
  const out = $('convOutput').value;
  if (!out) {
    toast('暂无可导出的转换结果', 'warn');
    return;
  }
  const filename = `converted${convState.suggestedExt}`;
  const blob = new Blob([out], { type: 'text/plain;charset=utf-8' });
  const url = URL.createObjectURL(blob);
  const a = document.createElement('a');
  a.href = url;
  a.download = filename;
  document.body.appendChild(a);
  a.click();
  a.remove();
  URL.revokeObjectURL(url);
  toast(`已导出 ${filename}`, 'ok');
});

$('ctxConnectHost').addEventListener('click', () => {
  const ctx = state.contextHost;
  hideHostContextMenu();
  if (!ctx) return;
  if (ctx.isSavedProfile && (ctx.data.hasSavedPassword || (ctx.data.authType === 'key' && ctx.data.privateKeyPath))) {
    quickConnectProfile(ctx.data);
  } else {
    openConnectModalWith(ctx.data, false);
  }
});

$('sshPassword').addEventListener('keydown', (e) => {
  if (e.key === 'Enter') performConnect();
});
$('sshPassphrase1').addEventListener('keydown', (e) => {
  if (e.key === 'Enter') performConnect();
});

$('ctxEditHost').addEventListener('click', () => {
  const ctx = state.contextHost;
  hideHostContextMenu();
  if (ctx) openConnectModalWith(ctx.data, true);
});

$('ctxDeleteHost').addEventListener('click', async () => {
  const ctx = state.contextHost;
  hideHostContextMenu();
  if (!ctx || !ctx.isSavedProfile || !ctx.data.id) return;
  if (!confirm(`确定删除已保存的连接 "${ctx.data.name}" 吗？`)) return;
  try {
    await api(`/api/profiles/${encodeURIComponent(ctx.data.id)}`, { method: 'DELETE' });
    await loadSavedHosts();
    toast(`已删除连接 "${ctx.data.name}"`, 'warn');
  } catch (err) {
    toast(`删除失败: ${err.message}`, 'err');
  }
});

document.querySelectorAll('.auth-tab').forEach((btn) => {
  btn.addEventListener('click', () => setAuthMode(btn.dataset.auth));
});

document.querySelectorAll('[data-close]').forEach((btn) => {
  btn.addEventListener('click', () => $(btn.dataset.close).classList.add('hidden'));
});

$('formatSelect').addEventListener('change', (e) => {
  const tab = getActiveTab();
  if (!tab) return;
  tab.format = e.target.value;
  editorView.dispatch({
    effects: languageCompartment.reconfigure(getLangExtension(tab.format))
  });
  renderTabBar();
  triggerImmediateValidate();
});

$('btnFormat').addEventListener('click', doFormat);
$('btnExportLocal').addEventListener('click', exportLocalTab);
$('btnSyncServer').addEventListener('click', openSafeSaveModal);
$('btnConfirmSave').addEventListener('click', confirmWriteToServer);
$('btnBackups').addEventListener('click', openBackupsModal);

const triggerLocalFilePicker = () => {
  $('localFileInput').value = '';
  $('localFileInput').click();
};
$('btnOpenLocalFile').addEventListener('click', triggerLocalFilePicker);
$('btnOpenLocalFileBtn').addEventListener('click', triggerLocalFilePicker);
$('btnEmptyOpenLocal').addEventListener('click', triggerLocalFilePicker);

$('localFileInput').addEventListener('change', (e) => {
  const file = e.target.files && e.target.files[0];
  if (!file) return;
  const reader = new FileReader();
  reader.onload = () => {
    let content = '';
    if (reader.result instanceof ArrayBuffer) {
      const bytes = new Uint8Array(reader.result);
      try {
        content = new TextDecoder('utf-8', { fatal: true }).decode(bytes);
      } catch {
        try {
          content = new TextDecoder('gb18030').decode(bytes);
        } catch {
          content = new TextDecoder('utf-8').decode(bytes);
        }
      }
      // Strip UTF-8 BOM if present
      if (content.charCodeAt(0) === 0xfeff) content = content.slice(1);
    }
    const format = detectClientFormat(file.name);
    openTab({
      id: `local:${file.name}:${Date.now()}`,
      title: file.name,
      sourceLabel: '本地',
      label: file.name,
      isRemote: false,
      format,
      content
    });
    toast(`已打开本机文件 ${file.name}`, 'ok');
  };
  reader.readAsArrayBuffer(file);
});

$('diffForceSave').addEventListener('change', (e) => {
  $('btnConfirmSave').disabled = !e.target.checked;
});

$('remotePathInput').addEventListener('keydown', (e) => {
  if (e.key === 'Enter') loadDirectory(e.target.value.trim());
});

$('btnUpDir').addEventListener('click', () => {
  if (state.parentDir) loadDirectory(state.parentDir);
});
$('btnRefreshDir').addEventListener('click', () => loadDirectory(state.currentDir));
$('btnNewFile').addEventListener('click', createNewRemoteFile);
$('fileFilterInput').addEventListener('input', renderFileList);

document.querySelectorAll('.quick-paths .chip').forEach((chip) => {
  chip.addEventListener('click', () => loadDirectory(chip.dataset.path));
});

// Initial load: start cleanly in empty state
loadAppMeta();
loadSavedHosts();
renderTabBar();
