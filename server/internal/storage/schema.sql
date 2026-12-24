-- ScrcpyGate schema v3, exported from a fresh 2f9cbad database without account data.
CREATE TABLE IF NOT EXISTS settings (key TEXT PRIMARY KEY, value TEXT NOT NULL);
CREATE TABLE IF NOT EXISTS control_locks (
            device_id TEXT PRIMARY KEY,
            username TEXT NOT NULL,
            client_id TEXT NOT NULL,
            acquired_at INTEGER NOT NULL,
            expires_at INTEGER NOT NULL
        );
CREATE TABLE IF NOT EXISTS audit_log (
            id INTEGER PRIMARY KEY AUTOINCREMENT,
            ts INTEGER NOT NULL,
            username TEXT NOT NULL,
            action TEXT NOT NULL,
            detail TEXT NOT NULL DEFAULT ''
        , event_id TEXT, request_id TEXT NOT NULL DEFAULT '', actor_role TEXT NOT NULL DEFAULT 'unknown', target_type TEXT NOT NULL DEFAULT '', target_id TEXT NOT NULL DEFAULT '', outcome TEXT NOT NULL DEFAULT 'unknown', reason TEXT NOT NULL DEFAULT '', severity TEXT NOT NULL DEFAULT 'info', source_ip TEXT NOT NULL DEFAULT '', user_agent TEXT NOT NULL DEFAULT '', metadata_json TEXT NOT NULL DEFAULT '{}', schema_version INTEGER NOT NULL DEFAULT 1, prev_hash TEXT NOT NULL DEFAULT '', event_hash TEXT NOT NULL DEFAULT '', dedupe_key TEXT);
CREATE TABLE IF NOT EXISTS viewer_watch_sessions (
            id TEXT PRIMARY KEY,
            username TEXT NOT NULL,
            device_id TEXT,
            started_at_ms INTEGER NOT NULL,
            ended_at_ms INTEGER,
            duration_ms INTEGER NOT NULL DEFAULT 0,
            end_reason TEXT NOT NULL DEFAULT '',
            FOREIGN KEY(username) REFERENCES users(username) ON DELETE CASCADE,
            FOREIGN KEY(device_id) REFERENCES devices(id) ON DELETE SET NULL
        );
CREATE TABLE IF NOT EXISTS user_alas_preferences (
            username TEXT PRIMARY KEY,
            restart_on_exit INTEGER NOT NULL DEFAULT 0 CHECK(restart_on_exit IN (0, 1)),
            updated_at INTEGER NOT NULL,
            FOREIGN KEY(username) REFERENCES users(username) ON DELETE CASCADE
        );
CREATE TABLE IF NOT EXISTS login_challenges (
            challenge_id TEXT PRIMARY KEY,
            salt TEXT NOT NULL,
            bits INTEGER NOT NULL,
            max_number INTEGER NOT NULL,
            expires REAL NOT NULL,
            ip TEXT NOT NULL,
            username TEXT NOT NULL,
            used INTEGER NOT NULL DEFAULT 0 CHECK(used IN (0, 1)),
            issued_at REAL NOT NULL
        );
CREATE TABLE IF NOT EXISTS login_guard_state (
            singleton TEXT PRIMARY KEY,
            failures_json TEXT NOT NULL,
            locked_until_json TEXT NOT NULL,
            updated_at REAL NOT NULL
        );
CREATE TABLE IF NOT EXISTS login_pow_challenges (
            challenge_id TEXT PRIMARY KEY,
            provider TEXT NOT NULL,
            fingerprint TEXT NOT NULL,
            expires REAL NOT NULL,
            ip TEXT NOT NULL,
            username TEXT NOT NULL,
            used INTEGER NOT NULL DEFAULT 0 CHECK(used IN (0, 1))
        );
CREATE TABLE IF NOT EXISTS user_notifications (
            id INTEGER PRIMARY KEY AUTOINCREMENT,
            username TEXT NOT NULL,
            kind TEXT NOT NULL,
            severity TEXT NOT NULL DEFAULT 'info',
            data_json TEXT NOT NULL DEFAULT '{}',
            href TEXT NOT NULL DEFAULT '',
            dedupe_key TEXT NOT NULL DEFAULT '',
            created_at INTEGER NOT NULL,
            read_at INTEGER NULL,
            FOREIGN KEY(username) REFERENCES users(username) ON DELETE CASCADE
        );
