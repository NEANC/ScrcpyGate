package api

import (
	"context"
	"github.com/Ange-Katrina/ScrcpyGate/server/internal/alas"
)

// localSetup only talks to the local helper started by the host administrator.
func localSetup(ctx context.Context, action, ticket string) M {
	if result := requestHelper(ctx, action, ticket); result != nil {
		return result
	}
	if action == "detect" {
		c, _ := alas.NewClient(alas.DefaultURL, "")
		result := c.Probe(ctx, false)
		if result["state"] == "token_missing" {
			result["state"] = "auth"
		}
		return M{"state": result["state"], "url": alas.DefaultURL}
	}
	return M{"state": "unavailable"}
}
