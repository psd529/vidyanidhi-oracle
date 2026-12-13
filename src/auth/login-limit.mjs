import { createHash } from 'node:crypto';
import { isIP } from 'node:net';

const minute = 60_000;

export function loginClient(request, trustProxy = process.env.VIDYANIDHI_TRUST_LOCAL_PROXY === '1') {
  const peer=(request.socket.remoteAddress || '').replace(/^::ffff:/i,'');
  const forwarded=request.headers['x-real-ip'];
  return trustProxy && (peer==='127.0.0.1' || peer==='::1') &&
    typeof forwarded==='string' && isIP(forwarded) ? forwarded : peer;
}

export function createLoginLimiter(clock = Date.now) {
  const attempts = new Map();
  let pruneAt = 0;
  const pairKey = (ip,email) => 'pair:'+ip+':'+createHash('sha256').update(email).digest('hex');
  function consume(key,max) {
    const now=clock();
    if (now>=pruneAt) {
      for(const [id,bucket] of attempts) if (bucket.until<=now) attempts.delete(id);
      pruneAt=now+minute;
    }
    const current=attempts.get(key);
    if (!current || current.until<=now) {
      if (!current && attempts.size>=8192) return Math.max(1,Math.ceil((pruneAt-now)/1000));
      attempts.set(key,{count:1,until:now+minute});
      return 0;
    }
    if (current.count>=max) return Math.max(1,Math.ceil((current.until-now)/1000));
    current.count++;
    return 0;
  }
  return {
    source:ip=>consume('source:'+ip,40),
    account:(ip,email)=>consume(pairKey(ip,email),8),
    clearAccount:(ip,email)=>attempts.delete(pairKey(ip,email)),
  };
}
