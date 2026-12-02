// Checks that an email address looks real before an account is created:
//  1. clean format (no spaces, no "..", a proper domain like example.com)
//  2. stricter Gmail rules (Gmail names are 6-30 letters, numbers and dots)
//  3. catches common typos (gmial.com → gmail.com)
//  4. asks DNS whether the domain can receive email at all (it has an MX record)
import dns from 'node:dns/promises';

const LOCAL_RE = /^[a-z0-9](?:[a-z0-9._%+-]{0,62}[a-z0-9_%+-])?$/;
const LABEL_RE = /^[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?$/;
const TLD_RE = /^(?:[a-z]{2,24}|xn--[a-z0-9-]{1,59})$/;

const TYPOS = {
  'gmial.com': 'gmail.com', 'gmai.com': 'gmail.com', 'gmal.com': 'gmail.com', 'gamil.com': 'gmail.com',
  'gnail.com': 'gmail.com', 'gmail.co': 'gmail.com', 'gmail.con': 'gmail.com', 'gmail.cm': 'gmail.com',
  'gmail.om': 'gmail.com', 'gmaill.com': 'gmail.com', 'gmail.comm': 'gmail.com', 'gmailcom': 'gmail.com',
  'hotmial.com': 'hotmail.com', 'hotmail.con': 'hotmail.com', 'outlok.com': 'outlook.com',
  'outlook.con': 'outlook.com', 'yahooo.com': 'yahoo.com', 'yaho.com': 'yahoo.com', 'yahoo.con': 'yahoo.com',
  'wp.p': 'wp.pl', 'o2.p': 'o2.pl', 'onet.p': 'onet.pl', 'interia.p': 'interia.pl',
};

/** Format-only check. Returns an error message, or '' if the address looks fine. */
export function emailFormatProblem(email) {
  const bad = 'Enter a valid email address, like name@example.com';
  if (typeof email !== 'string' || email.length > 254) return bad;
  const at = email.lastIndexOf('@');
  if (at < 1 || email.indexOf('@') !== at) return bad;
  const local = email.slice(0, at);
  const domain = email.slice(at + 1);
  if (!LOCAL_RE.test(local) || local.includes('..')) return bad;
  const labels = domain.split('.');
  if (labels.length < 2 || !labels.every((l) => LABEL_RE.test(l)) || !TLD_RE.test(labels.at(-1))) return bad;

  if (TYPOS[domain]) return `Did you mean ${local}@${TYPOS[domain]}?`;
  if (domain === 'gmail.com' || domain === 'googlemail.com') {
    const plain = local.split('+')[0];
    if (!/^[a-z0-9.]+$/.test(plain) || plain.startsWith('.') || plain.endsWith('.'))
      return 'Gmail addresses can only have letters, numbers and dots before the @';
    if (plain.replace(/\./g, '').length < 6 || plain.length > 30) return 'Gmail addresses are 6 to 30 characters before the @';
  }
  return '';
}

// Domain answers are remembered for an hour so sign-ups stay fast.
const cache = new Map();
const CACHE_MS = 60 * 60 * 1000;

const withTimeout = (promise, ms) =>
  Promise.race([promise, new Promise((_, reject) => setTimeout(() => reject(Object.assign(new Error('timeout'), { code: 'ETIMEOUT' })), ms))]);

/** true = the domain can receive email, false = it can't, null = couldn't tell (DNS down): let it through. */
export async function domainReceivesEmail(domain) {
  const hit = cache.get(domain);
  if (hit && hit.at > Date.now() - CACHE_MS) return hit.ok;
  let ok;
  try {
    const mx = await withTimeout(dns.resolveMx(domain), 4000);
    // A "null MX" (RFC 7505: exchange ".") means the domain explicitly accepts no email.
    ok = mx.some((r) => r.exchange && r.exchange !== '.');
  } catch (err) {
    if (err.code === 'ENOTFOUND' || err.code === 'ENODATA') {
      // No MX record: mail can still go to the domain's own address (A/AAAA), if it has one.
      try {
        await withTimeout(dns.resolve(domain), 4000);
        ok = true;
      } catch (e2) {
        ok = e2.code === 'ENOTFOUND' || e2.code === 'ENODATA' ? false : null;
      }
    } else ok = null; // timeout / no internet: don't block sign-ups because of that
  }
  if (ok !== null) cache.set(domain, { ok, at: Date.now() });
  if (cache.size > 5000) cache.clear();
  return ok;
}

/** Full check for sign-up. Returns an error message, or ''. */
export async function emailProblem(email) {
  const formatProblem = emailFormatProblem(email);
  if (formatProblem) return formatProblem;
  const domain = email.slice(email.lastIndexOf('@') + 1);
  if ((await domainReceivesEmail(domain)) === false) return `"${domain}" can't receive email. Check the part after the @`;
  return '';
}
