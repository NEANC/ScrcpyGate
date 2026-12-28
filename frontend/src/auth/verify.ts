import { check, puzzle, type Challenge } from './challenge.ts';

// Use two workers as in the existing login protocol, cancelling both on navigation.
async function runWorkers(challenge: Challenge, signal: AbortSignal, deadline: number) {
  const pool: Worker[] = [];
  try {
    return await new Promise<number[]>((resolve, reject) => {
      const results: number[] = [];
      let next = 0,
        done = 0;
      const cancel = () => reject(signal.reason);
      signal.addEventListener('abort', cancel, { once: true });
      for (let i = 0; i < 2; i++) {
        const worker = new Worker(new URL('./verification.worker.ts', import.meta.url), { type: 'module' });
        pool.push(worker);
        const dispatch = () =>
          worker.postMessage({ challenge, index: next++, timeoutMs: deadline - performance.now() });
        worker.onerror = () => reject(new Error('worker_unavailable'));
        worker.onmessage = ({ data }) => {
          if (data.error) {
            reject(new Error(data.error));
            return;
          }
          results[data.index] = data.number;
          if (++done === 4) resolve(results);
          else if (next < 4) dispatch();
        };
        dispatch();
      }
    });
  } finally {
    pool.forEach((worker) => worker.terminate());
  }
}

// Keep the v1 challenge envelope and the original no-worker fallback for restricted browsers.
export async function verifyChallenge(challenge: Challenge, cancel: AbortSignal) {
  check(challenge);
  const deadline = performance.now() + 30000;
  const signal = AbortSignal.any([cancel, AbortSignal.timeout(30000)]);
  signal.throwIfAborted();
  let solution: number[] = [];
  try {
    solution = await runWorkers(challenge, signal, deadline);
  } catch (e) {
    if (signal.aborted || (e instanceof Error && e.message.startsWith('proof_of_work_'))) throw e;
    for (let i = 0; i < 4; i++) solution.push((await puzzle(challenge, i, signal, deadline)).number);
  }
  return btoa(
    Array.from(new TextEncoder().encode(JSON.stringify({ challenge, solution })), (byte) =>
      String.fromCharCode(byte),
    ).join(''),
  );
}
