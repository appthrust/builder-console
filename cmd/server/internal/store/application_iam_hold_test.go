package store_test

import (
	"context"
	"database/sql"
	"strings"
	"testing"
	"time"

	"github.com/appthrust/appserver-go/appserver/httpx"
	"github.com/appthrust/appserver-go/appserver/pgstore/testutil"
	"github.com/appthrust/builder-console/cmd/server/internal/store"
	"github.com/lib/pq"
	"github.com/stretchr/testify/require"
)

// The URL label, Application, Console record and Stack are different identities.
const holdTarget = `{
	"consoleAppID":"legacy", "installationUID":"installation-uid", "sourceUID":"source-uid",
	"organizationRef":{"name":"org","uid":"org-uid"}, "accessUID":"access-uid",
	"projectRef":{"name":"project","uid":"project-uid"}, "stackRef":{"name":"stack","uid":"stack-uid"},
	"applicationRef":{"name":"app","uid":"app-uid"}}`

const holdMapping = `{
	"consoleAppId":"legacy", "project":"project", "app":"app", "stackUid":"stack-uid", "sourceUid":"source-uid",
	"origin":"https://inventory.apps.example.test", "acceptRequests":true,
	"target":{"trustDomain":"one.example","organizationUid":"org-uid","projectUid":"project-uid",
	"applicationUid":"app-uid","accessUid":"access-uid"}}`

const (
	holdStart  = `SELECT console_begin_access_hold($1,$2::jsonb,'inventory','owner','https://id.test',$3,`
	beginHold  = holdStart + `false)`
	checkHold  = holdStart + `true)`
	pinHold    = `SELECT console_pin_access_hold($1,$2::jsonb,$3,$4)`
	revokeHold = `SELECT console_revoke_access_hold($1,$2::jsonb,$3)`
	freezeHeld = `UPDATE apps SET application_iam='frozen',application_iam_plan=repeat('a',64),application_iam_target=$1::jsonb WHERE id='legacy'`
)

func holdFixture(t *testing.T) (*store.Store, *sql.DB, time.Time) {
	t.Helper()
	s, dsn := testutil.Database(t, store.OpenForSourceCustody)
	require.NoError(t, s.RecordAccessSource(t.Context(), "project", "https://id.test"))
	db, err := sql.Open("postgres", dsn)
	require.NoError(t, err)
	t.Cleanup(func() { _ = db.Close() })
	_, err = db.ExecContext(t.Context(), `INSERT INTO apps(id,slug,display_name,app_name,stack_id,application_id,share_scope,contribution_scope,created_by)
		VALUES ('legacy','stock','Stock','inventory','stack','app','private','off','former'),
		('other','desk','Desk','desk','stack-other','app-other','private','off','former');
		INSERT INTO app_owners(app_id,person_id) VALUES ('legacy','owner'), ('other','owner');
		INSERT INTO app_access_requests(id,app_id,requester_id,message,status) VALUES
		('pending','legacy','former','private request text','pending'),('other-request','other','former','other text','pending');
		INSERT INTO app_access_requests(id,app_id,requester_id,message,status,decided_by,decided_at)
		VALUES ('past','legacy','past-person','historic decision text','declined','owner',now())`)
	require.NoError(t, err)
	var until time.Time
	require.NoError(t, db.QueryRowContext(t.Context(), `SELECT clock_timestamp()+interval '2 minutes'`).Scan(&until))
	return s, db, until
}

type holdWriter interface {
	ExecContext(context.Context, string, ...any) (sql.Result, error)
}

func holdExec(t *testing.T, db holdWriter, query string, args ...any) {
	t.Helper()
	_, err := db.ExecContext(t.Context(), query, args...)
	require.NoError(t, err)
}

func holdDenied(t *testing.T, db holdWriter, query string, args ...any) {
	t.Helper()
	_, err := db.ExecContext(t.Context(), query, args...)
	var pg *pq.Error
	require.ErrorAs(t, err, &pg, query)
	require.Equal(t, "23514", string(pg.Code), query)
	require.Equal(t, "console_application_iam", pg.Constraint, query)
}