CREATE TABLE IF NOT EXISTS access_records (
            id INTEGER PRIMARY KEY AUTOINCREMENT,
            ts INTEGER NOT NULL,
            source_ip TEXT NOT NULL DEFAULT '',
            ip_version INTEGER NOT NULL DEFAULT 4,
            country TEXT NOT NULL DEFAULT '',
            geo_db_epoch INTEGER,
            identity TEXT NOT NULL DEFAULT 'anonymous',
            account TEXT NOT NULL DEFAULT '',
            method TEXT NOT NULL DEFAULT '',
            kind TEXT NOT NULL DEFAULT 'page',
            route_template TEXT NOT NULL DEFAULT '',
            path_sample TEXT NOT NULL DEFAULT '',
            status INTEGER NOT NULL DEFAULT 0,
            duration_ms INTEGER NOT NULL DEFAULT 0,
            decision TEXT NOT NULL DEFAULT 'allow',
            request_id TEXT NOT NULL DEFAULT '',
            user_agent TEXT NOT NULL DEFAULT ''
        );
CREATE TABLE IF NOT EXISTS access_ip_summary (
            bucket_ts INTEGER NOT NULL,
            source_ip TEXT NOT NULL,
            country TEXT NOT NULL DEFAULT '',
            first_seen_ts INTEGER NOT NULL,
            last_seen_ts INTEGER NOT NULL,
            requests INTEGER NOT NULL DEFAULT 0,
            errors_4xx INTEGER NOT NULL DEFAULT 0,
            errors_5xx INTEGER NOT NULL DEFAULT 0,
            denied_ban INTEGER NOT NULL DEFAULT 0,
            denied_geo INTEGER NOT NULL DEFAULT 0,
            observe_geo INTEGER NOT NULL DEFAULT 0,
            dropped INTEGER NOT NULL DEFAULT 0,
            PRIMARY KEY (bucket_ts, source_ip)
        );
CREATE TABLE IF NOT EXISTS ip_bans (
            ip TEXT PRIMARY KEY,
            created_ts INTEGER NOT NULL,
            updated_ts INTEGER NOT NULL,
            expires_ts INTEGER,
            permanent INTEGER NOT NULL DEFAULT 0 CHECK(permanent IN (0, 1)),
            reason TEXT NOT NULL DEFAULT '',
            actor TEXT NOT NULL DEFAULT '',
            revoked_ts INTEGER,
            revoked_by TEXT NOT NULL DEFAULT ''
        );
CREATE TABLE IF NOT EXISTS ip_ban_events (
            id INTEGER PRIMARY KEY AUTOINCREMENT,
            ts INTEGER NOT NULL,
            ip TEXT NOT NULL,
            action TEXT NOT NULL,
            actor TEXT NOT NULL DEFAULT '',
            detail_json TEXT NOT NULL DEFAULT '{}'
        );
