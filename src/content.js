(() => {
  if (globalThis.__localAuthenticator) return;
  globalThis.__localAuthenticator = true;
  let busy = false, timer, refreshTimer;
  const filled = new WeakMap();
  const visible = input => !input.disabled && !input.readOnly && input.type !== 'hidden' && input.getClientRects().length > 0 && getComputedStyle(input).visibility !== 'hidden';
  const usernameInputs = () => [...document.querySelectorAll('input')].filter(input => /^(email|text|search|tel)$/.test(input.type) && (/username|email/i.test(`${input.autocomplete} ${input.name} ${input.id}`) || input.type === 'email'));
  function usernames() {
    const inputs = usernameInputs().map(x => x.value.trim()).filter(Boolean);
    if (inputs.length) return inputs;
    return [...document.querySelectorAll('[data-username], [data-email], [class*="email"], [id*="email"]')].map(x => x.getAttribute('data-username') || x.getAttribute('data-email') || x.textContent?.trim()).filter(x => x && x.length < 200 && !/\s/.test(x));
  }
  function remember() {
    const username = usernameInputs().find(x => x.value.trim())?.value.trim();
    if (username) void chrome.runtime.sendMessage({ type: 'REMEMBER_USER', username }).catch(() => {});
  }
  function fields() {
    const inputs = [...document.querySelectorAll('input')].filter(x => visible(x) && ['text', 'tel', 'number', 'password'].includes(x.type));
    const otp = inputs.filter(x => x.autocomplete === 'one-time-code' || (!/password|username|email|phone|search/i.test(`${x.name} ${x.id}`) && /(?:otp|totp|mfa|2fa|verification.?code|auth.?code|security.?code|验证码|动态码)/i.test(`${x.name} ${x.id} ${x.placeholder} ${x.getAttribute('aria-label')} ${[...(x.labels ?? [])].map(y => y.textContent).join(' ')}`)));
    const single = otp.find(x => x.maxLength !== 1);
    if (single) return [single];
    // Group split fields within their immediate container; do not combine forms.
    for (const first of inputs.filter(x => x.maxLength === 1)) {
      const group = inputs.filter(x => x.maxLength === 1 && x.parentElement === first.parentElement);
      if ([6, 8].includes(group.length) && (group.some(x => otp.includes(x)) || group.every(x => x.inputMode === 'numeric'))) return group;
    }
    return [];
  }
  function setValue(input, value) {
    Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value').set.call(input, value);
    input.dispatchEvent(new Event('input', { bubbles: true }));
    input.dispatchEvent(new Event('change', { bubbles: true }));
    const tint = `color-mix(in srgb, ${getComputedStyle(input).backgroundColor} 65%, #34d399)`;
    input.animate({ backgroundColor: [tint, tint] }, 3000);
  }
  async function scan() {
    if (busy || document.visibilityState === 'hidden') return;
    const targets = fields();
    if (!targets.length) return;
    const previous = filled.get(targets[0]);
    if (previous && Date.now() < previous.expiresAt) return;
    // All digits of a split field must still belong to the same untouched fill.
    const unchanged = () => !previous?.edited && targets.every(input => filled.get(input) === previous)
      && targets.map(input => input.value).join('') === (previous?.code ?? '');
    if (!unchanged()) return;
    busy = true;
    try {
      const response = await chrome.runtime.sendMessage({ type: 'GET_CODE', usernames: usernames() });
      const next = response?.ok && response.data;
      if (!next || !unchanged() || targets.some(input => !input.isConnected || !visible(input))) return;
      const single = targets.length === 1;
      if (single ? targets[0].maxLength > 0 && targets[0].maxLength < next.code.length : targets.length !== next.code.length) return;
      targets.forEach((input, i) => {
        filled.set(input, next);
        if (next.code !== previous?.code) setValue(input, single ? next.code : next.code[i]);
      });
      clearTimeout(refreshTimer);
      refreshTimer = setTimeout(scan, next.expiresAt - Date.now());
    } catch { /* Extension reload or removed permission; leave the form untouched. */ }
    finally { busy = false; }
  }
  document.addEventListener('input', event => {
    const previous = filled.get(event.target);
    if (event.isTrusted && previous) previous.edited = true;
    remember();
  }, true);
  document.addEventListener('visibilitychange', scan);
  document.addEventListener('change', remember, true);
  document.addEventListener('submit', remember, true);
  new MutationObserver(() => { clearTimeout(timer); timer = setTimeout(scan, 180); }).observe(document.documentElement, { subtree: true, childList: true, attributes: true, attributeFilter: ['type', 'autocomplete', 'class', 'style', 'hidden'] });
  setInterval(scan, 1500);
  remember(); void scan();
})();
