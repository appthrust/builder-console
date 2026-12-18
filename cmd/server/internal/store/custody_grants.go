package store

import (
	"context"
	"database/sql"
	_ "embed"
	"errors"
	"net/netip"
	"net/url"
	"os"
	"regexp"
	"strings"
	"time"
	"unicode"

	"github.com/google/uuid"
	"github.com/lib/pq"
)

//go:embed custody_grants_guard.sql
var custodyGuard string

//go:embed custody_grants.sql
var custodyGrants string

//go:embed custody_grants_verify.sql
var custodyVerify string

var (
	custodyProject  = regexp.MustCompile(`^[a-z0-9]([-a-z0-9]{0,61}[a-z0-9])?$`)
	custodyPassword = regexp.MustCompile(`^[0-9a-f]{64}$`)
	errCustodyOwner = errors.New("invalid Console custody owner connection")
)

// Accept only the controller's private provider URI. In particular, never let
// libpq environment, service files, hostaddr or options override the TLS peer.
func custodyConfigs(dsn, project, primary, replica string) ([2]pq.Config, error) {
	var configs [2]pq.Config
	for i, ip := range [2]string{primary, replica} {
		address, err := netip.ParseAddr(ip)
		if err != nil || !address.Is4() || !address.IsPrivate() || primary == replica {
			return configs, errCustodyOwner
		}
		configs[i].Hostaddr = address
	}
	u, err := url.Parse(dsn)
	if err != nil || !custodyProject.MatchString(project) || u.Scheme != "postgresql" ||
		u.Host != "builder-console-database-rw."+project+".svc:5432" || u.Path != "/app" ||
		u.Fragment != "" || u.User.Username() != "app" {
		return configs, errCustodyOwner
	}
	password, _ := u.User.Password()
	q, err := url.ParseQuery(u.RawQuery)
	if err != nil || !custodyPassword.MatchString(password) || len(q) != 2 ||
		len(q["sslmode"]) != 1 || q.Get("sslmode") != "verify-full" ||
		len(q["sslrootcert"]) != 1 || q.Get("sslrootcert") != "/trust/ca.crt" {
		return configs, errCustodyOwner
	}
	// Hostaddr fixes the TCP destination; Host is the verified DNS identity.
	// Neither service DNS nor a multi-host fallback may select another Pod.
	for i, host := range [2]string{u.Hostname(), "builder-console-database-ro." + project + ".svc"} {
		configs[i] = pq.Config{
			Host: host, Hostaddr: configs[i].Hostaddr, Port: 5432, User: "app", Database: "app", Password: password,
			SSLMode: pq.SSLModeVerifyFull, SSLRootCert: q.Get("sslrootcert"), SSLSNI: true,
			ClientEncoding: "UTF8", Datestyle: "ISO, MDY", ConnectTimeout: 5 * time.Second,
		}
	}
	return configs, nil
}

// SeparateSourceCustody runs only in the offline Job, after the provider has
// rotated the owner password. No runtime login or cluster administration is
// needed to install, validate or replay the Console grants.
func SeparateSourceCustody(ctx context.Context, dsn, project, primary, replica string, ids [2]uuid.UUID) (string, error) {
	return withCustodyPeers(ctx, dsn, project, primary, replica, ids, "separate-source-custody", func(nodes [2]*sql.Conn, trust *custodyTrust) error {
		return applySourceCustody(ctx, nodes, project, primary, replica, trust)
	})
}

func withCustodyPeers(ctx context.Context, dsn, project, primary, replica string, ids [2]uuid.UUID, command string, use func([2]*sql.Conn, *custodyTrust) error) (string, error) {
	configs, err := custodyConfigs(dsn, project, primary, replica)
	if err != nil {
		return "", err
	}
	ca, err := os.Open(configs[0].SSLRootCert)
	if err != nil {
		return "", errCustodyTrust
	}
	defer ca.Close()
	trust, err := readCustodyTrust(ca, ids, command)
	if err != nil {
		return "", err
	}
	if err := useCustodyConnections(ctx, configs, trust, use); err != nil {
		return "", err
	}
	if !trust.current() {
		return "", errCustodyTrust
	}
	return trust.receipt, nil
}

func useCustodyConnections(ctx context.Context, configs [2]pq.Config, trust *custodyTrust, use func([2]*sql.Conn, *custodyTrust) error) error {
	// Give both verify-full handshakes the same parsed root. A projected
	// volume can switch generations between two independent pq file reads.
	key := uuid.NewString()
	if err := pq.RegisterTLSConfig(key, trust.tlsConfig()); err != nil {
		return errCustodyTrust
	}
	defer pq.RegisterTLSConfig(key, nil)
	var nodes [2]*sql.Conn
	for i, cfg := range configs {
		cfg.SSLMode = pq.SSLMode("pqgo-" + key)
		cfg.SSLRootCert = ""
		connector, err := pq.NewConnectorConfig(cfg)
		if err != nil {
			return errCustodyOwner
		}
		db := sql.OpenDB(connector)
		defer db.Close()
		nodes[i], err = db.Conn(ctx)
		if err != nil {
			return err
		}
		defer nodes[i].Close()
	}
	return use(nodes, trust)
}