CREATE TABLE IF NOT EXISTS users (
            username TEXT PRIMARY KEY,
            password_hash TEXT NOT NULL,
            role TEXT NOT NULL CHECK(role IN ('admin','user')),
            created_at TEXT NOT NULL,
            must_change_password INTEGER NOT NULL DEFAULT 0 CHECK(must_change_password IN (0, 1)),
            video_mode TEXT NOT NULL DEFAULT 'normal' CHECK(video_mode IN ('normal','alas')),
            expires_at INTEGER NULL,
            enabled INTEGER NOT NULL DEFAULT 1 CHECK(enabled IN (0, 1)),
            last_login_at INTEGER NULL,
            last_login_ip TEXT NULL,
            alas_visible INTEGER NOT NULL DEFAULT 1 CHECK(alas_visible IN (0, 1)),
            password_reminder_pending INTEGER NOT NULL DEFAULT 0 CHECK(password_reminder_pending IN (0, 1)),
            qq TEXT NOT NULL DEFAULT ''
);
CREATE TABLE IF NOT EXISTS devices (
            id TEXT PRIMARY KEY,
            name TEXT NOT NULL,
            address TEXT NOT NULL,
            enabled INTEGER NOT NULL DEFAULT 1 CHECK(enabled IN (0, 1)),
            created_at TEXT NOT NULL
);
CREATE TABLE IF NOT EXISTS user_devices (
            username TEXT NOT NULL,
            device_id TEXT NOT NULL,
            can_view INTEGER NOT NULL DEFAULT 1 CHECK(can_view IN (0, 1)),
            can_control INTEGER NOT NULL DEFAULT 1 CHECK(can_control IN (0, 1)),
            source TEXT NOT NULL DEFAULT 'manual',
            PRIMARY KEY(username, device_id),
            FOREIGN KEY(username) REFERENCES users(username) ON DELETE CASCADE,
            FOREIGN KEY(device_id) REFERENCES devices(id) ON DELETE CASCADE
);
CREATE TABLE IF NOT EXISTS user_video_preferences (
            username TEXT PRIMARY KEY,
            profile TEXT NOT NULL,
            adaptive INTEGER NOT NULL DEFAULT 0 CHECK(adaptive IN (0, 1)),
            video_bit_rate INTEGER NOT NULL,
            max_size INTEGER NOT NULL,
            max_fps INTEGER NOT NULL,
            scrcpy_stream_mode TEXT NOT NULL DEFAULT 'raw',
            updated_at INTEGER NOT NULL,
            FOREIGN KEY(username) REFERENCES users(username) ON DELETE CASCADE
);
CREATE TABLE IF NOT EXISTS user_alas_configs (
            username TEXT NOT NULL,
            config_name TEXT NOT NULL,
            device_id TEXT NULL,
            can_run INTEGER NOT NULL DEFAULT 1 CHECK(can_run IN (0, 1)),
            can_edit INTEGER NOT NULL DEFAULT 0 CHECK(can_edit IN (0, 1)),
            is_default INTEGER NOT NULL DEFAULT 0 CHECK(is_default IN (0, 1)),
            updated_at INTEGER NOT NULL,
            config_key TEXT NOT NULL DEFAULT '',
            PRIMARY KEY(username, config_name),
            FOREIGN KEY(username) REFERENCES users(username) ON DELETE CASCADE,
            FOREIGN KEY(device_id) REFERENCES devices(id) ON DELETE SET NULL
);
CREATE TABLE IF NOT EXISTS sessions (
            sid TEXT PRIMARY KEY,
            username TEXT NOT NULL,
            csrf_token TEXT NOT NULL,
            created_at INTEGER NOT NULL,
            expires_at INTEGER NOT NULL,
            idle_expires_at INTEGER NOT NULL,
            absolute_expires_at INTEGER NOT NULL,
            last_seen_at INTEGER,
            client_ip TEXT,
            user_agent TEXT,
            device_id TEXT
);
CREATE TABLE IF NOT EXISTS audit_alerts (
            event_id TEXT PRIMARY KEY,
            audit_id INTEGER NOT NULL,
            ts INTEGER NOT NULL,
            username TEXT NOT NULL DEFAULT '',
            actor_role TEXT NOT NULL DEFAULT 'unknown',
            action TEXT NOT NULL DEFAULT 'event',
            target_type TEXT NOT NULL DEFAULT '',
            target_id TEXT NOT NULL DEFAULT '',
            outcome TEXT NOT NULL DEFAULT 'unknown',
            reason TEXT NOT NULL DEFAULT '',
            severity TEXT NOT NULL DEFAULT 'warning',
            request_id TEXT NOT NULL DEFAULT '',
            source_ip TEXT NOT NULL DEFAULT '',
            detail TEXT NOT NULL DEFAULT '',
            metadata_json TEXT NOT NULL DEFAULT '{}',
            alert_type TEXT NOT NULL DEFAULT 'service_failure',
            title TEXT NOT NULL DEFAULT '系统异常',
            summary TEXT NOT NULL DEFAULT '',
            log_url TEXT NOT NULL DEFAULT '/logs',
            dashboard_visible INTEGER NOT NULL DEFAULT 1 CHECK(dashboard_visible IN (0, 1)),
            handled_at INTEGER,
            handled_by TEXT NOT NULL DEFAULT ''
);
CREATE TABLE IF NOT EXISTS audit_integrity_state (
            singleton INTEGER PRIMARY KEY CHECK(singleton = 1),
            head_event_id INTEGER NOT NULL DEFAULT 0,
            head_event_hash TEXT NOT NULL DEFAULT '',
            event_count INTEGER NOT NULL DEFAULT 0,
            updated_at INTEGER NOT NULL
        , anchor_event_id INTEGER NOT NULL DEFAULT 0, anchor_event_hash TEXT NOT NULL DEFAULT '', pruned_count INTEGER NOT NULL DEFAULT 0);