func TestApplicationIAMHoldSourcePins(t *testing.T) {
	_, db, until := holdFixture(t)
	for _, pin := range []string{"legacy", "project", "stack", "app"} {
		holdDenied(t, db, beginHold, "first", strings.Replace(holdTarget, `"`+pin+`"`, `"replacement"`, 1), until)
	}
	for _, pin := range []string{"installation-uid", "source-uid", "stack-uid", "org-uid", "project-uid", "app-uid", "access-uid"} {
		holdDenied(t, db, beginHold, "first", strings.Replace(holdTarget, pin, "", 1), until)
	}
	for _, value := range []string{"inventory", "owner", "https://id.test"} {
		holdDenied(t, db, strings.Replace(beginHold, value, "wrong", 1), "first", holdTarget, until)
	}
	holdDenied(t, db, beginHold, "first", `{"message":"do not record",`+holdTarget[1:], until)
	holdDenied(t, db, beginHold, "first", holdTarget, until.Add(-time.Hour))
	holdDenied(t, db, beginHold, "first", holdTarget, "infinity")
	for _, mutation := range []string{
		`INSERT INTO app_owners VALUES ('legacy','second')`,
		`UPDATE apps SET management_group_id='dept', group_id='dept' WHERE id='legacy'`,
		`UPDATE apps SET application_id=NULL, stack_id=NULL WHERE id='legacy'`,
		`UPDATE apps SET share_scope='company' WHERE id='legacy'`,
		`UPDATE apps SET share_group_ids='{dept}' WHERE id='legacy'`,
		`UPDATE apps SET share_extra_person_ids='{former}' WHERE id='legacy'`,
		`INSERT INTO people(id,email,display_name) VALUES('person','person@example.test','Person')`,
	} {
		tx, err := db.BeginTx(t.Context(), nil)
		require.NoError(t, err)
		holdExec(t, tx, mutation)
		holdDenied(t, tx, beginHold, "first", holdTarget, until)
		require.NoError(t, tx.Rollback())
	}
	holdExec(t, db, beginHold, "first", holdTarget, until)
	holdExec(t, db, beginHold, "first", holdTarget, until)
	holdDenied(t, db, beginHold, "second", holdTarget, until)
	holdDenied(t, db, beginHold, "first", holdTarget, until.Add(time.Minute))
	wrong := strings.Replace(holdTarget, "installation-uid", "other-installation", 1)
	holdDenied(t, db, beginHold, "first", wrong, until)
	holdDenied(t, db, pinHold, "first", wrong, "proof-1", false)
	holdExec(t, db, pinHold, "first", holdTarget, "proof-1", false)
	holdExec(t, db, pinHold, "first", holdTarget, "proof-1", true)
	holdDenied(t, db, revokeHold, "first", wrong, "proof-1")
	holdDenied(t, db, revokeHold, "second", holdTarget, "proof-1")
}

func TestApplicationIAMHoldProofRecovery(t *testing.T) {
	_, db, until := holdFixture(t)
	// A live proof plus a restored, pre-hold database cannot mint custody.
	holdDenied(t, db, checkHold, "first", holdTarget, until)
	holdDenied(t, db, pinHold, "first", holdTarget, "proof-1", false)
	holdExec(t, db, beginHold, "first", holdTarget, until)
	// A lost successful Create can only be reconciled against this receipt.
	holdDenied(t, db, pinHold, "first", holdTarget, "proof-1", true)
	holdDenied(t, db, freezeHeld, holdMapping)
	holdExec(t, db, checkHold, "first", holdTarget, until)
	holdDenied(t, db, pinHold, "first", holdTarget, "", false)
	holdExec(t, db, pinHold, "first", holdTarget, "proof-1", false)
	holdExec(t, db, checkHold, "first", holdTarget, until)
	holdExec(t, db, pinHold, "first", holdTarget, "proof-1", false)
	holdDenied(t, db, beginHold, "first", holdTarget, until)
	holdDenied(t, db, pinHold, "first", holdTarget, "proof-2", false)
	holdDenied(t, db, pinHold, "first", holdTarget, "proof-2", true)
	holdDenied(t, db, revokeHold, "first", holdTarget, "proof-1")
	// DELETE response lost: the only safe retry while the exact proof is
	// still present is the same revocation intent. Absence cannot reissue.
	holdExec(t, db, pinHold, "first", holdTarget, "proof-1", true)
	holdExec(t, db, pinHold, "first", holdTarget, "proof-1", true)
	holdDenied(t, db, beginHold, "first", holdTarget, until)
	holdDenied(t, db, checkHold, "first", holdTarget, until)
	holdDenied(t, db, pinHold, "first", holdTarget, "proof-1", false)
	holdDenied(t, db, pinHold, "first", holdTarget, "proof-2", true)
	holdDenied(t, db, revokeHold, "first", holdTarget, "proof-2")
	holdDenied(t, db, `UPDATE console_access_holds SET proof_uid='proof-2'`)
	holdDenied(t, db, `UPDATE console_access_holds SET revoking_at=NULL,revoking_by=NULL`)
	holdDenied(t, db, `DELETE FROM apps WHERE id='legacy'`)
	var pinned bool
	require.NoError(t, db.QueryRowContext(t.Context(), `SELECT proof_uid='proof-1' AND pinned_at>=issued_at AND revoking_at>=pinned_at
		AND revoked_at IS NULL AND transferred_at IS NULL FROM console_access_holds WHERE hold_name='first'`).Scan(&pinned))
	require.True(t, pinned)
}

