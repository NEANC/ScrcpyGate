package storage

import (
	"path/filepath"
	"testing"
)

func TestDeviceMappingUpgradeAndSnapshot(t *testing.T) {
	dir := t.TempDir()
	db, err := Open(dir)
	if err != nil {
		t.Fatal(err)
	}
	// Reproduce a schema 4 installation predating device-only mappings.
	if _, err = db.Exec(`DROP TABLE device_alas_configs;
 INSERT INTO devices(id,name,address,created_at) VALUES('raw','Desk','host.test:5555','');
 INSERT INTO users(username,password_hash,role,created_at) VALUES('viewer','','user','');
 INSERT INTO user_alas_configs(username,config_name,config_key,device_id,updated_at) VALUES('viewer','Demo','demo','raw',0)`); err != nil {
		t.Fatal(err)
	}
	if err = db.Close(); err != nil {
		t.Fatal(err)
	}
	db, err = Open(dir)
	if err != nil {
		t.Fatal(err)
	}
	defer db.Close()
	if _, err = db.Exec("INSERT INTO device_alas_configs(config_key,config_name,device_id,updated_at) VALUES('demo','Demo','raw',1)"); err != nil {
		t.Fatal(err)
	}
	backup := t.TempDir()
	if _, err = db.Exec("VACUUM INTO ?", filepath.Join(backup, "webscrcpy.db")); err != nil {
		t.Fatal(err)
	}
	restored, err := Open(backup)
	if err != nil {
		t.Fatal(err)
	}
	defer restored.Close()
	var name string
	if err = restored.QueryRow("SELECT b.username FROM user_alas_configs b JOIN device_alas_configs USING(config_key,device_id)").Scan(&name); err != nil || name != "viewer" || db.PublicID("raw") != restored.PublicID("raw") {
		t.Fatal(name, err)
	}
	if _, err = restored.Exec("DELETE FROM devices WHERE id='raw'"); err != nil {
		t.Fatal(err)
	}
	var ok bool
	if err = restored.QueryRow("SELECT NOT EXISTS(SELECT 1 FROM device_alas_configs) AND EXISTS(SELECT 1 FROM user_alas_configs WHERE device_id IS NULL)").Scan(&ok); err != nil || !ok {
		t.Fatal("incorrect device cleanup", err)
	}
}
