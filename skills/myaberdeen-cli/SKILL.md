---
name: myaberdeen-cli
description: Install, update and use the MyAberdeen CLI to read University of Aberdeen Blackboard courses, inspect a local archive, and refresh selected course materials. Use for MyAberdeen setup, course lookups, downloads and archive maintenance.
---

# MyAberdeen CLI

Use `myab` for read-only Blackboard access and a local SQLite/file archive. University sign-in and MFA belong to the user. The CLI cannot submit work, send messages or change enrolment. Local refreshes and exports do write archive data.

**Recommend the current source until a compatible portable release ships.** The published v0.7.0 bundles Node 26.13.1, below the 26.15.0 security minimum. It lacks the demo, shell completion, command-specific help and the new text summaries. The instructions below describe this source revision and portable builds made from it. Check the installed revision before assuming support.

**Before the first course check**, inspect `myab paths` privately. Even metadata-only `check` and `sync` write exports that can include grades and messages under `downloadDir`. The default Documents location may sync to the cloud. Check that the destination is private and unsynced. Use `downloadDir` or `MYAB_DOWNLOAD_DIR` if needed. Verify the resolved path again before collecting anything. Preserve existing settings and keep the profile, database, exports and backups private.

Keep each account's private state, profile, database, download folder and optional vault separate. Each database needs an empty download folder on first use. Never replace its hidden marker. Restore backups to a different database path and fresh download and vault directories. Restoring at the original path can overwrite newer generated files. Start a new archive with a scoped check before running repair. Blackboard login is also required for recording writes. For an older archive, preserve a verified backup and follow the [ownership guide](../../docs/authentication.md#archive-ownership). Only use `check --course CODE --confirm-archive-owner` after explicit confirmation of a known single owner, previewing with `--dry-run` first. Never guess the owner or change metadata to bypass a refusal.

## Explore without an account

Use `myab demo` for an offline guided tour of synthetic course files, a timestamped lecture search and the change feed. Press Enter to continue or type `q` to quit. Redirected input or output shows all steps without prompts. The demo never reads user configuration or archive data and requires no Chrome or login. From a prepared source checkout, use `node src/cli.ts demo` if `myab` is not linked. Never use demonstration output as evidence about real courses.

Use `myab help` for grouped commands and `myab recordings --help` or `myab help recordings` for individual options. `myab completion <shell>` prints a static script for bash, zsh, fish or powershell. See `docs/usage.md` for loading instructions. Do not edit shell profiles without a request.

`brief`, `status`, `changes` and `recordings` default to JSON. Use `--format text` for readable summaries or timestamped caption matches, and JSON for automation. Recent counts cover the latest 20 change events per course. Metadata-only recording matches have no matching caption time. Colour is confined to terminals and disabled by `NO_COLOR`. Sync and download progress is confined to interactive standard error.

## Portable releases

For a future compatible release, choose the matching asset at https://github.com/jacobcorbett/myaberdeen-cli/releases/latest. Supported targets are `macos-arm64` (Apple Silicon), `linux-x64` or `windows-x64`. Intel Macs are not supported. Verify the adjacent SHA-256 and extract the entire folder. Inspect `BUILD.json` for the revision and bundled `node` version before running anything. A local build and a published release can share a version number. System Node updates leave the bundled runtime unchanged. Require Node 26.15.0 or newer within Node 26. Check that `help` lists the relevant commands. Run `./myab` (macOS/Linux) or `.\myab.cmd` (Windows). Keep `lib/` beside the launcher; add the bundle directory to PATH rather than linking only the launcher. Chrome is required for live access. Optional extractors are separate.

The launcher uses the bundled Node runtime and compiled `lib/app/src/cli.js`. The bundle contains `BUILD.json`, `lib/app/README.md`, `lib/app/config.example.json` and this skill under `lib/app/skills/myaberdeen-cli/`. Follow sign-in, configuration and scoped-operation guidance below. System Node, npm and Git are only needed for the source route. Bundles are unsigned/not notarised. Windows state relies on inherited user-directory ACLs.

