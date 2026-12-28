import { check, puzzle, type Challenge } from './challenge';

// Each message represents one of the server's four bounded login checks.
self.onmessage = async ({ data }: MessageEvent<{ challenge: Challenge; index: number; timeoutMs: number }>) => {
  const { challenge, index, timeoutMs } = data;
  try {
    check(challenge);
    if (!Number.isInteger(index) || index < 0 || index >= 4) throw new Error('proof_of_work_bad_challenge');
    const { number } = await puzzle(challenge, index, undefined, performance.now() + Math.min(60000, timeoutMs));
    self.postMessage({ index, number });
  } catch (e) {
    self.postMessage({ error: e instanceof Error ? e.message : 'proof_of_work_failed' });
  }
};
