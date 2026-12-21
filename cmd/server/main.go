package main

import (
	"context"
	"errors"
	"flag"
	"log"
	"net/http"
	"os"
	"os/signal"
	"strings"
	"syscall"
	"time"

	"github.com/appthrust/appserver-go/appserver/platformenv"
	"github.com/appthrust/appserver-go/appserver/requestlog"
	"github.com/appthrust/builder-console/cmd/server/internal/api"
	"github.com/appthrust/builder-console/cmd/server/internal/store"
	"github.com/google/uuid"
)

const (
	separateCustodyCommand = "separate-source-custody"
	verifyCustodyCommand   = "verify-source-custody"
	custodyIssuerEnv       = "BUILDER_CONSOLE_CUSTODY_ISSUER"
)

func main() {
	if len(os.Args) > 1 && (os.Args[1] == separateCustodyCommand || os.Args[1] == verifyCustodyCommand) {
		if len(os.Args) != 2 || !runSourceCustody(os.Args[1]) {
			os.Exit(1)
		}
		return
	}
	// Verification inputs cannot be repurposed by the legacy migrator or Web.
	if _, set := os.LookupEnv(custodyIssuerEnv); set {
		os.Exit(1)
	}
	if len(os.Args) == 2 && os.Args[1] == "migrate-source-custody" {
		dsn := os.Getenv("BUILDER_CONSOLE_SCHEMA_DATABASE_URL")
		if dsn == "" || os.Getenv("BUILDER_CONSOLE_DATABASE_URL") != "" || os.Getenv("DATABASE_URL") != "" {
			log.Fatal("source custody requires a separate offline schema owner")
		}
		ctx, cancel := context.WithTimeout(context.Background(), time.Minute)
		db, err := store.OpenForSourceCustody(ctx, dsn)
		cancel()
		if err != nil || db.Close() != nil {
			log.Fatal("source custody schema installation failed")
		}
		return
	}
	if os.Getenv("BUILDER_CONSOLE_SCHEMA_DATABASE_URL") != "" || os.Getenv("BUILDER_CONSOLE_CUSTODY_PROJECT") != "" {
		log.Fatal("the Console server cannot use a schema owner connection")
	}
	listen := flag.String("listen", ":8080", "HTTP listen address")
	defaultStaticDir := os.Getenv("BUILDER_CONSOLE_STATIC_DIR")
	if defaultStaticDir == "" {
		defaultStaticDir = "/srv/console"
	}
	staticDir := flag.String("static-dir", defaultStaticDir, "static SPA directory")
	flag.Parse()
	if flag.NArg() != 0 {
		log.Fatal("usage: builder-console-server [--listen :8080] [--static-dir /srv/console]")
	}
	// Validate platform configuration before opening the database.
	platform, err := platformenv.FromEnv()
	if err != nil {
		log.Fatal(err)
	}
	if err := platformenv.ValidateIdentityListen(*listen, platform.OIDCIssuer); err != nil {
		log.Fatal(err)
	}
	upstreamURL, projectID := platform.APIURL, platform.ProjectID
	console, closeConsole, err := consoleHandler(upstreamURL, projectID)
	if err != nil {
		log.Fatal(err)
	}
	defer closeConsole()
	handler, err := newHandler(*staticDir, upstreamURL, projectID, console, console.Ready)
	if err != nil {
		log.Fatal(err)
	}
	server := newServer(*listen, handler)
	ctx, stop := signal.NotifyContext(context.Background(), syscall.SIGINT, syscall.SIGTERM)
	defer stop()
	go api.LogLegacyAccessUsage(ctx)
	go func() {
		<-ctx.Done()
		shutdown, cancel := context.WithTimeout(context.Background(), 10*time.Second)
		defer cancel()
		if err := server.Shutdown(shutdown); err != nil {
			log.Printf("shutdown: %v", err)
		}
	}()
	log.Printf("builder-console-server listening on %s", *listen)
	if err := server.ListenAndServe(); err != nil && !errors.Is(err, http.ErrServerClosed) {
		log.Fatal(err)
	}
}

type custodyInputs struct{ dsn, project, primary, replica, issuer string }

func sourceCustodyInputs(command string, env []string) (custodyInputs, bool) {
	var in custodyInputs
	for _, entry := range env {
		key, value, _ := strings.Cut(entry, "=")
		var field *string
		switch key {
		case "BUILDER_CONSOLE_SCHEMA_DATABASE_URL":
			field = &in.dsn
		case "BUILDER_CONSOLE_CUSTODY_PROJECT":
			field = &in.project
		case "BUILDER_CONSOLE_CUSTODY_PRIMARY":
			field = &in.primary
		case "BUILDER_CONSOLE_CUSTODY_REPLICA":
			field = &in.replica
		case custodyIssuerEnv:
			field = &in.issuer
		default:
			if key == "DATABASE_URL" || strings.HasPrefix(key, "BUILDER_CONSOLE_") || strings.HasPrefix(key, "PLATFORM_") ||
				strings.HasPrefix(key, "PG") || strings.HasPrefix(key, "SSLPG") {
				return custodyInputs{}, false
			}
			continue
		}
		if value == "" || *field != "" {
			return custodyInputs{}, false
		}
		*field = value
	}
	return in, in.dsn != "" && in.project != "" && in.primary != "" && in.replica != "" &&
		(command == separateCustodyCommand && in.issuer == "" || command == verifyCustodyCommand && in.issuer != "")
}

// Only the controller's offline Job mounts these identities and the provider
// CA. Never include a driver error (which can contain a DSN) in its receipt.
func runSourceCustody(command string) bool {
	in, ok := sourceCustodyInputs(command, os.Environ())
	if !ok {
		return false
	}
	var ids [2]uuid.UUID
	for i, path := range []string{"/identity/job-uid", "/identity/pod-uid"} {
		data, err := os.ReadFile(path)
		if err != nil {
			return false
		}
		id, err := uuid.ParseBytes(data)
		if err != nil || id == uuid.Nil || id.String() != string(data) {
			return false
		}
		ids[i] = id
	}
	if ids[0] == ids[1] {
		return false
	}
	receipt, err := os.OpenFile("/dev/termination-log", os.O_WRONLY, 0)
	if err != nil {
		return false
	}
	ctx, cancel := context.WithTimeout(context.Background(), 2*time.Minute)
	defer cancel()
	var message string
	if command == separateCustodyCommand {
		message, err = store.SeparateSourceCustody(ctx, in.dsn, in.project, in.primary, in.replica, ids)
	} else {
		message, err = store.VerifySourceCustody(ctx, in.dsn, in.project, in.primary, in.replica, in.issuer, ids)
	}
	if err == nil {
		err = receipt.Truncate(0)
	}
	if err == nil {
		_, err = receipt.WriteString(message)
	}
	return receipt.Close() == nil && err == nil
}

func sharedHTTP() bool { return os.Getenv("APPTHRUST_SHARED_HTTP") == "1" }

func newServer(addr string, handler http.Handler) *http.Server {
	server := &http.Server{
		Addr:              addr,
		Handler:           requestlog.Wrap(handler, requestlog.Options{Service: "builder-console"}),
		ReadHeaderTimeout: 10 * time.Second,
	}
	if sharedHTTP() {
		server.Protocols = new(http.Protocols)
		server.Protocols.SetHTTP1(true)
		server.Protocols.SetUnencryptedHTTP2(true)
	}
	return server
}
