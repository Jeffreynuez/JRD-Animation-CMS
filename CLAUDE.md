# CLAUDE.md — working notes for sessions editing this CMS

Read this before touching anything. It records where the last session left off
(2026-08-03) and the constraints that are easy to get wrong.

## What this is

Multi-site git-backed CMS for Jeffrey's client-site business (sold via Fiverr
gigs). `admin.html` is the entire front end; `api/*.js` are Vercel serverless
functions; GitHub repos are the database; media is stored in the shared Vercel
Blob store `jrd-cms-media` (since December 2026; Cloudinary before). There is
deliberately **no build step and zero npm dependencies** — keep it that way.
Auth (scrypt/JWT/TOTP) is hand-rolled on Node `crypto`; email is Brevo via
REST; the 2FA QR encoder is embedded in `admin.html` as its own `<script>`.

History and lessons live in JRD's memory (topic `cms`). Search it from the
studio folder with `node _tools/memory/memory.mjs search "a full question"`.
The old index `claude-memory` is the archive; never save JRD records there.

## Status (2026-08-04)

Shipped and live: UX overhaul (drag-and-drop uploads, add-at-top, live delete
sync, publish countdown, upload size caps + incoming transformation), Phase 1
accounts (bootstrap owner, invites, resets, sessions), Phase 2 permissions
(server-enforced site/section/capability grants, Access editor with presets,
draft-for-approval queue), Phase 3 TOTP 2FA (QR + manual key, backup codes,
admin require/reset). Jeffrey's owner account has 2FA enabled.

Editor v3 (2026-08-04): Save (draft) / Publish split — load.js prefers a
saved draft so work persists across sessions (save.js draft:true writes it;
live publish deletes it); undo/redo (snapshot history hooked on
renderSidebar, Ctrl+Z/Y); autosave every 30s (drafts, preserves publishAt);
on-page file-drop add/replace with buffer transfer (Files cloned across the
iframe boundary fail to read — bytes are read in the iframe and transferred);
on-page drag-reorder with a gold insertion divider; media library
(sign-upload.js ?list=1, Cloudinary Admin API); version history + restore
(load.js ?history=1, by page since round 3, see below); focal point picker (stores a
`#fp=x,y` suffix on the media value — build.js strips it from URLs and emits
object-position; admin cdn()/cloudParts strip it too); alt-text nudges;
first-visit tour (localStorage jrd-tour-done); scheduled publishing
(draft.publishAt + drafts.js ?cron=1, fired by the vercel.json daily cron with
CRON_SECRET *and* opportunistic pokes from the admin every 5 min).
GC-Windsor build.js chains stored crop transforms BEFORE the delivery
transform (order matters: crop coords are in original pixels).

`CRON_SECRET` is set on the Vercel project (since 2026-08-08), so the daily
Vercel cron authenticates; the in-editor pokes fire scheduled publishes too.

**Brevo email is configured but was being BLOCKED (checked 2026-09-14).**
`BREVO_API_KEY` and `MAIL_FROM_EMAIL` ARE set on the Vercel project, and
jrdanimation.com is authenticated in the Brevo account `jeffrey@jrdanimation.com`.
Invites were still falling back to the clipboard because **Brevo blocks API calls
from unrecognised IPs**: it auto-authorises IPs for a key's first 30 days, then
turns blocking on, and Vercel functions egress from a dynamic IP range (a fixed
outbound IP is Pro-only, $100/mo per project), so every new Vercel IP gets
blocked and emails Jeffrey a "Verify a new IP" notice. Cure: Brevo > Settings >
Security > Authorized IPs > "Blocking unauthorized IP addresses" > API keys row >
Deactivate for API. Authorising single IPs does not hold.

**Do not trust the "Email not configured" alert to mean the env vars are
missing.** `sendMail()` in `_auth.js` returns false both when the vars are empty
(no network call at all) and when Brevo returns >= 300, and `users.js` shows the
same message for both. If a Brevo notification email exists for the same minute,
the vars are set and the send was rejected. Worth splitting into two messages.

