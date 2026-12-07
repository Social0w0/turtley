const { test, before, after } = require('node:test');
const assert = require('node:assert/strict');
const { Store } = require('../server/db');
const { createApp } = require('../server/app');
const { seed } = require('../server/seed');

// 네이버 서버 대신 쓰는 가짜 fetch
const fakeFetch = async (url, opts = {}) => {
  const json = d => ({ ok: true, status: 200, json: async () => d });
  if (url.startsWith('https://nid.naver.com/oauth2.0/token')) {
    const b = new URLSearchParams(String(opts.body));
    if (b.get('code') !== 'good' || b.get('client_secret') !== 'sec' || !b.get('state')) return json({ error: 'invalid_client', error_description: 'bad' });
    return json({ access_token: 'at', token_type: 'bearer' });
  }
  if (url.startsWith('https://openapi.naver.com/v1/nid/me')) {
    assert.equal(opts.headers.Authorization, 'Bearer at');
    return json({ resultcode: '00', message: 'success', response: { id: 'nv-abc', nickname: '거북아빠', email: 'turtle@naver.com' } });
  }
  throw new Error('unexpected ' + url);
};

let server, base;
before(async () => {
  const db = new Store(null);
  seed(db);
  server = createApp(db, {
    kakao: { env: {} },
    naver: { fetchImpl: fakeFetch, env: { NAVER_CLIENT_ID: 'cid', NAVER_CLIENT_SECRET: 'sec' } },
  }).listen(0);
  await new Promise(r => server.once('listening', r));
  base = `http://127.0.0.1:${server.address().port}`;
});
after(() => server.close());

const get = (path, cookie) => fetch(base + path, { redirect: 'manual', headers: cookie ? { cookie } : {} });

async function start() {
  const r = await get('/auth/naver');
  assert.equal(r.status, 302);
  const loc = new URL(r.headers.get('location'));
  assert.equal(loc.origin + loc.pathname, 'https://nid.naver.com/oauth2.0/authorize');
  assert.equal(loc.searchParams.get('client_id'), 'cid');
  assert.equal(loc.searchParams.get('response_type'), 'code');
  assert.equal(loc.searchParams.get('redirect_uri'), base + '/oauth/naver');
  const cookie = r.headers.get('set-cookie').split(';')[0];
  return { state: loc.searchParams.get('state'), cookie };
}

test('네이버 로그인: 처음엔 계정을 만들고, 다시 오면 같은 계정', async () => {
  const ids = [];
  for (let i = 0; i < 2; i++) {
    const { state, cookie } = await start();
    const r = await get(`/oauth/naver?code=good&state=${state}`, cookie);
    const m = r.headers.get('location').match(/^\/#oauth=(\w+)$/);
    assert.ok(m, r.headers.get('location'));
    const ex = await fetch(base + '/api/auth/oauth', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ code: m[1] }) });
    const { token } = await ex.json();
    const s = await (await fetch(base + '/api/state', { headers: { Authorization: 'Bearer ' + token } })).json();
    assert.equal(s.user.name, '거북아빠');
    assert.equal(s.user.role, 'parent');
    assert.equal(s.user.via, 'naver');
    ids.push(s.user.id);
  }
  assert.equal(ids[0], ids[1]);
});

test('네이버 로그인: state 가 다르거나 취소하거나 키가 틀리면 돌려보냄', async () => {
  const { cookie } = await start();
  assert.equal((await get('/oauth/naver?code=good&state=wrong', cookie)).headers.get('location'), '/#oauth-error=naver-state');
  assert.equal((await get('/oauth/naver?error=access_denied')).headers.get('location'), '/#oauth-error=naver-cancel');
  const s2 = await start();
  assert.equal((await get(`/oauth/naver?code=bad&state=${s2.state}`, s2.cookie)).headers.get('location'), '/#oauth-error=naver-client');
});

test('네이버 로그인: 키가 없으면 준비 안 됨으로 돌려보냄', async () => {
  const db = new Store(null);
  seed(db);
  const s = createApp(db, { kakao: { env: {} }, naver: { env: {} } }).listen(0);
  await new Promise(r => s.once('listening', r));
  const r = await fetch(`http://127.0.0.1:${s.address().port}/auth/naver`, { redirect: 'manual' });
  s.close();
  assert.equal(r.headers.get('location'), '/#oauth-error=naver-off');
});