func TestApplicationIAMHoldLegacyWritersAndCancellation(t *testing.T) {
	s, db, until := holdFixture(t)
	holdExec(t, db, beginHold, "first", holdTarget, until)
	holdExec(t, db, pinHold, "first", holdTarget, "proof-1", false)
	// SaveOwners starts by deleting all owners, including for a replacement
	// with the same person. The entire transaction must fail, not just INSERT.
	var conflict *httpx.Error
	require.ErrorAs(t, s.Do(t.Context(), true, func(tx *store.Tx) error {
		return tx.SaveOwners("legacy", []string{"former"})
	}), &conflict)
	require.Equal(t, 409, conflict.Status)
	for _, query := range []string{
		`INSERT INTO app_owners VALUES('legacy','second')`,
		`UPDATE app_owners SET person_id='former' WHERE app_id='legacy'`,
		`INSERT INTO app_access_requests(id,app_id,requester_id,status) VALUES('late','legacy','late','pending')`,
		`UPDATE app_access_requests SET status='approved',decided_by='owner',decided_at=now() WHERE id='pending'`,
		`UPDATE app_access_requests SET message='' WHERE id='past'`,
		`UPDATE app_access_requests SET app_id='other' WHERE id='past'`,
		`DELETE FROM app_access_requests WHERE id='past'`,
		`UPDATE apps SET share_scope='company' WHERE id='legacy'`,
		`UPDATE apps SET share_group_ids='{dept}' WHERE id='legacy'`,
		`UPDATE apps SET share_extra_person_ids='{former}' WHERE id='legacy'`,
		`UPDATE apps SET management_group_id='dept',group_id='dept' WHERE id='legacy'`,
		`UPDATE apps SET application_id='replacement' WHERE id='legacy'`,
		`UPDATE apps SET app_name='replacement' WHERE id='legacy'`,
		`UPDATE apps SET stack_id='replacement' WHERE id='legacy'`,
		`UPDATE apps SET lifecycle_operation_id='replacement' WHERE id='legacy'`,
		`UPDATE apps SET created_by='replacement' WHERE id='legacy'`,
		`UPDATE apps SET application_iam_hold=NULL WHERE id='legacy'`,
		`UPDATE apps SET application_iam_hold='first' WHERE id='other'`,
		`UPDATE console_migrations SET result='{"project":"project","issuer":"https://other.test"}' WHERE name='application_iam_source'`,
		`DELETE FROM console_migrations WHERE name='application_iam_source'`,
		`DELETE FROM apps WHERE id='legacy'`,
		`UPDATE console_access_holds SET owner_person='former'`,
		`DELETE FROM console_access_holds`,
	} {
		holdDenied(t, db, query)
	}
	holdExec(t, db, `UPDATE apps SET description='metadata' WHERE id='legacy';
		UPDATE apps SET share_scope='company' WHERE id='other';
		UPDATE app_owners SET person_id='former' WHERE app_id='other';
		UPDATE app_access_requests SET status='approved',decided_at=now(),decided_by='owner' WHERE app_id='other';
		DELETE FROM apps WHERE id='other'`)
	holdExec(t, db, pinHold, "first", holdTarget, "proof-1", true)
	tx, err := db.BeginTx(t.Context(), nil)
	require.NoError(t, err)
	holdExec(t, tx, revokeHold, "first", holdTarget, "proof-1")
	holdExec(t, tx, `UPDATE apps SET share_scope='public' WHERE id='legacy'`)
	require.NoError(t, tx.Rollback())
	holdDenied(t, db, `DELETE FROM apps WHERE id='legacy'`)
	holdExec(t, db, revokeHold, "first", holdTarget, "proof-1")
	holdDenied(t, db, revokeHold, "first", holdTarget, "proof-1")
	holdDenied(t, db, beginHold, "first", holdTarget, until)
	holdDenied(t, db, checkHold, "first", holdTarget, until)
	holdExec(t, db, beginHold, "next", holdTarget, until)
	holdDenied(t, db, revokeHold, "first", holdTarget, "proof-1")
	holdExec(t, db, pinHold, "next", holdTarget, "proof-2", false)
	holdExec(t, db, pinHold, "next", holdTarget, "proof-2", true)
	holdExec(t, db, revokeHold, "next", holdTarget, "proof-2")
	holdExec(t, db, `DELETE FROM apps WHERE id='legacy'`)
	var holds, decisions int
	require.NoError(t, db.QueryRowContext(t.Context(), `SELECT
		(SELECT count(*) FROM console_access_holds h WHERE revoked_at>=revoking_at AND revoking_at>=pinned_at AND transferred_at IS NULL
			AND h.target=$1::jsonb AND owner_person='owner' AND issuer='https://id.test' AND app_name='inventory'
			AND to_jsonb(h)::text NOT LIKE '%request text%' AND to_jsonb(h)::text NOT LIKE '%decision text%'),
		(SELECT count(*) FROM retired_app_access_decisions WHERE (request_id='past' AND outcome='declined' AND decided_by='owner')
			OR (request_id='pending' AND outcome='cancelled') OR (request_id='other-request' AND outcome='approved'))`, holdTarget).Scan(&holds, &decisions))
	require.Equal(t, 2, holds)
	require.Equal(t, 3, decisions)
}

