package api

import (
	"context"
	"encoding/json"
	"io"
	"log"
	"net/http"
	"sync"
	"time"
)

// The pending and connected handlers share one set of process counters.
// Attempts include in-flight calls; count before authentication and classify
// the final HTTP response only after the transaction has finished.
var processLegacyUsage = newLegacyAccessUsage()

type legacyAccessUsage struct {
	mu     sync.Mutex
	counts []legacyAccessCounts
}

func newLegacyAccessUsage() *legacyAccessUsage {
	return &legacyAccessUsage{counts: make([]legacyAccessCounts, len(legacyAccessRoutes))}
}

type legacyAccessCounts struct {
	Attempts uint64 `json:"attempts"`
	OK       uint64 `json:"ok"`
	Refused  uint64 `json:"refused"`
	Failed   uint64 `json:"failed"`
}

// These six JSON endpoints always commit an explicit status via httpx.
// Unwrap preserves httpx's error recording on the outer requestlog writer.
type legacyAccessResponse struct {
	http.ResponseWriter
	status int
	hidden bool
}

func (w *legacyAccessResponse) Unwrap() http.ResponseWriter { return w.ResponseWriter }

func (w *legacyAccessResponse) WriteHeader(status int) {
	w.ResponseWriter.WriteHeader(status)
	if w.status == 0 && status >= 200 {
		w.status = status
	}
}

func (u *legacyAccessUsage) serve(i int, w http.ResponseWriter, r *http.Request, next http.HandlerFunc) {
	u.mu.Lock()
	counts := &u.counts[i]
	counts.Attempts++
	u.mu.Unlock()

	response := &legacyAccessResponse{ResponseWriter: w}
	defer func() {
		u.mu.Lock()
		switch response.status / 100 {
		case 2:
			if response.hidden {
				counts.Refused++
			} else {
				counts.OK++
			}
		case 4:
			counts.Refused++
		default:
			counts.Failed++
		}
		u.mu.Unlock()
	}()
	next(response, r)
}

// Store and Directory outages return 503 before normal route dispatch. Use
// Handler only for pattern matching, never to redirect or change that error.
var legacyAccessMatcher = func() *http.ServeMux {
	mux := http.NewServeMux()
	for _, route := range legacyAccessRoutes {
		mux.Handle(route.pattern, http.NotFoundHandler())
	}
	return mux
}()

func (u *legacyAccessUsage) recordUnavailable(r *http.Request) {
	if appByPathRequest(r) {
		return
	}
	_, pattern := legacyAccessMatcher.Handler(r)
	for i, route := range legacyAccessRoutes {
		if route.pattern == pattern {
			u.mu.Lock()
			u.counts[i].Attempts++
			u.counts[i].Failed++
			u.mu.Unlock()
			return
		}
	}
}

// LogLegacyAccessUsage emits an immediate baseline and one cumulative sample
// per minute, including idle periods. Compare only bracketing samples from the
// same replica and epoch. Missing samples and restart tails are not zero use.
func LogLegacyAccessUsage(ctx context.Context) {
	processLegacyUsage.log(ctx, log.Writer())
}

func (u *legacyAccessUsage) log(ctx context.Context, output io.Writer) {
	ticker := time.NewTicker(time.Minute)
	defer ticker.Stop()
	encoder := json.NewEncoder(output)
	sample := struct {
		Service    string                        `json:"service"`
		Message    string                        `json:"msg"`
		Since      time.Time                     `json:"since"`
		At         time.Time                     `json:"ts"`
		Operations map[string]legacyAccessCounts `json:"operations"`
	}{Service: "builder-console", Message: "legacy_access_usage", Operations: make(map[string]legacyAccessCounts, len(legacyAccessRoutes))}
	for {
		u.mu.Lock()
		sample.At = time.Now().UTC()
		for i, route := range legacyAccessRoutes {
			sample.Operations[route.name] = u.counts[i]
		}
		u.mu.Unlock()
		if sample.Since.IsZero() {
			sample.Since = sample.At
		}
		if err := encoder.Encode(&sample); err != nil {
			// Encoder retains I/O errors. Resume with a new observation
			// boundary on the next tick, without resetting process counters.
			encoder = json.NewEncoder(output)
			sample.Since = time.Time{}
		}
		select {
		case <-ctx.Done():
			return
		case <-ticker.C:
		}
	}
}
