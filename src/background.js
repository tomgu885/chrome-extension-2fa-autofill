import { EMPTY_VAULT, validateAccount, mergeAccounts, matchAccount, listGroups, validateGroupName } from './model.js';
import { generateTOTP } from './totp.js';
import { createBackup, openBackup } from './encryption.js';

const defaults = { autofill: true };
const ready = Promise.all([
  chrome.storage.local.setAccessLevel({ accessLevel: 'TRUSTED_CONTEXTS' }),
  chrome.storage.session.setAccessLevel({ accessLevel: 'TRUSTED_CONTEXTS' }),
]);

/** @returns {Promise<{version:number,accounts:import('./model.js').Account[],groups?:string[]}>} */
async function readVault() {
  const data = /** @type {{vault?:{version:number,accounts:import('./model.js').Account[],groups?:string[]}}} */ (await chrome.storage.local.get('vault'));
  const vault = data.vault ?? structuredClone(EMPTY_VAULT);
  return { ...vault, groups: listGroups(vault) };
}
async function saveVault(vault) { await chrome.storage.local.set({ vault }); }

let siteRegistration = Promise.resolve();
function registerSites() {
  // Grant events and the requesting UI both refresh registrations.
  const run = async () => {
    await chrome.scripting.unregisterContentScripts();
    const { origins = [] } = await chrome.permissions.getAll();
    const matches = origins.filter(x => /^https?:\/\//.test(x));
    if (matches.length) await chrome.scripting.registerContentScripts([{ id: 'otp-fields', matches, js: ['content.js'], runAt: 'document_idle', allFrames: true, persistAcrossSessions: true }]);
  };
  siteRegistration = siteRegistration.then(run, run);
  return siteRegistration;
}

chrome.runtime.onInstalled.addListener(() => {
  void registerSites();
});
chrome.runtime.onStartup.addListener(() => { void registerSites(); });
chrome.permissions.onAdded.addListener(() => { void registerSites(); });
chrome.permissions.onRemoved.addListener(() => { void registerSites(); });
chrome.tabs.onRemoved.addListener(tabId => { void chrome.storage.session.remove(`login.${tabId}`); });

async function handleContent(message, sender) {
  if (!sender.tab?.id || !sender.url) throw new Error('无效的页面请求。');
  const url = new URL(sender.url);
  if (!['https:', 'http:'].includes(url.protocol)) return null;
  // Ignore cross-origin iframes: a parent login must never leak a code to them.
  if (!sender.tab.url || new URL(sender.tab.url).origin !== url.origin) return null;
  // Already injected scripts can outlive a permission removal until navigation.
  if (!await chrome.permissions.contains({ origins: [`${url.protocol}//${url.hostname}/*`] })) return null;
  const key = `login.${sender.tab.id}`;
  if (message.type === 'REMEMBER_USER') {
    if (typeof message.username !== 'string' || !message.username.trim() || message.username.length > 500) return null;
    await chrome.storage.session.set({ [key]: { origin: url.origin, username: message.username.trim(), time: Date.now() } });
    return null;
  }
  const { settings = defaults } = /** @type {{settings?:{autofill:boolean}}} */ (await chrome.storage.local.get('settings'));
  if (!settings.autofill) return null;
  const names = Array.isArray(message.usernames) ? message.usernames.filter(x => typeof x === 'string' && x.length <= 500).slice(0, 20) : [];
  const cached = /** @type {{origin:string,time:number,username:string}|undefined} */ ((await chrome.storage.session.get(key))[key]);
  if (!names.length && cached?.origin === url.origin && Date.now() - cached.time < 10 * 60_000) names.push(cached.username);
  const account = matchAccount((await readVault()).accounts, url.hostname, names);
  if (!account) return null;
  // Let the page retry after a period boundary instead of filling a near-expired code.
  const now = Date.now(), period = account.period * 1000;
  const expiresAt = now - now % period + period;
  if (expiresAt - now < 4000) return null;
  return { code: await generateTOTP(account, now), expiresAt };
}

async function handleUI(message) {
  const vault = await readVault();
  switch (message.type) {
    case 'STATE': {
      const { settings = defaults, lastGroup = '' } = await chrome.storage.local.get(['settings', 'lastGroup']);
      const { origins = [] } = await chrome.permissions.getAll();
      return { vault, settings, origins, groups: listGroups(vault), lastGroup };
    }
    case 'SAVE': {
      const account = validateAccount(message.account);
      const index = vault.accounts.findIndex(x => x.id === account.id);
      if (index >= 0 && message.account.pinned === undefined) account.pinned = vault.accounts[index].pinned;
      if (index < 0) vault.accounts.push(account); else vault.accounts[index] = account;
      vault.groups = listGroups(vault);
      await saveVault(vault); return null;
    }
    case 'ADD_GROUP': {
      const name = validateGroupName(message.name);
      vault.groups = listGroups({ accounts: vault.accounts, groups: [...(vault.groups ?? []), name] });
      await saveVault(vault); return { name };
    }
    case 'LAST_GROUP': {
      if (typeof message.folder !== 'string' || (message.folder && !listGroups(vault).includes(message.folder))) throw new Error('请选择已有分组。');
      await chrome.storage.local.set({ lastGroup: message.folder }); return null;
    }
    case 'GROUP_MANY': {
      if (!Array.isArray(message.ids) || !message.ids.length || !message.ids.every(id => typeof id === 'string' && id.length)) throw new Error('请选择要修改分组的 MFA。');
      if (typeof message.folder !== 'string' || (message.folder && !listGroups(vault).includes(message.folder))) throw new Error('请选择已有分组。');
      const ids = new Set(message.ids); let updated = 0;
      vault.accounts = vault.accounts.map(account => {
        if (!ids.has(account.id)) return account;
        updated++; return { ...account, folder: message.folder };
      });
      await saveVault(vault); return { updated };
    }
    case 'DELETE':
      vault.accounts = vault.accounts.filter(x => x.id !== message.id);
      await saveVault(vault); return null;
    case 'DELETE_MANY': {
      if (!Array.isArray(message.ids) || !message.ids.length || !message.ids.every(id => typeof id === 'string' && id.length)) throw new Error('请选择要删除的 MFA。');
      const ids = new Set(message.ids), before = vault.accounts.length;
      vault.accounts = vault.accounts.filter(x => !ids.has(x.id));
      await saveVault(vault); return { deleted: before - vault.accounts.length };
    }
    case 'IMPORT': {
      if (!Array.isArray(message.accounts) || !message.accounts.length) throw new Error('没有可导入的账号。');
      const result = mergeAccounts(vault.accounts, message.accounts.map(validateAccount));
      await saveVault({ version: 1, accounts: result.accounts, groups: listGroups({ accounts: result.accounts, groups: vault.groups }) }); return { added: result.added };
    }
    case 'SETTINGS':
      await chrome.storage.local.set({ settings: { autofill: message.autofill === true } }); return null;
    case 'BACKUP': return createBackup(vault, message.passphrase);
    case 'RESTORE': {
      const imported = await openBackup(message.envelope, message.passphrase);
      const result = mergeAccounts(vault.accounts, imported.accounts);
      await saveVault({ version: 1, accounts: result.accounts, groups: listGroups({ accounts: result.accounts, groups: [...(vault.groups ?? []), ...(imported.groups ?? [])] }) }); return { added: result.added };
    }
    case 'REGISTER': await registerSites(); return null;
    default: throw new Error('不支持的操作。');
  }
}

// All vault mutations run in the worker, preserving edits from multiple UI tabs.
let queue = Promise.resolve();
chrome.runtime.onMessage.addListener((message, sender, respond) => {
  if (!message || typeof message.type !== 'string') return false;
  const isContent = ['REMEMBER_USER', 'GET_CODE'].includes(message.type);
  const isUI = !sender.tab || sender.url?.startsWith(chrome.runtime.getURL('popup.html'));
  if (!isContent && !isUI) return false;
  const run = async () => {
    await ready;
    try { respond({ ok: true, data: await (isContent ? handleContent(message, sender) : handleUI(message)) }); }
    catch (error) {
      // Never log request objects, vaults, passphrases, keys, or parser exceptions.
      const safe = error instanceof Error && /^[\u4e00-\u9fff]/.test(error.message) ? error.message : '操作失败，请检查数据格式、浏览器权限或存储空间。';
      respond({ ok: false, error: safe });
    }
  };
  queue = queue.then(run, run);
  return true;
});
