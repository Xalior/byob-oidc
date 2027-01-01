# Changelog

## Unreleased

### Fixed
- `COOKIE_KEYS` had no effect. The server signed its login cookies with three keys from the source code, which are public. It now signs them with the keys in `COOKIE_KEYS`. **The server does not start without `COOKIE_KEYS`, or with a key from the old `_env_sample`.** Make a key with `openssl rand -hex 32`. Everyone has to log in again after the upgrade.

## Release v0.5.2

### Fixed
- A form that failed the CSRF check went to the log in full. For the login form, that included the typed password.
- An error in the OIDC provider printed the whole request to the log, with its cookies and client credentials.
- Other server errors could print the submitted form or the database query to the log.
- The access log kept the query of each address, with password reset codes, confirmation codes, login codes and CSRF tokens. It now logs the path only.
- The `redis` session plugin printed the password in `CACHE_URL` at every start.

## Release v0.5.1

### Fixed
- The server printed its whole configuration to the log at every start, with the database URL, session secret, client secret and SMTP password in it.
- Docker images held the local `.env` file. `COPY . .` copied it from the folder the image was built in. `.env` is now in `.dockerignore`, so give a container its settings through its environment.

## Release v0.5.0

### Added
- New `nbnid` extension. It pairs ZX Spectrum Nexts with accounts and tells other services which account a Next belongs to. Users can name their Nexts, and can replace one when it pairs again. See [The nbnid extension](plugins/nbnid.md).
- New `stdio-auth` provider. It runs a command you supply. The command reads a JSON request on standard input and answers with JSON on standard output, so accounts can live in a file, a directory server, or the host operating system. Passwords go in on standard input only, never the command line or the environment. The contract a command must follow is in [The stdio-auth provider](plugins/stdio-auth.md).
- Two example backends under `examples/backends/`. The file backend keeps accounts in a JSON file with scrypt hashed passwords, and runs anywhere Node runs. The PAM backend uses the accounts of the Linux machine the server runs on. Reading shadow passwords needs privilege, and that privilege sits in one small setuid helper rather than in the identity provider.
- `BIND_ADDRESS` sets the interface the server listens on. It defaults to `0.0.0.0`, which is what the server did before. Name one address when a reverse proxy handles TLS, and the server stops answering on the machine's other interfaces.
- New `d3code` theme, which carries the appearance of the D3-code desktop application into the sign-in pages. It has a light scheme and a dark one, both first class: rose buttons on warm pink paper in light, violet and pink on deep indigo in dark. The picker in the corner of every page switches between them, or follows the operating system. The palette comes from the plandrop D3-code theme, vendored unchanged and licensed under the LGPL-3.0-only.
- `SMTP_FROM`, `SMTP_FROM_NAME` and `SMTP_REPLY_TO` set the sender of every email. `SMTP_FROM` is also the envelope sender, so bounces go to it. Unset, mail comes from `noreply@<HOSTNAME>` with `SITE_NAME` as the display name, as before. A plugin that passes its own `from` changes the From header only; the envelope sender stays `SMTP_FROM`. The server refuses to start when `SMTP_FROM` or `SMTP_REPLY_TO` is not a plain email address.
- `SMTP_REQUIRE_TLS=true` makes sending fail when the mail server does not offer STARTTLS.
- The server checks the SMTP connection at startup. A failed check logs a warning and the server starts anyway.
- Apps can use the OIDC `claims` request parameter to ask for claims in the ID token itself. Nextcloud's `user_oidc` app asks for the user's name and email this way, and left them empty without it.
- The theme documentation now lists the values a template must use, and what breaks without each one. We added those values and expected every template to use them without writing that down, so a theme could look right and still render a field nobody can fill in.
- `DEBUG_AUTH=true` logs what the auth pages receive: form bodies and validation errors, confirmation and reset codes, the user row behind a reset, and the login session. These include typed passwords and password hashes. It defaults to `false`.

### Changed
- `simple-sql` no longer prints form bodies, validation errors, confirmation codes or reset details unless `DEBUG_AUTH=true`. The login page no longer prints the session unless `DEBUG_AUTH=true`.
- The `lru` session plugin now uses the `lru-cache` package. It was an unbounded `Map` swept every 30 seconds, so it grew until the process ran out of memory. `SESSION_LRU_MAX` sets how many entries it holds, default 10000. Eviction can end a session that has not expired, so keep that limit above the number of live sessions.

