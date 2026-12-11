# Changelog

## 2.2.3 · 2026-12-11

### Added

- Added the Windows admin panel for enabling and disabling bridge servers and signing in with OAuth.
- Added automatic Claude Desktop configuration discovery with a manual file picker and a remembered selection.

### Changed

- Disabled servers expose an empty tool catalog and block requests to their backend, including calls through the bridge's fallback tools.
- Moved the OAuth implementation into `backend/` and sample configurations into `examples/`.

### Fixed

- Calls to disabled servers now tell the model to ask the user to re-enable the server explicitly in **Manage-MCP-Servers** before retrying.

## 2.2.2 · 2026-12-09

### Fixed

- Read the default OAuth client ID from the bundled `oauth-client-metadata.json`. The `BRIDGE_OAUTH_CLIENT_METADATA_URL` override still takes precedence.

## 2.2.1 · 2026-12-05

### Fixed

- The offline cache and `bridge_list_tools` now follow every page of the backend tool catalog and deduplicate tools by name.
- Incomplete refreshes preserve the last saved catalog. If the backend session expires halfway through a refresh, the bridge starts again at the first page.
- Regular `tools/list` clients keep the backend's pagination cursors and receive the bridge's own tools on the first page.

## 2.2.0 · 2026-12-05

### Added

- MCP OAuth for HTTPS endpoints using Authorization Code with PKCE S256.
- Automatic OAuth discovery and registration through hosted Client ID Metadata Documents or Dynamic Client Registration, plus a local setup page for pre-registered public clients.
- `Connect-MCP.bat` for interactive Windows setup. It installs the OAuth dependencies when needed, prompts for the MCP server URL, and opens the provider’s sign-in page.
- Saved OAuth sessions with automatic refresh when a refresh token is available. Windows credentials are encrypted with DPAPI. macOS and Linux use owner-only files in the OS user’s state directory.
- Regression tests for registration, callback validation, credential storage, and concurrent token refresh.

### Compatibility

- The standard bridge runs with Node.js 18+ in static-header mode. OAuth requires Node.js 20+ and the npm dependencies from the lockfile.
