// 네이버 로그인 (네이버 아이디로 로그인, 인가 코드 방식). 카카오(server/kakao.js)와 같은 흐름이에요.
//
// 흐름: [네이버로 계속하기] → GET /auth/naver → 네이버 동의 화면 → GET /oauth/naver?code=..&state=..
//       → 서버가 토큰 교환·프로필 조회 → 터틀리 세션 발급 → /#oauth=<1회용 코드> 로 돌려보냄
//       → 화면이 POST /api/auth/oauth 로 1회용 코드를 세션 토큰으로 바꿈 (카카오와 공용)
//
// 네이버 개발자센터 > 애플리케이션 등록 > 네이버 로그인 > 환경 PC웹
//   서비스 URL   https://turtley.onrender.com
//   Callback URL https://turtley.onrender.com/oauth/naver
//
// 키는 환경변수로 읽습니다 (.env 또는 Render Environment).
//   NAVER_CLIENT_ID      내 애플리케이션 > Client ID
//   NAVER_CLIENT_SECRET  내 애플리케이션 > Client Secret
//   NAVER_REDIRECT_URI   (선택) 기본값은 접속한 주소 + /oauth/naver. 등록한 Callback URL 과 같아야 해요.
const crypto = require('crypto');

const AUTH_URL = 'https://nid.naver.com/oauth2.0/authorize';
const TOKEN_URL = 'https://nid.naver.com/oauth2.0/token';
const ME_URL = 'https://openapi.naver.com/v1/nid/me';
const STATE_COOKIE = 'tt_naver_state';

function cookie(req, name) {
  const h = req.headers.cookie || '';
  for (const part of h.split(';')) {
    const i = part.indexOf('=');
    if (i > 0 && part.slice(0, i).trim() === name) return decodeURIComponent(part.slice(i + 1).trim());
  }
  return null;
}

// ⚠ 임시 확인용 기본값 (2026-12-07 요청). 저장소가 공개라서 이 값은 누구나 볼 수 있어요.
//    확인이 끝나면 네이버 개발자센터에서 Client Secret 을 재발급하고 Render 환경변수로 옮긴 뒤 이 값을 지우세요.
//    환경변수가 있으면 환경변수를 먼저 씁니다.
const TEMP_DEFAULTS = {
  NAVER_CLIENT_ID: 'S_TtlTC_d6rFvHkNysQp',
  NAVER_CLIENT_SECRET: 'uNibG6yZYa',
};

function mountNaver(app, core, issueTicket, { fetchImpl = globalThis.fetch, env: given = process.env, useDefaults = given === process.env } = {}) {
  const env = useDefaults ? { ...TEMP_DEFAULTS, ...Object.fromEntries(Object.entries(given).filter(([, v]) => v)) } : given;
  const enabled = () => !!(env.NAVER_CLIENT_ID && env.NAVER_CLIENT_SECRET);
  const redirectUri = req => env.NAVER_REDIRECT_URI || `${req.protocol}://${req.get('host')}/oauth/naver`;
  const back = (res, hash) => res.redirect(302, '/#' + hash);
  const fail = (res, why, err) => { if (err) console.error('[naver]', why, err.message || err); return back(res, 'oauth-error=naver-' + why); };

  app.get('/auth/naver', (req, res) => {
    if (!enabled()) return fail(res, 'off');
    const state = crypto.randomBytes(16).toString('hex');
    res.cookie(STATE_COOKIE, state, { httpOnly: true, sameSite: 'lax', secure: req.secure, maxAge: 10 * 60 * 1000, path: '/' });
    const q = new URLSearchParams({ response_type: 'code', client_id: env.NAVER_CLIENT_ID, redirect_uri: redirectUri(req), state });
    res.redirect(302, `${AUTH_URL}?${q}`);
  });

  app.get('/oauth/naver', async (req, res) => {
    const saved = cookie(req, STATE_COOKIE);
    res.clearCookie(STATE_COOKIE, { path: '/' });
    if (req.query.error) return fail(res, req.query.error === 'access_denied' ? 'cancel' : 'fail', new Error(`${req.query.error} ${req.query.error_description || ''}`));
    if (!enabled()) return fail(res, 'off');
    const code = typeof req.query.code === 'string' ? req.query.code : '';
    if (!code || !saved || req.query.state !== saved) return fail(res, 'state');
    try {
      const body = new URLSearchParams({ grant_type: 'authorization_code', client_id: env.NAVER_CLIENT_ID, client_secret: env.NAVER_CLIENT_SECRET, code, state: saved });
      const tr = await fetchImpl(TOKEN_URL, { method: 'POST', headers: { 'Content-Type': 'application/x-www-form-urlencoded;charset=utf-8' }, body });
      const tok = await tr.json();
      if (!tr.ok || !tok.access_token) throw Object.assign(new Error(`token ${tr.status} ${tok.error || ''} ${tok.error_description || ''}`), { why: tok.error === 'invalid_client' ? 'client' : 'fail' });
      const mr = await fetchImpl(ME_URL, { headers: { Authorization: 'Bearer ' + tok.access_token } });
      const me = await mr.json();
      const p = me.response || {};
      if (!mr.ok || me.resultcode !== '00' || !p.id) throw new Error(`me ${mr.status} ${me.resultcode || ''} ${me.message || ''}`);
      const out = core.oauthLogin({ provider: 'naver', id: String(p.id), name: p.nickname || p.name || '', email: p.email || '' });
      return back(res, 'oauth=' + issueTicket(out.token));
    } catch (err) {
      return fail(res, err.why || 'fail', err);
    }
  });
}

module.exports = { mountNaver };
