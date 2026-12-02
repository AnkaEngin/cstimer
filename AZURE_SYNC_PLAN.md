# Azure Hosting + Cross-Device Sync

Status: **code written and tested locally; Azure configuration and first deploy still to do** (see "Setup checklist").

## Goal

- Open csTimer from a stable HTTPS URL instead of `php -S localhost:8000`.
- Store session data + settings in Azure so they're consistent across all your devices.
- Sign in with Microsoft (Entra); only your account can read or write the data.
- Sync cadence: **pull on load + on tab focus, push every ~60s when something changed, flush when the tab is hidden.**

## Architecture

```
   Browser (csTimer)                       src/js/lib/azuresync.js
        │  https://<swa-host>.azurestaticapps.net
        │  every route requires the invite-only "owner" role (sign-in: /.auth/login/aad)
        ▼
┌──────────────────────────────────┐
│  Static Web App "swacstimer"     │  serves dist/local + staticwebapp.config.json
│  built-in Entra sign-in (Free)   │
└───────────────┬──────────────────┘
                │ /api/data  (cookie; SWA adds x-ms-client-principal)
                ▼
┌──────────────────────────────────┐
│  Managed Functions, Node 22      │  api/src/sync.js
│  userId must be in               │  GET  → stored bundle (+ etag)
│  ALLOWED_USER_ID, else 403       │  POST → conditional write (etag), or force + backup
└───────────────┬──────────────────┘
                ▼
┌──────────────────────────────────┐
│  Storage "storagecstimer7061"    │  container "userdata" (created automatically)
│  - cstimer.json                  │  the export bundle, gzip
│  - conflicts/<time>.json         │  copies replaced by a conflict overwrite
└──────────────────────────────────┘
```

The synced blob is a normal csTimer export (the same bundle as Export → To File). Downloading `cstimer.json` from the portal gives a file that csTimer's "Import from file" accepts.

## Changes from the original plan

