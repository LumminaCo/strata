# Strata

Strata is a desktop database client for PostgreSQL, SQL Server, and Oracle. It includes saved connections, per-tab sessions, a SQL editor, streamed results, catalog inspection, and an MCP server.

## Docker development

Use Docker with Compose and Git. Run these commands from the repository root.

```sh
./x up
./x check
./x test-int
```

Open [localhost:5173](http://localhost:5173) for the browser workspace. The first run creates a private `.env`, builds the development image, and seeds the local databases. Keep `.env` alongside its Docker volumes so subsequent runs use the original fixture credentials. `./x down` stops Strata's containers and preserves these volumes. `./x rebuild` rebuilds the tooling image after changes to `dev/Dockerfile`.

In the browser, choose a local fixture in **New connection**, test it, and save it. PostgreSQL uses a database name, SQL Server uses a database or named instance, and Oracle uses a service, SID, or descriptor. Strata opens an editor tab. **Run** executes the statement at the caret, and **Run script** executes the editor or selection in order. The grid fetches more rows near the end of the loaded results. **Fetch all** reads up to the configured row cap. Open **Messages** for notices, affected rows, and errors.

Strata saves scratch tabs and editor text every two seconds while the workspace has changes. Connections and workspace data in browser mode live in the Compose state volume. Native Strata uses its platform data directories and supports password prompts, environment variables, and the OS keychain.

On Windows, run `.\x.ps1 up` with Docker Desktop. Keep the clone in the WSL2 filesystem for faster bind mounts. When the repository is on the Windows filesystem, set `STRATA_WATCH_POLL=1`. For a native development window, use `./x gui` from Linux with X11/XWayland or from WSLg.

| Service | Local address | Fixture |
| --- | --- | --- |
| PostgreSQL 17 | `127.0.0.1:15432` | Database `pagila`, user `postgres` |
| SQL Server 2022 Developer | `127.0.0.1:11433` | Database `AdventureWorksLT2022`, user `sa` |
| Oracle Free | `127.0.0.1:11521` | Service `FREEPDB1`, user `hr` |
| Oracle XE 11g | `127.0.0.1:11522` | Service `XE`, user `hr` |

Set `COMPOSE_PROFILES=legacy` to include Oracle 11g. Use Oracle fixture passwords of at most 30 bytes when customizing credentials for that profile. Each engine includes a public sample schema, a type zoo, and one million synthetic records. Provenance and licenses are recorded in [dev/seed/README.md](dev/seed/README.md).

## Working with SQL

Use Ctrl+Enter for the current statement, Ctrl+Shift+Enter to open the statement's results in a new result tab, Alt+X for the script, and Ctrl+. to stop. On macOS, Cmd replaces Ctrl. Ctrl+Click opens a dedicated Schema tab. Ctrl+Shift+Click opens a pinned table inspector. Ctrl+K searches tables, open tabs, pinned queries, and commands. Ctrl+O opens a SQL file in a tab, Ctrl+S saves it (overwriting its linked file once saved), and Ctrl+Shift+S saves to a new file.

Session controls let you choose auto-commit or enter manual mode. Strata prompts before closing a tab or native window with an open manual transaction. Read-only profiles reject writes and production profiles ask before potentially mutating statements. Settings persist in `config.toml`.

### Session mode per connection

Choose **Sessions** when creating or editing a connection. Existing profiles default to **Independent sessions**.

With **Prompt for password**, leave the password field blank when changing only the session mode or pool size. Strata reuses the password in memory for **Test connection** and the next query. Restarting the app or changing the connection target requires entering it again.

Saving disconnects the profile's tabs. If a transaction is open, **Cancel** keeps the transaction and current settings intact. Choose **Roll back and save** to discard pending changes, or cancel and commit them before editing.

| Mode | Behavior |
| --- | --- |
| Independent sessions | Each SQL tab keeps its own connection. MCP queries open separate sessions. |
| Shared session | Tabs, the explorer and MCP take turns on one physical session. Use this for accounts restricted to one login. |
| Connection pool | Reuse up to **Max sessions** connections for this profile. The form defaults to 4 and accepts 1 through 100. |

Both broker modes require the same saved profile ID, Strata data directory and machine. Use matching versions of the app and CLI. If you override `STRATA_HOME`, set it identically for both. Duplicate profiles, different machines and unrelated database tools have separate limits. MCP still requires **Agent access** and a non-interactive credential.

The first client starts the broker automatically. It listens only on loopback and uses a private endpoint file for mutual authentication. Each client resolves its own credentials. Idle sessions and the broker expire after about a minute. Requests wait up to 30 seconds for a slot, or less if the statement timeout is shorter. A manual transaction reserves its slot through commit or rollback. Disconnecting the owner discards the connection. Cancelling a queued request leaves the owner alone.

Broker modes buffer results up to the configured row cap and a 64 MiB message limit so another client can run while you page through results. Use the schema and transaction controls. Use independent sessions for larger results or SQL that relies on persistent session state, such as temporary tables between transactions. A session may be replaced after an error, cancellation or state change.

For a manual check, select **Shared session** on a test profile with agent read access. Run a query from two tabs and MCP, then inspect the database's session list for that account. Open a manual transaction in one tab and check that another query waits until rollback. The integration test in `crates/strata-cli/tests/mcp.rs` covers all three modes with the PostgreSQL fixture.

## Desktop bundles

Use `./x bundle-linux` for the AppImage and Debian package, or `./x bundle-windows` for the Windows x64 NSIS installer. Bundles are copied to `artifacts/`. The Bundles workflow also builds the macOS arm64 disk image on a macOS runner. Each installer includes the standalone `strata` CLI (for MCP) and the Oracle sidecar. Both Linux bundles use system GTK 3 and WebKitGTK 4.1. The Debian package declares these dependencies. Install them on the host before running the AppImage.

Windows bundles are unsigned and may show a SmartScreen prompt. `embedBootstrapper` assumes a supported Windows installation with WebView2 Evergreen already present for offline installation. If the runtime is missing, the bootstrapper downloads it. [WebView2 installation decision](docs/adr/0003-webview2-bootstrapper.md)

macOS bundles use ad-hoc signing. After verifying that the bundle came from Lummina, users who encounter a Gatekeeper quarantine prompt can remove the quarantine attribute with `xattr -dr com.apple.quarantine /Applications/Strata.app`.

### In-app updates

Signed release builds check for updates at startup and periodically while open. When a release is available, click **Update** in the header to save the workspace, download and verify the release, install it, and reopen Strata. Wait for running queries to finish and commit or roll back any open transactions before updating. Debian may prompt for administrator access.

To enable signed releases, create a Tauri updater key with `cargo tauri signer generate --write-keys /path/to/strata.key`. In the source repository's Actions settings, configure these variables and secrets.

| Name | GitHub Actions setting | Value |
| --- | --- | --- |
| `STRATA_RELEASE_REPOSITORY` | Variable | Public GitHub repository for release assets, in `owner/repo` format |
| `STRATA_UPDATER_PUBLIC_KEY` | Variable | Contents of the Tauri `.pub` file |
| `TAURI_SIGNING_PRIVATE_KEY` | Secret | Contents of the Tauri private key file |
| `TAURI_SIGNING_PRIVATE_KEY_PASSWORD` | Secret | Signing key password, if set |
| `STRATA_RELEASE_TOKEN` | Secret | Token with Contents write access to the release repository |

Set the version in `Cargo.toml` and `apps/desktop/src-tauri/tauri.conf.json`, refresh `Cargo.lock`, and push a matching stable tag such as `v0.1.1`. The Bundles workflow signs the installers and publishes them with `latest.json` after the bundle checks pass. Users with an older unsigned build install the first updater-enabled release manually over their current installation. Strata keeps its saved connections, settings, SQL tabs, and query history in the existing user data directory.

## MCP setup

Strata ships a decoupled headless `strata` CLI alongside the `strata-desktop` app so MCP clients can use saved connections without keeping the desktop app running.

Set **Agent access** to **Read** on a connection that an MCP client may use. Use an OS keychain entry or an environment variable for the password. Use a database account with read privileges for production.

Open **Settings → Agent & MCP** in the native app and click **Install CLI** (on Linux AppImage and Windows this installs a persistent copy alongside the Oracle sidecar; on macOS it symlinks `~/.local/bin/strata`; on Debian `/usr/bin/strata` is already on `PATH`), then click **Copy config**—or register `strata` directly with your client:

```sh
claude mcp add strata -- /path/to/strata mcp
codex mcp add strata -- /path/to/strata mcp
```

Example configuration for a client that accepts `mcpServers`:

```json
{
  "mcpServers": {
    "strata": {
      "command": "/path/to/strata",
      "args": ["mcp", "--only", "Analytics"]
    }
  }
}
```

**Activity** shows your queries and every agent call with its decision. Reads accept one classified statement, restrict callable routines, and enforce a row limit and timeout. **Read and write** enables writes for a non-production profile. Each tool call creates an audit record.

See [the progress log](docs/PROGRESS.md) for the acceptance checklist and [the smoke checklist](docs/SMOKE.md) for verification steps.
