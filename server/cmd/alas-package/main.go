// Command alas-package generates the companion without network access or user data.
package main

import (
	"github.com/Ange-Katrina/ScrcpyGate/server/internal/alas"
	"log"
	"os"
)

// main sends the archive to stdout so image builds can capture it as a single file.
func main() {
	if e := alas.Package(os.Stdout); e != nil {
		log.Fatal(e)
	}
}
