package store

import (
	"context"
	"database/sql"
	"errors"
	"regexp"
	"strings"

	"github.com/google/uuid"
)

var (
	errCustodyReproof    = errors.New("Console custody verification failed")
	custodyIssuerSegment = regexp.MustCompile(`^[A-Za-z0-9._~-]+$`)
)

// VerifySourceCustody attests an already installed schema. Neither endpoint
// may be migrated, repaired or drained as a side effect of missing evidence.
func VerifySourceCustody(ctx context.Context, dsn, project, primary, replica, issuer string, ids [2]uuid.UUID) (string, error) {
	if ids[0] == uuid.Nil || ids[1] == uuid.Nil || ids[0] == ids[1] || !validCustodyIssuer(issuer) {
		return "", errCustodyReproof
	}
	receipt, err := withCustodyPeers(ctx, dsn, project, primary, replica, ids, "verify-source-custody", func(nodes [2]*sql.Conn, trust *custodyTrust) error {
		return verifyCustodyPeers(ctx, nodes, trust, project, primary, replica, issuer)
	})
	// Do not propagate connection, driver or catalog errors to the caller.
	if err == errCustodyOwner || err == errCustodyTrust {
		return "", err
	}
	if err != nil || ctx.Err() != nil {
		return "", errCustodyReproof
	}
	return receipt, nil
}

// Match the installation-admin request grammar, without normalizing the
// issuer: its exact bytes, including any realm path, identify the source.
func validCustodyIssuer(issuer string) bool {
	rest, ok := strings.CutPrefix(issuer, "https://")
	if !ok || len(issuer) > 512 {
		return false
	}
	host, path, hasPath := strings.Cut(rest, "/")
	if len(host) > 253 {
		return false
	}
	for label := range strings.SplitSeq(host, ".") {
		if !custodyProject.MatchString(label) {
			return false
		}
	}
	if hasPath {
		for part := range strings.SplitSeq(path, "/") {
			if part == "." || part == ".." || !custodyIssuerSegment.MatchString(part) {
				return false
			}
		}
	}
	return true
}

func verifyCustodyPeers(ctx context.Context, nodes [2]*sql.Conn, trust *custodyTrust, project, primary, replica, issuer string) error {
	var peers [2]*sql.Tx
	for i, conn := range nodes {
		tx, err := beginCustodyReproof(ctx, conn)
		if err != nil {
			return err
		}
		defer tx.Rollback()
		peers[i] = tx
	}
	// Authenticate both physical peers before inspecting either catalog. Keep
	// both transactions on those same connections until all checks finish.
	pin, err := custodyPair(ctx, peers[0], peers[1], primary, replica)
	if err != nil {
		return err
	}
	if !trust.current() {
		return errCustodyTrust
	}
	for _, tx := range peers {
		if err := verifyCustodyPeer(ctx, tx, project, issuer); err != nil {
			return err
		}
	}
	if current, err := custodyPair(ctx, peers[0], peers[1], primary, replica); err != nil || current != pin {
		return errCustodyReproof
	}
	for _, tx := range peers {
		if err := exclusiveCustodyOwner(ctx, tx); err != nil {
			return err
		}
	}
	if !trust.current() {
		return errCustodyTrust
	}
	if err := peers[1].Commit(); err != nil {
		return err
	}
	return peers[0].Commit()
}

func beginCustodyReproof(ctx context.Context, conn *sql.Conn) (*sql.Tx, error) {
	tx, err := conn.BeginTx(ctx, &sql.TxOptions{Isolation: sql.LevelRepeatableRead, ReadOnly: true})
	if err != nil {
		return nil, err
	}
	if _, err := tx.ExecContext(ctx, `SET LOCAL search_path = pg_catalog, pg_temp;
		SET LOCAL lock_timeout = '5s'; SET LOCAL statement_timeout = '30s'`); err != nil {
		_ = tx.Rollback()
		return nil, err
	}
	return tx, nil
}

func verifyCustodyPeer(ctx context.Context, tx *sql.Tx, project, issuer string) error {
	var ready bool
	err := tx.QueryRowContext(ctx, `SELECT pg_catalog.current_setting('server_version_num')::integer / 10000 = 17
		AND pg_catalog.current_setting('transaction_read_only') = 'on'`).Scan(&ready)
	if err != nil || !ready {
		return errCustodyReproof
	}
	if err := exclusiveCustodyOwner(ctx, tx); err != nil {
		return err
	}
	if err := verifyCustodyCatalog(ctx, tx); err != nil {
		return err
	}
	if current, err := custodyMarker(ctx, tx, project); err != nil || current != issuer {
		return errCustodyReproof
	}
	return nil
}
