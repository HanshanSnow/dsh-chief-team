import { Invalid, check } from './teams.mjs';
const limit = 512 * 1024;
export function handler(dispatch) {
  // The host authenticates this route and supplies the PeerScope, never the client.
  return async (req, res, peer) => {
    const active = () => peer?.signal?.aborted === false;
    function send(status, body) {
      res.writeHead(status, {
        'Content-Type': 'application/json; charset=utf-8',
        'Cache-Control': 'no-store',
        'X-Content-Type-Options': 'nosniff',
      });
      res.end(JSON.stringify(body));
    }
    const deny = (code, message) => send(code, { ok: false, message });
    try {
      if (
        !active() ||
        req.headers['x-chief-team'] !== '1' ||
        (req.headers['sec-fetch-site'] && req.headers['sec-fetch-site'] !== 'same-origin')
      )
        return deny(403, '请求未授权');
      if (req.method !== 'POST') return deny(405, '仅支持 POST');
      if (new URL(req.url, 'http://dsh.internal').pathname !== '/chief-team/api')
        return deny(404, '未知接口');
      if (!/^application\/json(?:\s*;|$)/i.test(req.headers['content-type'] ?? ''))
        return deny(415, '仅支持 JSON');
      const chunks = [];
      let bytes = 0;
      for await (const b of req) {
        bytes += Buffer.byteLength(b);
        if (bytes > limit) return deny(413, '请求过大');
        chunks.push(Buffer.from(b));
      }
      let body;
      try {
        body = JSON.parse(Buffer.concat(chunks).toString('utf8'));
      } catch {
        return deny(400, '无效 JSON');
      }
      check(['snapshot', 'detail', 'config', 'save', 'control'].includes(body?.action), '未知操作');
      if (body.action === 'control') {
        if (
          req.headers['sec-fetch-site'] !== 'same-origin' ||
          !/^([a-f0-9]{64})$/.test(req.headers['x-chief-action'] ?? '')
        )
          return deny(403, '请使用当前会话看板操作');
        body.controlKey = req.headers['x-chief-action'];
      }
      const valid = (s) => typeof s === 'string' && /^[A-Za-z0-9][A-Za-z0-9_.:-]{0,255}$/.test(s);
      check(valid(body.parent) && (body.action !== 'detail' || valid(body.id)), '无效会话');
      // The peer may have been withdrawn while the request body was streaming.
      if (!active()) return deny(403, '请求未授权');
      const value = await dispatch(body);
      if (!active()) return deny(403, '请求未授权');
      send(200, { ok: true, value });
    } catch (e) {
      return e instanceof Invalid
        ? deny(400, e.message)
        : deny(500, '团队数据暂不可用，请检查宿主服务。');
    }
  };
}
