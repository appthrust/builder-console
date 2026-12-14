package api

import (
	"errors"
	"net/http"
	"net/url"

	"github.com/appthrust/appserver-go/appserver/httpx"
	"github.com/appthrust/builder-console/cmd/server/internal/buildsession"
	"github.com/appthrust/builder-console/cmd/server/internal/domain"
)

func creationReadError(err error) error {
	var failure *buildsession.Failure
	if errors.As(err, &failure) {
		switch failure.Status {
		case http.StatusForbidden, http.StatusNotFound:
			return httpx.NotFound()
		case http.StatusConflict:
			return httpx.Conflict("The creation evidence does not match this app")
		}
	}
	return upstreamError()
}

func (a *API) creationReceipt(s *request, id string) (buildsession.ConsoleCreation, error) {
	if a.authorityPlatform == nil {
		return buildsession.ConsoleCreation{}, upstreamError()
	}
	// The Platform checks the authenticated requester and Project on each GET.
	// Never reuse a previous request's evidence, including the initial link.
	s.bearer = s.r.Header.Get("Authorization")
	receipt, err := a.authorityPlatform.ConsoleCreation(s.r.Context(), s.bearer, id)
	if err != nil {
		return buildsession.ConsoleCreation{}, creationReadError(err)
	}
	for _, productID := range []string{receipt.ApplicationID, receipt.SourceRepositoryID, receipt.StackID} {
		if productID != "" && !domain.ValidSlug(productID) {
			return buildsession.ConsoleCreation{}, httpx.Conflict("The creation evidence contains an invalid ID")
		}
	}
	return receipt, nil
}

func (a *API) linkLifecycleOperation(s *request, app domain.App, id string) (any, int, error) {
	if s.person.ID != app.CreatedBy.ID || !app.OwnedBy(s.person.ID) {
		return nil, 0, httpx.Forbidden()
	}
	if !domain.ValidSlug(id) {
		return nil, 0, httpx.Invalid("lifecycleOperationId must be an operation ID")
	}
	if app.Bound() || (app.LifecycleOperationID != "" && app.LifecycleOperationID != id) {
		return nil, 0, httpx.Conflict("The draft cannot be linked to this operation")
	}
	if _, err := a.creationReceipt(s, id); err != nil {
		return nil, 0, err
	}
	if app.LifecycleOperationID == id {
		return s.appForCaller(app), 200, nil
	}
	if err := s.tx.LinkLifecycleOperation(app.ID, s.person.ID, id); err != nil {
		return nil, 0, err
	}
	linked, err := s.tx.App(app.ID)
	return s.appForCaller(linked), 200, err
}

type bindInput struct {
	StackID       string  `json:"stackId"`
	AppName       string  `json:"appName"`
	ApplicationID *string `json:"applicationId"`
}

func (a *API) verifiedBinding(s *request, app domain.App, input bindInput) (string, error) {
	if app.LifecycleOperationID == "" {
		if app.Personal() {
			return "", httpx.Conflict("A personal app requires a linked creation operation")
		}
		if input.ApplicationID != nil {
			return "", httpx.Invalid("applicationId requires a linked creation operation")
		}
		return "", nil // Legacy group registration makes no lifecycle claim.
	}
	if s.person.ID != app.CreatedBy.ID || !app.OwnedBy(s.person.ID) {
		return "", httpx.Forbidden()
	}
	if input.ApplicationID == nil || !domain.ValidSlug(*input.ApplicationID) {
		return "", httpx.Invalid("A valid applicationId is required for a creation operation")
	}
	receipt, err := a.creationReceipt(s, app.LifecycleOperationID)
	if err != nil {
		return "", err
	}
	if receipt.Stage != "ready" || receipt.StackID != input.StackID || receipt.ApplicationID != *input.ApplicationID {
		return "", httpx.Conflict("A ready creation receipt for this stack and Application is required")
	}
	stack, err := a.authorityStack(s.r.Context(), s, receipt.StackID)
	if err != nil {
		return "", creationReadError(err)
	}
	if stack.ID != receipt.StackID || stack.ProjectID != a.platform.ProjectID || stack.PendingSync ||
		stack.ApplicationID != receipt.ApplicationID || stack.ApplicationName != input.AppName ||
		stack.SourceKind != "application-source-repository" || stack.SourceRepositoryRefName != receipt.SourceRepositoryID {
		return "", httpx.Conflict("The stack does not match the creation receipt")
	}
	if err := a.authorityPlatform.VerifyConsoleApplication(s.r.Context(), s.bearer, receipt.ApplicationID, input.AppName); err != nil {
		return "", creationReadError(err)
	}
	return receipt.ApplicationID, nil
}

func (a *API) verifyRemoval(s *request, app domain.App) error {
	query, err := url.ParseQuery(s.r.URL.RawQuery)
	if err != nil {
		return httpx.Invalid("Invalid removal query")
	}
	ids, supplied := query["retirementOperationId"]
	if supplied && (!app.Bound() || app.LifecycleOperationID == "" || len(ids) != 1 || !domain.ValidSlug(ids[0])) {
		return httpx.Invalid("Specify one retirementOperationId for a bound lifecycle app")
	}
	if app.LifecycleOperationID == "" {
		if app.Bound() && (app.Personal() || (app.ApplicationID != "" && app.LegacyAccess())) {
			return httpx.Conflict("The app has no verified lifecycle link")
		}
		return nil
	}
	if app.Bound() && !supplied {
		return httpx.Conflict("A completed retirement is required before removing this app")
	}
	if a.authorityPlatform == nil {
		return upstreamError()
	}
	// Read under the current editor's identity, not the original creator's.
	// A handover does not require the successor to recover a creator token.
	bearer := s.r.Header.Get("Authorization")
	if app.Bound() {
		err = a.authorityPlatform.VerifyConsoleRetirement(s.r.Context(), bearer, ids[0], app.ApplicationID, *app.StackID)
	} else {
		err = a.authorityPlatform.VerifyConsoleCancellation(s.r.Context(), bearer, app.LifecycleOperationID)
	}
	if err == nil {
		return nil
	}
	var failure *buildsession.Failure
	if errors.As(err, &failure) {
		switch failure.Status {
		case http.StatusForbidden, http.StatusNotFound, http.StatusConflict:
			// The Console record still exists. A missing or private receipt is
			// not a 404 for this DELETE and must not be mistaken for success.
			return httpx.Conflict("Cancellation or retirement has not been confirmed for this app")
		}
	}
	return upstreamError()
}
