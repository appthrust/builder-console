package store

import (
	"context"
	"database/sql"
	"embed"
	"errors"
	"io/fs"
	"slices"
	"time"

	"github.com/appthrust/appserver-go/appserver/pgstore"
	"github.com/lib/pq"
)

const custodyVersion = "014_application_iam_hold.sql"

// Ordinary installations continue to use the existing automatic migrations.
// The source custodian's SECURITY DEFINER functions must never be installed by
// the web process, including on the first start of a fresh database.
type servingMigrations struct{ embed.FS }

func (m servingMigrations) ReadDir(dir string) ([]fs.DirEntry, error) {
	entries, err := m.FS.ReadDir(dir)
	return slices.DeleteFunc(entries, func(e fs.DirEntry) bool { return e.Name() == custodyVersion }), err
}

func Open(ctx context.Context, dsn string) (*Store, error) {
	db, err := sql.Open("postgres", dsn)
	if err != nil {
		return nil, err
	}
	var custody bool
	err = db.QueryRowContext(ctx, `SELECT to_regclass('console_access_holds') IS NOT NULL`).Scan(&custody)
	if err != nil {
		_ = db.Close()
		return nil, err
	}
	if !custody {
		_ = db.Close()
		ordinary, err := pgstore.Open(ctx, dsn, servingMigrations{migrations}, "console_schema_migrations")
		if err != nil {
			return nil, err
		}
		return &Store{transactions: ordinary}, nil
	}
	if err := checkRuntimeRole(ctx, db); err != nil {
		_ = db.Close()
		return nil, err
	}
	db.SetMaxOpenConns(10)
	db.SetMaxIdleConns(5)
	db.SetConnMaxLifetime(30 * time.Minute)
	return &Store{transactions: &runtimeStore{db}}, nil
}

// The serving role must not be able to replace guards, mint/revoke proofs or
// write a migration state. PostgreSQL checks inherited and column grants too.
func checkRuntimeRole(ctx context.Context, db *sql.DB) error {
	var safe bool
	err := db.QueryRowContext(ctx, `SELECT current_user = session_user
		AND NOT pg_has_role(d.datdba, 'MEMBER') AND NOT has_schema_privilege(current_schema(),'CREATE')
		AND NOT EXISTS (SELECT FROM pg_roles r WHERE r.rolname <> session_user AND pg_has_role(r.oid, 'SET'))
		AND NOT EXISTS (SELECT FROM pg_class c WHERE c.relnamespace=current_schema()::regnamespace
		  AND c.relname IN ('apps','app_access_requests','app_owners','console_migrations','console_schema_migrations','console_access_holds')
		  AND (pg_has_role(c.relowner,'MEMBER') OR has_table_privilege(c.oid,'TRUNCATE,TRIGGER')))
		AND NOT EXISTS (SELECT FROM pg_proc p WHERE p.pronamespace=current_schema()::regnamespace
		  AND p.proname IN ('console_begin_access_hold','console_pin_access_hold','console_revoke_access_hold',
		    'console_guard_access_writer','console_guard_access_app','console_guard_hold_receipt','console_guard_hold_source','console_guard_hold_app')
		  AND (pg_has_role(p.proowner,'MEMBER') OR (p.prorettype <> 'trigger'::regtype AND has_function_privilege(p.oid,'EXECUTE'))))
		AND NOT has_any_column_privilege('console_access_holds','SELECT,INSERT,UPDATE')
		AND NOT has_table_privilege('console_access_holds','DELETE')
		AND NOT has_any_column_privilege('console_schema_migrations','INSERT,UPDATE')
		AND NOT has_table_privilege('console_schema_migrations','DELETE')
		AND NOT EXISTS (SELECT FROM unnest(ARRAY['application_iam_hold','application_iam','application_iam_plan','application_iam_target']) AS n
		  WHERE has_column_privilege('apps',n,'INSERT,UPDATE'))
		FROM pg_database d WHERE d.datname=current_database()`).Scan(&safe)
	if err != nil || !safe {
		return errors.New("Console source custody requires a restricted serving role")
	}
	entries, err := migrations.ReadDir("migrations")
	if err != nil {
		return err
	}
	versions := make([]string, len(entries))
	for i, entry := range entries {
		versions[i] = entry.Name()
	}
	var installed int
	if err := db.QueryRowContext(ctx, `SELECT count(*) FROM console_schema_migrations WHERE version = ANY($1::text[])`, pq.Array(versions)).Scan(&installed); err != nil || installed != len(versions) {
		return errors.New("Console schema requires offline migration")
	}
	return nil
}

// pgstore.Open always executes CREATE TABLE, even with a fully migrated DB.
// Use its Tx and lock protocol without DDL on the restricted connection.
type runtimeStore struct{ *sql.DB }

func (s *runtimeStore) Do(ctx context.Context, write bool, fn func(*pgstore.Tx) error) error {
	options := &sql.TxOptions{Isolation: sql.LevelRepeatableRead, ReadOnly: true}
	if write {
		options = &sql.TxOptions{Isolation: sql.LevelReadCommitted}
	}
	tx, err := s.BeginTx(ctx, options)
	if err != nil {
		return err
	}
	defer tx.Rollback()
	if write {
		if _, err := tx.ExecContext(ctx, `SELECT pg_advisory_xact_lock(170106, 1)`); err != nil {
			return err
		}
	}
	if err := fn(&pgstore.Tx{SQL: tx, Context: ctx}); err != nil {
		return err
	}
	return tx.Commit()
}