### Fixed
- A locked account stayed locked after a password reset, because the reset did not clear the failed-login count. Login kept asking for a reset, and the reset changed nothing. A reset now clears the count.
- Password reset links never expired. They now expire 30 minutes after they are sent. An expired or unknown link goes back to the Reset Password page with a message.
- An app that asked for more than the fixed default grant, or sent `prompt=consent`, got an HTTP 500 error instead of a login. The server has no consent page and threw an error when oidc-provider asked for consent. It now grants every request in full: whatever an app asks for is added to its grant, and a consent prompt is granted without asking the user. A granted claim that the account has no value for is left out of the tokens.
- An empty `SMTP_USER` still made the server try to log in to the mail server with empty credentials, so every email failed when the mail server offered authentication. Credentials are now sent only when `SMTP_USER` is set.
- The login field only took email addresses, which was fine while `simple-sql` was the only provider. `stdio-auth` uses whatever name the backend knows, and the browser would not submit one without an `@` in it. The provider now defines the field. Define nothing and it stays an email box, so `simple-sql` is unchanged. `stdio-auth` asks for a username. `LOGIN_LABEL` renames the field, whichever provider is running.
- Sign up, Reset Password and Profile led to 404 pages under every provider but `simple-sql`, the only one that serves those routes. Reset Password had no setting to turn it off at all. Providers now define which of those pages they serve, and a link disappears when nothing is behind it. Registration still needs `CLIENT_FEATURES_REGISTRATION` as well.
- A style rule joins the login form's two boxes into one control. It matched on input type, and every form shares the `form-signin` class, so it would have caught any text box added to any of them, including whatever an MFA plugin renders. The two boxes have their own names now, `login-identifier` and `login-secret`.
- The one-time passcode field's label pointed at the login form's identifier, so clicking it focused nothing.
- A repeated login field arrived as a list and a percent-encoded `%00` arrived as a real zero byte, and the provider passed both straight to the backend. The PAM example separates the two fields it sends its helper with a zero byte, so a name like `root%00hunter2` chose where that split landed and the password box was ignored. The provider now refuses a name or password that is not plain text, and the PAM example refuses one as well. A backend can still return any other character, escaped by JSON.
- A backend returning an `account_id` containing a zero byte would have put it in the `sub` claim of every token. The provider now treats that reply as a backend failure.
- The file example backend read accounts straight off a plain object, so a name of `__proto__` or `constructor` found something on the prototype instead of nothing.
- The PAM example backend refused correct passwords. Its README said to name the helper's path in the provider's settings, but the provider hands a backend an environment holding only `PATH`, so that setting never arrived. The backend fell back to the copy built beside it, which is not setuid and cannot read shadow passwords. PAM calls that an authentication failure, so a misconfigured install looked exactly like everybody mistyping.
- The server could not start. It read `data/jkws.json`, a misspelling of the name that `generate-jwks` writes. It now reads `data/jwks.json`. Existing deployments must rename the file in their data volume, see the [upgrade guide](upgrade-from-nbn-oidc.md).
- Docker images held the private keys. `COPY . .` copied the `keys/` directory, which holds the PEM files and the generated key set. `keys/` is now in `.dockerignore`.
- The setup instructions had no step to copy the generated key set from `keys/` into `data/`, so a new install failed to start.

## Release v0.4.1

### Added
- Sign-up link on OIDC login page for new user registration flow

### Changed
- Default theme mode changed from dark to auto (respects OS preference)
- Plugin registry: graceful handling of missing optional plugins (MFA, themes, extensions warn and skip instead of crashing)

### Fixed
- Theme mode picker not functioning (Bootstrap JS was tree-shaken out of production builds)

## Release v0.4.0 — BYOB-OIDC

**Project renamed** from NBN OIDC Provider to BYOB-OIDC (Bring Your Own Backend).

### Breaking Changes
- **Plugin Architecture**: The entire application has been restructured around a plugin system with five plugin types: Provider, Session, Theme, MFA, and Extension. See [MIGRATION_PLAN.md](/MIGRATION_PLAN.md) for the full plan.
- **New Environment Variables**: `PROVIDER`, `SESSION`, `MFA`, and `EXTENSIONS` are new plugin selector env vars. Existing deployments should add these to `.env` (defaults match previous behavior: `PROVIDER=simple-sql`, `SESSION=redis`, `MFA=otp`).
- **Config Split**: `config.ts` is now app-only config (no oidc-provider types). OIDC-specific config moved to `oidc-config.ts`.
- **Directory Structure**: Source files moved under `src/plugins-available/` — themes, providers, sessions, and MFA plugins each live in their own directory.

