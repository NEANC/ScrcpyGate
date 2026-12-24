//go:build !linux

package api

import "context"

// requestHelper is unavailable on hosts without Linux abstract sockets.
func requestHelper(context.Context, string, string) M { return nil }
