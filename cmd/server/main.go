package main

import (
	"context"
	"errors"
	"flag"
	"log"
	"net/http"
	"os"
	"os/signal"
	"syscall"
	"time"

	"github.com/appthrust/appserver-go/appserver/platformenv"
	"github.com/appthrust/appserver-go/appserver/requestlog"
	"github.com/appthrust/builder-console/cmd/server/internal/api"
)

func main() {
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

func newServer(addr string, handler http.Handler) *http.Server {
	return &http.Server{
		Addr:              addr,
		Handler:           requestlog.Wrap(handler, requestlog.Options{Service: "builder-console"}),
		ReadHeaderTimeout: 10 * time.Second,
	}
}