### Major Changes
- **Plugin Registry**: New plugin loading system with discovery, validation, lifecycle management, and multi-active support. Registry supports single-active (provider, session) and multi-active (theme, mfa, extension) plugins.
- **Provider Plugin**: User authentication extracted into a swappable provider plugin. `simple-sql` (MySQL + bcrypt) is the built-in provider. Providers own their routes (registration, profile, password reset, etc.).
- **Session Plugin**: OIDC adapter and express-session store extracted into session plugins. `redis` (production) and `lru` (dev/test) are built-in.
- **MFA Plugin**: Multi-factor auth extracted from interaction routes into MFA plugins. `otp` (email PIN) and `none` (pass-through) are built-in. Multiple MFA plugins can be enabled simultaneously.
- **Extension Plugin Type**: New plugin type for optional features — account linking, custom routes, middleware, OIDC claims/scopes. No built-in extensions yet.
- **Config Split**: App config (`config.ts`) separated from OIDC provider config (`oidc-config.ts`). Plugins never see oidc-provider types.
- **Boot Sequence Rewrite**: `server.ts` rewritten to load plugins via registry, then wire them into Express and oidc-provider.

### Removed
- `src/lib/plugin.ts` (dead Discord bot code)
- `src/database_adapter.ts` (replaced by session plugins)
- Users/confirmation_codes tables from core schema (moved to simple-sql provider)
- Provider-specific email functions from core `email.ts` (moved to plugins)

### Minor Changes
- `_env_sample` updated with plugin selection variables and organized sections
- Webpack config updated for new theme paths under `plugins-available/themes/`
- Test suite updated for new import paths
- `initializeDb()` made idempotent for test compatibility

## Release v0.3.1

### Bug Fixes
- Clear stale flash messages on successful login

## Release v0.3.0

### Breaking Changes
- **Environment Variables**: `SITE_NAME` and `THEME` are new environment variables. Existing deployments must update their `.env` files (see `_env_sample`). `SITE_NAME` defaults to `OIDC Provider` and `THEME` defaults to `nbn24` if not set.
- **oidc-provider 8.x to 9.x**: Major library upgrade. Most installations won't need any changes unless you've customised the database adapter.

### Major Changes
- **Theme System**: Full multi-theme support with three bundled themes (nbn24, xalior, robotic)
  - Themes can override individual layouts or fall back to defaults
  - Theme selection via `THEME` environment variable
  - Each theme includes its own static assets, layout templates, and styling
- **Configurable Site Name**: Replaced all hard-coded brand references with a `SITE_NAME` environment variable
  - Site name is available in all templates via `{{site_name}}`
  - Emails, page titles, and content all respect the configured name
- **Shared Content Partials**: Extracted TOS and About page content into reusable `content/` partials
  - `{{> tos}}` and `{{> about}}` partials shared across all themes
  - Content uses `{{site_name}}` for brand-agnostic text
- **oidc-client upgrade**: Updated to latest OpenID client library

### Bug Fixes
- Fix body parser warning from oidc-provider by scoping urlencoded middleware to app routes only
- Fix robotic theme: theme-aware views, light mode support, green scrollbar styling
- Replace hard-coded startup timeout with discovery retry loop for reliable self-discovery
- Fix a bug that stopped new grants being created for fresh apps on the closed circuit network
- Handle a bug that could have exposed the wrong template variables

### Minor Changes
- robots.txt now tells search engines to go away
- Security dependency bumps
- Updated About page content
- Updated Terms of Service to use configurable site name

## Release v0.2.2
- SMTP_SECURE, DEBUG_ADAPTER, DEBUG_ACCOUNT all now optional env, default false

### Minor changes
- Full type coverage enforced during linting

## Release v0.2.1

### Minor changes
- Full type coverage enforced during linting

## Release v0.2.0

### Major Changes
- **TypeScript Migration**: The project has been fully migrated to TypeScript with complete type coverage at the point of linting
  - TypeScript is executed directly, not transpiled
  - All source files have been converted to .ts format

- **Configuration System**: Moved from file-based configuration to environment variables
  - Removed `/data/config.js` in favor of environment variables
  - See `_env_sample` file for all available configuration options
  - Environment variables provide better security and deployment flexibility

- **Data Directory Purpose**: The `/data` directory is now used for:
  - Page formatter (page.ts) - Customize the HTML structure of pages
  - JSON Web Key Set (jkws.json) - Generated with our new tool

### Documentation Updates
- Moved Docker documentation to the docs folder
- Updated README with current project structure and setup instructions
- Added this changelog to track project evolution

## Release v0.1.3
- **Testing Framework**: Implemented comprehensive testing with WebDriver.IO
  - End-to-end testing for authentication flows
  - Test suites for login, registration, and error scenarios
  - Mocha test framework integration