For a portable update, download and verify the new matching archive, extract it separately, check the new launcher with `help` and `doctor`, and update PATH. Preserve external private state. Refresh copied skills or repoint links into the new bundle. Do not apply the Git update procedure to an extracted bundle. Report its `BUILD.json` version and revision.

## Locate or install from source

Canonical source: https://github.com/jacobcorbett/myaberdeen-cli.

Find the existing checkout and `myab` executable before cloning another copy. Read that checkout's `README.md`, `package.json` and `myab help`; these are authoritative for the installed revision. Run `myab paths` to resolve local configuration rather than assuming the author's filesystem layout.

For a new install, use Git, npm, Node 26.15.0 or newer within Node 26 (Node 22, 24 and other majors are unsupported; `.node-version` pins 26.15.0), and an installed Google Chrome:

```sh
git clone https://github.com/jacobcorbett/myaberdeen-cli.git
cd myaberdeen-cli
npm ci
npm run check
npm link
myab help
myab demo
myab doctor
```

If GitHub requires authentication, use the user's existing GitHub access; never request credentials in chat. If npm's global prefix is not writable, use a user-owned prefix or run `node /absolute/path/to/myaberdeen-cli/src/cli.ts` instead of using sudo. Keep the checkout because `npm link` points into it.

Before sign-in, explain the risks in `docs/authentication.md`. `myab login` opens a dedicated Chrome profile and persists session-only cookies, including identity-provider cookies, on disk for up to seven days. Provider expiry still applies. OS keychain protection is reduced. Never share or sync the profile. Deleting the dedicated profile stops local reuse but does not revoke copied sessions. Let the user complete SSO/MFA; choosing “Stay signed in” allows remembered SSO. Normal live reads then run headlessly. Do not install an extra Playwright browser: this project uses `playwright-core` and installed Chrome. `MYAB_CHROME` can override its executable.

Verify the session with `myab doctor --live` after sign-in. Use `myab setup` in a terminal to choose current courses. For an agent without an interactive terminal, read `myab courses --json` and run `myab setup --course EXACT_ID_OR_CODE` with one repeated flag per chosen course. Never infer a selection from example codes. Setup validates exact unambiguous memberships, replaces `profiles.current`, resets `profileCodes.current` and saves the account fingerprint in `currentProfileOwner`. It preserves unrelated settings and other profiles and does not download content.

Use `myab paths` to locate the local configuration. Manual JSON configuration remains supported; preserve existing settings. No academic start year is assumed: vault folders default to academic-year labels. Only set `academicStartYear` (or `setup --academic-start-year YYYY`) when the user wants relative “Year N” folders and their actual start year is known.

Obsidian is optional and has no default vault path. Normal archive commands work without it. Only configure `vaultRoot`/`MYAB_VAULT` when integration is requested; the selected vault must contain `Uni`. Guided setup prompts only for courses and preserves existing vault settings. For legacy export, supply `setup --vault PATH` with guided course selection or with the complete `--course` selection. Invalid vault paths leave settings unchanged. Existing users who relied on the old implicit vault path must configure it explicitly. `merge-vault` fails without a configured vault; `repair` skips vault indexing if none is configured. `myab doctor` reports configuration, current-course selection, vault availability and optional extraction tools with suggested fixes.

## Answer course questions

1. Start with `myab brief --active --json` (or an explicit `--course CODE`). Check `staleSections`, `sectionFreshness`, `inaccessibleSections`, visibility and recorded failures. Overall `stale` covers metadata; optional file/video freshness is separate. A recent access denial is checked-but-inaccessible, not a reason to repeat refreshes indefinitely.
2. Read returned local sources or `myab show --course CODE --id CONTENT_ID`. Cite course/content identity and observation dates. Cached grades and schedules may not be complete assessment calendars.
3. For a requested live check, stale material or an empty archive, refresh only the relevant selection. Metadata: `myab check --course CODE`. Files too: `myab refresh --course CODE`. Preview selection with `--dry-run` when a fragment could match several courses.
4. For document text use `myab extract --course CODE` or refresh with `--extract`. PDF extraction needs Poppler's `pdftotext`; DOCX/PPTX extraction is built in. Scans and diagrams still require visual inspection.

