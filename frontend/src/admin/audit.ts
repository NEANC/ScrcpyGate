import { t } from '../app';
import labels from './labels.json';

export interface Audit {
  event_id: string;
  ts: number;
  username: string;
  action: string;
  outcome: string;
  severity: string;
  device_name?: string;
  target_type?: string;
  target_id?: string;
  detail: string;
  reason: string;
  source_ip: string;
  request_id: string;
  user_agent?: string;
  schema_version?: number;
  actor_role?: string;
  event_hash?: string;
  prev_hash?: string;
  metadata?: Record<string, unknown>;
}

// Unknown machine codes stay searchable when the server adds new events.
export function label(group: keyof typeof labels, key?: string) {
  if (!key) return '—';
  const dict: Record<string, string[]> = labels[group];
  const entry = Object.hasOwn(dict, key) ? dict[key] : undefined;
  return entry ? t(entry[0], entry[1]) : key;
}

// Outcomes and severity are independent on the server.
export function tone(key: string) {
  if (['success', 'ok', 'running', 'connected', 'online', 'device', 'passed'].includes(key)) return 'success';
  if (['failed', 'failure', 'error', 'denied', 'blocked', 'critical', 'unreachable', 'offline'].includes(key))
    return 'danger';
  return ['warning', 'warn', 'timeout', 'unauthorized', 'partial_error'].includes(key) ? 'warning' : '';
}
