// 카카오 로그인 (REST API, 인가 코드 방식).
//
// 흐름: [카카오로 계속하기] → GET /auth/kakao → 카카오 동의 화면 → GET /oauth?code=..&state=..
//       → 서버가 토큰 교환·사용자 조회 → 터틀리 세션 발급 → /#oauth=<1회용 코드> 로 돌려보냄
//       → 화면이 POST /api/auth/oauth 로 1회용 코드를 세션 토큰으로 바꿈
//
// 키는 코드에 넣지 않고 환경변수로만 읽습니다 (.env 또는 Render Environment).
//   KAKAO_REST_API_KEY   카카오 개발자 콘솔 > 앱 키 > REST API 키
//   KAKAO_CLIENT_SECRET  카카오 로그인 > 보안 > 클라이언트 시크릿 (활성화했다면 필수)
//   KAKAO_REDIRECT_URI   (선택) 기본값은 접속한 주소 + /oauth. 콘솔에 등록한 값과 글자까지 같아야 해요.
const crypto = require('crypto');

const AUTH_URL = 'https://kauth.kakao.com/oauth/authorize';
const TOKEN_URL = 'https://kauth.kakao.com/oauth/token';
const ME_URL = 'https://kapi.kakao.com/v2/user/me';
const STATE_COOKIE = 'tt_kakao_state';
const TICKET_TTL = 2 * 60 * 1000;

function cookie(req, name) {
  const h = req.headers.cookie || '';
  for (const part of h.split(';')) {
    const i = part.indexOf('=');
    if (i > 0 && part.slice(0, i).trim() === name) return decodeURIComponent(part.slice(i + 1).trim());
  }
  return null;
}

// ⚠ 임시 확인용 기본값 (2026-12-01 요청). 저장소가 공개라서 이 값은 누구나 볼 수 있어요.
//    확인이 끝나면 카카오 콘솔에서 재발급하고 Render 환경변수로 옮긴 뒤 이 두 줄을 지우세요.
//    환경변수가 있으면 환경변수를 먼저 씁니다.
const TEMP_DEFAULTS = {
  KAKAO_REST_API_KEY: '0254260d75706e895a62162a173a1834',
  KAKAO_CLIENT_SECRET: 'a6RfhCpCofvIjnf1zYbPNBAehxGX4Ylp',
};

function mountKakao(app, core, { fetchImpl = globalThis.fetch, env: given = process.env, useDefaults = given === process.env } = {}) {
  const env = useDefaults ? { ...TEMP_DEFAULTS, ...Object.fromEntries(Object.entries(given).filter(([, v]) => v)) } : given;
  const tickets = new Map(); // 1회용 코드 → { token, exp } (네이버 로그인도 같이 써요)
  const issueTicket = token => { const t = crypto.randomBytes(24).toString('hex'); tickets.set(t, { token, exp: Date.now() + TICKET_TTL }); return t; };
  const enabled = () => !!env.KAKAO_REST_API_KEY;
  const redirectUri = req => env.KAKAO_REDIRECT_URI || `${req.protocol}://${req.get('host')}/oauth`;
  const back = (res, hash) => res.redirect(302, '/#' + hash);
  const fail = (res, why, err) => { if (err) console.error('[kakao]', why, err.message || err); return back(res, 'oauth-error=' + why); };

  // scope 를 주면 그 항목만 다시 동의받아요 (닉네임 추가 동의용). 처음엔 콘솔에 설정한 동의항목을 그대로 써요.
  const toKakao = (req, res, scope) => {
    const state = crypto.randomBytes(16).toString('hex') + (scope ? '.n' : '');
    res.cookie(STATE_COOKIE, state, { httpOnly: true, sameSite: 'lax', secure: req.secure, maxAge: 10 * 60 * 1000, path: '/' });
    const q = new URLSearchParams({ response_type: 'code', client_id: env.KAKAO_REST_API_KEY, redirect_uri: redirectUri(req), state });
    if (scope) q.set('scope', scope);
    res.redirect(302, `${AUTH_URL}?${q}`);
  };

  app.get('/auth/kakao', (req, res) => {
    if (!enabled()) return fail(res, 'off');
    toKakao(req, res);
  });

  app.get('/oauth', async (req, res) => {
    const saved = cookie(req, STATE_COOKIE);
    res.clearCookie(STATE_COOKIE, { path: '/' });
    if (req.query.error) return fail(res, req.query.error === 'access_denied' ? 'cancel' : 'kakao');
    if (!enabled()) return fail(res, 'off');
    const code = typeof req.query.code === 'string' ? req.query.code : '';
    if (!code || !saved || req.query.state !== saved) return fail(res, 'state');
    try {
      const body = new URLSearchParams({ grant_type: 'authorization_code', client_id: env.KAKAO_REST_API_KEY, redirect_uri: redirectUri(req), code });
      if (env.KAKAO_CLIENT_SECRET) body.set('client_secret', env.KAKAO_CLIENT_SECRET);
      const tr = await fetchImpl(TOKEN_URL, { method: 'POST', headers: { 'Content-Type': 'application/x-www-form-urlencoded;charset=utf-8' }, body });
      const tok = await tr.json();
      if (!tr.ok || !tok.access_token) throw Object.assign(new Error(`token ${tr.status} ${tok.error_code || tok.error || ''} ${tok.error_description || ''}`), { code: tok.error_code });
      const mr = await fetchImpl(ME_URL, { headers: { Authorization: 'Bearer ' + tok.access_token } });
      const me = await mr.json();
      if (!mr.ok || !me.id) throw Object.assign(new Error(`me ${mr.status} ${me.code || ''} ${me.msg || ''}`), { code: me.code ? 'API' + me.code : '' });
      const acc = me.kakao_account || {};
      const nickname = (acc.profile?.nickname || me.properties?.nickname || '').trim();
      // 닉네임 동의항목은 켜져 있는데 이 사용자가 아직 동의하지 않았으면, 닉네임만 한 번 더 동의받아요.
      // (콘솔에 없는 항목을 scope 로 요청하면 카카오가 KOE205 오류를 내서, needs_agreement 일 때만 요청해요)
      if (!nickname && acc.profile_nickname_needs_agreement && !saved.endsWith('.n')) return toKakao(req, res, 'profile_nickname');
      const out = core.oauthLogin({
        provider: 'kakao',
        id: String(me.id),
        name: nickname,
        email: acc.is_email_valid && acc.is_email_verified ? acc.email : '',
      });
      return back(res, 'oauth=' + issueTicket(out.token));
    } catch (err) {
      // 카카오 오류 코드(KOE010 등)를 화면에도 보여 줘서 Render 로그 없이도 원인을 알 수 있게 해요
      const code = /^[A-Z]{3}-?\d{1,4}$/.test(err.code || '') ? err.code : '';
      return fail(res, code ? 'kakao-' + code : 'kakao', err);
    }
  });

  // 화면이 1회용 코드를 세션 토큰으로 바꿔 가요. 코드는 한 번 쓰면 사라져요.
  app.post('/api/auth/oauth', (req, res) => {
    const now = Date.now();
    for (const [k, v] of tickets) if (v.exp < now) tickets.delete(k);
    const t = tickets.get(String(req.body?.code || ''));
    if (!t) return res.status(400).json({ error: '로그인 시간이 지났어요. 다시 시도해 주세요.' });
    tickets.delete(String(req.body.code));
    res.json({ token: t.token });
  });
  return { issueTicket };
}

module.exports = { mountKakao };