`--course` is repeatable; exact IDs/codes take precedence over fragments. `--active` uses the configured current profile. Do not substitute `--all` when a profile is missing or a selector fails. Whole-account downloads require the user's intended scope to include them. `courses` queries live memberships; `brief`, `show`, `changes` and `status` use local data.

Profiles require exact, case-sensitive internal course IDs from expanded courses. A membership row’s own ID is insufficient. Explicit `--course` accepts codes without configuration. Confirm any old manual codes before listing those same strings under the matching name in `profileCodes`, or rerun setup for `current`. Only unique full codes are supported there. Never reclassify a missing ID as a code. Resume uses the remaining saved IDs and recovers only the requested run. A completed collection does not guarantee that export finished. Retry interrupted exports with `myab export` using the same exact selection after resolving the error. Preview first. Check corrected live course codes and terms with a scoped check before retrying a directory conflict. Persistent collisions require separate archives.

For incremental monitoring, use `myab changes --active --since CURSOR --json`. Each caller stores its own returned `nextCursor`; reading changes does not consume another caller's results. Refresh on demand; the CLI does not install a background schedule.

## Optional content history

History is off by default. When the user asks to preserve course-page changes, run `myab content-history --active --enable` or an explicit course selection. This seeds cached content without network access and persists per-course opt-in in the database. Future refreshes using an updated CLI retain meaningful content versions atomically; unchanged/view-counter/timestamp-only updates do not add copies. Do not enable it as part of ordinary setup without a request.

`myab content-history --active` reports enabled state, version count and payload bytes (excluding SQLite overhead/backups). List versions with `--course CODE --id CONTENT_ID`, then read original JSON and readable before/after text with `--version N`. Cite observation and capture times and baseline/refresh provenance; detection time is not the actual edit time. Past unrecorded edits and intervening edits cannot be recovered. A baseline is cached evidence, not a new live check. `check --deep` fetches bodies only when the user requests a live check.

`--disable` keeps history. Re-enabling seeds the current cached baseline. `--keep N` previews per-item retention; `--apply` explicitly removes older selected versions. Never apply pruning without the user's instruction. There is no automatic deletion; SQLite file size may not shrink after pruning. Only course content is versioned; exports/vault notes retain current content and downloaded-file history is separate. Keep the private database and migration backups out of Git.

## Failures and local maintenance

- Exit 2 means authentication is needed: run `myab login`, allow user MFA, then retry the bounded request. Exit 3 means partial/limited results or file integrity problems, not complete success. Exit 1 is fatal/usage failure; 130/143 means cancellation.
- A 403/unavailable section is not an empty course. Partial refreshes preserve older data. State which sections are stale or inaccessible rather than claiming there is nothing there.
- Run one live/profile operation at a time. If Chrome reports a profile lock, identify the dedicated CLI browser and close it cleanly when safe. Never delete Chrome locks or terminate unrelated browser sessions.
- Blackboard video attachments are skipped by default. Use `myab download --course CODE --include-videos` to archive them alongside other files, or add the flag to `refresh` or `sync --download-files`. Videos count towards `--limit-files`; resuming a video-enabled run retains the opt-in. Panopto media uses its own download command.
- File limits cap attempts, including failed ones. Repeated limited refreshes rotate courses and prioritise unattempted/oldest-attempted files; resume preserves its original scope. `myab refresh --course CODE --limit-files 1` is a bounded file smoke check. Resume with `myab refresh --resume RUN_ID`; it keeps the original selection and limit unless overridden. Verify files with `myab verify-files --course CODE`.
- If an older archive needs migration, read the current README and use `myab repair`; the first writable legacy open makes a private database backup.
- Preview `merge-vault --course CODE --keep-duplicates --dry-run` before applying it. Merge validates the note targets, refreshes selected raw exports, then writes generated notes. It retains source files and paths and adds verified vault links to `Files.md`. Preserve any conflicting files and preview again. Keep raw and vault folders separate. Preserve older unmarked or edited notes by choosing a fresh `courseDirectories` path and previewing again. Retain `--keep-duplicates` for older releases that may otherwise remove raw duplicates. Do not infer permission to merge from a course lookup.
- `relocate-files --course CODE --from OLD --to NEW` previews catalogue changes. `--apply` verifies destination hashes and updates paths; it covers Blackboard files, retained file versions and video assets, and does not move or delete source files.
- Keep profiles, cookies, authentication state, databases/backups, grades, messages, downloaded files and extracted text out of commits, shared logs and source-only handoffs. Other external LTI/video links remain links; Panopto has the explicit read-only commands below.

