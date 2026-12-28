export interface Challenge {
  version: number;
  provider: string;
  purpose: string;
  expires_at: number;
  id: string;
  parameters: { algorithm: string; salt: string; targets: string[]; max_number: number };
}

const encoder = new TextEncoder();
const DOMAIN = 'ScrcpyGate:login:pow:v1';
// Encode the server protocol's fixed-width digest.
function hex(bytes: Uint8Array) {
  return Array.from(bytes, function (n) {
    return n.toString(16).padStart(2, '0');
  }).join('');
}
// Reject malformed and out-of-bounds envelopes before starting a worker.
export function check(challenge: Challenge) {
  let p = challenge && challenge.parameters;
  if (
    !challenge ||
    challenge.version !== 1 ||
    challenge.provider !== 'builtin' ||
    challenge.purpose !== 'login' ||
    !/^[0-9a-f]{32}$/.test(challenge.id) ||
    !p ||
    p.algorithm !== 'SHA-256' ||
    !/^[0-9a-f]{32}$/.test(p.salt) ||
    !Number.isSafeInteger(p.max_number) ||
    p.max_number < 0 ||
    p.max_number > 134217727 ||
    !Array.isArray(p.targets) ||
    p.targets.length !== 4 ||
    !p.targets.every(function (target) {
      return /^[0-9a-f]{64}$/.test(target);
    })
  ) {
    throw new Error('proof_of_work_bad_challenge');
  }
  if (!globalThis.crypto || !globalThis.crypto.subtle) throw new Error('webcrypto_unavailable');
  return p;
}
// Match native cancellation semantics.
function abortError() {
  return new DOMException('Verification cancelled', 'AbortError');
}
// The original v1 work limit and deadline apply to every execution context.
function checkStop(signal: AbortSignal | undefined, deadline: number) {
  if (signal && signal.aborted) throw abortError();
  if (performance.now() >= deadline) throw new Error('proof_of_work_timeout');
}
// Run one existing v1 login challenge, also used by the non-worker fallback.
export async function puzzle(challenge: Challenge, index: number, signal: AbortSignal | undefined, deadline: number) {
  let p = challenge.parameters;
  let prefix = DOMAIN + ':' + challenge.id + ':' + p.salt + ':' + index + ':';
  let hashes = 0,
    lastYield = performance.now();
  for (let start = 0; start <= p.max_number; start += 64) {
    checkStop(signal, deadline);
    let size = Math.min(64, p.max_number - start + 1);
    let batch = Array.from({ length: size }, function (_, offset) {
      return globalThis.crypto.subtle.digest('SHA-256', encoder.encode(prefix + (start + offset)));
    });
    let results = await Promise.all(batch);
    checkStop(signal, deadline);
    hashes += results.length;
    for (let j = 0; j < results.length; j++) {
      if (hex(new Uint8Array(results[j])) === p.targets[index]) return { number: start + j, hashes: hashes };
    }
    // Only the main-thread fallback needs to yield for input and painting.
    // Per-batch worker timers incur the browser's nested-timer 4ms clamp.
    if (typeof document !== 'undefined' && performance.now() - lastYield >= 8) {
      await new Promise(function (resolve) {
        setTimeout(resolve, 0);
      });
      lastYield = performance.now();
    }
  }
  throw new Error('proof_of_work_exhausted');
}
