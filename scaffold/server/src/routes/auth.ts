import { Router } from 'express';
import { config } from '../config.js';
import {
  createLoginRedirectUrl,
  destroySession,
  getSessionFromRequest,
  handleOidcCallback,
  SESSION_COOKIE_NAME,
} from '../services/auth.js';

export const authRouter = Router();

authRouter.get('/login', async (_req, res, next) => {
  try {
    const url = await createLoginRedirectUrl();
    res.redirect(302, url);
  } catch (err) {
    next(err);
  }
});

authRouter.get('/callback', async (req, res, next) => {
  try {
    const code = typeof req.query.code === 'string' ? req.query.code : '';
    const state = typeof req.query.state === 'string' ? req.query.state : '';
    if (!code || !state) {
      res.status(400).json({ error: 'missing_code_or_state' });
      return;
    }

    let sid: string;
    try {
      sid = await handleOidcCallback(code, state);
    } catch (err) {
      console.error('[auth] callback failed:', err);
      res.status(401).json({ error: 'oidc_callback_failed' });
      return;
    }

    res.setHeader(
      'Set-Cookie',
      `${SESSION_COOKIE_NAME}=${sid}; Path=/; HttpOnly; SameSite=Lax; Max-Age=86400`
    );
    res.redirect(302, config.webOrigin);
  } catch (err) {
    next(err);
  }
});

authRouter.post('/logout', async (req, res, next) => {
  try {
    const session = await getSessionFromRequest(req);
    if (session) {
      await destroySession(session.sid);
    }
    res.setHeader(
      'Set-Cookie',
      `${SESSION_COOKIE_NAME}=; Path=/; HttpOnly; SameSite=Lax; Max-Age=0`
    );
    res.status(200).json({ ok: true });
  } catch (err) {
    next(err);
  }
});