func TestApplicationIAMHoldIssueRollback(t *testing.T) {
	_, db, until := holdFixture(t)
	tx, err := db.BeginTx(t.Context(), nil)
	require.NoError(t, err)
	defer tx.Rollback()
	holdExec(t, tx, beginHold, "first", holdTarget, until)
	require.NoError(t, tx.Rollback())
	holdExec(t, db, `UPDATE app_owners SET person_id='replacement' WHERE app_id='legacy'`)
	// An aborted issue left neither an active fence nor a receipt for the old owner.
	holdExec(t, db, strings.Replace(beginHold, "'owner'", "'replacement'", 1), "first", holdTarget, until)
	holdDenied(t, db, `DELETE FROM app_owners WHERE app_id='legacy'`)
}

func TestApplicationIAMHoldExpiryDoesNotUnlock(t *testing.T) {
	_, db, until := holdFixture(t)
	holdExec(t, db, `SELECT console_begin_access_hold('short',$1,'inventory','owner','https://id.test',clock_timestamp()+interval '300 milliseconds',false)`, holdTarget)
	holdExec(t, db, pinHold, "short", holdTarget, "short-uid", false)
	holdExec(t, db, `SELECT pg_sleep_until(expires_at) FROM console_access_holds WHERE hold_name='short'`)
	holdDenied(t, db, `SELECT console_begin_access_hold(hold_name,target,app_name,owner_person,issuer,expires_at,true)
		FROM console_access_holds WHERE hold_name='short'`)
	holdDenied(t, db, beginHold, "short", holdTarget, until)
	holdDenied(t, db, beginHold, "other", holdTarget, until)
	holdDenied(t, db, `DELETE FROM app_owners WHERE app_id='legacy'`)
	holdDenied(t, db, `UPDATE apps SET share_scope='company' WHERE id='legacy'`)
	holdDenied(t, db, pinHold, "short", holdTarget, "short-uid", false)
	holdExec(t, db, pinHold, "short", holdTarget, "short-uid", true)
	holdExec(t, db, revokeHold, "short", holdTarget, "short-uid")
	var expired bool
	require.NoError(t, db.QueryRowContext(t.Context(), `SELECT revoked_at>=expires_at AND issued_at<expires_at FROM console_access_holds WHERE hold_name='short'`).Scan(&expired))
	require.True(t, expired)
}

func TestApplicationIAMHoldProofRetiredBeforeTransfer(t *testing.T) {
	_, db, until := holdFixture(t)
	holdExec(t, db, beginHold, "first", holdTarget, until)
	holdExec(t, db, pinHold, "first", holdTarget, "proof-1", false)
	// An AppEnforced publication can retire its proof before the history
	// job freezes the approved plan. This never releases the old writer.
	holdExec(t, db, pinHold, "first", holdTarget, "proof-1", true)
	holdDenied(t, db, `DELETE FROM app_owners WHERE app_id='legacy'`)
	holdExec(t, db, freezeHeld, holdMapping)
	holdDenied(t, db, revokeHold, "first", holdTarget, "proof-1")
	holdExec(t, db, `UPDATE apps SET application_iam='platform' WHERE id='legacy'`)
	holdDenied(t, db, revokeHold, "first", holdTarget, "proof-1")
	var transferred bool
	require.NoError(t, db.QueryRowContext(t.Context(), `SELECT transferred_at>=revoking_at AND proof_uid='proof-1'
		AND revoked_at IS NULL FROM console_access_holds WHERE hold_name='first'`).Scan(&transferred))
	require.True(t, transferred)
}

