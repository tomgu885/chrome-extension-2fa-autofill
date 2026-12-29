import { chromium } from 'playwright';
import QRCode from 'qrcode';
import { mkdtemp, cp, readFile, writeFile, rm, mkdir } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { fileURLToPath } from 'node:url';
import http from 'node:http';
import { generateTOTP } from '../src/totp.js';

const root = fileURLToPath(new URL('../', import.meta.url));
const temporary = await mkdtemp(`${tmpdir()}/local-authenticator-e2e-`);
const extension = `${temporary}/extension`;
const artifacts = `${root}artifacts`;
await mkdir(artifacts, { recursive: true });
await cp(`${root}dist`, extension, { recursive: true });
const manifest = JSON.parse(await readFile(`${extension}/manifest.json`, 'utf8'));
// Only this isolated test copy pre-grants the local login fixture origin.
// Production requires a user grant for each website.
manifest.host_permissions = ['http://127.0.0.1/*'];
await writeFile(`${extension}/manifest.json`, JSON.stringify(manifest));
const SECRET = 'GEZDGNBVGY3TQOJQGEZDGNBVGY3TQOJQ';
const PASSWORD = 'public-e2e-passphrase-only';
const otpURI = new URL('otpauth://totp/MyAdmin:admin');
otpURI.searchParams.set('secret', SECRET);
otpURI.searchParams.set('issuer', 'MyAdmin');
const migrationURIs = [];
const vi = n => { const output = []; do { output.push((n & 127) | (n > 127 ? 128 : 0)); n >>>= 7; } while (n); return output; };
const integer = (field, n) => [...vi(field * 8), ...vi(n)];
const bytes = (field, value) => [...vi(field * 8 + 2), ...vi(value.length), ...value];
for (const index of [0, 1]) {
  const account = [...bytes(1, [...new TextEncoder().encode('12345678901234567890')]), ...bytes(2, [...new TextEncoder().encode(`migration-${index}@example.com`)]), ...bytes(3, [...new TextEncoder().encode('Google migration fixture')]), ...integer(4, 1), ...integer(5, 1), ...integer(6, 2)];
  const payload = [...bytes(1, account), ...integer(2, 1), ...integer(3, 2), ...integer(4, index), ...integer(5, 9821)];
  const uri = `otpauth-migration://offline?data=${encodeURIComponent(Buffer.from(payload).toString('base64'))}`;
  migrationURIs.push(uri);
}
const input = '<label>验证码<input id="otp" autocomplete="one-time-code" inputmode="numeric" maxlength="6"></label>';
let privacyProbeRequests = 0;
const server = http.createServer((req, res) => {
  if (req.url === '/privacy-probe') { privacyProbeRequests++; res.writeHead(200).end('public probe'); return; }
  if (req.url === '/favicon.ico') { res.writeHead(204).end(); return; }
  let html = '';
  if (req.url === '/split') html = '<input type="email" name="email" value="alice@example.com"><fieldset>' + Array.from({ length: 6 }, (_, i) => `<input aria-label="Digit ${i + 1}" inputmode="numeric" maxlength="1">`).join('') + '</fieldset>';
  else if (req.url === '/step1') html = '<form action="/step2"><input name="username" autocomplete="username"><button>Next</button></form>';
  else if (req.url === '/step2') html = input;
  else if (req.url === '/dynamic') html = '<input type="email" name="email" value="alice@example.com"><button id="reveal" onclick="document.querySelector(\'main\').innerHTML=\'' + input.replaceAll('"', '&quot;') + '\'">Reveal</button><main></main>';
  else html = `<input type="email" name="email" value="${req.url === '/wrong' ? 'other' : 'alice'}@example.com">${input}`;
  res.writeHead(200, { 'Content-Type': 'text/html;charset=utf-8' }); res.end(`<!doctype html><html><head><title>Local test fixture</title><style>#otp,fieldset input{background-color:rgb(246, 238, 219)}</style></head><body>${html}</body></html>`);
});
await new Promise(resolve => server.listen(0, '0.0.0.0', resolve));
const address = `http://127.0.0.1:${server.address().port}`;
let context;
const checks = [];
const verify = (condition, message) => { if (!condition) throw new Error(message); };
try {
  context = await chromium.launchPersistentContext(`${temporary}/profile`, {
    channel: 'chromium', headless: true, viewport: { width: 1920, height: 1080 },
    args: [`--disable-extensions-except=${extension}`, `--load-extension=${extension}`],
  });
  context.setDefaultTimeout(12_000);
  const worker = context.serviceWorkers()[0] ?? await context.waitForEvent('serviceworker');
  await worker.evaluate(() => {
    globalThis.__cloudApiCalls = 0;
    const area = chrome.storage.sync;
    for (const method of ['get', 'set', 'remove', 'clear', 'getBytesInUse', 'setAccessLevel']) {
      const blocked = () => { globalThis.__cloudApiCalls++; throw new Error('Cloud storage access is forbidden in this test.'); };
      area[method] = blocked;
      if (area[method] !== blocked) throw new Error('Could not install the cloud storage audit trap.');
    }
  });
  const extensionId = new URL(worker.url()).host;
  const ui = await context.newPage();
  const errors = [];
  ui.on('pageerror', () => errors.push('pageerror'));
  await ui.goto(`chrome-extension://${extensionId}/popup.html`);
  await ui.locator('#empty').waitFor({ state: 'visible' });
  const call = async (type, data = {}) => {
    const response = await ui.evaluate(message => chrome.runtime.sendMessage(message), { type, ...data });
    verify(response?.ok, `Extension operation failed: ${type}`); return response.data;
  };
  for (const name of ['测试', '空分组']) {
    await ui.locator('#add-group').click();
    await ui.locator('#group-name').fill(name);
    await ui.getByRole('button', { name: '创建分组', exact: true }).click();
    await ui.getByRole('button', { name: `分组：${name}(0)`, exact: true }).waitFor();
  }
  verify((await call('STATE')).groups.includes('空分组') && (await call('STATE')).vault.accounts.length === 0, 'Empty group creation failed');
  await ui.locator('#add-account').click();
  verify(await ui.getByLabel('TOTP 密钥', { exact: true }).getAttribute('type') === 'text', 'Account editor did not show the TOTP key as text');
  verify(await ui.locator('#account-form [name=pinned]').count() === 0, 'Account editor still has a favorite checkbox');
  await ui.locator('[name=issuer]').fill('Local fixture');
  await ui.locator('[name=username]').fill('alice@example.com');
  await ui.locator('[name=secret]').fill(SECRET);
  await ui.locator('[name=domains]').fill('127.0.0.1');
  await ui.locator('[name=folder]').selectOption('测试');
  await ui.locator('[name=labels]').fill('RFC, 自动填充');
  await ui.getByRole('button', { name: '保存账号', exact: true }).click();
  await ui.locator('.account').waitFor();
  await ui.waitForFunction(() => /^\d{3} \d{3}$/.test(document.querySelector('.code')?.textContent ?? ''));
  verify((await call('STATE')).vault.accounts.length === 1, 'Account save did not persist');
  await ui.locator('.pin').click();
  await ui.waitForFunction(() => document.querySelector('.pin')?.classList.contains('active'));
  await ui.getByRole('button', { name: '编辑 Local fixture', exact: true }).click();
  await ui.locator('[name=labels]').fill('RFC, 自动填充, 编辑测试');
  await ui.getByRole('button', { name: '保存账号', exact: true }).click();
  await ui.locator('.tag').filter({ hasText: '编辑测试' }).waitFor();
  verify((await call('STATE')).vault.accounts[0].pinned, 'Saving account edits removed its favorite status');
  await ui.locator('#search').fill('no-such-account');
  await ui.locator('#empty').waitFor({ state: 'visible' });
  await ui.locator('#search').fill('');
  await ui.locator('.account').waitFor();
  verify(await ui.getByRole('button', { name: '全部(1)', exact: true }).isVisible(), 'All-account count missing');
  verify(await ui.getByRole('button', { name: '★ 收藏(1)', exact: true }).isVisible(), 'Favorite count did not update after pinning');
  verify(await ui.locator('.header-actions #add-account').count() === 1 && await ui.locator('#accounts-view h2, #count, .privacy-end').count() === 0, 'Account header was not compacted');
  verify((await ui.locator('.privacy').textContent()).includes('没有云，不同步'), 'Local-only header copy missing');
  verify(await ui.locator('.account-actions button').count() === 1, 'Per-account delete button remains');
  checks.push('actual MV3 worker + account CRUD UI, search, labels, favorite counts and compact header');
  await ui.reload();
  await ui.getByRole('button', { name: '全部(1)', exact: true }).waitFor();
  await ui.locator('#add-account').click();
  verify(await ui.locator('#account-form [name=folder]').inputValue() === '测试', 'New-account group selection was not remembered across reload');
  await ui.locator('#close-editor').click();
  verify((await ui.locator('.account-group').first().textContent()) === '测试', 'Account group badge missing');
  checks.push('empty groups persist and the new-account group select remembers the last selection across reload');

  const screenshotPage = await context.newPage();
  await screenshotPage.goto(`chrome-extension://${extensionId}/popup.html`);
  await screenshotPage.locator('.account').waitFor();
  await screenshotPage.setViewportSize({ width: 420, height: 800 });
  await screenshotPage.evaluate(() => new Promise(resolve => requestAnimationFrame(() => requestAnimationFrame(resolve))));
  await screenshotPage.screenshot({ path: `${artifacts}/popup.png`, animations: 'disabled' });
  await screenshotPage.close();

  await call('REGISTER');
  const registrations = await worker.evaluate(() => chrome.scripting.getRegisteredContentScripts());
  verify(registrations.some(x => x.matches.includes('http://127.0.0.1/*')), 'Granted site was not registered');
  const login = await context.newPage();
  const original = (await call('STATE')).vault.accounts[0];
  const shortPeriod = { ...original, period: 8 };
  await call('SAVE', { account: shortPeriod });
  await login.goto(`${address}/login`);
  await login.waitForFunction(() => /^\d{6}$/.test(document.querySelector('#otp').value), { timeout: 12_000 });
  const expected = await generateTOTP(shortPeriod);
  const otp = login.locator('#otp');
  verify(await otp.inputValue() === expected, 'Autofill produced an unexpected TOTP');
  const originalColor = 'rgb(246, 238, 219)';
  const highlighted = await otp.evaluate(async (input, color) => {
    const [animation] = input.getAnimations();
    if (animation?.effect.getTiming().duration !== 3000 || getComputedStyle(input).backgroundColor === color) return false;
    await animation.finished;
    return getComputedStyle(input).backgroundColor === color;
  }, originalColor);
  verify(highlighted, 'Initial fill did not highlight for three seconds and restore the site background');
  await login.waitForFunction(first => document.querySelector('#otp').value !== first, expected);
  verify(await otp.inputValue() === await generateTOTP(shortPeriod), 'Refresh did not use the new period');
  verify(await otp.evaluate(input => input.getAnimations().length === 1), 'Missing highlight on refresh');
  checks.push('exact-host/username autofill, period refresh and three-second highlight with background restoration');
  await otp.fill('123');
  await login.waitForTimeout(1700);
  verify(await otp.inputValue() === '123', 'Autofill overwrote manual input');
  await otp.clear();
  await login.waitForTimeout(8000);
  verify(await otp.inputValue() === '', 'Cleared OTP was refilled in the next period');
  checks.push('manual input and clearing stop automatic refresh');

  await login.goto(`${address}/wrong`);
  await login.waitForTimeout(1800);
  verify((await login.locator('#otp').inputValue()) === '', 'Wrong username was filled');
  await login.goto(`${address}/split`);
  await login.waitForFunction(() => [...document.querySelectorAll('fieldset input')].every(x => /^\d$/.test(x.value)), { timeout: 12_000 });
  const digits = login.locator('fieldset input');
  verify(await digits.evaluateAll(inputs => inputs.every(input => input.getAnimations().length === 1)), 'Split OTP highlight missing');
  const firstCode = await digits.evaluateAll(inputs => inputs.map(input => input.value).join(''));
  await login.waitForFunction(first => [...document.querySelectorAll('fieldset input')].map(x => x.value).join('') !== first, firstCode);
  const refreshed = await digits.evaluateAll(inputs => inputs.map(input => input.value).join(''));
  verify(refreshed === await generateTOTP(shortPeriod), 'Split OTP refresh did not update all digits');
  await digits.first().clear();
  await digits.first().fill(refreshed[0]);
  await login.waitForTimeout(9000);
  verify(await digits.evaluateAll(inputs => inputs.map(input => input.value).join('')) === refreshed, 'Editing one digit did not stop group refresh');
  await call('SAVE', { account: original });
  checks.push('wrong-username rejection, six-field highlight and refresh, stop after a manual edit even if the digit is restored');

  await login.goto(`${address}/step1`);
  await login.locator('[name=username]').fill('alice@example.com');
  await login.getByRole('button', { name: 'Next' }).click();
  await login.waitForFunction(() => /^\d{6}$/.test(document.querySelector('#otp')?.value ?? ''), { timeout: 12_000 });
  checks.push('same-origin multi-step login username memory');

  await login.goto(`${address}/dynamic`);
  await login.locator('#reveal').click();
  await login.waitForFunction(() => /^\d{6}$/.test(document.querySelector('#otp')?.value ?? ''), { timeout: 12_000 });
  checks.push('MutationObserver detects dynamically inserted OTP fields');

  await call('SETTINGS', { autofill: false });
  await login.goto(`${address}/login`);
  await login.waitForTimeout(1800);
  verify((await login.locator('#otp').inputValue()) === '', 'Disabled autofill still filled');
  await call('SETTINGS', { autofill: true });
  await login.waitForFunction(() => /^\d{6}$/.test(document.querySelector('#otp').value), { timeout: 12_000 });
  checks.push('autofill switch takes effect in an existing page');

  await ui.bringToFront();
  await ui.getByRole('button', { name: '导入', exact: true }).click();
  // Stub only the clipboard/permission boundary, without touching the OS clipboard.
  await ui.evaluate(text => {
    const descriptor = Object.getOwnPropertyDescriptor(navigator, 'clipboard');
    const originalRequest = chrome.permissions.request;
    globalThis.__pasteMode = 'denied'; globalThis.__clipboardReads = 0;
    chrome.permissions.request = async options => {
      if (options.permissions?.join() !== 'clipboardRead') throw new Error('Unexpected permission request');
      return globalThis.__pasteMode !== 'denied';
    };
    Object.defineProperty(navigator, 'clipboard', { configurable: true, value: {
      readText: async () => {
        globalThis.__clipboardReads++;
        if (globalThis.__pasteMode === 'failed') throw new DOMException('Public fixture failure', 'NotAllowedError');
        return globalThis.__pasteMode === 'empty' ? '' : text;
      },
    } });
    globalThis.__restoreClipboard = () => {
      chrome.permissions.request = originalRequest;
      if (descriptor) Object.defineProperty(navigator, 'clipboard', descriptor);
      else delete navigator.clipboard;
    };
  }, otpURI.toString());
  await ui.locator('#import-text').fill('public-existing-text');
  await ui.locator('#paste-import').click();
  await ui.waitForFunction(() => !document.querySelector('#paste-import').disabled);
  verify(await ui.locator('#import-text').inputValue() === 'public-existing-text', 'Denied clipboard access changed the input');
  verify(await ui.evaluate(() => globalThis.__clipboardReads) === 0, 'Clipboard read occurred without permission');
  for (const mode of ['empty', 'failed']) {
    await ui.evaluate(mode => { globalThis.__pasteMode = mode; }, mode);
    await ui.locator('#paste-import').click();
    await ui.waitForFunction(() => !document.querySelector('#paste-import').disabled);
    verify(await ui.locator('#import-text').inputValue() === 'public-existing-text', 'Failed or empty clipboard read changed the input');
  }
  await ui.evaluate(() => { globalThis.__pasteMode = 'text'; });
  await ui.locator('#paste-import').click();
  await ui.waitForFunction(() => document.querySelector('#import-text').value.startsWith('otpauth://'));
  verify(await ui.locator('#import-text').inputValue() === otpURI.toString(), 'Paste button did not fill the clipboard text exactly');
  verify((await call('STATE')).vault.accounts.length === 1 && await ui.locator('#import-preview').isHidden(), 'Paste button parsed or saved an account automatically');
  await ui.evaluate(() => globalThis.__restoreClipboard());
  checks.push('text paste button fills input only after permission; denied, empty and failed reads preserve input (stubbed clipboard boundary)');

  await ui.locator('#parse-import').click();
  await ui.locator('#import-preview').waitFor({ state: 'visible' });
  verify(await ui.locator('#import-accounts li').count() === 1, 'TOTP link did not produce an import preview');
  verify((await ui.locator('#import-accounts').textContent()).includes('MyAdmin') && (await ui.locator('#import-accounts').textContent()).includes('admin'), 'TOTP issuer or username was parsed incorrectly');
  await ui.locator('#import-folder').fill('链接测试');
  await ui.locator('#import-domains').fill('127.0.0.1');
  await ui.locator('#confirm-import').click();
  await ui.getByRole('button', { name: '\u5168\u90e8(2)', exact: true }).waitFor();
  const linked = (await call('STATE')).vault.accounts.find(x => x.username === 'admin');
  verify(linked?.issuer === 'MyAdmin' && linked.domains.includes('127.0.0.1') && linked.folder === '链接测试', 'TOTP link did not preserve account and site metadata');
  checks.push('otpauth totp issuer:username link input, preview, confirmation, and persisted account');

  await ui.getByRole('button', { name: '导入', exact: true }).click();
  await ui.locator('#import-text').fill(migrationURIs[0]);
  await ui.locator('#parse-import').click();
  await ui.waitForFunction(() => document.querySelector('#batch-status').textContent.includes('1 / 2'));
  verify(await ui.locator('#confirm-import').isDisabled(), 'Partial Google migration was allowed to import');
  await ui.locator('#import-text').fill(migrationURIs[1]);
  await ui.locator('#parse-import').click();
  await ui.waitForFunction(() => document.querySelector('#batch-status').textContent.includes('2 / 2'));
  verify(await ui.locator('#confirm-import').isEnabled(), 'Complete Google migration remained blocked');
  await ui.locator('#confirm-import').click();
  await ui.getByRole('button', { name: '\u5168\u90e8(4)', exact: true }).waitFor();
  checks.push('Google migration text-link batch waits for all parts and imports all accounts');

  const imageURI = username => {
    const uri = new URL(otpURI); uri.pathname = `/Image fixture:${username}`;
    uri.searchParams.set('issuer', 'Image fixture');
    uri.searchParams.set('digits', '8');
    return uri.toString();
  };
  const uploadedPNG = await QRCode.toBuffer(imageURI('upload@example.invalid'), { width: 640, color: { light: '#00000000' } });
  await ui.getByRole('button', { name: '导入', exact: true }).click();
  await ui.locator('#qr-files').setInputFiles({ name: 'transparent-qr.png', mimeType: 'image/png', buffer: uploadedPNG });
  await ui.waitForFunction(() => document.querySelector('#image-status').textContent.includes('图片已读取'));
  verify((await ui.locator('#import-accounts').textContent()).includes('upload@example.invalid'), 'Uploaded transparent QR did not decode');
  verify((await call('STATE')).vault.accounts.length === 4, 'Image upload saved accounts before confirmation');
  await ui.locator('#confirm-import').click();
  await ui.getByRole('button', { name: '\u5168\u90e8(5)', exact: true }).waitFor();
  checks.push('local image upload decodes transparent QR, previews metadata, and saves only after confirmation');

  // Dispatch a clipboard event in the isolated browser; never read or change the OS clipboard.
  const pastedPNG = await QRCode.toBuffer(imageURI('paste@example.invalid'), { width: 480 });
  const pasteImage = async (bytes, embedded = false) => ui.evaluate(async ({ bytes, embedded }) => {
    let file = new File([new Uint8Array(bytes)], 'clipboard.png', { type: 'image/png' });
    if (embedded) {
      const bitmap = await createImageBitmap(file), canvas = document.createElement('canvas');
      canvas.width = 1100; canvas.height = 800;
      const ctx = canvas.getContext('2d'); ctx.fillStyle = '#eee'; ctx.fillRect(0, 0, 1100, 800);
      ctx.fillStyle = '#222'; ctx.font = '24px sans-serif'; ctx.fillText('Public QR image fixture', 60, 60);
      ctx.drawImage(bitmap, 310, 180); bitmap.close();
      const blob = await new Promise(resolve => canvas.toBlob(resolve, 'image/png'));
      file = new File([blob], 'clipboard-screenshot.png', { type: 'image/png' });
    }
    const data = new DataTransfer(); data.items.add(file);
    const event = new ClipboardEvent('paste', { clipboardData: data, bubbles: true, cancelable: true });
    document.querySelector('#image-paste').dispatchEvent(event);
    return event.defaultPrevented;
  }, { bytes: [...bytes], embedded });
  verify(!await pasteImage(pastedPNG), 'Image paste was intercepted outside the import view');
  await ui.getByRole('button', { name: '导入', exact: true }).click();
  await ui.screenshot({ path: `${artifacts}/image-import-desktop.png`, animations: 'disabled' });
  const narrow = await context.newPage();
  await narrow.setViewportSize({ width: 420, height: 800 });
  await narrow.goto(`chrome-extension://${extensionId}/popup.html`);
  await narrow.getByRole('button', { name: '导入', exact: true }).click();
  await narrow.screenshot({ path: `${artifacts}/image-import-popup.png`, fullPage: true, animations: 'disabled' });
  await narrow.close();
  verify(await pasteImage(pastedPNG, true), 'Clipboard image was not intercepted in the import view');
  await ui.waitForFunction(() => document.querySelector('#import-accounts').textContent.includes('paste@example.invalid'));
  verify((await call('STATE')).vault.accounts.length === 5, 'Pasted image saved accounts before confirmation');
  await ui.locator('#confirm-import').click();
  await ui.getByRole('button', { name: '\u5168\u90e8(6)', exact: true }).waitFor();
  verify((await call('STATE')).vault.accounts.some(x => x.username === 'paste@example.invalid'), 'Pasted QR account did not persist');
  checks.push('image paste event decodes QR embedded in a larger image; import view only and explicit confirmation');

  await ui.getByRole('button', { name: '导入', exact: true }).click();
  verify(await ui.evaluate(() => {
    const data = new DataTransfer(); data.setData('text/plain', 'public-text');
    const event = new ClipboardEvent('paste', { clipboardData: data, bubbles: true, cancelable: true });
    document.querySelector('#import-text').dispatchEvent(event); return !event.defaultPrevented;
  }), 'Text-only paste was intercepted');
  const migrationPNGs = await Promise.all(migrationURIs.map(uri => QRCode.toBuffer(uri, { width: 640 })));
  await ui.locator('#qr-files').setInputFiles(migrationPNGs.map((buffer, index) => ({ name: `migration-${index}.png`, mimeType: 'image/png', buffer })));
  await ui.waitForFunction(() => document.querySelector('#batch-status').textContent.includes('2 / 2'));
  verify(await ui.locator('#confirm-import').isEnabled(), 'Multiple migration image files did not complete their batch');
  verify(await ui.locator('#import-accounts li').count() === 2, 'Migration QR image accounts missing');
  await ui.locator('#clear-import').click();
  const unsupportedPNG = await QRCode.toBuffer('https://example.invalid/public-fixture', { width: 480 });
  await ui.locator('#qr-files').setInputFiles({ name: 'unsupported.png', mimeType: 'image/png', buffer: unsupportedPNG });
  await ui.waitForFunction(() => document.querySelector('#image-status').textContent.includes('未找到 TOTP'));
  verify((await call('STATE')).vault.accounts.length === 6 && await ui.locator('#import-preview').isHidden(), 'Unsupported QR changed the vault or preview');
  await ui.locator('#qr-files').setInputFiles({ name: 'broken.png', mimeType: 'image/png', buffer: Buffer.from('public invalid image fixture') });
  await ui.waitForFunction(() => document.querySelector('#image-status').textContent.includes('操作失败'));
  verify(await ui.locator('#qr-files').isEnabled(), 'Image controls stayed disabled after a decode failure');
  checks.push('multiple Google migration images, ordinary text paste, unsupported QR and corrupt-image rejection');

  await ui.getByRole('button', { name: '账号', exact: true }).click();
  await ui.locator('#add-group').click(); await ui.locator('#group-name').fill('批量组');
  await ui.getByRole('button', { name: '创建分组', exact: true }).click();
  await ui.getByRole('button', { name: '分组：批量组(0)', exact: true }).waitFor();
  const groupBefore = (await call('STATE')).vault.accounts;
  for (const message of [
    { type: 'GROUP_MANY', ids: [], folder: '批量组' },
    { type: 'GROUP_MANY', ids: [groupBefore[0].id, null], folder: '批量组' },
    { type: 'GROUP_MANY', ids: [groupBefore[0].id], folder: 'public-unknown-group' },
    { type: 'ADD_GROUP', name: '   ' },
  ]) {
    const reply = await ui.evaluate(message => chrome.runtime.sendMessage(message), message);
    verify(reply?.ok === false, 'Invalid group command was accepted');
  }
  verify(JSON.stringify((await call('STATE')).vault.accounts) === JSON.stringify(groupBefore), 'Invalid grouping command mutated accounts');
  await ui.locator('#group-menu summary').click(); await ui.locator('#bulk-group').click();
  verify(await ui.locator('#bulk-group-bar').isVisible() && await ui.locator('#apply-group').isDisabled(), 'Batch group menu did not expose an empty selection state');
  await ui.getByRole('checkbox', { name: '选择 Image fixture upload@example.invalid', exact: true }).check();
  await ui.locator('#cancel-group').click();
  verify(await ui.locator('.select-account').count() === 0 && JSON.stringify((await call('STATE')).vault.accounts) === JSON.stringify(groupBefore), 'Cancel group mode changed account data');
  await ui.locator('#group-menu summary').click(); await ui.locator('#bulk-group').click();
  await ui.getByRole('checkbox', { name: '选择 Image fixture upload@example.invalid', exact: true }).check();
  await ui.locator('#search').fill('paste@example.invalid');
  await ui.getByRole('checkbox', { name: '选择 Image fixture paste@example.invalid', exact: true }).check();
  verify(await ui.locator('#apply-group').textContent() === '应用(2)', 'Batch grouping selection count incorrect');
  await ui.locator('#bulk-group-select').selectOption('批量组');
  await ui.locator('#apply-group').click(); await ui.waitForFunction(() => !document.querySelector('#apply-group').disabled); await ui.locator('#search').fill('');
  await ui.waitForFunction(() => document.querySelector('#bulk-group-bar').hidden);
  const groupAfter = (await call('STATE')).vault.accounts;
  verify(groupAfter.every(account => {
    const before = groupBefore.find(x => x.id === account.id);
    const selected = ['upload@example.invalid', 'paste@example.invalid'].includes(account.username);
    return account.folder === (selected ? '批量组' : before.folder) && JSON.stringify({ ...account, folder: before.folder }) === JSON.stringify(before);
  }), 'Batch grouping changed the wrong accounts or TOTP data');
  const batchGroup = ui.getByRole('button', { name: '分组：批量组(2)', exact: true });
  verify(await batchGroup.textContent() === '批量组(2)', 'Group count did not reflect both moved accounts');
  await batchGroup.click();
  await ui.waitForFunction(() => document.querySelectorAll('.account').length === 2);
  await ui.reload();
  await batchGroup.waitFor();
  verify(await batchGroup.evaluate(node => node.classList.contains('selected')), 'Reopening did not restore the selected group');
  verify(await ui.locator('.account').count() === 2 && (await ui.locator('.account-group').allTextContents()).every(x => x === '批量组'), 'Group filter or right-hand group badges incorrect');
  await ui.locator('#add-account').click();
  verify(await ui.locator('#account-form [name=folder]').inputValue() === '测试', 'List filter changed the new-account group default');
  await ui.locator('#close-editor').click();
  for (const [label, count] of [['★ 收藏(1)', 1], ['全部(6)', 6]]) {
    await ui.getByRole('button', { name: label, exact: true }).click();
    await ui.locator('#folders .selected').filter({ hasText: label }).waitFor();
    await ui.reload();
    await ui.locator('#folders .selected').waitFor();
    verify(await ui.locator('#folders .selected').textContent() === label && await ui.locator('.account').count() === count, 'Reopening did not restore the selected account filter');
  }
  checks.push('group, favorites and all filters persist independently of the new-account group default');
  await ui.locator('#group-menu summary').click(); await ui.locator('#bulk-group').click();
  await ui.getByRole('checkbox', { name: '选择 Image fixture upload@example.invalid', exact: true }).check();
  await ui.locator('#bulk-group-select').selectOption(''); await ui.locator('#apply-group').click(); await ui.waitForFunction(() => !document.querySelector('#apply-group').disabled);
  await ui.waitForFunction(() => document.querySelector('#bulk-group-bar').hidden);
  await ui.getByRole('button', { name: '分组：批量组(1)', exact: true }).waitFor();
  const uploadedCard = ui.locator('.account').filter({ hasText: 'upload@example.invalid' });
  verify(await uploadedCard.locator('.account-group').textContent() === '未分组', 'Batch grouping could not clear an account group');
  await uploadedCard.getByRole('button', { name: '编辑 Image fixture', exact: true }).click();
  verify(await ui.locator('#account-form [name=folder]').inputValue() === '', 'Editing an ungrouped account used the new-account default');
  await ui.locator('#account-form [name=folder]').selectOption('批量组');
  await ui.getByRole('button', { name: '保存账号', exact: true }).click();
  await ui.locator('#account-dialog').waitFor({ state: 'hidden' });
  await ui.locator('#group-menu summary').click(); await ui.locator('#bulk-group').click();
  await ui.getByRole('checkbox', { name: '选择 Image fixture upload@example.invalid', exact: true }).check();
  await ui.locator('#delete-accounts').click();
  verify(await ui.locator('#bulk-group-bar').isHidden() && await ui.locator('.select-account:checked').count() === 0, 'Grouping and deletion shared a selection');
  await ui.locator('#delete-accounts').click();
  checks.push('group menu, selection cancellation, filtered batch moves, ungrouping, per-account editing and exclusive deletion mode');

  const encrypted = await call('BACKUP', { passphrase: PASSWORD });
  verify(!JSON.stringify(encrypted).includes(SECRET), 'Backup leaked a plaintext secret');
  const before = (await call('STATE')).vault.accounts.length;
  const bad = await ui.evaluate(async ({ encrypted, PASSWORD }) => chrome.runtime.sendMessage({ type: 'RESTORE', envelope: encrypted, passphrase: PASSWORD + 'wrong' }), { encrypted, PASSWORD });
  verify(!bad.ok, 'Wrong backup password was accepted');
  verify((await call('STATE')).vault.accounts.length === before, 'Failed restore mutated the vault');
  const id = (await call('STATE')).vault.accounts.find(x => x.username === 'admin').id;
  await call('DELETE', { id });
  verify((await call('RESTORE', { envelope: encrypted, passphrase: PASSWORD })).added === 1, 'Restore failed to merge missing account');
  await ui.getByRole('button', { name: '本地备份', exact: true }).click();
  await ui.locator('#backup-passphrase').fill(PASSWORD);
  await ui.locator('#backup-confirm').fill(PASSWORD);
  const downloaded = ui.waitForEvent('download');
  await ui.locator('#export-backup').click();
  const download = await downloaded;
  const file = await download.path();
  const exported = JSON.parse(await readFile(file, 'utf8'));
  verify(exported.format === 'local-authenticator' && !JSON.stringify(exported).includes(SECRET), 'Backup download is not encrypted');
  checks.push('encrypted backup file download, bad-password rejection, merge restore');
  await worker.evaluate(() => chrome.storage.local.remove('vault'));
  verify((await call('STATE')).vault.accounts.length === 0 && (await call('STATE')).groups.length === 0, 'Isolated backup restore fixture did not clear');
  verify((await call('RESTORE', { envelope: exported, passphrase: PASSWORD })).added === 6, 'Group backup failed to restore accounts');
  verify((await call('STATE')).groups.includes('空分组') && (await call('STATE')).groups.includes('批量组'), 'Restore lost empty or populated groups');
  await ui.reload(); await ui.getByRole('button', { name: '全部(6)', exact: true }).waitFor();
  await ui.locator('#add-account').click();
  verify(await ui.locator('#account-form [name=folder]').inputValue() === '批量组', 'Last selected group did not persist after backup restore and reload');
  await ui.locator('#close-editor').click();
  checks.push('local encrypted backup restores populated and empty groups into a fresh isolated vault');


  await ui.getByRole('button', { name: '账号', exact: true }).click();
  await ui.locator('.account').filter({ hasText: 'upload@example.invalid' }).locator('.pin').click();
  await ui.getByRole('button', { name: '★ 收藏(2)', exact: true }).waitFor();
  const bulkBefore = (await call('STATE')).vault.accounts;
  for (const ids of [[], 'invalid', [bulkBefore[0].id, null]]) {
    const reply = await ui.evaluate(ids => chrome.runtime.sendMessage({ type: 'DELETE_MANY', ids }), ids);
    verify(reply?.ok === false && (await call('STATE')).vault.accounts.length === 6, 'Invalid bulk delete mutated the vault');
  }
  await ui.locator('#delete-accounts').click();
  verify(await ui.locator('.select-account').count() === 6 && await ui.locator('#delete-accounts').getAttribute('aria-pressed') === 'true', 'Delete mode did not expose checkboxes');
  verify(await ui.locator('#delete-accounts').textContent() === '删除(0)', 'Zero selection count missing');
  const countdown = await ui.locator('.remaining').first().textContent();
  await ui.waitForFunction(before => document.querySelector('.remaining').textContent !== before, countdown);
  const maskedCodes = await ui.locator('.account .code').allTextContents();
  verify(maskedCodes.length === 6 && maskedCodes.every(code => ['000 000', '0000 0000'].includes(code)), 'Delete mode exposed an account code after a refresh tick');
  verify(maskedCodes.includes('000 000') && maskedCodes.includes('0000 0000'), 'Delete mode did not preserve six- and eight-digit layouts');
  verify(await ui.locator('.account button.code, .account-actions button').count() === 0, 'Delete mode still offers copy or edit');
  await ui.locator('#delete-accounts').click();
  verify(await ui.locator('.select-account').count() === 0 && await ui.locator('#delete-accounts').getAttribute('aria-pressed') === 'false', 'Zero-selection second click did not exit delete mode');
  await ui.waitForFunction(() => [...document.querySelectorAll('button.code')].some(code => /[1-9]/.test(code.textContent)));
  verify(await ui.locator('.account button.code').count() === 6 && await ui.locator('.account-actions button').count() === 6, 'Leaving delete mode did not restore copy and edit');
  await ui.locator('#delete-accounts').click();
  await ui.getByRole('button', { name: '导入', exact: true }).click();
  verify(await ui.locator('#delete-accounts').getAttribute('aria-pressed') === 'false', 'Leaving accounts did not reset delete mode');
  await ui.getByRole('button', { name: '账号', exact: true }).click();
  await ui.locator('#delete-accounts').click();
  await ui.getByRole('checkbox', { name: '选择 Image fixture upload@example.invalid', exact: true }).check();
  verify(await ui.locator('#delete-accounts').textContent() === '删除(1)', 'Selection count did not increment');
  await ui.getByRole('checkbox', { name: '选择 Image fixture upload@example.invalid', exact: true }).uncheck();
  verify(await ui.locator('#delete-accounts').textContent() === '删除(0)', 'Selection count did not decrement');
  await ui.getByRole('checkbox', { name: '选择 Image fixture upload@example.invalid', exact: true }).check();
  await ui.locator('#search').fill('paste@example.invalid');
  await ui.getByRole('checkbox', { name: '选择 Image fixture paste@example.invalid', exact: true }).check();
  verify(await ui.locator('#delete-accounts').textContent() === '删除(2)', 'Selections across search results were lost');
  await ui.locator('#search').fill('');
  const cancelled = ui.waitForEvent('dialog');
  const cancellingClick = ui.locator('#delete-accounts').click();
  const cancelledDialog = await cancelled;
  verify(cancelledDialog.type() === 'confirm' && cancelledDialog.message().includes('2'), 'Bulk delete confirmation count missing');
  await cancelledDialog.dismiss(); await cancellingClick;
  verify((await call('STATE')).vault.accounts.length === 6 && await ui.locator('.select-account:checked').count() === 2, 'Cancelled confirmation deleted accounts or cleared selection');
  await worker.evaluate(() => {
    globalThis.__bulkVaultWrites = 0;
    const original = chrome.storage.local.set;
    chrome.storage.local.set = async data => {
      if (Object.hasOwn(data, 'vault')) globalThis.__bulkVaultWrites++;
      try { return await original.call(chrome.storage.local, data); } catch (error) { globalThis.__bulkStorageError = error.name; throw error; }
    };
    globalThis.__restoreVaultWrites = () => { chrome.storage.local.set = original; };
  });
  const confirming = ui.waitForEvent('dialog');
  const deletingClick = ui.locator('#delete-accounts').click();
  const confirmedDialog = await confirming;
  await confirmedDialog.accept(); await deletingClick;
  await ui.waitForFunction(() => !document.querySelector('#delete-accounts').disabled);
  const deletionCount = (await call('STATE')).vault.accounts.length;
  const deletionDiagnostics = { count: deletionCount, storage: await worker.evaluate(() => ({ writes: globalThis.__bulkVaultWrites, error: globalThis.__bulkStorageError ?? null })), notice: await ui.locator('#toast').textContent() };
  verify(deletionCount === 4, 'Confirmed bulk deletion failed: ' + JSON.stringify(deletionDiagnostics));
  await ui.getByRole('button', { name: '全部(4)', exact: true }).waitFor();
  await ui.getByRole('button', { name: '分组：批量组(0)', exact: true }).waitFor();
  checks.push('group counts update after moving, ungrouping and deleting accounts, including empty groups');
  const bulkAfter = (await call('STATE')).vault.accounts;
  const expectedIds = bulkBefore.filter(x => !['upload@example.invalid', 'paste@example.invalid'].includes(x.username)).map(x => x.id).sort();
  verify(JSON.stringify(bulkAfter.map(x => x.id).sort()) === JSON.stringify(expectedIds), 'Bulk delete removed the wrong accounts');
  verify(await worker.evaluate(() => globalThis.__bulkVaultWrites) === 1, 'Bulk delete did not save the vault atomically');
  await worker.evaluate(() => globalThis.__restoreVaultWrites());
  verify(await ui.locator('.select-account').count() === 0 && await ui.locator('#delete-accounts').getAttribute('aria-pressed') === 'false', 'Successful deletion did not reset selection mode');
  verify(await ui.getByRole('button', { name: '★ 收藏(1)', exact: true }).isVisible(), 'Favorite count did not decrement after deleting a favorite');
  checks.push('bulk selection toggle, zero-selection exit, search persistence, confirmation cancellation and exact atomic deletion');

  verify(await ui.locator('[id*="sync"]').count() === 0, 'Cloud sync controls are still present');
  for (const type of ['SYNC_UNLOCK', 'SYNC_UPLOAD', 'SYNC_DOWNLOAD', 'SYNC_LOCK']) {
    const response = await ui.evaluate(message => chrome.runtime.sendMessage(message), { type, passphrase: PASSWORD });
    verify(response?.ok === false, 'A removed cloud sync command was accepted');
  }
  checks.push('cloud sync controls removed and all legacy sync commands rejected');

  const networkGuard = await ui.evaluate(async url => {
    const violation = new Promise(resolve => addEventListener('securitypolicyviolation', event => resolve(event.effectiveDirective), { once: true }));
    const rejected = await fetch(url, { method: 'POST', body: 'public-network-probe' }).then(() => false, () => true);
    return { rejected, directive: rejected ? await violation : null };
  }, `${address}/privacy-probe`);
  verify(networkGuard.rejected && networkGuard.directive === 'connect-src' && privacyProbeRequests === 0, 'Extension CSP allowed a network POST');
  checks.push('connect-src none blocks an extension-page network POST before reaching the server');

  verify(!manifest.permissions.includes('contextMenus'), 'QR context-menu permission is still present');
  const captureReply = await ui.evaluate(() => chrome.runtime.sendMessage({ type: 'CAPTURE', token: 'removed-fixture' }));
  verify(captureReply?.ok === false, 'Removed screenshot import message was accepted');
  verify(!manifest.permissions.includes('clipboardRead'), 'Clipboard read permission was made mandatory');
  verify(manifest.optional_permissions.includes('clipboardRead'), 'Paste button lacks its optional clipboard permission');
  checks.push('clipboardRead remains optional, no context-menu permission; removed page capture command rejected');

  // A content script cannot read local secrets or invoke privileged UI actions.
  await login.goto(`${address}/login`);
  const security = await worker.evaluate(async () => {
    const tabs = await chrome.tabs.query({ url: 'http://127.0.0.1/*' });
    const [result] = await chrome.scripting.executeScript({ target: { tabId: tabs[0].id }, func: async () => {
      let blocked = false;
      try { await chrome.storage.local.get('vault'); } catch { blocked = true; }
      const privileged = await chrome.runtime.sendMessage({ type: 'BACKUP', passphrase: 'public-e2e-passphrase-only' }).catch(() => null);
      const bulkDelete = await chrome.runtime.sendMessage({ type: 'DELETE_MANY', ids: ['public-content-fixture'] }).catch(() => null);
      const grouping = await chrome.runtime.sendMessage({ type: 'GROUP_MANY', ids: ['public-content-fixture'], folder: '' }).catch(() => null);
      const addGroup = await chrome.runtime.sendMessage({ type: 'ADD_GROUP', name: 'public-denied-group' }).catch(() => null);
      return { blocked, privileged: Boolean(privileged?.ok), bulkDelete: Boolean(bulkDelete?.ok), grouping: Boolean(grouping?.ok), addGroup: Boolean(addGroup?.ok) };
    } });
    return result.result;
  });
  verify(security.blocked && !security.privileged && !security.bulkDelete && !security.grouping && !security.addGroup, 'Untrusted content obtained privileged vault access');
  verify(errors.length === 0, 'Extension UI raised a page error');
  verify(await worker.evaluate(() => globalThis.__cloudApiCalls) === 0, 'Runtime touched Chrome cloud storage');
  checks.push('content storage isolation and privileged-message rejection');
  checks.push('account operations, image/link import, encrypted export/restore, and removed commands never access cloud storage');
  await writeFile(`${artifacts}/e2e-results.json`, JSON.stringify({ passed: true, checks, scope: 'isolated headless Chromium, public synthetic data; local fixture host pre-granted only in test copy; synthetic image paste events and stubbed text clipboard/permission boundary, no OS clipboard access, real account or native host-permission dialog' }, null, 2));
  console.log(`Passed ${checks.length} extension E2E checks. Evidence: artifacts/e2e-results.json`);
} finally {
  if (context) await context.close();
  await new Promise(resolve => server.close(resolve));
  await rm(temporary, { recursive: true, force: true });
}