func applySourceCustody(ctx context.Context, nodes [2]*sql.Conn, project, primary, replica string, trust *custodyTrust) error {
	writer, err := nodes[0].BeginTx(ctx, &sql.TxOptions{Isolation: sql.LevelReadCommitted})
	if err != nil {
		return err
	}
	defer writer.Rollback()
	issuer, err := prepareCustody(ctx, writer, project, false)
	if err != nil {
		return err
	}
	standby, err := nodes[1].BeginTx(ctx, &sql.TxOptions{Isolation: sql.LevelReadCommitted, ReadOnly: true})
	if err != nil {
		return err
	}
	defer standby.Rollback()
	replicaIssuer, err := prepareCustody(ctx, standby, project, true)
	if err != nil || replicaIssuer != issuer {
		return errors.New("Console replica source identity mismatch")
	}
	pin, err := custodyPair(ctx, writer, standby, primary, replica)
	if err != nil {
		return err
	}
	if !trust.current() {
		return errCustodyTrust
	}
	if err := drainCustodyOwner(ctx, standby); err != nil {
		return err
	}
	// Release replica table locks before replay of the primary DDL. Keep the
	// physical connection, not a pool handle that can silently reconnect.
	if err := standby.Commit(); err != nil {
		return err
	}
	if !trust.current() {
		return errCustodyTrust
	}
	if err := installCustody(ctx, writer, project, issuer); err != nil {
		return err
	}
	if current, err := custodyPair(ctx, writer, nodes[1], primary, replica); err != nil || current != pin {
		return errors.New("Console custody endpoints changed")
	}
	if err := exclusiveCustodyOwner(ctx, nodes[1]); err != nil {
		return err
	}
	if err := exclusiveCustodyOwner(ctx, writer); err != nil {
		return err
	}
	if !trust.current() {
		return errCustodyTrust
	}
	return writer.Commit()
}

type custodyConnection interface {
	QueryRowContext(context.Context, string, ...any) *sql.Row
	ExecContext(context.Context, string, ...any) (sql.Result, error)
}

type custodyIdentity struct{ database, owner uint32 }

func custodyPair(ctx context.Context, writer, standby custodyConnection, primary, replica string) (custodyIdentity, error) {
	var pin custodyIdentity
	for i, node := range [2]custodyConnection{writer, standby} {
		var id custodyIdentity
		err := node.QueryRowContext(ctx, `SELECT d.oid,d.datdba FROM pg_catalog.pg_database d
			WHERE d.datname=pg_catalog.current_database() AND d.datname='app'
			AND session_user='app' AND current_user=session_user AND d.datdba=session_user::pg_catalog.regrole
			AND pg_catalog.inet_server_addr()=$1::pg_catalog.inet AND pg_catalog.inet_server_port()=5432
			AND pg_catalog.pg_is_in_recovery()=$2
			AND EXISTS (SELECT FROM pg_catalog.pg_stat_ssl WHERE pid=pg_catalog.pg_backend_pid() AND ssl)`,
			[2]string{primary, replica}[i], i == 1).Scan(&id.database, &id.owner)
		if err != nil || i == 1 && id != pin {
			return custodyIdentity{}, errors.New("unexpected Console custody endpoint")
		}
		pin = id
	}
	return pin, nil
}

func prepareCustody(ctx context.Context, tx *sql.Tx, project string, replica bool) (string, error) {
	if _, err := tx.ExecContext(ctx, `SET LOCAL search_path = public, pg_temp;
		SET LOCAL lock_timeout = '5s'; SET LOCAL statement_timeout = '30s'`); err != nil {
		return "", err
	}
	// Never let a second installer kill the first. Old writers may hold the
	// regular pgstore lock, so take that one only AFTER draining them.
	if !replica {
		var locked bool
		if err := tx.QueryRowContext(ctx, `SELECT pg_try_advisory_xact_lock(170106, 2)`).Scan(&locked); err != nil || !locked {
			return "", errors.New("Console custody installation already active")
		}
	}
	if _, err := tx.ExecContext(ctx, custodyGuard); err != nil {
		return "", err
	}
	return custodyMarker(ctx, tx, project)
}

func drainCustodyOwner(ctx context.Context, tx *sql.Tx) error {
	var drained bool
	err := tx.QueryRowContext(ctx, `SELECT COALESCE(bool_and(pg_terminate_backend(pid, 5000)), true)
		FROM pg_stat_activity WHERE datname = current_database() AND usename = session_user
		AND backend_type = 'client backend' AND pid <> pg_backend_pid()
		AND backend_start < (SELECT backend_start FROM pg_stat_activity WHERE pid = pg_backend_pid())`).Scan(&drained)
	if err != nil || !drained {
		return errors.New("Console owner sessions not drained")
	}
	return exclusiveCustodyOwner(ctx, tx)
}

