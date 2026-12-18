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

func main() {
	if len(os.Args) == 2 && os.Args[1] == "separate-source-custody" {
		if !separateSourceCustody() {
			os.Exit(1)
		}
		return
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

// Only the controller's offline Job mounts these identities and the provider
// CA. Never include a driver error (which can contain a DSN) in its receipt.
func separateSourceCustody() bool {
	for _, entry := range os.Environ() {
		key, _, _ := strings.Cut(entry, "=")
		if key == "BUILDER_CONSOLE_SCHEMA_DATABASE_URL" || key == "BUILDER_CONSOLE_CUSTODY_PROJECT" ||
			key == "BUILDER_CONSOLE_CUSTODY_PRIMARY" || key == "BUILDER_CONSOLE_CUSTODY_REPLICA" {
			continue
		}
		if key == "DATABASE_URL" || strings.HasPrefix(key, "BUILDER_CONSOLE_") || strings.HasPrefix(key, "PLATFORM_") ||
			strings.HasPrefix(key, "PG") || strings.HasPrefix(key, "SSLPG") {
			return false
		}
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
	receipt, err := os.OpenFile("/dev/termination-log", os.O_WRONLY|os.O_TRUNC, 0)
	if err != nil {
		return false
	}
	ctx, cancel := context.WithTimeout(context.Background(), 2*time.Minute)
	defer cancel()
	err = store.SeparateSourceCustody(ctx, os.Getenv("BUILDER_CONSOLE_SCHEMA_DATABASE_URL"), os.Getenv("BUILDER_CONSOLE_CUSTODY_PROJECT"),
		os.Getenv("BUILDER_CONSOLE_CUSTODY_PRIMARY"), os.Getenv("BUILDER_CONSOLE_CUSTODY_REPLICA"))
	if err == nil {
		_, err = receipt.WriteString(ids[0].String() + ":" + ids[1].String() + ":separate-source-custody:ok")
	}
	return receipt.Close() == nil && err == nil
}

func newServer(addr string, handler http.Handler) *http.Server {
	return &http.Server{
		Addr:              addr,
		Handler:           requestlog.Wrap(handler, requestlog.Options{Service: "builder-console"}),
		ReadHeaderTimeout: 10 * time.Second,
	}
}
