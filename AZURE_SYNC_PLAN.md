# Azure Hosting + Cross-Device Sync — Implementation Plan

Status: **PLAN ONLY — no code written yet.** Review this, then I'll implement.

## Goal

- Open csTimer from a stable HTTPS URL instead of `php -S localhost:8000`.
- Store session data + settings in Azure so they're consistent across all your devices.
- Sign in with Entra (Microsoft) — single user (just you), locked down so only your account can read/write.
- Sync cadence: **pull on load + on tab focus, push every ~60s when something changed.**

## Why this is low-risk in csTimer

csTimer already serializes **everything** (all sessions + all settings) into one JSON object and already syncs that exact blob to a file, to Google Drive, and to its own server:

- Export bundle shape (`export.js`): `{ session1: [...solves], session2: [...], ..., properties: {...settings} }`
- Produced by [`storage.exportAll()`](src/js/lib/storage.js#L137); restored by [`storage.importAll()`](src/js/lib/storage.js#L169) + `kernel.loadProp()` (see [`loadData()`](src/js/export.js#L63)).
- There's already a **silent** sync precedent (`downloadDataGGL(silent)` for Google Drive).

**Azure becomes a third sync provider.** IndexedDB stays as the local/offline cache, so the app keeps working offline (it's a PWA) and reconciles when back online.

---

## Architecture

```
   Browser (csTimer PWA)
        │  1. open https://<your-app>.azurestaticapps.net
        │  2. SWA route guard → Entra login → back, authenticated (cookie)
        ▼
┌──────────────────────────────────┐
│  Azure Static Web App (Free)     │  hosts dist/local (HTML/JS/CSS)
│  - built-in Entra (aad) auth     │  /.auth/login/aad — no MSAL code
│  - HTTPS + global CDN            │
│  - route guard: auth required    │
└───────────────┬──────────────────┘
                │ /api/data  (cookie auto-attached)
                ▼
┌──────────────────────────────────┐
│  Managed Azure Functions (Node)  │  GET  /api/data → read your blob
│  - reads x-ms-client-principal   │  POST /api/data → write your blob (If-Match)
│  - guard: oid === ALLOWED_OID    │  403 for anyone else
└───────────────┬──────────────────┘
                ▼
┌──────────────────────────────────┐
│  Azure Blob Storage (private)    │  container "userdata"
│  - blob: <your-oid>.json         │  the export bundle
│  - versioning + soft delete ON   │  recover from bad writes
└──────────────────────────────────┘
```

**Component choices & rationale**
- **Static Web Apps (Free)** — gives a real URL, free SSL/CDN, built-in Entra auth (zero auth code), and managed Functions in the same deployment. Best fit for "just open a URL."
- **Managed Functions (Node)** — ships with the SWA; the API and site deploy together from one GitHub Action.
- **Blob Storage, one blob per user** — the data is a JSON document; a blob is the simplest, cheapest store and mirrors the existing Google Drive `cstimer.txt` model. Connection string lives only in server-side app settings.
- **Last-write-wins + ETag** — fine for a single person not solving on two devices in the same second; blob versioning is the safety net.

---

## Part A — Azure resources you create (portal)

Create these manually, then give me the captured values (marked **→ capture**).

### A1. Resource group
- e.g. `rg-cstimer`, region near you (e.g. East US / West Europe).

### A2. Storage account + container
- Storage account: `StorageV2`, **LRS**, e.g. `stcstimer<something-unique>`.
- Enable **Blob versioning** and **soft delete (7+ days)** under Data protection.
- Create a **private** container named `userdata`.
- **→ capture:** the storage account **connection string** (Access keys → Connection string).

### A3. Entra app registration (for login)
- Azure AD → App registrations → New registration.
  - Name: `csTimer`.
  - Supported account types: **Single tenant** (your tenant only).
  - Redirect URI (Web): `https://<your-swa-host>/.auth/login/aad/callback`
    *(you'll get `<your-swa-host>` after A4; come back and add it).*
- Certificates & secrets → New client secret. **→ capture** the secret **value**.
- Overview → **→ capture** Application (client) ID and Directory (tenant) ID.

### A4. Static Web App
- Create Static Web App (**Free** plan).
- Link this GitHub repo, branch `master`.
- When prompted for build details, pick "Custom" — we override everything in our own workflow, so values here don't matter (I'll set `skip_app_build` and deploy the prebuilt `dist/local`).
- After creation: **→ capture** the **deployment token** (Manage deployment token) → you'll store it as GitHub secret `AZURE_STATIC_WEB_APPS_API_TOKEN`.
- **→ capture** the app's default hostname `https://<your-app>.azurestaticapps.net` → put it back into A3's redirect URI.

### A5. Static Web App configuration (app settings)
In the SWA → Configuration, add:
- `AAD_CLIENT_ID` = client ID from A3
- `AAD_CLIENT_SECRET` = secret value from A3
- `STORAGE_CONNECTION_STRING` = connection string from A2
- `ALLOWED_OID` = **your** Entra user object id (Azure AD → Users → your user → Object ID) — this is the single-user lock.

### A6. Find your object id
- Azure AD → Users → (you) → **Object ID**. This is `ALLOWED_OID`. (It's also what the Function reads from `x-ms-client-principal` at runtime to compare.)

---

## Part B — Code & config I will write

Nothing below exists yet; this is the change list.

### B1. `staticwebapp.config.json` (repo root → deployed)
- Register the Entra provider using `AAD_CLIENT_ID` / `AAD_CLIENT_SECRET`, restricted to your tenant.
- `routes`: require authenticated role on `/*` and `/api/*` (anonymous → redirect to `/.auth/login/aad`).
- `navigationFallback` to `/index.html` for the SPA.

### B2. `api/` — managed Functions (Node)
- `api/host.json`, `api/package.json` (dep: `@azure/storage-blob`).
- `api/data/function.json` — HTTP trigger, methods `GET`,`POST`, route `data`.
- `api/data/index.js`:
  - Decode `x-ms-client-principal` (base64 JSON) → `userId` (oid). Reject if `userId !== process.env.ALLOWED_OID` (403).
  - `GET`: read blob `<oid>.json`; return `{ data, etag }`, or 404 if none.
  - `POST`: body `{ data, etag }`; write blob with `If-Match: etag` (optimistic concurrency). Return new etag. On 412, return 409 so the client pulls and reconciles.
  - Blob access via `STORAGE_CONNECTION_STRING`.

### B3. `src/js/lib/azuresync.js` — client sync module (new)
- Activates only on the Azure host (guards against running during plain local dev).
- **Pull on load:** `GET /api/data`; if present, silently restore via the existing import path (sessions + `properties`) — a no-confirm variant of `loadData()`. If 404, do nothing (first run).
- **Dirty tracking:** wrap [`storage.set()`](src/js/lib/storage.js#L58) and hook settings changes to mark `dirty`.
- **Push loop:** every 60s, if `dirty`, `POST /api/data` with the current bundle + last known ETag; clear `dirty`; store returned ETag. On 409, pull remote then re-evaluate (last-write-wins).
- **Pull on focus:** on `visibilitychange` (hidden→visible): if no local dirty changes and remote ETag differs, import remote; if local is dirty, push first. Avoids clobbering.
- **Flush on exit:** `pagehide` / hidden → `navigator.sendBeacon('/api/data', ...)` to save the last solves.
- Reuses `storage.exportAll`/`importAll`, `kernel.getProp`/`loadProp`, `mathlib.obj2str`/`str2obj` — no new serialization format.

### B4. Wire the new file into both build paths
- **Dev (uncompiled, `php -S` from `src`):** add a `<script src="js/lib/azuresync.js">` line to [`src/index.php`](src/index.php).
- **Prod (compiled):** add `lib/azuresync.js` to `timerSrc` in the [`Makefile`](Makefile#L13).

### B5. `.github/workflows/azure-static-web-apps.yml` (new)
- Mirror the existing [`pages.yml`](.github/workflows/pages.yml): setup Java 11 + PHP 8, `mkdir dist/local dist/local/js dist/local/css && make local`.
- Then `Azure/static-web-apps-deploy@v1` with:
  - `skip_app_build: true`, `app_location: "dist/local"`, `api_location: "api"`
  - `azure_static_web_apps_api_token: ${{ secrets.AZURE_STATIC_WEB_APPS_API_TOKEN }}`
- Note: CI runs Ubuntu, so the GNU-`sed`/`md5sum` build steps work (the macOS caveat in CLAUDE.md doesn't apply in CI).

---

## Part C — GitHub secret you add
- Repo → Settings → Secrets → Actions → `AZURE_STATIC_WEB_APPS_API_TOKEN` = deployment token from A4.

---

## Security model

- Every route requires authentication (SWA route guard) — no anonymous access to the app or API.
- The Function independently verifies the caller's Entra **oid** equals `ALLOWED_OID` → only you, even if someone else in the tenant authenticates.
- Storage container is private; the connection string lives only in SWA server-side app settings, never shipped to the browser.
- HTTPS enforced by SWA. Blob versioning + soft delete protect against bad writes / accidental overwrite.
- Hardening option (later): swap connection string for **managed identity** if you move to a bring-your-own Function App on a paid plan.

## Cost (single user)
- Static Web Apps Free: **$0**. Managed Functions: included in Free. Blob storage for a JSON doc + versions: **pennies/month**. Realistically ~$0.

## Conflict / data-loss behavior (be aware)
- Two devices editing within the same minute → **last write wins**; the overwritten version is still recoverable from blob versioning.
- Pull-on-focus reloads the page to apply remote data (same as today's import). If you have unsynced local solves, the client pushes them first, so they aren't lost.

## Local development after this lands
- Keep `php -S localhost:8000` from `src` for normal dev (sync module stays dormant off the Azure host).
- To test sync locally, use the **SWA CLI** (`swa start`) which emulates Entra auth + the Functions API.

---

## Open questions before/at implementation
1. **Service worker**: csTimer ships a SW (`sw.js`) that aggressively caches. On the hosted version it can serve a stale `index.html`. Options: keep SW (offline, but slower to get updates) or disable it for the Azure build. Recommend: keep it, bump cache on deploy (the build already hashes cache).
2. **Settings sync scope**: include device-specific settings (e.g. input device, BT pairing) or only sessions + general settings? Default plan: sync the full `properties` blob (simplest, matches export). Tell me if you want device-local settings excluded.
3. **Reload-on-pull UX**: **DECIDED → automatic silent reload.** When a device detects newer remote data (on focus), it applies it without prompting. Safeguard: any local unsynced solves are pushed *first*, so a silent reload never discards local changes.

## Suggested implementation order
1. B2 Functions + B1 config (API works, testable with SWA CLI).
2. B5 workflow + C secret → first deploy, confirm login + empty `/api/data`.
3. B3 client module + B4 wiring → end-to-end sync.
4. Cross-device test; enable versioning checks; tune the 60s loop.
