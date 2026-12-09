package service

import (
	"os"
	"testing"

	"nexus.local/fleet/internal/testdb"
)

// TestMain holds the shared test database lock while this package's tests run.
func TestMain(m *testing.M) { os.Exit(testdb.Main(m)) }
