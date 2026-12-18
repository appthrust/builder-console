package store

import (
	"database/sql"
	"encoding/base64"
	"strings"
	"testing"

	"github.com/google/uuid"
	"github.com/lib/pq"
	"github.com/stretchr/testify/require"
)

func TestCustodyReproofIssuer(t *testing.T) {
	for _, issuer := range []string{"https://id.test", "https://id.test/realms/a_B-c.d~e", "https://id.test/" + strings.Repeat("x", 496)} {
		require.True(t, validCustodyIssuer(issuer), issuer)
	}
	for _, issuer := range []string{
		"", "*", "http://id.test", "https://", "https://user@id.test", "https://ID.test", "https://id.test:443",
		"https://id.test.", "https://id..test", "https://-id.test", "https://" + strings.Repeat("x", 64) + ".test",
		"https://id.test/", "https://id.test/realms//app", "https://id.test/./app", "https://id.test/realms/../app",
		"https://id.test/realms%2Fapp", "https://id.test/app?", "https://id.test/app#fragment", "https://id.test/app\n",
		"https://id.test/" + strings.Repeat("x", 497),
	} {
		require.False(t, validCustodyIssuer(issuer), issuer)
	}
}

func TestCustodyReproofReceipt(t *testing.T) {
	ids := [2]uuid.UUID{uuid.New(), uuid.New()}
	ca, _ := testCustodyCA(t, nil)
	trust, err := readCustodyTrust(custodyCAFile(t, custodyPEM(ca.Raw)), ids, "verify-source-custody")
	require.NoError(t, err)
	require.Equal(t, ids[0].String()+":"+ids[1].String()+":verify-source-custody:ok:"+base64.StdEncoding.EncodeToString(ca.Raw), trust.receipt)
}

func TestVerifySourceCustodyRejectsUnboundInputs(t *testing.T) {
	const project, primary, replica, issuer = "project", "10.0.0.1", "10.0.0.2", "https://id.test"
	dsn := "postgresql://app:" + strings.Repeat("a", 64) + "@builder-console-database-rw.project.svc:5432/app?sslmode=verify-full&sslrootcert=%2Ftrust%2Fca.crt"
	id := uuid.New()
	for _, ids := range [][2]uuid.UUID{{uuid.Nil, id}, {id, uuid.Nil}, {id, id}} {
		message, err := VerifySourceCustody(t.Context(), dsn, project, primary, replica, issuer, ids)
		require.ErrorIs(t, err, errCustodyReproof)
		require.Empty(t, message)
	}
	for _, other := range []string{dsn + "&hostaddr=127.0.0.1", strings.Replace(dsn, "verify-full", "disable", 1), "postgresql://app:private@example.test"} {
		message, err := VerifySourceCustody(t.Context(), other, project, primary, replica, issuer, [2]uuid.UUID{id, uuid.New()})
		require.ErrorIs(t, err, errCustodyOwner)
		require.Empty(t, message)
		require.NotContains(t, err.Error(), "private")
		require.NotContains(t, err.Error(), strings.Repeat("a", 64))
	}
}

// The disposable Unix-socket fixture exercises the read-only transaction and
// source checks, never substituting a local connection for the production pair.
func TestCustodyReproofPeer(t *testing.T) {
	owner, _ := newCustodyCatalogReference(t)
	owner.SetMaxIdleConns(0)
	ctx := t.Context()
	const project, issuer = "tenant", "https://id.test/realms/app"
	conn, err := owner.Conn(ctx)
	require.NoError(t, err)
	defer conn.Close()
	check := func(project, issuer string) error {
		t.Helper()
		tx, err := beginCustodyReproof(ctx, conn)
		require.NoError(t, err)
		defer tx.Rollback()
		return verifyCustodyPeer(ctx, tx, project, issuer)
	}
	require.Error(t, check(project, issuer), "missing marker")
	_, err = conn.ExecContext(ctx, `INSERT INTO public.console_migrations(name,result)
		VALUES('application_iam_source',jsonb_build_object('project',$1::text,'issuer',$2::text))`, project, issuer)
	require.NoError(t, err)
	require.Error(t, check("other", issuer))
	require.Error(t, check(project, "https://id.test/realms/other"))
	require.NoError(t, check(project, issuer))

	t.Run("refuses writable transaction", func(t *testing.T) {
		writable, err := conn.BeginTx(ctx, &sql.TxOptions{ReadOnly: false})
		require.NoError(t, err)
		defer writable.Rollback()
		require.Error(t, verifyCustodyPeer(ctx, writable, project, issuer))
	})
	t.Run("server enforces read only", func(t *testing.T) {
		tx, err := beginCustodyReproof(ctx, conn)
		require.NoError(t, err)
		defer tx.Rollback()
		require.NoError(t, verifyCustodyPeer(ctx, tx, project, issuer))
		_, err = tx.ExecContext(ctx, `DELETE FROM public.console_migrations WHERE name='application_iam_source'`)
		var pg *pq.Error
		require.ErrorAs(t, err, &pg)
		require.Equal(t, "25006", string(pg.Code))
	})

	other, err := owner.Conn(ctx)
	require.NoError(t, err)
	defer other.Close()
	require.Error(t, check(project, issuer), "another owner must block proof")
	require.NoError(t, other.PingContext(ctx), "verification must not drain the other session")
}
