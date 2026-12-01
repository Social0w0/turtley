const { test, before, after } = require('node:test');
const assert = require('node:assert/strict');
const { Store } = require('../server/db');
const { createApp } = require('../server/app');
const { seed } = require('../server/seed');

// 카카오 서버 대신 쓰는 가짜 fetch
const calls = [];
const fakeFetch = async (url, opts = {}) => {
  calls.push({ url, opts });
  const json = d => ({ ok: true, status: 200, json: async () => d });
  if (url.startsWith('https://kauth.kakao.com/oauth/token')) {
    const b = new URLSearchParams(String(opts.body));
    if (b.get('code') !== 'good' || b.get('client_secret') !== 'sec') return { ok: false, status: 401, json: async () => ({ error: 'invalid_client', error_code: 'KOE010' }) };
    return json({ access_token: 'at' });
  }
  if (url.startsWith('https://kapi.kakao.com/v2/user/me')) return json({ id: 42, kakao_account: { profile: { nickname: '거북맘' } } });
  throw new Error('unexpected ' + url);
};

let server, base;
before(async () => {
  const db = new Store(null);
  seed(db);
  server = createApp(db, { kakao: { fetchImpl: fakeFetch, env: { KAKAO_REST_API_KEY: 'rest', KAKAO_CLIENT_SECRET: 'sec' } } }).listen(0);
  await new Promise(r => server.once('listening', r));
  base = `http://127.0.0.1:${server.address().port}`;
});
after(() => server.close());

const get = (path, cookie) => fetch(base + path, { redirect: 'manual', headers: cookie ? { cookie } : {} });

async function start() {
  const r = await get('/auth/kakao');
  assert.equal(r.status, 302);
  const loc = new URL(r.headers.get('location'));
  assert.equal(loc.origin + loc.pathname, 'https://kauth.kakao.com/oauth/authorize');
  assert.equal(loc.searchParams.get('client_id'), 'rest');
  assert.equal(loc.searchParams.get('redirect_uri'), base + '/oauth');
  const cookie = r.headers.get('set-cookie').split(';')[0];
  return { state: loc.searchParams.get('state'), cookie };
}

test('카카오 로그인: 처음엔 계정을 만들고, 다시 오면 같은 계정', async () => {
  const ids = [];
  for (let i = 0; i < 2; i++) {
    const { state, cookie } = await start();
    const r = await get(`/oauth?code=good&state=${state}`, cookie);
    const m = r.headers.get('location').match(/^\/#oauth=(\w+)$/);
    assert.ok(m, r.headers.get('location'));
    const ex = await fetch(base + '/api/auth/oauth', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ code: m[1] }) });
    const { token } = await ex.json();
    // 1회용 코드는 다시 못 써요
    assert.equal((await fetch(base + '/api/auth/oauth', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ code: m[1] }) })).status, 400);
    const s = await (await fetch(base + '/api/state', { headers: { Authorization: 'Bearer ' + token } })).json();
    assert.equal(s.user.name, '거북맘');
    assert.equal(s.user.role, 'parent');
    assert.equal(s.user.via, 'kakao');
    ids.push(s.user.id);
  }
  assert.equal(ids[0], ids[1]);
});

test('카카오 로그인: state 가 다르거나 취소하면 돌려보냄', async () => {
  const { cookie } = await start();
  assert.equal((await get('/oauth?code=good&state=wrong', cookie)).headers.get('location'), '/#oauth-error=state');
  assert.equal((await get('/oauth?error=access_denied')).headers.get('location'), '/#oauth-error=cancel');
  const s2 = await start();
  assert.equal((await get(`/oauth?code=bad&state=${s2.state}`, s2.cookie)).headers.get('location'), '/#oauth-error=kakao-KOE010');
});