func TestApplicationIAMHoldTransfer(t *testing.T) {
	_, db, until := holdFixture(t)
	holdExec(t, db, beginHold, "first", holdTarget, until)
	holdExec(t, db, pinHold, "first", holdTarget, "proof-1", false)
	for _, pin := range []string{"legacy", "project", "app", "source-uid", "stack-uid", "org-uid", "project-uid", "app-uid", "access-uid"} {
		holdDenied(t, db, freezeHeld, strings.Replace(holdMapping, `:"`+pin+`"`, `:"replacement"`, 1))
	}
	holdExec(t, db, freezeHeld, holdMapping)
	holdDenied(t, db, revokeHold, "first", holdTarget, "proof-1")
	holdDenied(t, db, `UPDATE apps SET application_iam_plan=repeat('b',64) WHERE id='legacy'`)
	holdDenied(t, db, `DELETE FROM apps WHERE id='legacy'`)
	holdExec(t, db, `UPDATE apps SET application_iam='platform' WHERE id='legacy'`)
	holdDenied(t, db, pinHold, "first", holdTarget, "proof-2", true)
	holdExec(t, db, pinHold, "first", holdTarget, "proof-1", true)
	holdExec(t, db, pinHold, "first", holdTarget, "proof-1", true)
	holdDenied(t, db, revokeHold, "first", holdTarget, "proof-1")
	holdDenied(t, db, `UPDATE apps SET application_iam='',application_iam_target=NULL,application_iam_plan=NULL WHERE id='legacy'`)
	holdDenied(t, db, `UPDATE app_access_requests SET message='' WHERE id='past'`)
	holdDenied(t, db, `DELETE FROM app_owners WHERE app_id='legacy'`)
	// Platform retirement can cascade the old app but not the source audit.
	holdExec(t, db, `DELETE FROM apps WHERE id='legacy'`)
	var transferred bool
	require.NoError(t, db.QueryRowContext(t.Context(), `SELECT transferred_at>=pinned_at AND revoking_at>=transferred_at
		AND proof_uid='proof-1' AND revoked_at IS NULL AND target=$1::jsonb
		AND application_iam_plan=repeat('a',64) FROM console_access_holds WHERE hold_name='first'`, holdTarget).Scan(&transferred))
	require.True(t, transferred)
	holdDenied(t, db, `UPDATE console_access_holds SET transferred_at=NULL`)
	// An ordinary 013 transition needs neither a source hold nor its additional pins.
	holdExec(t, db, `UPDATE apps SET application_iam='frozen',application_iam_plan=repeat('b',64),
		application_iam_target='{"app":"app-other","target":{"applicationUid":"other-uid"}}' WHERE id='other';
		UPDATE apps SET application_iam='platform' WHERE id='other'`)
}

func TestApplicationIAMHoldConcurrentOwner(t *testing.T) {
	_, db, until := holdFixture(t)
	writer, err := db.BeginTx(t.Context(), nil)
	require.NoError(t, err)
	defer writer.Rollback()
	holdExec(t, writer, `UPDATE app_owners SET person_id='replacement' WHERE app_id='legacy'`)
	issuer, err := db.BeginTx(t.Context(), nil)
	require.NoError(t, err)
	defer issuer.Rollback()
	holdExec(t, issuer, `SET LOCAL lock_timeout='100ms'`)
	_, err = issuer.ExecContext(t.Context(), beginHold, "first", holdTarget, until)
	var pg *pq.Error
	require.ErrorAs(t, err, &pg)
	require.Equal(t, "55P03", string(pg.Code))
	require.NoError(t, issuer.Rollback())
	require.NoError(t, writer.Commit())
	holdDenied(t, db, beginHold, "first", holdTarget, until)
	// A connection with an older snapshot must not write past the new fence.
	stale, err := db.BeginTx(t.Context(), &sql.TxOptions{Isolation: sql.LevelRepeatableRead})
	require.NoError(t, err)
	defer stale.Rollback()
	holdExec(t, stale, `SELECT id FROM apps WHERE id='legacy'`)
	holdExec(t, db, strings.Replace(beginHold, "'owner'", "'replacement'", 1), "first", holdTarget, until)
	_, err = stale.ExecContext(t.Context(), `UPDATE app_access_requests SET message='late' WHERE id='pending'`)
	require.ErrorAs(t, err, &pg)
	require.Equal(t, "40001", string(pg.Code))
}
