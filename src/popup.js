import { normalizeHost } from './model.js';
import { generateTOTP } from './totp.js';
import { parseImport } from './import.js';
import { readQRImages } from './qr.js';

const $ = selector => document.querySelector(selector);
/** @returns {NodeListOf<HTMLElement>} */
const $$ = selector => document.querySelectorAll(selector);
let state, currentTab, folder = '', currentView = 'accounts', toastTimer;
let imported = [], batches = new Map(), imageBusy = false;
let deleteMode = false, groupMode = false;
const selectedIds = new Set();
const codeCache = new Map();
async function request(type, data = {}) {
  const response = await chrome.runtime.sendMessage({ type, ...data });
  if (!response?.ok) throw new Error(response?.error ?? '扩展连接失败，请重新加载。');
  return response.data;
}
function toast(message, error = false) {
  const node = $('#toast'); node.textContent = message; node.className = error ? 'error' : ''; node.hidden = false;
  clearTimeout(toastTimer); toastTimer = setTimeout(() => { node.hidden = true; }, error ? 8000 : 3500);
}
function safeError(error) { return error instanceof Error && /^[\u4e00-\u9fff]/.test(error.message) ? error.message : '操作失败，请检查数据、文件格式或浏览器权限。'; }
function action(selector, callback) {
  $(selector).addEventListener('click', async event => {
    const button = event.currentTarget;
    button.disabled = true;
    try { await callback(); } catch (error) { toast(safeError(error), true); }
    finally { button.disabled = false; }
  });
}
function switchView(view) {
  if (view !== 'accounts') { deleteMode = false; groupMode = false; selectedIds.clear(); updateSelectionControls(); }
  $('#group-menu').open = false;
  currentView = view;
  $$('.view').forEach(node => { node.hidden = node.id !== `${view}-view`; });
  $$('nav button').forEach(node => { node.classList.toggle('active', node.dataset.view === view); });
  if (view === 'accounts') void renderAccounts();
}
function updateSelectionControls() {
  const node = $('#delete-accounts');
  node.textContent = deleteMode ? `删除(${selectedIds.size})` : '删除';
  node.classList.toggle('active', deleteMode); node.setAttribute('aria-pressed', String(deleteMode));
  $('#bulk-group-bar').hidden = !groupMode;
  $('#apply-group').textContent = `应用(${selectedIds.size})`; $('#apply-group').disabled = !selectedIds.size;
}
function fillGroupSelect(selector, value) {
  const select = $(selector);
  select.replaceChildren(...['', ...state.groups].map(group => { const option = document.createElement('option'); option.value = group; option.textContent = group || '未分组'; return option; }));
  select.value = value;
}
function element(tag, className, text = '') {
  const node = document.createElement(tag); node.className = className; node.textContent = text; return node;
}
function button(text, className, label, callback) {
  const node = element('button', className, text); node.title = label; node.setAttribute('aria-label', label);
  node.addEventListener('click', () => { Promise.resolve(callback()).catch(error => toast(safeError(error), true)); });
  return node;
}
async function selectFilter(value) {
  await chrome.storage.local.set({ lastFilter: value });
  folder = value;
  await refresh();
}
async function refresh() {
  state = await request('STATE');
  $('#autofill-toggle').checked = state.settings.autofill;
  $('#folder-options').replaceChildren(...state.groups.map(x => { const option = document.createElement('option'); option.value = x; return option; }));
  fillGroupSelect('#account-form [name=folder]', $('#account-form [name=folder]').value);
  fillGroupSelect('#bulk-group-select', $('#bulk-group-select').value);
  if (folder.startsWith('group:') && !state.groups.includes(folder.slice(6))) folder = '';
  $('#folders').replaceChildren(...[['', `全部(${state.vault.accounts.length})`], ['__pinned', `★ 收藏(${state.vault.accounts.filter(x => x.pinned).length})`]].map(([value, label]) => {
    return button(label, value === folder ? 'selected' : '', label, () => selectFilter(value));
  }));
  const groupCounts = new Map();
  for (const account of state.vault.accounts) {
    groupCounts.set(account.folder, (groupCounts.get(account.folder) ?? 0) + 1);
  }
  $('#group-list').replaceChildren(...state.groups.map(group => {
    const value = `group:${group}`, count = `(${groupCounts.get(group) ?? 0})`;
    const node = button(count, folder === value ? 'selected' : '', `分组：${group}${count}`, () => selectFilter(value));
    node.prepend(element('span', 'group-name', group));
    return node;
  }));
  const permissions = $('#permission-list'); permissions.replaceChildren();
  for (const origin of state.origins) {
    const row = element('div', 'permission'); row.append(element('span', '', origin));
    row.append(button('移除', 'text-button', `移除 ${origin} 授权`, async () => { await chrome.permissions.remove({ origins: [origin] }); await request('REGISTER'); await refresh(); }));
    permissions.append(row);
  }
  if (!state.origins.length) permissions.append(element('p', 'hint', '尚未授权任何网站。'));
  await renderAccounts();
}
async function renderAccounts() {
  if (!state) return;
  const search = $('#search').value.trim().toLowerCase();
  const accounts = state.vault.accounts.filter(x => (!folder || (folder === '__pinned' ? x.pinned : x.folder === folder.slice(6))) && [x.issuer, x.username, x.folder, ...x.labels, ...x.domains].join(' ').toLowerCase().includes(search)).sort((a, b) => Number(b.pinned) - Number(a.pinned) || a.issuer.localeCompare(b.issuer));
  $('#empty').hidden = accounts.length > 0;
  $('#empty h3').textContent = state.vault.accounts.length ? '没有匹配的账号' : '让登录更简单';
  $('#empty p').textContent = state.vault.accounts.length ? '试试其他关键词或分组。' : '添加你的第一个 TOTP 账号，验证码就会在这里自动更新。';
  const list = $('#account-list'); list.replaceChildren();
  for (const account of accounts) {
    const card = element('article', 'account'); card.dataset.id = account.id;
    card.classList.toggle('selected', selectedIds.has(account.id)); card.classList.toggle('group-selection', groupMode);
    const top = element('div', 'account-top'), info = element('div', 'account-info');
    info.append(element('strong', '', account.issuer || 'TOTP 账号'), element('p', '', account.username));
    info.title = `${account.issuer || 'TOTP 账号'} · ${account.username}`;
    const groupBadge = element('span', `account-group${account.folder ? '' : ' ungrouped'}`, account.folder || '未分组'); groupBadge.title = account.folder || '未分组';
    top.append(element('span', 'avatar', (account.issuer || account.username).slice(0, 1).toUpperCase()), info, groupBadge,
      button(account.pinned ? '★' : '☆', `icon-button pin ${account.pinned ? 'active' : ''}`, account.pinned ? '取消收藏' : '收藏', async () => { await request('SAVE', { account: { ...account, pinned: !account.pinned } }); await refresh(); }));
    if (deleteMode || groupMode) {
      const select = element('input', 'select-account'); select.type = 'checkbox'; select.checked = selectedIds.has(account.id);
      select.setAttribute('aria-label', `选择 ${account.issuer || 'TOTP 账号'} ${account.username}`);
      select.addEventListener('change', () => {
        if (select.checked) selectedIds.add(account.id); else selectedIds.delete(account.id);
        card.classList.toggle('selected', select.checked); updateSelectionControls();
      });
      top.append(select);
    }
    const row = element('div', 'code-row');
    const zeros = '0'.repeat(account.digits / 2);
    const code = deleteMode
      ? element('span', 'code', `${zeros} ${zeros}`)
      : button('••• •••', 'code', `复制 ${account.issuer || account.username} 验证码`, async () => {
        await navigator.clipboard.writeText(await generateTOTP(account));
        toast('验证码已复制');
      });
    row.append(code, element('span', 'remaining'));
    card.append(top);
    const tags = element('div', 'tags');
    account.labels.forEach(label => tags.append(element('span', 'tag', label)));
    tags.title = account.labels.join(' · ');
    if (!deleteMode) {
      const actions = element('div', 'account-actions');
      actions.append(button('编辑', '', `编辑 ${account.issuer || account.username}`, () => openEditor(account)));
      row.append(actions);
    }
    card.append(row);
    if (tags.children.length) card.append(tags);
    const progress = element('div', 'progress'); progress.append(element('div', ''));
    card.append(progress); list.append(card);
  }
  await tick();
}
async function tick() {
  if (!state || currentView !== 'accounts') return;
  for (const card of $$('.account')) {
    const account = state.vault.accounts.find(x => x.id === card.dataset.id);
    if (!account) continue;
    const code = card.querySelector('button.code');
    if (code) {
      const period = Math.floor(Date.now() / 1000 / account.period);
      let cached = codeCache.get(account.id);
      if (!cached || cached.period !== period || cached.secret !== account.secret || cached.algorithm !== account.algorithm || cached.digits !== account.digits) {
        cached = { period, secret: account.secret, algorithm: account.algorithm, digits: account.digits, code: await generateTOTP(account) };
        codeCache.set(account.id, cached);
      }
      code.textContent = cached.code.slice(0, cached.code.length / 2) + ' ' + cached.code.slice(cached.code.length / 2);
    }
    const seconds = account.period - Math.floor(Date.now() / 1000) % account.period;
    card.querySelector('.remaining').textContent = `${seconds}s`;
    /** @type {HTMLElement} */ (card.querySelector('.progress div')).style.width = `${seconds / account.period * 100}%`;
  }
}
function openEditor(account = null) {
  const form = $('#account-form'); form.reset(); $('#editor-error').textContent = '';
  $('#editor-title').textContent = account ? '编辑账号' : '添加账号';
  if (account) for (const [key, value] of Object.entries(account)) {
    const input = form.elements.namedItem(key);
    if (!input) continue;
    if (input.type === 'checkbox') input.checked = value === true;
    else input.value = Array.isArray(value) ? value.join(', ') : String(value);
  }
  fillGroupSelect('#account-form [name=folder]', account ? account.folder : state.lastGroup);
  $('#account-dialog').showModal();
}
$('#account-form').addEventListener('submit', async event => {
  event.preventDefault(); const form = event.currentTarget;
  const data = Object.fromEntries(new FormData(form));
  const submit = form.querySelector('[type=submit]'); submit.disabled = true;
  try {
    const account = {
      ...data,
      domains: String(data.domains).split(/[,，]/).filter(x => x.trim()),
      labels: String(data.labels).split(/[,，]/).filter(x => x.trim()),
      allowWithoutUsername: data.allowWithoutUsername === 'on',
    };
    await request('SAVE', { account }); $('#account-dialog').close(); form.reset(); await refresh(); toast('账号已保存');
  } catch (error) { $('#editor-error').textContent = safeError(error); }
  finally { submit.disabled = false; }
});
$('#account-dialog').addEventListener('close', () => { $('#account-form').reset(); });