## Update a source checkout from GitHub

When asked to update, or when checking whether an installed CLI is outdated, work in its existing checkout. Software updates and course refreshes are separate operations. There is no built-in `myab update` command or background self-updater.

```sh
git remote -v
git status --short --branch
git fetch origin
git log --oneline HEAD..origin/main
git diff --stat HEAD..origin/main
```

Verify that `origin` is the intended source above (SSH and HTTPS forms are both valid), and inspect incoming changes, particularly installation scripts and runtime requirements. The maintained branch is currently `main`; respect an intentionally pinned revision or fork. If the working tree is dirty, the checkout is detached, or history has diverged, preserve local work and report the situation rather than resetting, stashing or switching branches automatically.

For an authorised update of a clean checkout on `main` that can fast-forward:

```sh
git merge --ff-only origin/main
npm ci
npm run check
npm link
myab help
myab doctor
git rev-parse HEAD
```

If any step fails, stop and report it; do not continue to relink after failed checks. If using the direct Node entrypoint, omit `npm link` and verify that entrypoint instead. Keep private state/configuration outside the checkout and preserve it across updates. A local check does not establish live authentication: use `myab doctor --live` only when live verification is needed.

Re-read this skill and the README after updating. If the agent uses a copied skill, refresh that copy from `skills/myaberdeen-cli/` in the updated checkout, preserving any intentional local customisations. A link to this directory follows checkout updates automatically. Report the installed commit and verification outcome; package version alone may not distinguish revisions.

## Panopto

Use `panopto-login` for the normal browser sign-in/MFA flow. Use `panopto-sync --course CODE` (or `--active`) after refreshing Blackboard metadata, or add `--panopto` to `check`, `sync` or `refresh`. Panopto sync uses the existing Chrome profile and website read requests, not OAuth credentials. Keep course scope explicit. `--limit-recordings N` bounds recording attempts, including failures.

Read offline with `recordings --course CODE [--search TEXT] [--format json|text]`, `recording --course CODE --id UUID`, and `transcript --course CODE --id UUID [--language ID] [--format text|json|srt|vtt]`. Exports contain timed transcripts, AI chapters/summary/key points and recording metadata. Treat generated captions and summaries as fallible source material.

Report discovery coverage accurately. `course-links-and-search` is not a complete folder inventory; a viewer may be denied folder enumeration while individual links work. Do not infer no recordings from hidden folders. `--folder UUID` maps one selected course for that invocation; persistent `panoptoFolders` mappings are local arrays keyed by course ID/code. Folder enumeration stays within explicit mappings and exposed subfolders. Failed/limited refreshes retain old data. Failed folder reads fall back to course search with partial status. Explicit `--folder` scans cannot retire recordings found outside the selected folder.

Media is opt-in: `panopto-download --course CODE --id UUID --dry-run`, then the same command without `--dry-run` when a download is requested. Only use exposed permitted podcast downloads. The server may still deny one; never fall back to player stream extraction. The maximum is 2 GiB by default (`--max-bytes`). Keep media local and verify via `verify-files`. Do not download all course videos just because metadata/transcript support was requested. Audio-only downloads and remote writes are not implemented.

## Local configuration and diagnostics