CREATE TABLE IF NOT EXISTS push_deliveries (id INTEGER PRIMARY KEY AUTOINCREMENT, event_key TEXT NOT NULL UNIQUE, username TEXT NOT NULL, event TEXT NOT NULL, data_json TEXT NOT NULL, state TEXT NOT NULL DEFAULT 'pending', attempts INTEGER NOT NULL DEFAULT 0, next_attempt_at INTEGER NOT NULL DEFAULT 0, created_at INTEGER NOT NULL);
CREATE INDEX IF NOT EXISTS idx_login_pow_expires ON login_pow_challenges(expires);
CREATE INDEX IF NOT EXISTS idx_login_pow_ip ON login_pow_challenges(ip);
CREATE UNIQUE INDEX IF NOT EXISTS ux_user_alas_configs_one_default ON user_alas_configs(username) WHERE is_default=1;
CREATE UNIQUE INDEX IF NOT EXISTS ux_user_alas_configs_key_username ON user_alas_configs(config_key, username);
CREATE INDEX IF NOT EXISTS idx_user_alas_configs_device ON user_alas_configs(device_id);
CREATE INDEX IF NOT EXISTS idx_audit_alerts_pending ON audit_alerts(handled_at, ts DESC, audit_id DESC);
CREATE INDEX IF NOT EXISTS idx_audit_alerts_ts ON audit_alerts(ts DESC, audit_id DESC);
CREATE INDEX IF NOT EXISTS idx_audit_alerts_audit_id ON audit_alerts(audit_id);
CREATE UNIQUE INDEX IF NOT EXISTS idx_audit_event_id ON audit_log(event_id);
CREATE UNIQUE INDEX IF NOT EXISTS idx_audit_dedupe_key
        ON audit_log(dedupe_key) WHERE dedupe_key IS NOT NULL AND dedupe_key != '';