function acceptImport(text) {
  const parsed = parseImport(text);
  if (parsed.batch) {
    const key = String(parsed.batch.id);
    let batch = batches.get(key);
    if (!batch) { batch = { size: parsed.batch.size, parts: new Map() }; batches.set(key, batch); }
    if (batch.size !== parsed.batch.size) throw new Error('迁移批次信息不一致，请清空后重新导入。');
    batch.parts.set(parsed.batch.index, parsed.accounts);
  } else imported.push(...parsed.accounts);
}
function pendingAccounts() { return [...imported, ...[...batches.values()].flatMap(b => [...b.parts.values()].flat())]; }
function renderImport() {
  const accounts = pendingAccounts(); $('#import-preview').hidden = !accounts.length;
  $('#import-accounts').replaceChildren(...accounts.map(x => { const row = element('li', '', x.issuer || 'TOTP 账号'); row.append(element('span', '', x.username)); return row; }));
  $('#batch-status').textContent = [...batches.values()].map(b => `Google 迁移：已读取 ${b.parts.size} / ${b.size} 份链接`).join('；') || `已读取 ${accounts.length} 个账号`;
  $('#confirm-import').disabled = imageBusy || [...batches.values()].some(b => b.parts.size !== b.size);
}
function clearImport() {
  imported = []; batches = new Map(); $('#import-text').value = '';
  $('#image-status').textContent = '支持 PNG、JPEG、WebP，每张不超过 20 MB，可选择多张。'; renderImport();
}
async function importImages(files) {
  if (imageBusy) return;
  imageBusy = true;
  for (const selector of ['#qr-files', '#parse-import', '#paste-import', '#clear-import']) $(selector).disabled = true;
  $('#image-status').textContent = '正在本机读取图片…'; renderImport();
  try {
    for (const file of files) for (const text of await readQRImages(file)) acceptImport(text);
    $('#image-status').textContent = '图片已读取，请核对下方账号并确认导入。';
  } catch (error) { $('#image-status').textContent = safeError(error); toast(safeError(error), true); }
  finally {
    imageBusy = false;
    for (const selector of ['#qr-files', '#parse-import', '#paste-import', '#clear-import']) $(selector).disabled = false;
    $('#qr-files').value = ''; renderImport();
  }
}
$('#qr-files').addEventListener('change', event => { void importImages([...event.target.files]); });
document.addEventListener('paste', event => {
  if (currentView !== 'import' || $('#account-dialog').open) return;
  const files = [...(event.clipboardData?.files ?? [])].filter(file => file.type.startsWith('image/'));
  if (!files.length) return;
  event.preventDefault(); void importImages(files);
});
$$('nav button').forEach(node => node.addEventListener('click', () => switchView(node.dataset.view)));
$$('[data-go]').forEach(node => node.addEventListener('click', () => switchView(node.dataset.go)));
$('#add-account').addEventListener('click', () => openEditor());
$('#add-group').addEventListener('click', () => { $('#group-form').reset(); $('#group-error').textContent = ''; $('#group-dialog').showModal(); });
$('#close-group').addEventListener('click', () => $('#group-dialog').close());
$('#group-form').addEventListener('submit', async event => {
  event.preventDefault(); const submit = event.currentTarget.querySelector('[type=submit]'); submit.disabled = true;
  try { await request('ADD_GROUP', { name: $('#group-name').value }); $('#group-dialog').close(); await refresh(); toast('分组已创建'); }
  catch (error) { $('#group-error').textContent = safeError(error); }
  finally { submit.disabled = false; }
});
$('#account-form [name=folder]').addEventListener('change', async event => {
  const value = event.target.value;
  try { await request('LAST_GROUP', { folder: value }); state.lastGroup = value; }
  catch (error) { toast(safeError(error), true); }
});
document.addEventListener('click', event => { if (!event.composedPath().includes($('#group-menu'))) $('#group-menu').open = false; });
document.addEventListener('keydown', event => { if (event.key === 'Escape') $('#group-menu').open = false; });
action('#bulk-group', async () => {
  deleteMode = false; groupMode = true; selectedIds.clear(); fillGroupSelect('#bulk-group-select', state.lastGroup); updateSelectionControls(); switchView('accounts');
});
action('#cancel-group', async () => { groupMode = false; selectedIds.clear(); updateSelectionControls(); await renderAccounts(); });
action('#apply-group', async () => {
  const result = await request('GROUP_MANY', { ids: [...selectedIds], folder: $('#bulk-group-select').value });
  groupMode = false; selectedIds.clear(); updateSelectionControls(); await refresh(); toast(`已修改 ${result.updated} 个 MFA 的分组`);
});
action('#delete-accounts', async () => {
  if (!deleteMode) {
    groupMode = false; selectedIds.clear(); deleteMode = true; updateSelectionControls(); switchView('accounts'); return;
  }
  if (!selectedIds.size) {
    deleteMode = false; updateSelectionControls(); await renderAccounts(); return;
  }
  const ids = [...selectedIds];
  if (!confirm(`确认删除全部已选中的 ${ids.length} 个 MFA？此操作无法撤销，请确认已保留密钥或备份。`)) return;
  const result = await request('DELETE_MANY', { ids });
  ids.forEach(id => codeCache.delete(id)); selectedIds.clear(); deleteMode = false; updateSelectionControls();
  await refresh(); toast(`已删除 ${result.deleted} 个 MFA`);
});
$('#empty-add').addEventListener('click', () => openEditor());
$('#close-editor').addEventListener('click', () => $('#account-dialog').close());
$('#search').addEventListener('input', () => { void renderAccounts(); });
document.addEventListener('keydown', event => { if (event.key === '/' && !['INPUT', 'TEXTAREA'].includes(document.activeElement?.tagName) && !$('#account-dialog').open) { event.preventDefault(); switchView('accounts'); $('#search').focus(); } });
action('#expand', () => chrome.tabs.create({ url: chrome.runtime.getURL('popup.html') }));
action('#parse-import', async () => { acceptImport($('#import-text').value); $('#import-text').value = ''; renderImport(); });
action('#paste-import', async () => {
  const granted = await chrome.permissions.request({ permissions: ['clipboardRead'] });
  if (!granted) throw new Error('未允许读取剪贴板，请使用 ⌘V / Ctrl+V 粘贴。');
  let text;
  try { text = await navigator.clipboard.readText(); }
  catch { throw new Error('无法读取剪贴板，请使用 ⌘V / Ctrl+V 粘贴。'); }
  if (!text.trim()) throw new Error('剪贴板中没有文本，请先复制账号设置链接。');
  $('#import-text').value = text; $('#import-text').focus();
});
action('#clear-import', async () => clearImport());
action('#confirm-import', async () => {
  if ([...batches.values()].some(b => b.parts.size !== b.size)) throw new Error('请先添加此批次的全部迁移链接。');
  const domains = $('#import-domains').value.split(/[,，]/).map(x => x.trim()).filter(Boolean).map(normalizeHost);
  const accounts = pendingAccounts().map(x => ({ ...x, folder: $('#import-folder').value.trim(), domains }));
  const result = await request('IMPORT', { accounts }); clearImport(); await refresh(); switchView('accounts'); toast(`已导入 ${result.added} 个账号，重复项已跳过`);
});
action('#export-backup', async () => {
  const passphrase = $('#backup-passphrase').value;
  if (passphrase !== $('#backup-confirm').value) throw new Error('两次输入的口令不一致。');
  const envelope = await request('BACKUP', { passphrase });
  const url = URL.createObjectURL(new Blob([JSON.stringify(envelope, null, 2)], { type: 'application/json' }));
  const link = document.createElement('a'); link.href = url; link.download = `authenticator-backup-${new Date().toISOString().slice(0, 10)}.json`; link.click();
  setTimeout(() => URL.revokeObjectURL(url), 10000);
  $('#backup-passphrase').value = ''; $('#backup-confirm').value = ''; toast('加密备份已导出');
});
action('#restore-backup', async () => {
  const file = $('#backup-file').files[0];
  if (!file || file.size > 30_000_000) throw new Error('请选择不超过 30 MB 的加密备份文件。');
  const result = await request('RESTORE', { envelope: JSON.parse(await file.text()), passphrase: $('#restore-passphrase').value });
  $('#restore-passphrase').value = ''; $('#backup-file').value = ''; await refresh(); toast(`已恢复 ${result.added} 个账号`);
});
$('#autofill-toggle').addEventListener('change', async event => { try { await request('SETTINGS', { autofill: event.target.checked }); await refresh(); } catch (error) { toast(safeError(error), true); } });
action('#enable-site', async () => {
  if (!currentTab?.url) return;
  const url = new URL(currentTab.url), origin = `${url.protocol}//${url.hostname}/*`;
  // permissions.request is called directly in the click gesture, before any await.
  const granted = await chrome.permissions.request({ origins: [origin] });
  if (!granted) { toast('未授权此网站'); return; }
  await request('REGISTER');
  await chrome.scripting.executeScript({ target: { tabId: currentTab.id, allFrames: true }, files: ['content.js'] });
  await refresh(); toast('已启用，请在账号中配置此主机名');
});

async function init() {
  const { lastFilter } = await chrome.storage.local.get('lastFilter');
  if (typeof lastFilter === 'string' && (lastFilter === '__pinned' || lastFilter.startsWith('group:'))) folder = lastFilter;
  await refresh();
  $('#group-list .selected')?.scrollIntoView({ block: 'nearest', inline: 'nearest' });
  [currentTab] = await chrome.tabs.query({ active: true, currentWindow: true });
  if (currentTab?.url && /^https?:/.test(currentTab.url)) {
    const url = new URL(currentTab.url); $('#current-site').textContent = url.hostname; $('#enable-site').disabled = false;
  }
  setInterval(() => { tick().catch(() => {}); }, 1000);
}
init().catch(error => toast(safeError(error), true));