func installCustody(ctx context.Context, tx *sql.Tx, project, issuer string) error {
	if err := drainCustodyOwner(ctx, tx); err != nil {
		return err
	}
	if _, err := tx.ExecContext(ctx, `SELECT pg_advisory_xact_lock(170106, 1);
		LOCK TABLE public.console_schema_migrations, public.console_migrations IN ACCESS EXCLUSIVE MODE`); err != nil {
		return err
	}
	if err := exclusiveCustodyOwner(ctx, tx); err != nil {
		return err
	}
	if current, err := custodyMarker(ctx, tx, project); err != nil || current != issuer {
		return errors.New("Console source marker changed during handoff")
	}
	if err := migrateCustody(ctx, tx); err != nil {
		return err
	}
	if _, err := tx.ExecContext(ctx, custodyGuard); err != nil {
		return err
	}
	if err := verifyCustodyGuards(ctx, tx); err != nil {
		return err
	}
	_, err := tx.ExecContext(ctx, custodyGrants)
	return err
}

// Rebuild an empty reference from the same embedded migrations, not a second
// copy of the PL/pgSQL or a parser for migration fragments. The reference
// schema is transaction-private and is never published, even on success.
func verifyCustodyGuards(ctx context.Context, tx *sql.Tx) error {
	if _, err := tx.ExecContext(ctx, `SAVEPOINT custody_reference;
		CREATE SCHEMA console_custody_reference;
		SET LOCAL search_path = console_custody_reference, pg_temp`); err != nil {
		return err
	}
	entries, err := migrations.ReadDir("migrations")
	if err != nil {
		return err
	}
	for _, entry := range entries {
		if err := applyCustodyMigration(ctx, tx, entry.Name()); err != nil {
			return err
		}
	}
	if _, err := tx.ExecContext(ctx, custodyVerify); err != nil {
		return err
	}
	_, err = tx.ExecContext(ctx, `ROLLBACK TO SAVEPOINT custody_reference; RELEASE SAVEPOINT custody_reference`)
	return err
}

func custodyMarker(ctx context.Context, tx *sql.Tx, project string) (string, error) {
	var issuer string
	err := tx.QueryRowContext(ctx, `SELECT result->>'issuer' FROM public.console_migrations
		WHERE name='application_iam_source' AND result->'project'=to_jsonb($1::text)
		AND jsonb_typeof(result->'issuer')='string' AND octet_length(result->>'issuer') BETWEEN 1 AND 512`, project).Scan(&issuer)
	if err != nil || issuer == "*" || strings.TrimSpace(issuer) != issuer || strings.IndexFunc(issuer, unicode.IsControl) >= 0 {
		return "", errors.New("Console source identity mismatch")
	}
	return issuer, nil
}

func exclusiveCustodyOwner(ctx context.Context, tx custodyConnection) error {
	// pg_stat_activity can be cached for the whole transaction. A new owner
	// session is not an old web worker and must block us, not be terminated.
	if _, err := tx.ExecContext(ctx, `SELECT pg_catalog.pg_stat_clear_snapshot()`); err != nil {
		return err
	}
	var exclusive bool
	err := tx.QueryRowContext(ctx, `SELECT NOT EXISTS (SELECT FROM pg_catalog.pg_stat_activity
		WHERE datname=pg_catalog.current_database() AND usename=session_user AND pid<>pg_catalog.pg_backend_pid())
		AND NOT EXISTS (SELECT FROM pg_catalog.pg_prepared_xacts WHERE database=pg_catalog.current_database())`).Scan(&exclusive)
	if err != nil || !exclusive {
		return errors.New("Console owner connection is not exclusive")
	}
	return nil
}

// pgstore.Open takes a separate connection and transaction. Keep its writer
// lock and version ledger here so schema and grants commit together. An
// existing marker requires at least migration 006; never bootstrap a blank DB.
func migrateCustody(ctx context.Context, tx *sql.Tx) error {
	entries, err := migrations.ReadDir("migrations")
	if err != nil || len(entries) != 14 || entries[len(entries)-1].Name() != custodyVersion {
		return errors.New("unexpected Console custody migration set")
	}
	var versions []string
	if err := tx.QueryRowContext(ctx, `SELECT ARRAY(SELECT version FROM public.console_schema_migrations ORDER BY version COLLATE "C")`).Scan(pq.Array(&versions)); err != nil {
		return err
	}
	if len(versions) < 6 || len(versions) > len(entries) {
		return errors.New("invalid Console migration history")
	}
	for i, version := range versions {
		if version != entries[i].Name() {
			return errors.New("unknown or missing Console migration")
		}
	}
	for _, entry := range entries[len(versions):] {
		if err := applyCustodyMigration(ctx, tx, entry.Name()); err != nil {
			return err
		}
		if _, err := tx.ExecContext(ctx, `INSERT INTO public.console_schema_migrations(version) VALUES($1)`, entry.Name()); err != nil {
			return err
		}
	}
	return nil
}

func applyCustodyMigration(ctx context.Context, tx *sql.Tx, name string) error {
	source, err := migrations.ReadFile("migrations/" + name)
	if err != nil {
		return err
	}
	_, err = tx.ExecContext(ctx, string(source))
	return err
}
