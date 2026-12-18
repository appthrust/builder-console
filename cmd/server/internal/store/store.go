package store

import (
	"context"
	"database/sql"
	"embed"
	"errors"
	"github.com/appthrust/appserver-go/appserver/httpx"
	"github.com/appthrust/appserver-go/appserver/pgstore"
	"github.com/appthrust/builder-console/cmd/server/internal/domain"
	"github.com/lib/pq"
)

//go:embed migrations/*.sql
var migrations embed.FS

type transactions interface {
	Close() error
	Do(context.Context, bool, func(*pgstore.Tx) error) error
}

// Store keeps the same writer lock for auto-migrated and externally owned databases.
type Store struct{ transactions }
type Tx struct {
	*pgstore.Tx
	DirectoryGroups []domain.Group
	HydratePeople   func([]string) (map[string]domain.Person, error)
}

// OpenForSourceCustody runs only in the offline owner process, never the web server.
func OpenForSourceCustody(ctx context.Context, dsn string) (*Store, error) {
	database, err := pgstore.Open(ctx, dsn, migrations, "console_schema_migrations")
	if err != nil {
		return nil, err
	}
	return &Store{transactions: database}, nil
}

func (s *Store) Do(ctx context.Context, write bool, fn func(*Tx) error) error {
	return translate(s.transactions.Do(ctx, write, func(tx *pgstore.Tx) error { return fn(&Tx{Tx: tx}) }))
}

func translate(err error) error {
	if errors.Is(err, sql.ErrNoRows) {
		return httpx.NotFound()
	}
	var pg *pq.Error
	if errors.As(err, &pg) {
		if pg.Constraint == "console_application_iam" {
			return httpx.Conflict("Application access migration protects this record")
		}
		switch pg.Code {
		case "23505":
			if pg.Constraint == "groups_path_key" || pg.Constraint == "apps_group_id_slug_key" || pg.Constraint == "apps_personal_path_key" || pg.Constraint == "redirects_pkey" {
				return httpx.Fail(409, "slug_taken", "This path is already in use")
			}
			return httpx.Fail(409, "conflict", "This value is already in use")
		case "23503", "23514":
			return httpx.Invalid("A referenced resource or value is invalid")
		}
	}
	return err
}