**Next planned (see CMS-V2-PLAN.md):** Phase 4 = version history / one-click
rollback + audit log mined from the git commits every publish already creates.
Then media library, soft delete, autosave, white-label, onboarding tour,
mobile pass. Also open: per-user "sites at a glance" in the users list,
"last active" column, and adding the `item-remove` bridge handler to Proguild and
the JRD portfolio `main.js` (only GC-Windsor has it — live delete sync does
nothing on the other sites until then).

Site picker (2026-09-14): the picker box is a flex column with a fixed head
(title, search, sort, density), a scrolling `#sitelist` and a fixed footer, so
a long registry scrolls instead of running off screen. Search matches label,
id, group, repo and URL (all terms must hit). Sort is Group / A to Z /
Recently opened; ☆ pins float to the top under a "Pinned" heading. Density
toggles preview cards ⇄ a compact one-line list. Preview iframes are created
lazily by an IntersectionObserver rooted on `#sitelist`, and not at all in
compact mode or under 560px wide, so a long list no longer opens a dozen live
sites at once. Sort, density, pins and last-opened times live in localStorage
(`jrd-pick-*`) — per browser, no server round trip, no new api/ file. The one
shared piece is a `group` string per site, carried in `data/sites.json` and
whitelisted in `full()` in api/sites.js (fields not in `full()` are dropped
on every write, so anything new must be added there too).

## Sweep of 2026-09-30 (read this before changing save, auth or drafts)

A full audit fixed these; the behavior below is now load-bearing.

Server:
- `gh()` in `_lib.js` keeps an ETag per GET path and sends `If-None-Match`.
  GitHub does not count a 304 against the token's 5000/h budget, so repeat
  reads (users.json, the registry, schemas, data files) are nearly free and
  never stale. A cached body is shared: treat `r.json` as read-only. The old
  60 s `schemaCache` is gone, so schema and permission changes apply at once.
- `A.hasCredentials(req)` (pure HMAC, no GitHub) runs first on every endpoint,
  so anonymous traffic cannot spend the budget. `A.authed(req)` returns 503
  when users.json cannot be read; the editor treats 503 as "try again", only
  401 as signed out.
- `readBody` ignores string bodies (text/plain can be sent cross-site without
  a preflight). Every POST from admin.html must send application/json; `api()`
  and `postJSON()` do.
- Drafts: paths are validated centrally (`draftPath`: slug site id, registry
  style file name), drafts in subfolders (`es/home.json`) list, approve,
  reject and schedule correctly, and GET/POST resolve the site through the
  registry. The cron sweep lists `drafts/` once and returns `next`, the
  earliest future `publishAt`, which the editor uses to time its next poke.
- Auth: set-password links work once (a password set after the link was
  issued voids it), refuse disabled accounts, and never issue a session to an
  account with 2FA on or required (it answers 401 `passwordSaved:true` and the
  editor sends the user to the sign-in form). Sessions older than the last
  password set are rejected. Wrong TOTP codes lock per account (5, then 10
  min) and a password-only step no longer clears the count. Replacing an
  enabled 2FA needs a current code. Reset is throttled per IP and per email.
  Only an owner can mint a reset link for an owner.
