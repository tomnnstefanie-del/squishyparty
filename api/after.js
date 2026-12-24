// POST /api/after: "check whether a party has just ended" (lib/after.js), called every 20 minutes by a small GitHub job
// (.github/workflows/party-ended.yml). It needs no secret: it takes no input, tells the caller nothing, and each party
// is announced only once, only to our own Telegram.
import { postOnly, clientIp, limiter, fail, HttpError } from '../lib/http.js';
import { sendEnded } from '../lib/after.js';

const rateLimited = limiter(20, 10 * 60 * 1000);

export default async function handler(req, res) {
  if (!postOnly(req, res)) return;
  try {
    if (rateLimited(clientIp(req))) throw new HttpError(429, 'Too many requests.');
    await sendEnded();
    return res.status(200).json({ ok: true });
  } catch (e) { return fail(res, e, 'after'); }
}
