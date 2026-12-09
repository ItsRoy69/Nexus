// Package testdb gives integration tests the fleet's test database: FLEET_TEST_DATABASE_URL
// (from scripts/test-db.sh nexus_test_fleet), migrated and emptied. go test runs packages in
// parallel and they all share that database, so every package that uses it runs its tests
// through Main, which holds a session advisory lock: packages take turns.
package testdb

import (
	"context"
	"fmt"
	"os"
	"testing"

	"github.com/jackc/pgx/v5"
	"github.com/jackc/pgx/v5/pgxpool"

	"nexus.local/fleet/internal/store"
)

const urlVar = "FLEET_TEST_DATABASE_URL"

// Main runs the package's tests while holding the test database lock. Call it from TestMain:
//
//	func TestMain(m *testing.M) { os.Exit(testdb.Main(m)) }
func Main(m *testing.M) int {
	url := os.Getenv(urlVar)
	if url == "" {
		return m.Run() // the database tests skip themselves
	}
	ctx := context.Background()
	conn, err := pgx.Connect(ctx, url)
	if err != nil {
		fmt.Fprintln(os.Stderr, "testdb: open the test database:", err)
		return 1
	}
	defer func() { _ = conn.Close(context.Background()) }() // closing the session releases the lock
	if _, err := conn.Exec(ctx, `SELECT pg_advisory_lock(hashtext('nexus.fleet.tests'))`); err != nil {
		fmt.Fprintln(os.Stderr, "testdb: take the test database lock:", err)
		return 1
	}
	return m.Run()
}

// Open returns a pool on the migrated, emptied test database. It skips the test only when
// FLEET_TEST_DATABASE_URL is unset.
func Open(t testing.TB) *pgxpool.Pool {
	t.Helper()
	url := os.Getenv(urlVar)
	if url == "" {
		t.Skip(urlVar + " is not set (scripts/test-db.sh nexus_test_fleet)")
	}
	ctx := context.Background()
	pool, err := store.Open(ctx, url)
	if err != nil {
		t.Fatalf("open test database: %v", err)
	}
	t.Cleanup(pool.Close)
	if _, err := store.Migrate(ctx, pool); err != nil {
		t.Fatalf("migrate: %v", err)
	}
	if _, err := pool.Exec(ctx, `TRUNCATE fleet.sites, fleet.nodes, fleet.enrolment_tokens, fleet.runs, fleet.step_states,
		fleet.dispatches, fleet.jobs, fleet.job_events, fleet.run_events`); err != nil {
		t.Fatalf("truncate: %v", err)
	}
	return pool
}
