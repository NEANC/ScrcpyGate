package storage

import (
	"encoding/hex"
	"os"
	"path/filepath"
	"strings"
	"sync"
	"testing"
)

// TestBandwidthDefaults checks fresh installs, legacy choices and an explicit opt-out after migration.
func TestBandwidthDefaults(t *testing.T) {
	db, err := Open(t.TempDir())
	if err != nil {
		t.Fatal(err)
	}
	defer db.Close()
	const preset, profile = "video_bandwidth_preset", "video_bandwidth_profile"
	check := func(a, b string) {
		t.Helper()
		if db.Setting(preset, "?") != a || db.Setting(profile, "?") != b {
			t.Fatalf("bandwidth = %q, %q, want %q, %q", db.Setting(preset, "?"), db.Setting(profile, "?"), a, b)
		}
	}
	check("auto", "h264:auto")
	for _, pair := range [][2]string{{"", ""}, {"5mbps", ""}, {"", "h264:2mbps"}, {"5mbps", "h264:2mbps"}} {
		if _, err := db.Exec("DELETE FROM settings WHERE key='migration_video_auto_v1'"); err != nil {
			t.Fatal(err)
		}
		if err := db.Save(map[string]string{preset: pair[0], profile: pair[1]}); err != nil {
			t.Fatal(err)
		}
		if err := db.setup(); err != nil {
			t.Fatal(err)
		}
		if pair == [2]string{} {
			check("auto", "h264:auto")
		} else {
			check(pair[0], pair[1])
		}
		if err := db.Save(map[string]string{preset: "", profile: ""}); err != nil {
			t.Fatal(err)
		}
		for range 2 {
			if err := db.setup(); err != nil {
				t.Fatal(err)
			}
			check("", "")
		}
	}
}

// TestStore checks fresh schema, existing settings and durable parallel writes.
func TestStore(t *testing.T) {
	dir := t.TempDir()
	db, e := Open(dir)
	if e != nil {
		t.Fatal(e)
	}
	if _, e = db.InitAdmin("regression-password"); e != nil {
		t.Fatal(e)
	}
	var hash, mode string
	if e = db.QueryRow("select password_hash from users where username='admin'").Scan(&hash); e != nil || !CheckPassword("regression-password", hash) || CheckPassword("wrong", hash) {
		t.Fatal(e)
	}
	var exitPreferences int
	if e = db.QueryRow("SELECT count(*) FROM sqlite_master WHERE type='table' AND name='user_alas_preferences'").Scan(&exitPreferences); e != nil || exitPreferences != 0 {
		t.Fatalf("fresh database created retired ALAS preferences table: %d, %v", exitPreferences, e)
	}
	if e = db.QueryRow("PRAGMA journal_mode").Scan(&mode); e != nil || mode != "wal" {
		t.Fatal(e, mode)
	}
	var group sync.WaitGroup
	for i := range 12 {
		group.Go(func() {
			if _, e := db.Exec("INSERT INTO settings(key,value) VALUES(?,?)", i, "saved"); e != nil {
				t.Error(e)
			}
		})
	}
	group.Wait()
	db.Close()
	db, e = Open(dir)
	if e != nil {
		t.Fatal(e)
	}
	defer db.Close()
	if _, e = db.InitAdmin("different-value"); e != nil {
		t.Fatal(e)
	}
	if db.Setting("10", "") != "saved" || db.Setting("max_fps", "") != "30" {
		t.Fatal("lost settings")
	}
	if _, e := os.Stat(filepath.Join(dir, "webscrcpy.db")); e != nil {
		t.Fatal(e)
	}
	var n int
	if e = db.QueryRow("SELECT count(*) FROM users WHERE password_hash=?", hash).Scan(&n); e != nil || n != 1 {
		t.Fatal("overwrote admin", e)
	}
}

