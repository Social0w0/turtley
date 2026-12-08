const express = require('express');
const path = require('path');
const crypto = require('crypto');
const { hashPassword, verifyPassword } = require('./auth');
const { createCore } = require('./core');
const { mountKakao } = require('./kakao');
const { mountNaver } = require('./naver');

const nodeAuth = {
  hash: pw => hashPassword(pw),
  verify: (pw, salt, hash) => !!salt && !!hash && verifyPassword(pw, salt, hash),
  token: () => crypto.randomBytes(24).toString('hex'),
};

function createApp(db, opts = {}) {
  const app = express();
  app.set('trust proxy', 1); // Render 는 프록시 뒤라서 https 주소를 제대로 알려면 필요해요
  const core = createCore(db, nodeAuth);
  // 채팅 사진 메시지만 큰 본문 허용 (사진은 브라우저에서 줄여서 보내요, 서버 한도 3MB)
  app.use(/^\/api\/threads\/[^/]+\/messages$/, express.json({ limit: '5mb' }));
  app.use(express.json({ limit: '100kb' }));

  // 카카오 로그인 (/auth/kakao, /oauth, /api/auth/oauth)
  const { issueTicket } = mountKakao(app, core, opts.kakao);
  // 네이버 로그인 (/auth/naver, /oauth/naver). 1회용 코드 교환은 카카오와 같은 /api/auth/oauth
  mountNaver(app, core, issueTicket, opts.naver);

  // 모든 API 는 core 가 처리 (미리보기와 같은 코드)
  app.use('/api', async (req, res) => {
    const h = req.headers.authorization || '';
    const out = await core.handle({
      method: req.method, path: req.path, query: req.query, body: req.body,
      token: h.startsWith('Bearer ') ? h.slice(7) : null,
    });
    res.status(out.status).json(out.body);
  });

  // 채팅 사진. 주소가 추측할 수 없는 무작위 id 라서 대화에 올라온 주소로만 열려요.
  app.get('/files/:id', async (req, res, next) => {
    try {
      const f = await db.getFile?.(req.params.id);
      if (!f) return res.status(404).end();
      res.set({ 'Content-Type': f.mime, 'Cache-Control': 'private, max-age=31536000, immutable', 'X-Content-Type-Options': 'nosniff', 'Content-Security-Policy': "default-src 'none'" });
      res.end(f.buf);
    } catch (e) { next(e); }
  });

  // 정적 파일
  const root = path.join(__dirname, '..');
  const fontDir = (pkg, sub = '') => path.join(path.dirname(require.resolve(pkg + '/package.json')), sub);
  app.use('/fonts/pretendard', express.static(fontDir('pretendard', 'dist/web/variable'), { maxAge: '30d' }));
  app.use('/fonts/pen', express.static(fontDir('@fontsource/nanum-pen-script'), { maxAge: '30d' }));
  app.use('/shared', express.static(path.join(root, 'shared')));
  app.use(express.static(path.join(root, 'public')));
  app.get(/^\/(?!api).*/, (_req, res) => res.sendFile(path.join(root, 'public', 'index.html')));

  // eslint-disable-next-line no-unused-vars
  app.use((err, _req, res, _next) => {
    console.error(err);
    res.status(err.status || 500).json({ error: err.status === 413 ? '사진이 너무 커요. 더 작은 사진으로 보내 주세요.' : err.status === 400 ? '잘못된 요청이에요.' : '서버 오류가 발생했어요.' });
  });
  return app;
}

module.exports = { createApp };