- `sign-upload` takes `{site, kind}` only. Cloud and folder come from that
  site's schema after an access check. The media library needs
  `mediaFolder` in the schema and returns an empty list without it (listing
  with no prefix showed every client's assets in the shared cloud).
- Commit messages name the editor by display name (`A.who`), never an email:
  client repos can be public and commits are permanent.

Editor (admin.html):
- Undo/redo repaints the page for text, per-element color and alignment
  (`styleDiffApply`), images and list item fields; History restore repaints
  too. Files loaded after a snapshot are folded into every older snapshot.
- Save, Publish, Schedule and autosave share one `SAVING` lock and pin the
  site they started on. `postFile()` keeps edits typed during a request dirty.
  A `publishAt` is only resent while it is in the future.
- `selectSite` loads the schema BEFORE switching; `resetSiteState()` clears
  everything that belonged to the old site (files, in-flight loads, undo,
  timers, panels, drawer). `ensureFile` shares one request per file.
- postMessage is accepted only from the editor frame, and paths containing
  `__proto__`, `constructor` or `prototype` are refused.
- Drawer thumbnails are 320px versions, not the original uploads: Vercel's
  resizer on this project (`/_vercel/image`, `images` in vercel.json) for Blob
  files, the site's own copy for older `CDN:` values (index from
  `sign-upload.js ?media=1`, built from the site's `data/media.json`: the
  small sites' flat map of Cloudinary URL to `/assets/media/...`, or
  Emmanuel's `{ base: <his Blob store>, files: {...} }`), and a
  Cloudinary rendition only for a value no site copy covers. The short form
  `CDN:<public_id>` means an image upload (or a video, when the site renders
  it as one).
- Google Identity Services loads only for people who see the sign-in form.
- Schema `kind:'lines'` blocks and lists of plain strings are supported.

Round 2 (2026-09-30), closing the sweep's open items:
- Draft conflicts: load returns `draftSha`; the editor sends it on every
  save (null when there is no draft). A different stored draft answers 409
  `{code:'draft-conflict', by, savedAt}` and the editor asks Keep mine
  (resend with `force:true`), Load theirs, or Cancel; autosave never asks, it
  flags the file (`st.conflict`) and skips it. A body with NO `draftSha` key
  (an old tab) skips the check. Draft writes are compare-and-swap: the PUT
  carries the expected sha, so the usual save is one GitHub call.
  `deleteDraft(site, file, sha)` deletes only that version; a newer draft
  saved meanwhile is someone's work and stays.
- Stale drafts: approve answers 409 `{code:'stale'}` when the live file
  changed after the draft was made (`baseSha`), and publishes with
  `force:true`. The cron sweep never publishes a stale schedule; it lists it
  in `held`, and the editor tells the person to publish by hand.
- The preview frame loads after the draft preload (or 2.5 s), so a draft is
  painted when the page reports ready and cannot be typed over.
- The legacy admin key is gone as a credential: `checkAuth` accepts only a
  session and the editor no longer sends `x-admin-key`. `ADMIN_PASSWORD` is
  used only by the first-run owner bootstrap (`bootstrapKeyOk`, while
  users.json has no users), so the env var is harmless and can be deleted.
- Media library with no `mediaFolder`: the whole cloud is listed only when no
  other registry site uses the same cloud (the JRD Portfolio's own
  dfmofrlt3); on the shared client cloud it stays empty with a note.
  Proguild's schema now names `mediaFolder: "proguild"`.

Still open: the jrdanimation.com schema has no `mediaFolder` (it keeps almost
no media on Cloudinary, so its library is simply empty).

Round 3 (2026-09-30), version history by page:
- History opens on the page you are viewing, with a dropdown for any other
  page, "Whole site", and (from a drawer section's History button) that one
  section. Each entry shows when, a badge (Published, Approved, Scheduled
  publish, Saved with a save count, Site update for code deploys), who, and
  chips for the schema sections it changed. "Restore page" puts every part
  the page shows back; a chip restores only that part. Parts shared with
  other pages (nav/footer, Products) are included, and the confirm box lists
  the other pages that change too.
- Saves are in the timeline: every draft write is a commit on
  `drafts/<site>/<file>` in the users repo, and its message now names the
  kind and the editor (`cms: autosave gcw/pages.json` + `Saved in the JRD
  editor by <name>`; kinds save/autosave/schedule, picked in save.js from the
  editor's own message). Older draft commits (`cms: draft ...`) count as
  saves and get their name from the stored draft. Saves by one person with
  gaps under 10 minutes form one session entry that expands to each save.
- API (all in load.js, still 12 functions): `?history=1&files=a,b[&sections=
  x,y][&until=iso]` merges both commit lists per file, groups publishes (same
  person within 3 minutes), deploys (one commit however many files) and save
  sessions, and computes each entry's changed sections by comparing the file
  before and after it (publishes: live vs live; saves: editor state, where a
  draft shadows the live file). With `sections` only entries touching them
  come back. 25 entries per answer, `until` continues; a full 100-commit
  list sets a floor so entries straddling it wait for the next page.
  Versions at a commit are immutable: cached per instance and read with
  `gh(..., {noEtag:true})` so they never push hot paths out of the ETag cache.
  `?asof=iso&files=...&mode=editor|live` returns each file as it was then.
  The old `?history=1&file=` and `?at=` modes still answer.
- Which section owns a path: `histBlocks/histOwner/histParts` in `_lib.js`.
  The block with the longest matching path wins (so `about.story` inside
  `about` stays its own section); `''` is the file's top level; equal paths
  are told apart by field keys. The SAME code is pasted in admin.html between
  the `history regions: BEGIN/END` markers, and audit test t17 fails if the two
  copies differ: change both together.
- A page's sections come from the `data-edit` / `data-edit-item` stamps on the
  live page (`pageStamps()`, replaces `pageFiles()`), mapped with histOwner.
- Restore (`restoreVersion`) reads `?asof`, then `histMerge` copies only the
  in-scope paths: objects merge key by key and a key the old version lacks
  keeps its current value (never strips a field newer code needs), lists and
  values are taken whole, a list with another section's block inside is
  walked item by item. styles.json keys in scope take the old value or are
  removed. Files that did not exist then are left alone. It loads into the
  editor only, closes the side panel, and one Undo reverts all of it.

Live list changes in Manage content (2026-09-30):
- A site's `_schema.json` can declare `"bridge": [...]`, the messages its page
  bridge (assets/js/main.js, ?edit=1) mirrors beyond text. With both
  `item-field` and `item-media` listed (`itemsLive()`), a reorder in the
  drawer (up, down, drag) repaints the page slots whose item changed, with the
  same histDiffApply walk Undo uses. Without them the editor says the new order
  shows after Publish instead of repainting (text-only bridges would pair one
  item's text with another's image). GC Windsor declares it; the other sites'
  bridges only handle text (plus styles/theme), so they do not.
- load.js returns `live` (the published content) beside a draft. The editor
  keeps `st.live` per file (updated after a publish), and on item-capable
  sites repaintPreview repaints live -> editor with pushDiff, so a saved
  reorder, image or item change shows after a reload too. Other sites keep
  the text-only repaint.
- Duplicate says the copy shows after Publish (a new slot cannot be drawn).
- Publish carries an amber dot while any file is edited or saved but not
  live; a saved draft is not live until Publish.

List buttons in the side panel (2026-12-29, first site Inca):
- Clicking an entry of a list on the page (an insurer, a step, a card, a menu
  link) shows Add another, Earlier, Later, Delete and Open the whole list under
  its fields. Before this, a client could only change the words of entries that
  already existed; adding one meant finding it in Manage content.
- It is opt-in per site: `_schema.json` must list `"list-sync"` in `bridge`
  (`listsLive()`), and the site's main.js must handle that message. Without it
  nothing changes: no buttons, the same messages, and list-sync is never sent.
- `list-sync` carries the WHOLE list (`{file, arr, items, select}`), so it can
  be sent twice and nothing tracks which operation came before. `vListSync()`
  sends it after every panel or drawer change to a list, on repaint (a saved
  draft, a page switch) and on undo, redo and History restore, always BEFORE
  the text messages so those land on entries that are already in place.
- The page keeps each entry as it was published and matches items to those
  copies by their words, so a card's photo and icon travel with it. Reference:
  `listSync` in Inca's assets/js/main.js.
- `listAt()` offers the buttons only for lists the schema has as an `arr` or
  `lines` block, in a section the account may see; Delete needs `canDelete`.
- A new line of text starts empty; a new card starts as a copy of the one
  clicked, so its photo, icon and link are valid from the start. The site's
  build must skip entries with no words (`each()` in Inca's build.js) and keep
  every stamp on the entry's index in the data file.

View live and the preview use the registry `liveUrl`. After a DNS cutover,
change it to the real domain (Edit site in the picker). Done 2026-09-30 for
GC Windsor (www.gcwindsor.com), the JRD Portfolio (www.jrdelanuez.com) and
Salee (saleestarbuck.com); Proguild moved to https://proguildfm.com on
2026-10-18 (its own domain; proguild.com was never the site).

## Deploy workflow (this is the part people break)

- Since 2026-10-14 Claude sessions commit and push their own work from the
  PC shell (device_bash) with `_tools/git-push.sh`, under "Pushing and
  merging" in the project doc `claude/hard-rules.md`: run the checks first,
  then confirm the Vercel deploy is READY and that at least two managed sites
  load their schema, and roll back at once if anything breaks. The old rule
  (Jeffrey commits and pushes in GitHub Desktop) is retired. Vercel
  auto-deploys every push to main, so every push here is production for
  every client site.
- Browsers cache `admin.html` hard — always tell Jeffrey to Ctrl+F5 after a
  deploy before judging whether a change worked.
- `admin.html` has TWO `<script>` blocks (QR lib, then the app). When syntax-
  checking, extract and `node --check` them separately.
- Managed-site repos (GC-Windsor etc.) deploy differently: files are written
  to the local repo and Jeffrey runs `npm run build` + `npm run push` (their
  push.js commits via the GitHub API; afterwards his local git is behind →
  discard + pull). Rule: if push.js sent the change, discard+pull is safe; if
  files were only written to disk, commit+push — never discard.

## Sharp edges

- **Vercel Hobby caps deployments at 12 serverless functions**, and api/ is
  at exactly 12 (underscore files are not functions). NEVER add a new api/
  file - fold new server behavior into an existing endpoint as a query-mode
  (media library lives in sign-upload.js ?list=1, version history in load.js
  ?history=1/?at=, the scheduled-publish sweep in drafts.js ?cron=1, the
  source-code export in sites.js ?download=<siteId>).

- **`ADMIN_URL` must be the editor's own origin** (`https://edit.jrdanimation.com/admin`).
  Invite and reset links are built from it server-side, so a wrong value mails a
  dead link and the CMS looks fine from the inside. It was once set to the
  marketing site, which 404s, and a client's invite bounced off it. `admin.html`
  now compares every returned link's host against `location.host`, corrects the
  clipboard copy, and warns the admin. That guard is client-side ON PURPOSE:
  `api/auth/reset.js` is public, so building links from the request Host header
  would let anyone point a password-reset link at a host of their choosing.
  Changing the env var in Vercel needs a redeploy before functions see it.
- **Sign in with Google** (`GOOGLE_CLIENT_ID`): Google Identity Services hands
  the browser an ID token; `verifyGoogleToken` in `_auth.js` checks it with Node
  `crypto` alone (RS256 against Google's JWKS, cached 1h and refetched once on an
  unknown kid, then issuer, `aud` against our own client id, expiry,
  `email_verified`). No npm package, no client secret, no callback endpoint,
  which matters because api/ is full. `login.js ?google=config` tells the gate
  whether to show the button; `?google=1` signs in.
  Two rules hold the security: it only signs in an email that ALREADY exists in
  users.json (never creates an account, since everyone has a Google account),
  and it does not skip 2FA. First Google sign-in flips an `invited` user to
  `active`, so a client can be onboarded with no password and no emailed link,
  which is the durable fix for the invite-link fragility above. Checking `aud` is
  the load-bearing step: without it a token another site minted for its own users
  would be accepted here.
- **Where the Google OAuth client lives**: Google Cloud project `jrd-site-editor`,
  inside the **jrdanimation.com** organization (a Workspace), admin
  `jeffrey@jrdanimation.com`. Not a personal Gmail, deliberately: the client id is
  business infrastructure and a client-facing consent screen. To change the
  authorized JavaScript origin (a new editor domain, a staging host) go to that
  project, APIs & Services / Google Auth Platform, Clients, the "CMS editor" Web
  application entry. The origin is the bare `https://edit.jrdanimation.com`, no
  trailing slash and no path; a trailing slash silently breaks sign-in. There are
  no redirect URIs and no client secret, because this is the ID-token flow rather
  than a redirect flow. The consent screen is **External and published**, and must
  stay that way: Internal restricts sign-in to jrdanimation.com accounts, which
  would lock out every client, since they sign in from their own domains (Tom is
  on Inca's Workspace). Published also matters on its own, since Testing mode caps
  you at hand-added users and expires their sessions after 7 days.
- **The editor bridge protocol**, spoken by every managed site's
  `assets/js/main.js` and duplicated per site, so a bridge change is five repos
  (Inca, JRD Online Portfolio, GC Windsor, Salee Starbuck, Proguild):
  page to editor `ready` (on load), `select`, `text` (typing on the page),
  `deselect`, `mapstate`; editor to page `apply` (+ `force`), `theme`,
  `styleapply`, `item-*`, `media-apply`, `list-sync`. Unknown messages are ignored, so a
  site with a simpler bridge is safe to send everything to.
- **`apply` has a guard, and `force` is how you override it.** The guard skips
  the element the caret is genuinely in, so an incoming update never fights a
  typist. It originally tested only `el === selEl && el.isContentEditable`,
  which silently dropped EVERY side-panel edit, because clicking an element to
  open its panel is exactly what makes it selected and contentEditable. It now
  also requires `document.hasFocus()` and `document.activeElement === el`, which
  are false while the user types in the parent's panel. `repaintPreview()` sends
  `force: true` because a resync is authoritative, not an incidental echo.
- **The preview iframe always loads the PUBLISHED page**, so a draft or an
  unsaved edit is invisible in it until something calls vApply. That made a
  saved draft look lost: switch page, come back, and the panel showed the new
  words while the page showed the old. `repaintPreview()` walks the schema and
  pushes every dirty-or-draft file's values into the frame; it runs on the
  frame's `ready` message (which the CMS used to ignore), after a section
  renders, and when `ensureFile` loads a draft. It repaints theme and
  `styles.json` the same way, since they had the identical gap.
- **The toolbar is capacity-limited.** It was 21 controls in one non-wrapping
  row and clipped rather than adapted, and `.devtoggle` has `overflow:hidden`
  so a squeezed control hides its own label silently instead of overflowing
  visibly. Rare actions (2FA, Drafts, Users, Schedule, Quick tour, Sign out and
  the identity label) now live in `#moreMenu`; the real elements were MOVED
  there rather than rebuilt, so their conditional visibility still works
  untouched. `header>*{flex-shrink:0}` stops silent clipping, labels drop in
  tiers (`.lbl2` first, `.lbl` later), and `#msg` is weighted to win the
  leftover space so status text stays readable. Adding a control means
  re-checking the fit at 1280 and 1440.
- **Autosave is a per-person browser preference** (`jrd-autosave` in
  localStorage, default on), toggled in the More menu. It gates the 30 s loop
  but NOT the scheduled-publish poke. When it is off and files are dirty the
  Save button goes amber, because "off" should never be discovered by losing
  work.
- **History** on the toolbar covers the page you are on. The schema has no
  page-to-section mapping, so `pageStamps()` fetches the page from `liveUrl`
  and reads its `data-edit` stamps; every managed site sends
  `Access-Control-Allow-Origin: *`, which is what makes that possible. If the
  page cannot be read, History falls back to the whole site.
- **users.json + drafts/ live in the PRIVATE `USERS_REPO`** — never move them
  to a public repo (password hashes, TOTP secrets, backup-code hashes).
- `_lib.js` ⇄ `_auth.js` have a deliberate lazy circular require
  (`checkAuth` ↔ `sessionFromReq`). Keep requires inside functions there.
- Permissions enforce per **data file** server-side but per **section** in the
  UI. Sections sharing a file (several Home sections share `pages.json`) are
  only separated visually — don't promise file-level isolation between them.
- Section grants map to files via each site's `data/_schema.json`, read
  through the ETag cache in `gh()`, so new schema sections reflect in
  permissions on the next request.
- `canPublish`, `canTheme` and `canDownload` are **opt-in** caps (default
  false), listed in `OPT_IN_CAPS`;
  `canUpload` and `canDelete` are **default-on** (false only when explicitly
  set). `can()` in `_auth.js` is the single source of truth, and `OPT_IN_CAPS`
  in `admin.html` mirrors it. Change one and you must change the other. A new
  cap MUST be added to `OPT_IN_CAPS`: `can()` treats anything unlisted as on,
  so a cap you forget switches itself on for every existing account the moment
  it deploys.
- **Site download** (`canDownload`): puts a Download button beside Delete on
  the picker so a client can pull their own site's source. `sites.js
  ?download=<id>` checks `siteAllowed` then `canDownload`, then asks GitHub for
  `/repos/:repo/zipball/:branch` with `redirect: 'manual'` and returns the
  signed `codeload.github.com` URL from the `Location` header. It deliberately
  does NOT stream the zip: that would hit the 4.5 MB serverless response cap
  and the 10 s execution limit. `gh()` in `_lib.js` returns `headers` so the
  redirect can be read. Role presets all leave `canDownload: false`, so
  granting an export is always an explicit tick, never inherited from a role.
- Newly invited users have `sites: []` — access to nothing until the admin
  grants it in their Access sheet. This is intentional; don't "fix" it.
- There is no legacy `x-admin-key` credential any more (removed 2026-09-30).
  Every API call authenticates with the session cookie alone.
- 2FA: TOTP secrets must never leave the page or hit third-party services
  (that's why the QR is generated locally). `hotp()` is verified against the
  RFC-4226 test vectors — if you touch it, re-verify.
- Uploads (since 2026-12-04) go to the shared public Vercel Blob store
  `jrd-cms-media` (store_RA5cH0uPOjQt8Dbh, host
  `ra5ch0upojqt8dbh.public.blob.vercel-storage.com`), folder `<siteId>/`.
  `uploadMedia()` shrinks photos in the browser (2600px, WebP; SVG and GIF
  as they are; HEIC refused with a message), asks `sign-upload` (POST
  `mode:'blob'`) for a client token with the path, type and size pinned
  (15 min), then PUTs straight to `https://vercel.com/api/blob/`. Both halves
  are hand-written copies of `@vercel/blob` 2.9.0 (`generateClientToken...`
  and the client `put()`); they were compared byte for byte against the
  package. If Vercel changes the Blob API version, update both
  (`BLOB_API_VERSION` in sign-upload.js, `apiVersion` in the reply). The old
  Cloudinary signing answers 409 "reload" to stale tabs
  (`CLOUDINARY_UPLOADS=1` turns it back on). Crop cuts a new file in the
  browser and uploads it; the sites resize Blob files with `/_vercel/image`,
  which each managed site allows under `images` in its vercel.json. A new
  managed site needs that block too, or its CMS pictures load full size.
- **A headers-only change to a client site does not reach browsers that already
  cached it.** Changing `vercel.json` headers (frame-ancestors, CSP, anything)
  ships byte-identical HTML, so the ETag does not change; browsers revalidate,
  get a 304, and a 304 does not resend headers, so the OLD headers stay cached
  indefinitely. Chrome partitions that cache by top-level site, so the same site
  can be blocked under edit.jrdanimation.com while working under
  jrd-animation-cms.vercel.app - which is exactly how the 2026-09-14 "refused to
  connect" looked. Neither a hard reload nor `fetch(url,{cache:'reload'})` clears
  it; a frame navigation reads a cache entry those do not touch. The only cure is
  a different URL, which is why `loadFrame()` appends `_cb=` and the picker
  thumbnails append a per-session `CB_SESSION`. Every site's bridge tests
  `/[?&]edit=1/`, so the extra param is safe. Do not remove it.
- The editor iframe shows the LAST PUBLISHED build. Text edits sync live via
  the `?edit=1` postMessage bridge in each site's `main.js`; structural
  changes only sync for deletes (`{jrd:'item-remove'}`, which also re-indexes
  `data-edit`/`data-edit-item` stamps). Everything else appears after
  Save & publish (~1 min Vercel rebuild — hence the publish countdown).

## Testing an end-to-end client flow

Invite a spare email → Access: Contributor preset + one site → open the invite
link in a private window → set password (+ 2FA if required) → confirm they land
straight in their site, see only granted sections, and their save shows
"Sent for review" → back as owner: 🕓 Drafts badge → approve → countdown →
live. If that loop runs clean, the auth stack is healthy.
