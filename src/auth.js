import { createHash, randomBytes, timingSafeEqual } from 'node:crypto';
import { networkInterfaces } from 'node:os';

const LOOPBACK = new Set(['127.0.0.1', '::1', '::ffff:127.0.0.1']);
const secret = () => randomBytes(24).toString('hex');
const digest = (s) => createHash('sha256').update(s).digest();
const same = (a, b) => typeof a === 'string' && typeof b === 'string' && timingSafeEqual(digest(a), digest(b));
const SESSION_SECONDS = 12 * 3600;

export function createAuth(store, now = Date.now) {
  let tokens = store.getConfig('tokens');
  const codes = new Map();
  const sessions = new Map();
  function rotate() {
    tokens = { read: secret(), write: secret() };
    store.setConfig('tokens', tokens);
    codes.clear();
    sessions.clear();
  }
  if (!tokens?.read || !tokens?.write) rotate();

  // The HTTPS listener always requires credentials, including from this machine.
  const isLoopback = req => !req.socket.encrypted && LOOPBACK.has(req.socket.remoteAddress);
  function check(req) {
    if (isLoopback(req)) return { level: 'write' };
    const bearer = /^Bearer (.+)$/.exec(req.headers.authorization ?? '')?.[1];
    if (bearer) return { level: same(bearer, tokens.write) ? 'write' : same(bearer, tokens.read) ? 'read' : null };
    const cookie = /(?:^|;\s*)__Host-ct=([^;]+)/.exec(req.headers.cookie ?? '')?.[1];
    const session = sessions.get(cookie);
    return session && session.until > now() ? session : { level: null };
  }

  function pair(code) {
    const grant = codes.get(code);
    codes.delete(code);
    if (!grant || grant.until <= now()) return null;
    for (const [key, value] of sessions) if (value.until <= now()) sessions.delete(key);
    const id = secret();
    sessions.set(id, { level: grant.level, until: now() + SESSION_SECONDS * 1000 });
    return `__Host-ct=${id}; HttpOnly; Secure; SameSite=Strict; Path=/; Max-Age=${SESSION_SECONDS}`;
  }

  function links(port, ips = Object.values(networkInterfaces()).flat().filter(n => n?.family === 'IPv4' && !n.internal).map(n => n.address)) {
    if (!port) return { lanIps: [], read: [], write: [] };
    codes.clear();
    const issue = level => {
      const code = secret();
      codes.set(code, { level, until: now() + 5 * 60_000 });
      return ips.map(ip => `https://${ip}:${port}/pair#${code}`);
    };
    return { lanIps: ips, read: issue('read'), write: issue('write'), tokens };
  }
  return { check, isLoopback, links, pair, rotate };
}