| Original plan | What was built | Why |
|---|---|---|
| Custom Entra app registration (A3), `AAD_CLIENT_ID` / `AAD_CLIENT_SECRET`, single tenant | Built-in (pre-configured) Entra provider; no app registration or secret | Custom auth providers are [Standard plan only](https://learn.microsoft.com/en-us/azure/static-web-apps/authentication-custom). The built-in provider lets any Microsoft account sign in, so the API does the locking. |
| `ALLOWED_OID` = Entra object ID | `ALLOWED_USER_ID` = the Static Web Apps `userId` from `/.auth/me` | The API never sees the object ID: `x-ms-client-principal` has no claims, and `userId` is an [app-specific id](https://learn.microsoft.com/en-us/azure/static-web-apps/user-information). Comma-separate several ids if you sign in with more than one account. |
| Blob `<oid>.json` | Blob `cstimer.json` | Single user; the data shouldn't move if your `userId` changes. |
| `navigationFallback` | Not used | csTimer is one page with no client-side routes; a fallback would only hide real 404s. |
| Last-write-wins, rely on blob versioning | Same rule, plus the server copies the replaced blob to `conflicts/` before any conflict overwrite | Recovery works even if versioning is off. |
| Service worker question | Not applicable | `make local` doesn't ship `sw.js`, so nothing caches a stale `index.html`. The config sends `Cache-Control: no-cache` so each deploy is picked up. |
| `sendBeacon` on exit | `fetch(..., {keepalive: true})` when the gzip body is under 60 KB, else a normal fetch | Beacons are capped around 64 KB. Nothing is lost if the flush doesn't finish: the next load pushes it. |
| Settings sync scope | Full `properties` blob (as planned) | Device-specific settings sync too; can be narrowed later. |

## How sync decides (azuresync.js)

The module stays dormant unless `/.auth/me` returns a signed-in user, so GitHub Pages and `php -S` dev are unaffected.

It remembers `{etag, hash}` in `localStorage['azsync']`: the cloud etag and the hash of the local bundle at the last sync. "Local changes" means the current bundle's hash differs from that `hash`. Edits are noticed through `storage.set/del` and settings changes, but the hash is what decides, so re-saving identical data never pushes.

| Situation | Action |
|---|---|
| Cloud empty | This device uploads (create-only; if another device got there first, it adopts theirs instead) |
| Cloud unchanged, local changed | Push (conditional on the etag) |
| Cloud changed, this device **never synced** | Adopt the cloud copy and reload. A new device can never overwrite the cloud. |
| Cloud changed, no local changes | Adopt the cloud copy and reload |
| Cloud changed **and** local changed | Keep this device's data; the server backs up the cloud copy to `conflicts/` first, and a logo hint says so |
| Session expired (API redirects to login) | Logo hint; the page reloads (sign-in) the next time the tab is shown; pending changes are pushed after |
| Account not in `ALLOWED_USER_ID` | Logo hint showing your `userId`; sync turns off until reload |

After adopting cloud data, the next load records the re-exported hash without pushing (csTimer normalizes settings on startup), so devices don't echo each other. A reload guard stops auto-applying after 3 reloads in a minute.

## Files

- `staticwebapp.config.json`: requires the `owner` role everywhere (invite-only), blocks GitHub login, Node 22 API. `make azure` copies it into `dist/local`.
- `api/`: managed Functions (v4 Node model): `src/functions/data.js` registers `/api/data`; `src/sync.js` holds the logic.
- `src/js/lib/azuresync.js`: client module, added to `Makefile` `timerSrc` and `src/index.php`.
- `src/js/kernel.js`: `azsync` added to the localStorage keys `cleanLocalStorage` keeps.
- `src/js/export.js`: a manual file import keeps `azsync`, so the imported data is pushed rather than reverted.
- `.github/workflows/azure-static-web-apps.yml`: on push to `master`, `make azure`, install the API with `npm ci --ignore-scripts`, then deploy `dist/local` + `api` without Azure's own build.
- `.github/dependabot.yml`: weekly update PRs for the pinned actions and the `api/` packages.

## Security

- **Access**: every page and `/api/*` require the `owner` role, which only invited accounts get. The API also checks `ALLOWED_USER_ID`, so the data stays locked even if a role is handed out by mistake.
- **PHP** runs only during the build, to turn `timer.php` into `index.html`. Azure serves static files and gets no `.php` files, so PHP server vulnerabilities (php2shell in Oct 2026, the Nov 19, 2026 release) don't reach the site. Both workflows use the newest PHP 8.4 patch on every run. Local `php -S` dev needs a patched PHP (`brew upgrade php`).
- **npm**: the API has two direct dependencies (`@azure/functions`, `@azure/storage-blob`). The workflow installs them with `npm ci --omit=dev --ignore-scripts` (exact lockfile versions, no install scripts) and Azure's own install is skipped (`skip_api_build`).
- **GitHub Actions** are pinned to commit SHAs, and checkout doesn't leave the GitHub token in `.git`.
- **Dependabot** (`.github/dependabot.yml`) skips releases younger than 7 days, since hijacked npm releases are usually caught within days. Dependabot *alerts* and *security updates* are separate and must be switched on in the repo settings.
- **Storage**: anonymous blob access off, HTTPS only, minimum TLS 1.2 (checked 2026-12-01). The connection string lives only in the SWA app settings.

## Setup checklist

1. **Storage** `storagecstimer7061` → Data management → Data protection: turn on **blob versioning** and **soft delete for blobs (7+ days)**. Recommended; the `conflicts/` backups work without them. With versioning on, add a Lifecycle management rule that deletes previous versions after 30 days, so old copies don't pile up. Then Security + networking → Access keys → copy a **connection string**.
2. **Static Web App** `swacstimer` → Settings → Environment variables (app settings), add:
   - `STORAGE_CONNECTION_STRING` = the connection string from step 1
   - `ALLOWED_USER_ID` = leave out for now (step 6)
3. **Deployment token**: `swacstimer` → Overview → Manage deployment token → copy. In GitHub, go to AnkaEngin/cstimer → Settings → Secrets and variables → Actions → New repository secret `AZURE_STATIC_WEB_APPS_API_TOKEN`.
4. **Deploy**: commit and push to `master`. Watch "Deploy to Azure Static Web Apps" in the Actions tab. The GitHub Pages workflow keeps running too. In the repo settings, also turn on Dependabot alerts and security updates.
5. **Invite yourself**: `swacstimer` → Settings → Role management → Invite. Provider: Microsoft Entra ID; invitee: the Microsoft account you'll sign in with; domain: the SWA host; role: `owner`. Open the invitation link and sign in with that account. Any other account that signs in gets a 403.
6. **Lock the API to you**: open `https://<host>/.auth/me` and copy `clientPrincipal.userId`. csTimer's logo hint also shows it ("Azure sync is off: ... Your userId is ..."). Set `ALLOWED_USER_ID` to it in the SWA environment variables, then reload csTimer.
7. **Move your data in**: in your current csTimer (GitHub Pages or localhost), Export → To File. On the Azure site, Export → Import from file. It's pushed within a minute.
8. **Second device**: sign in with the same account (the role belongs to the account, so no new invitation). It adopts the cloud copy and reloads once.

## Local testing

- Normal dev is unchanged: `php -S localhost:8000` from `src/` (sync stays dormant).
- With sync: build `dist/local` (needs GNU sed, see CLAUDE.md), put `STORAGE_CONNECTION_STRING` and `ALLOWED_USER_ID` in `api/local.settings.json` (git-ignored), then run `npx @azure/static-web-apps-cli start dist/local --api-location api`. You also need Azure Functions Core Tools. In the emulator's mock sign-in, add `owner` to the roles.

## Cost

Static Web Apps Free: $0 (managed Functions included). Blob storage for one JSON document plus versions: pennies a month.

## Known limits

- **Conflicts don't merge.** If two devices both change data while out of sync (e.g. one offline), the one that syncs second wins, and the other's copy sits in `conflicts/` (and in blob versions). You'd have to recover it by hand through import.
- Anyone with a Microsoft account can still get through Microsoft's sign-in page; they then get a 403 on every page and on the API. Stopping them at the sign-in page needs your own Entra app with "assignment required", which is a Standard plan feature (about $9/month).
- The Free plan allows 25 invited users. An invitation link expires after the hours set when it's created; send a new one if it lapses.