// TestLegacyALASPreferencesRemainUntouched keeps the obsolete table for existing databases.
func TestLegacyALASPreferencesRemainUntouched(t *testing.T) {
	db, err := Open(t.TempDir())
	if err != nil {
		t.Fatal(err)
	}
	defer db.Close()
	if _, err = db.InitAdmin("regression-password"); err != nil {
		t.Fatal(err)
	}
	if _, err = db.Exec(`CREATE TABLE user_alas_preferences (username TEXT PRIMARY KEY, restart_on_exit INTEGER, updated_at INTEGER);
INSERT INTO user_alas_preferences VALUES ('admin',1,123);`); err != nil {
		t.Fatal(err)
	}
	if err = db.Provision(); err != nil {
		t.Fatal(err)
	}
	var enabled int
	if err = db.QueryRow("SELECT restart_on_exit FROM user_alas_preferences WHERE username='admin'").Scan(&enabled); err != nil || enabled != 1 {
		t.Fatalf("legacy preference was changed: %d, %v", enabled, err)
	}
}

// TestSecret checks key rotation, format separation and provisioning after restart.
func TestSecret(t *testing.T) {
	dir := t.TempDir()
	for _, k := range []string{"ALAS_TOKEN_ENCRYPTION_KEY", "ALAS_TOKEN_ENCRYPTION_KEY_FILE", "ALAS_TOKEN_ENCRYPTION_KEY_PREVIOUS"} {
		t.Setenv(k, "")
	}
	db, e := Open(dir)
	if e != nil {
		t.Fatal(e)
	}
	defer db.Close()
	if e = db.Provision(); e != nil {
		t.Fatal(e)
	}
	p, e := db.Seal("p1:", "测试")
	if e != nil || !strings.HasPrefix(p, "p1:") {
		t.Fatal(e)
	}
	if _, e = db.Unseal("a1:", p); e == nil {
		t.Fatal("accepted push config as ALAS token")
	}
	key, e := os.ReadFile(filepath.Join(dir, ".alas-token-encryption-key"))
	if e != nil {
		t.Fatal(e)
	}
	t.Setenv("ALAS_TOKEN_ENCRYPTION_KEY_PREVIOUS", strings.TrimSpace(string(key)))
	t.Setenv("ALAS_TOKEN_ENCRYPTION_KEY", hex.EncodeToString(make([]byte, 32)))
	if text, e := db.Unseal("p1:", p); e != nil || text != "测试" {
		t.Fatal(e)
	}
}

