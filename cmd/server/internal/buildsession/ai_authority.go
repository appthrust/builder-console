package buildsession

import (
	"context"
	"encoding/json"
	"net/http"
	"net/url"
	"regexp"

	"github.com/appthrust/appserver-go/appserver/platformclient"
)

var stackIDPattern = regexp.MustCompile(`^[a-z0-9]([-a-z0-9]{0,61}[a-z0-9])?$`)

// ValidStackID accepts Platform DNS labels, including names reserved by the
// Console for its own routes.
func ValidStackID(id string) bool { return stackIDPattern.MatchString(id) }

// FreshProjectClient isolates the SDK role cache while reusing the transport.
func (c *Client) FreshProjectClient() *platformclient.Client {
	if c.http.Transport == nil {
		// WithHTTPClient would clone the default transport for every request.
		return platformclient.New(c.origin, c.project)
	}
	return platformclient.New(c.origin, c.project, platformclient.WithHTTPClient(c.http))
}

// ImprovementAccess is admission only. A later operation is authorized by
// reading its actual Platform resource, not by recomputing its original route.
func (c *Client) ImprovementAccess(ctx context.Context, bearer, stack string) (legacy, scoped bool, err error) {
	var access struct {
		Legacy *bool `json:"canProposeLegacy"`
		Scoped *bool `json:"canImprove"`
	}
	path := c.prefix + "/application-drafts/capabilities?stackID=" + url.QueryEscape(stack)
	if _, err := c.json(ctx, bearer, http.MethodGet, path, "", "", nil, &access); err != nil {
		return false, false, err
	}
	if access.Legacy == nil || access.Scoped == nil {
		return false, false, failure(503, "service_unavailable")
	}
	return *access.Legacy, *access.Scoped, nil
}

// AIResource reads a Platform document on behalf of the current caller. Keep
// the complete wire representation, including Platform-filtered list metadata.
func (c *Client) AIResource(ctx context.Context, bearer, collection, id, query string) (json.RawMessage, http.Header, error) {
	switch collection {
	case "application-drafts", "dev-workspaces", "dev-workspace-operations", "source-change-proposals":
	default:
		return nil, nil, failure(400, "invalid_argument")
	}
	path := c.prefix + "/" + collection
	if id != "" {
		var err error
		path, err = resourcePath(path, id)
		if err != nil {
			return nil, nil, err
		}
	}
	if query != "" {
		path += "?" + query
	}
	return c.request(ctx, bearer, http.MethodGet, path, "", "", "", nil, 32<<20)
}
