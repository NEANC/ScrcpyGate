package api

import (
	"fmt"
	"os"
	"syscall"
)

// logIdentity binds a cursor to an open Windows file and excludes hard links to unrelated files.
func logIdentity(f *os.File) (string, error) {
	var st syscall.ByHandleFileInformation
	if e := syscall.GetFileInformationByHandle(syscall.Handle(f.Fd()), &st); e != nil {
		return "", e
	}
	if st.NumberOfLinks != 1 {
		return "", os.ErrPermission
	}
	return fmt.Sprintf("%x-%x-%x", st.VolumeSerialNumber, st.FileIndexHigh, st.FileIndexLow), nil
}
