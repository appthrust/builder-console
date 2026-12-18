package store

import (
	"context"
	"database/sql"
	_ "embed"
	"errors"

	"github.com/lib/pq"
)

//go:embed custody_catalog.sql
var custodyCatalogSQL string

var errCustodyCatalog = errors.New("unexpected Console custody catalog")

// TestCustodyCatalogReference derives the pin in a fresh, disposable PG17
// database. Never construct a reference schema on either verification peer.
func custodyCatalogHash(ctx context.Context, tx *sql.Tx) (string, error) {
	if _, err := tx.ExecContext(ctx, `SET LOCAL search_path = pg_catalog, pg_temp;
		SET LOCAL quote_all_identifiers = off; SET LOCAL standard_conforming_strings = on`); err != nil {
		return "", err
	}
	var digest string
	err := tx.QueryRowContext(ctx, custodyCatalogSQL).Scan(&digest)
	return digest, err
}

func verifyCustodyCatalog(ctx context.Context, tx *sql.Tx) error {
	digest, err := custodyCatalogHash(ctx, tx)
	if err != nil || digest != custodyCatalogDigest {
		return errCustodyCatalog
	}
	// The existing read-only guard also checks role memberships, effective
	// privileges and the precise CNPG exceptions. It requires current_schema()
	// to be public. Keep pg_catalog implicitly first, pg_temp explicitly last.
	if _, err := tx.ExecContext(ctx, `SET LOCAL search_path = public, pg_temp;`+custodyGuard+`
		SET LOCAL search_path = pg_catalog, pg_temp`); err != nil {
		return errCustodyCatalog
	}

	entries, err := migrations.ReadDir("migrations")
	if err != nil || len(entries) != 14 || entries[len(entries)-1].Name() != custodyVersion {
		return errCustodyCatalog
	}
	versions := make([]string, len(entries))
	for i, entry := range entries {
		versions[i] = entry.Name()
	}
	// One extra row is enough to reject a future or otherwise foreign ledger.
	var complete bool
	err = tx.QueryRowContext(ctx, `SELECT ARRAY(SELECT version::text COLLATE "C"
		FROM public.console_schema_migrations ORDER BY 1 LIMIT 15) = $1::text[]`, pq.Array(versions)).Scan(&complete)
	if err != nil || !complete {
		return errCustodyCatalog
	}
	return nil
}
