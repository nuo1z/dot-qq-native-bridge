document.querySelector('#connect').addEventListener('click', async () => {
  const button = document.querySelector('#connect'), status = document.querySelector('#status');
  button.disabled = true; status.textContent = '正在连接…';
  try {
    const extension = globalThis.browser ?? globalThis.chrome;
    const pairing = new URL(document.querySelector('#pair').value.trim());
    if (pairing.protocol !== 'http:' || pairing.hostname !== '127.0.0.1' || !pairing.port || pairing.username || pairing.password || pairing.pathname !== '/' || pairing.search || !/^#[A-Za-z0-9_-]{43}$/.test(pairing.hash)) throw Error();
    // Firefox MV3 may require an explicit host grant. Keep this inside the click.
    const granted = await extension.permissions.request({ origins: ['https://chatgpt.com/*', 'http://127.0.0.1/*'] });
    if (!granted) throw Error();
    const sessionResponse = await fetch('https://chatgpt.com/api/auth/session', { credentials: 'include', cache: 'no-store', redirect: 'error' });
    if (!sessionResponse.ok) throw Error();
    const session = await sessionResponse.json();
    const cookies = await extension.cookies.getAll({ url: 'https://chatgpt.com/' });
    const parts = cookies.filter(c => /^__Secure-next-auth\.session-token(?:\.\d+)?$/.test(c.name));
    const exact = parts.find(c => c.name === '__Secure-next-auth.session-token');
    const sessionToken = session.sessionToken || exact?.value || parts.sort((a,b) => Number(a.name.split('.').at(-1)) - Number(b.name.split('.').at(-1))).map(c => c.value).join('');
    if (!session.accessToken || !sessionToken) throw Error();
    const response = await fetch(pairing.origin + '/credentials', {
      method: 'POST', redirect: 'error',
      headers: { 'Content-Type': 'application/json', 'X-Dot-Bridge-Token': pairing.hash.slice(1) },
      body: JSON.stringify({ access_token: session.accessToken, session_token: sessionToken })
    });
    if (!response.ok) throw Error();
    document.querySelector('#pair').value = '';
    status.textContent = '已保存到本机私有文件。可以移除此扩展；下一步由桥接程序验证账号和 dot。';
  } catch { status.textContent = '连接未完成。请确认已登录、配对地址仍有效，并允许扩展连接本机。没有自动重试。'; button.disabled = false; }
});