// TestUpgradeV3 checks a clean installation, an in-place upgrade and a second startup.
func TestUpgradeV3(t *testing.T) {
	dir := t.TempDir()
	db, err := Open(dir)
	if err != nil {
		t.Fatal(err)
	}
	defer db.Close()
	check := func(db *Store) {
		t.Helper()
		var version, retired int
		if err := db.QueryRow("PRAGMA user_version").Scan(&version); err != nil || version != 4 {
			t.Fatal(version, err)
		}
		err := db.QueryRow(`SELECT
    (SELECT count(*) FROM sqlite_master WHERE name IN ('login_challenges','viewer_watch_sessions','access_ip_summary','audit_alerts')) +
    (SELECT count(*) FROM pragma_table_info('access_records') WHERE name IN ('country','geo_db_epoch')) +
    (SELECT count(*) FROM settings WHERE key GLOB 'geo_*' OR key GLOB '_geo_*' OR key IN (
    'session_token_hash_v1','video_adaptive','video_quality_migration_version','auto_stop_time','auto_stop_minutes',
    'disconnect_seconds','unwatched_seconds','_access_log_last_drop_ts','_access_log_dropped_total',
    'ui_system_name','ui_language','ui_theme_mode'))`).Scan(&retired)
		if err != nil || retired != 0 {
			t.Fatal("retired data", retired, err)
		}
	}
	check(db)
	public := db.PublicID("screen")
	_, err = db.Exec(`
   PRAGMA user_version=3;
   DELETE FROM settings WHERE key IN ('migration_video_auto_v1','video_bandwidth_preset','video_bandwidth_profile');
   DROP TABLE codec_cache;
   CREATE TABLE login_challenges(id);
   CREATE TABLE viewer_watch_sessions(id);
   CREATE TABLE access_ip_summary(id);
   CREATE TABLE audit_alerts(id);
   ALTER TABLE access_records ADD COLUMN country TEXT NOT NULL DEFAULT '';
   ALTER TABLE access_records ADD COLUMN geo_db_epoch INTEGER;
   CREATE INDEX idx_access_records_country ON access_records(country, ts DESC);
   INSERT INTO access_records(ts,source_ip,status,country) VALUES(1,'192.0.2.3',403,'DE');
   INSERT INTO users(username,password_hash,role,created_at) VALUES('owner','hash','admin','today');
   INSERT INTO devices(id,name,address,created_at) VALUES('screen','Demo','usb','today');
   INSERT INTO user_devices(username,device_id) VALUES('owner','screen');
   INSERT INTO user_alas_configs(username,config_name,device_id,updated_at) VALUES('owner','Daily','screen',1);
   INSERT INTO login_pow_challenges(challenge_id,provider,fingerprint,expires,ip,username) VALUES('active','pow','test',1,'local','owner');
   INSERT INTO audit_log(ts,username,action,event_hash) VALUES(1,'owner','login','original');
   INSERT INTO settings(key,value) VALUES('session_token_hash_v1','1'),('geo_mode','observe'),('_geo_update_state','{}'),
     ('runtime_options_v1','{"VIEWER_WATCH_RETENTION_DAYS":7,"ADB_ROTATION_POLL_INTERVAL":1,"SESSION_IDLE_HOURS":6}');
 `)
	if err != nil {
		t.Fatal(err)
	}
	if err = db.Close(); err != nil {
		t.Fatal(err)
	}
	for range 2 {
		next, err := Open(dir)
		if err != nil {
			t.Fatal(err)
		}
		defer next.Close()
		check(next)
		if next.Setting("video_bandwidth_profile", "") != "h264:auto" {
			t.Fatal("missing auto bandwidth after upgrade")
		}
		var retained int
		err = next.QueryRow(`SELECT count(*) FROM user_devices
    JOIN user_alas_configs USING(username,device_id)
    JOIN login_pow_challenges USING(username) JOIN audit_log USING(username)
    WHERE config_name='Daily' AND can_control=1 AND event_hash='original'
    AND EXISTS (SELECT 1 FROM access_records WHERE status=403)
    AND EXISTS (SELECT 1 FROM sqlite_master WHERE type='table' AND name='codec_cache')`).Scan(&retained)
		if err != nil || retained != 1 || public != next.PublicID("screen") || next.Setting("runtime_options_v1", "") != `{"SESSION_IDLE_HOURS":6}` {
			t.Fatal("lost active data", retained, err)
		}
		if err = next.Close(); err != nil {
			t.Fatal(err)
		}
	}
}

// TestUnsupportedSchema keeps unknown databases out of the migration path.
func TestUnsupportedSchema(t *testing.T) {
	dir := t.TempDir()
	db, err := Open(dir)
	if err != nil {
		t.Fatal(err)
	}
	if _, err = db.Exec("PRAGMA user_version=5"); err != nil {
		t.Fatal(err)
	}
	db.Close()
	if other, err := Open(dir); err == nil {
		other.Close()
		t.Fatal("opened future schema")
	}
}

// TestUpgradeRollback keeps the old schema usable if any step of the upgrade fails.
func TestUpgradeRollback(t *testing.T) {
	dir := t.TempDir()
	db, err := Open(dir)
	if err != nil {
		t.Fatal(err)
	}
	defer db.Close()
	_, err = db.Exec(`PRAGMA user_version=3;
 CREATE TABLE login_challenges(id);
 ALTER TABLE access_records ADD COLUMN country TEXT;
 ALTER TABLE access_records ADD COLUMN geo_db_epoch INTEGER;
 INSERT INTO settings VALUES('video_adaptive','false');
 CREATE TRIGGER fail_cleanup BEFORE DELETE ON settings BEGIN SELECT RAISE(ABORT,'stop'); END;`)
	if err != nil {
		t.Fatal(err)
	}
	if other, err := Open(dir); err == nil {
		other.Close()
		t.Fatal("unexpected migration success")
	}
	var version int
	if err := db.QueryRow("PRAGMA user_version").Scan(&version); err != nil || version != 3 {
		t.Fatal(version, err)
	}
	if _, err = db.Exec("SELECT country,geo_db_epoch FROM access_records; SELECT id FROM login_challenges"); err != nil {
		t.Fatal("partial migration", err)
	}
}