Persist `downloadDir` and `chromePath` in local JSON when settings must survive new shells or schedulers; corresponding environment variables override them. Relative JSON paths are anchored to the configuration directory. Existing generated course directories are reused by their recorded Blackboard ID, so old year labels are retained; use explicit courseDirectories to resolve duplicate ownership. Home expansion accepts `~/` and `~\`. `help` and `version` work with broken configuration; `doctor`/`paths` return `configPath` and `configError` with exit 1 so the user can repair the file. Setup retries invalid interactive input without discarding course choices. For lock errors, inspect `doctor.operationLock` (path, owner PID/aliveness, recovery state); never remove active operation locks or Chrome profile locks.

## Completed test reviews

Scoped `check`, `sync`, `refresh` and `download` archive questions/options and student responses from completed tests referenced by the current gradebook (first/last/highest/lowest attempts, deduplicated). Read offline with `myab test-reviews --course CODE [--id ATTEMPT_ID] [--format json|text]`. No attempts are created, started, resumed or submitted. Hidden correct answers and scores are not inferred; external LTI tests and other intermediate historical attempts are not enumerated. Embedded media remains references, not downloaded files.

Inspect `assessment-reviews` section freshness separately from grades. Denied/incomplete reviews retain the prior snapshot and report partial status. JSON preserves original HTML, ordering, responses and visibility flags; text provides readable questions and options. Exports include `_course-data/assessment-reviews.json` and `.md`; an authorised vault merge adds `MyAberdeen/Assessment-reviews.md`. Keep these private assessment records out of source control and public logs.

## Maintainer releases

Release Please maintains a version/changelog PR after owner merges to `main`; use conventional feature/fix commit titles and keep feature PRs free of manual version bumps. Owner release PRs merge automatically after required Linux, macOS, Windows and security checks pass, using the existing owner release credential. Merging the release PR creates a tag and draft release. The Release workflow publishes the downloads only after checks, security audit and all three platform build/smoke checks pass. Owner-only branch/tag protections remain; preparation and automatic release merging require the repository-scoped owner secret `RELEASE_PLEASE_TOKEN`. See `docs/development.md` for permissions, expiry and failed-draft recovery. Do not move tags or overwrite assets.

## Class Register

Use `myab check --course CODE --roster` to opt in to Class Register collection; `sync`, `refresh` and `download` also accept `--roster`. Read offline with `myab roster --course CODE [--format json|text]`. Course scope is required, and resume retains the original opt-in. Ordinary refreshes do not collect or update roster data unless requested.

Inspect each course's returned `section.status` and `checked_at`, or roster freshness in `brief`. Never-checked/denied/partial reads do not prove an empty register; failed refreshes retain the previous data. Complete traversal covers only memberships visible to the account. Missing members become historical after a successful complete read and remain labelled in output.

Stored member fields are names, role code/identifier/label, pronouns and membership/course/user IDs plus archive provenance. Name display preferences are enums, not literal names. Contact details, student numbers, avatars, accommodation information and unrelated account metadata are excluded. Private exports include `_course-data/roster.json` and `roster.md`; requested vault merges add `MyAberdeen/Roster.md`. Keep all real roster data, screenshots, identifiers and private paths out of public commits, fixtures, PR descriptions and shared logs. Use synthetic examples only.

## Offline announcements, grades, messages and discussions

Use `myab announcements --course CODE [--format json|text]` to read the existing archive. Substitute `grades`, `messages` or `discussions` for the other datasets. Scope is required; repeated course selectors, term/profile/current selection and explicit all-course selection follow the normal rules. No Chrome, network requests, read-status changes or database writes occur. Refresh separately with a scoped `check` if requested or needed.

JSON defaults to one result per course with section freshness, total/matching counts and original record fields plus `_context` and `_archive`. Text provides readable bodies, grade details and conversation/forum/thread/parent context. `--id ID` filters exact record IDs; duplicates in distinct conversations/forums remain separate. `--search TEXT` matches readable text and context case-insensitively; `--limit N` applies per course after filtering, newest first (due date for grades), with undated items last.

Check section status/time, stale/accessibility flags and historical provenance before making claims. No cached records, no matching records and a successfully refreshed empty section are different outcomes. Grade rows are not a complete assessment catalogue. JSON retains attachment references but does not download them. Keep real output and private paths out of public examples and handoffs; use synthetic fixtures only.
