const { test, before, after } = require('node:test');
const assert = require('node:assert/strict');
const { Store } = require('../server/db');
const { createApp } = require('../server/app');
const { seed } = require('../server/seed');

// 카카오 서버 대신 쓰는 가짜 fetch
let meReply = { id: 42, kakao_account: { profile: { nickname: '거북맘' } } };
const calls = [];
const fakeFetch = async (url, opts = {}) => {
  calls.push({ url, opts });
  const json = d => ({ ok: true, status: 200, json: async () => d });
  if (url.startsWith('https://kauth.kakao.com/oauth/token')) {
    const b = new URLSearchParams(String(opts.body));
    if (b.get('code') !== 'good' || b.get('client_secret') !== 'sec') return { ok: false, status: 401, json: async () => ({ error: 'invalid_client', error_code: 'KOE010' }) };
    return json({ access_token: 'at' });
  }
  if (url.startsWith('https://kapi.kakao.com/v2/user/me')) return json(meReply);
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

async function login(path = '/auth/kakao') {
  const r = await get(path);
  const loc = new URL(r.headers.get('location'));
  return { state: loc.searchParams.get('state'), scope: loc.searchParams.get('scope'), cookie: r.headers.get('set-cookie').split(';')[0] };
}
async function finish(state, cookie) {
  const r = await get(`/oauth?code=good&state=${state}`, cookie);
  return r.headers.get('location');
}
async function me(loc) {
  const code = loc.match(/^\/#oauth=(\w+)$/)[1];
  const { token } = await (await fetch(base + '/api/auth/oauth', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ code }) })).json();
  return { token, user: (await (await fetch(base + '/api/state', { headers: { Authorization: 'Bearer ' + token } })).json()).user };
}

test('카카오 로그인: 닉네임 동의가 빠졌으면 닉네임만 한 번 더 동의받고 그 이름을 써요', async () => {
  meReply = { id: 77, kakao_account: { profile_nickname_needs_agreement: true } };
  const a = await login();
  assert.equal(a.scope, null);
  const loc = await finish(a.state, a.cookie);
  const u = new URL(loc, base);
  assert.equal(u.origin + u.pathname, 'https://kauth.kakao.com/oauth/authorize');
  assert.equal(u.searchParams.get('scope'), 'profile_nickname');
  // 다시 동의했는데도 닉네임을 안 주면 무한 반복하지 않고 그냥 로그인
  const state2 = u.searchParams.get('state');
  const loc2 = await finish(state2, `tt_kakao_state=${state2}`);
  assert.match(loc2, /^\/#oauth=/);
  assert.equal((await me(loc2)).user.name, '터틀리 회원');
  // 다음엔 닉네임이 오면 '터틀리 회원'이 카카오 닉네임으로 바뀌어요
  meReply = { id: 77, kakao_account: { profile: { nickname: '꼬북이네' } } };
  const b = await login();
  const { user } = await me(await finish(b.state, b.cookie));
  assert.equal(user.name, '꼬북이네');
});

test('카카오 로그인: 직접 바꾼 이름은 카카오 닉네임으로 덮지 않아요', async () => {
  meReply = { id: 88, kakao_account: { profile: { nickname: '처음이름' } } };
  let s = await login();
  const { token, user } = await me(await finish(s.state, s.cookie));
  assert.equal(user.name, '처음이름');
  await fetch(base + '/api/me', { method: 'PATCH', headers: { 'Content-Type': 'application/json', Authorization: 'Bearer ' + token }, body: JSON.stringify({ name: '내가정한이름' }) });
  meReply = { id: 88, kakao_account: { profile: { nickname: '카톡새이름' } } };
  s = await login();
  assert.equal((await me(await finish(s.state, s.cookie))).user.name, '내가정한이름');
  meReply = { id: 42, kakao_account: { profile: { nickname: '거북맘' } } };
});