CREATE INDEX IF NOT EXISTS idx_audit_ts_id ON audit_log(ts DESC, id DESC);
CREATE INDEX IF NOT EXISTS idx_audit_actor_id ON audit_log(username, id DESC);
CREATE INDEX IF NOT EXISTS idx_audit_action_id ON audit_log(action, id DESC);
CREATE INDEX IF NOT EXISTS idx_audit_outcome_id ON audit_log(outcome, id DESC);
CREATE INDEX IF NOT EXISTS idx_audit_severity_id ON audit_log(severity, id DESC);
CREATE INDEX IF NOT EXISTS idx_audit_request_id ON audit_log(request_id, id DESC);
CREATE INDEX IF NOT EXISTS idx_push_due ON push_deliveries(state, next_attempt_at);
CREATE INDEX IF NOT EXISTS idx_users_enabled ON users(enabled);
CREATE INDEX IF NOT EXISTS idx_users_expires_at ON users(expires_at);
CREATE INDEX IF NOT EXISTS idx_sessions_username ON sessions(username);
CREATE INDEX IF NOT EXISTS idx_user_devices_device ON user_devices(device_id);
CREATE INDEX IF NOT EXISTS idx_viewer_watch_user_started ON viewer_watch_sessions(username, started_at_ms DESC);
CREATE INDEX IF NOT EXISTS idx_viewer_watch_device_started ON viewer_watch_sessions(device_id, started_at_ms DESC);
CREATE INDEX IF NOT EXISTS idx_viewer_watch_active ON viewer_watch_sessions(ended_at_ms) WHERE ended_at_ms IS NULL;
CREATE INDEX IF NOT EXISTS idx_viewer_watch_ended ON viewer_watch_sessions(ended_at_ms);
CREATE INDEX IF NOT EXISTS idx_login_challenges_expires ON login_challenges(expires);
CREATE INDEX IF NOT EXISTS idx_user_notifications_inbox ON user_notifications(username, id DESC);
CREATE UNIQUE INDEX IF NOT EXISTS ux_user_notifications_dedupe ON user_notifications(username, dedupe_key) WHERE dedupe_key != '';
CREATE INDEX IF NOT EXISTS idx_access_records_ts_id ON access_records(ts DESC, id DESC);
CREATE INDEX IF NOT EXISTS idx_access_records_ip_ts ON access_records(source_ip, ts DESC);
CREATE INDEX IF NOT EXISTS idx_access_records_status ON access_records(status, ts DESC);
CREATE INDEX IF NOT EXISTS idx_access_records_country ON access_records(country, ts DESC);
CREATE INDEX IF NOT EXISTS idx_access_summary_ip ON access_ip_summary(source_ip, bucket_ts DESC);
CREATE INDEX IF NOT EXISTS idx_ip_bans_expires ON ip_bans(expires_ts) WHERE expires_ts IS NOT NULL;
CREATE INDEX IF NOT EXISTS idx_ip_ban_events_ip ON ip_ban_events(ip, ts DESC);
CREATE INDEX IF NOT EXISTS idx_ip_ban_events_ts ON ip_ban_events(ts DESC);
INSERT OR IGNORE INTO settings(key,value) VALUES('_access_log_dropped_total','0');
INSERT OR IGNORE INTO settings(key,value) VALUES('_access_log_last_drop_ts','0');
INSERT OR IGNORE INTO settings(key,value) VALUES('access_log_enabled','true');
INSERT OR IGNORE INTO settings(key,value) VALUES('access_retention_days','7');
INSERT OR IGNORE INTO settings(key,value) VALUES('alas_base_url','http://127.0.0.1:22267');
INSERT OR IGNORE INTO settings(key,value) VALUES('alas_current_config','alas');
INSERT OR IGNORE INTO settings(key,value) VALUES('alas_enabled','false');
INSERT OR IGNORE INTO settings(key,value) VALUES('alas_feature_switches','');
INSERT OR IGNORE INTO settings(key,value) VALUES('alas_token','');
INSERT OR IGNORE INTO settings(key,value) VALUES('auto_stop_minutes','1');
INSERT OR IGNORE INTO settings(key,value) VALUES('auto_stop_time','1');
INSERT OR IGNORE INTO settings(key,value) VALUES('control_idle_minutes','5');
INSERT OR IGNORE INTO settings(key,value) VALUES('disconnect_seconds','15');
INSERT OR IGNORE INTO settings(key,value) VALUES('expiry_reminder_days','3');
INSERT OR IGNORE INTO settings(key,value) VALUES('log_retention_days','30');
INSERT OR IGNORE INTO settings(key,value) VALUES('max_fps','30');
INSERT OR IGNORE INTO settings(key,value) VALUES('max_session_minutes','0');
INSERT OR IGNORE INTO settings(key,value) VALUES('max_size','1280');
INSERT OR IGNORE INTO settings(key,value) VALUES('scrcpy_enabled_stream_modes','raw');
INSERT OR IGNORE INTO settings(key,value) VALUES('scrcpy_stream_mode','raw');
INSERT OR IGNORE INTO settings(key,value) VALUES('session_token_hash_v1','1');
INSERT OR IGNORE INTO settings(key,value) VALUES('stop_alas_on_expiry','false');
INSERT OR IGNORE INTO settings(key,value) VALUES('ui_language','');
INSERT OR IGNORE INTO settings(key,value) VALUES('ui_system_name','ScrcpyGate');
INSERT OR IGNORE INTO settings(key,value) VALUES('ui_theme_mode','system');
INSERT OR IGNORE INTO settings(key,value) VALUES('unwatched_seconds','30');
INSERT OR IGNORE INTO settings(key,value) VALUES('video_adaptive','false');
INSERT OR IGNORE INTO settings(key,value) VALUES('video_bandwidth_preset','');
INSERT OR IGNORE INTO settings(key,value) VALUES('video_bandwidth_profile','');
INSERT OR IGNORE INTO settings(key,value) VALUES('video_bit_rate','3000000');
INSERT OR IGNORE INTO settings(key,value) VALUES('video_custom_profiles','{}');
INSERT OR IGNORE INTO settings(key,value) VALUES('video_default_preset','balanced');
INSERT OR IGNORE INTO settings(key,value) VALUES('video_enabled_presets','');
INSERT OR IGNORE INTO settings(key,value) VALUES('video_fullscreen_profile','sharp');
INSERT OR IGNORE INTO settings(key,value) VALUES('video_max_size_limit','1920');
INSERT OR IGNORE INTO settings(key,value) VALUES('video_preset_balanced_max_fps','30');
INSERT OR IGNORE INTO settings(key,value) VALUES('video_preset_balanced_max_size','1280');
INSERT OR IGNORE INTO settings(key,value) VALUES('video_preset_balanced_video_bit_rate','3000000');
INSERT OR IGNORE INTO settings(key,value) VALUES('video_preset_low_latency_max_fps','30');
INSERT OR IGNORE INTO settings(key,value) VALUES('video_preset_low_latency_max_size','960');
INSERT OR IGNORE INTO settings(key,value) VALUES('video_preset_low_latency_video_bit_rate','2000000');
INSERT OR IGNORE INTO settings(key,value) VALUES('video_preset_sharp_max_fps','30');
INSERT OR IGNORE INTO settings(key,value) VALUES('video_preset_sharp_max_size','1920');
INSERT OR IGNORE INTO settings(key,value) VALUES('video_preset_sharp_video_bit_rate','6000000');
INSERT OR IGNORE INTO settings(key,value) VALUES('video_preset_smooth_max_fps','20');
INSERT OR IGNORE INTO settings(key,value) VALUES('video_preset_smooth_max_size','854');
INSERT OR IGNORE INTO settings(key,value) VALUES('video_preset_smooth_video_bit_rate','1000000');
INSERT OR IGNORE INTO settings(key,value) VALUES('video_profile','balanced');
INSERT OR IGNORE INTO settings(key,value) VALUES('video_quality_migration_version','3');
INSERT OR IGNORE INTO settings(key,value) VALUES('viewer_blur_stop_enabled','false');
INSERT OR IGNORE INTO settings(key,value) VALUES('viewer_blur_stop_minutes','10');
INSERT OR IGNORE INTO settings(key,value) VALUES('viewer_control_renew_enabled','true');
INSERT OR IGNORE INTO settings(key,value) VALUES('viewer_focus_enabled','true');
INSERT OR IGNORE INTO settings(key,value) VALUES('viewer_focus_grace_seconds','30');
INSERT OR IGNORE INTO settings(key,value) VALUES('viewer_focus_reset_seconds','10');
INSERT OR IGNORE INTO settings(key,value) VALUES('viewer_focus_timeout_seconds','300');
INSERT OR IGNORE INTO settings(key,value) VALUES('viewer_grid_idle_enabled','true');
INSERT OR IGNORE INTO settings(key,value) VALUES('viewer_hidden_stop_enabled','true');
INSERT OR IGNORE INTO settings(key,value) VALUES('viewer_hidden_stop_minutes','5');
INSERT OR IGNORE INTO settings(key,value) VALUES('viewer_idle_minutes','30');
INSERT OR IGNORE INTO settings(key,value) VALUES('viewer_stop_settings_synced','false');
INSERT OR IGNORE INTO settings(key,value) VALUES('viewer_warning_seconds','60');
INSERT OR IGNORE INTO settings(key,value) VALUES('workbench_alas_visible','true');
INSERT OR IGNORE INTO audit_integrity_state(singleton,updated_at)
    SELECT 1,unixepoch() WHERE NOT EXISTS (SELECT 1 FROM audit_log);
PRAGMA user_version=3;
