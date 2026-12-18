package main

import (
	"testing"

	"github.com/stretchr/testify/require"
)

func TestSourceCustodyCommandEnvironment(t *testing.T) {
	const verify, install = "verify-source-custody", "separate-source-custody"
	common := []string{
		"BUILDER_CONSOLE_SCHEMA_DATABASE_URL=postgresql://owner?sslmode=verify-full",
		"BUILDER_CONSOLE_CUSTODY_PROJECT=project",
		"BUILDER_CONSOLE_CUSTODY_PRIMARY=10.0.0.1",
		"BUILDER_CONSOLE_CUSTODY_REPLICA=10.0.0.2",
	}
	verification := append(common, "BUILDER_CONSOLE_CUSTODY_ISSUER=https://id.test/realms/project")
	_, ok := sourceCustodyInputs(install, common)
	require.True(t, ok)
	args, ok := sourceCustodyInputs(verify, append(verification, "PATH=/bin"))
	require.True(t, ok)
	require.Equal(t, "https://id.test/realms/project", args.issuer)
	require.Equal(t, "postgresql://owner?sslmode=verify-full", args.dsn)
	for _, command := range []string{install, "migrate-source-custody", ""} {
		_, ok := sourceCustodyInputs(command, verification)
		require.False(t, ok, "verification inputs must not authorize %q", command)
	}
	for i := range verification {
		missing := append([]string{}, verification[:i]...)
		_, ok := sourceCustodyInputs(verify, append(missing, verification[i+1:]...))
		require.False(t, ok, "missing verification input %d", i)
	}
	for _, extra := range []string{
		"DATABASE_URL=runtime", "BUILDER_CONSOLE_DATABASE_URL=runtime", "PLATFORM_PROJECT_ID=other",
		"PGSERVICE=other", "PGOPTIONS=-crole=postgres", "SSLPGCERT=other", "BUILDER_CONSOLE_CUSTODY_ISSUER=",
		"BUILDER_CONSOLE_CUSTODY_PROJECT=other",
	} {
		_, ok := sourceCustodyInputs(verify, append(verification, extra))
		require.False(t, ok, extra)
	}
}
