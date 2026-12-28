import { readFileSync } from 'node:fs';
import { verifyChallenge } from '../src/auth/verify.ts';

// Exercise the browser verifier with the signed challenge issued by Go tests.
const envelope = JSON.parse(readFileSync(0, 'utf8'));
process.stdout.write(await verifyChallenge(envelope.challenge ?? envelope, new AbortController().signal));
