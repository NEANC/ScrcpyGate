//go:build unix

package api

import (
	"fmt"
	"os"
	"syscall"
)

// logIdentity excludes hard links and detects rotation independently of the file's length.
func logIdentity(f *os.File) (string, error) {
	st, e := f.Stat()
	if e != nil {
		return "", e
	}
	v := st.Sys().(*syscall.Stat_t)
	if v.Nlink != 1 {
		return "", os.ErrPermission
	}
	return fmt.Sprintf("%x-%x", v.Dev, v.Ino), nil
}
