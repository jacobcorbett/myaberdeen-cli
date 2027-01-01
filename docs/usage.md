# Using your archive

[← Back to the README](../README.md)

These examples apply to the [current source and portable builds made from it](installation.md). **Use source until the next portable release.** The published v0.7.0 bundles Node 26.13.1, below the 26.15.0 minimum, and lacks the demo, command-specific help, completion and `--format text` for `brief`, `status`, `changes` and `recordings`.

## Try the CLI offline

Run `myab demo` before signing in or configuring anything. It uses an in-memory example course, CS1000_27 (Example Computing), and never reads your settings or archive, starts Chrome or connects to the network. Press Enter to move from course files to a timestamped lecture search and then to changes. Enter `q` to finish early. With redirected input or output, the tour prints all three examples without prompting. With a portable build from this revision, use `./myab demo` or `.\myab.cmd demo`.

Run `myab help` to browse commands by task. Use `myab recordings --help` or `myab help recordings` for command-specific options and an example. Help, completion scripts and the demo work even if the configuration is broken.

## Read the archive in a terminal

After [choosing private storage and setting up your courses](installation.md#sign-in-and-course-selection), try these commands on your archive. The lecture example needs archived Panopto captions and uses a synthetic course code.

```sh
myab brief --active --format text
myab status --active --format text
myab changes --active --since 0 --limit 10 --format text
myab recordings --course CS1000_27 --search byte --format text
```

- `brief` and `status` show the same summary. It counts distinct local file paths and shows up to three attachment titles per course. Several attachments may share one file. It also shows recording counts, stale and inaccessible sections, and counts by kind for each course’s latest 20 change events. These counts can include several changes to one item. Use `changes` for details and a caller-specific next cursor.
- Recording results include the course, title, duration, languages, visibility and ID. Caption matches include language and elapsed time, such as `[00:00:12.000]`. A title, description or summary can match without a matching caption. Omit `--search` to list recordings. See [Panopto](panopto.md) for discovery limits.
- These four commands default to JSON, including on a terminal. Use `--json` or `--format json` in scripts. Choose only one output format. Text and help use colour on supported terminals. Set `NO_COLOR` to disable it. Redirected output stays plain. Sync and downloads send progress only to interactive standard error, keeping standard output available for JSON. Redirect standard error as well to silence progress.
- The existing offline reading commands, `roster` and `test-reviews` also support `--format text`. Transcript output still defaults to timestamped text.

## Shell completion

With `myab` on PATH, load the script for your shell in the current session. These scripts suggest commands and options without looking up your courses. Review the generated script first if desired. Add the relevant line to your shell profile for future sessions.

```sh
# Bash
source <(myab completion bash)

# Zsh, after compinit
source <(myab completion zsh)

# Fish
myab completion fish | source
```

```powershell
myab completion powershell | Out-String | Invoke-Expression
```

## Select current courses explicitly

Run `myab setup` after login. It lists your memberships with their terms, lets you select courses by number, and saves exact course IDs to the local `profiles.current` allowlist used by `--active`. Existing custom settings and other profiles are preserved; the current selection is replaced. Blank course input cancels without saving. Trailing commas in course numbers are accepted and typos are retried. No courses are selected automatically, including old memberships.

For an AI assistant or another non-interactive caller, first use `myab courses --json`, then pass exact IDs/codes explicitly:

```sh
myab setup --course YOUR_COURSE_ID --course ANOTHER_COURSE_ID
```

`myab paths` shows the local configuration file (normally `~/.local/share/myaberdeen-cli/config.json`). Manual configuration remains supported with `config.example.json`; replace its placeholder courses. Configuration is private and should not be committed. You can persist a download location with `"downloadDir": "~/Documents/MyAberdeen"` and a nonstandard Chrome executable with `"chromePath": "/path/to/chrome"` in that file. Relative JSON paths resolve beside the configuration file rather than the current shell directory. Environment overrides take precedence and retain normal shell-relative path behaviour. Chrome discovery also checks per-user macOS/Windows installations, Windows Program Files (x86), and `/opt/google/chrome/chrome`. Both `~/` and `~\` home prefixes are accepted. `doctor` and `paths` show resolved locations; malformed configuration reports its path, and `help`/`version` remain usable.

Profiles treat each entry as an exact, case-sensitive internal course ID. A missing or ambiguous selection stops the operation. Use explicit `--course` for fragment searches. Resume always uses the remaining saved IDs and recovers only the requested run.

Preview and sync use only expanded courses. A membership record’s own ID never identifies a course. For older profiles, an exact ID that collides with another course’s displayed code needs confirmation. A secondary external ID hidden by a displayed course code cannot override that exact ID. Explicit `--course` still accepts live external IDs and full codes without a profile declaration.

An old profile string could be a missing ID or another course’s code. Check `myab courses --json` and rerun setup, or list confirmed full codes under the same profile name in `profileCodes`. Copy the strings exactly. Every declaration must also appear in `profiles`. Use an empty array to confirm that all entries are IDs. For example, this selects one exact ID and one unique course code, matched case-insensitively against the displayed code.

```json
{
  "profiles": { "current": ["_12_1", "CS1000_27"] },
  "profileCodes": { "current": ["CS1000_27"] }
}
```

Setup writes `profileCodes.current` as an empty array when replacing the selection. It also saves a private account fingerprint in `currentProfileOwner`. This prevents `--active` from silently following a different login even when both students share a course. Keep separate settings for each account. Hand-written and older profiles lack this extra check until setup runs. A matching profile never proves ownership of an existing database. Older versions ignore this setting and may use fragment matches.

### Optional legacy Obsidian export

Setup asks only for courses and preserves an existing vault setting. To configure the [legacy export](obsidian.md), pass `myab setup --vault "PATH"` and choose courses, or add `--vault "PATH"` to a complete explicit course selection. The directory must contain `Uni`. An invalid path leaves the configuration unchanged. Preview the merge with `myab merge-vault --active --dry-run`. The current source always retains raw files and archive paths. Existing commands can keep `--keep-duplicates`.

The example deliberately omits `academicStartYear`: vault folders default to academic years such as `2026-27`. If you want “Year 1”, “Year 2”, etc., set your own start year with `myab setup --course YOUR_COURSE_ID --academic-start-year YYYY`. Existing start-year settings are preserved unless explicitly changed. Existing generated course directories are reused by their Blackboard course ID, including older `Unsorted` or mislabelled year folders, so the parser correction does not create duplicate notes. If multiple generated directories declare the same course, pin the intended folder with `courseDirectories` before merging.

## Refresh and inspect courses

**Before your first check**, run `myab paths` privately and [check the destination](authentication.md#protect-your-archive). Even `check` and plain `sync` write course exports under `downloadDir`, including available grades and messages. Set `downloadDir` or `MYAB_DOWNLOAD_DIR` to a private, unsynced folder first.

```sh
myab courses
myab check --course CS1000_27 --dry-run
myab check --active
myab refresh --active
myab brief --active --json
myab changes --active --since 0 --json
myab show --course CS1000_27 --id <content-id>
```

- `check` and plain `sync` save metadata and exports without downloading course attachments.
- `refresh`, `download`, and `sync --download-files` also verify/download current file candidates.
- `brief` and `status` read the local archive, including section freshness, visibility, file paths, extraction paths and recent changes. They do not launch Chrome or fetch anything.
- `brief.stale` describes the six metadata sections (content, announcements, grades, schedule, messages and discussions). A recently checked but unavailable section is listed in `inaccessibleSections` rather than retried indefinitely. `staleSections` identifies old/missing/partial metadata; `sectionFreshness` separately reports optional file/Panopto checks. `recentChanges` contains the newest twenty changes for that course in chronological order.
- `changes --since` accepts an integer cursor or ISO timestamp. Each caller keeps its own cursor; reading does not consume changes for another caller.
- `show` reads one archived content body with provenance.
- `--course` is repeatable. Exact IDs/codes take precedence over fragments; a fragment may select multiple courses. `--term` selects by term label. `--all` is an explicit broad selection.
- Network refreshes, exports, merges, extraction and relocation require a selector. An omitted selector never silently starts a whole-account archive.

## Incremental behaviour and integrity

Grade updates are applied as a batch for each course. Missing, duplicate or unrepresentable grade IDs, conflicting account evidence and incomplete pages leave prior grades in place. Scores accept finite numbers and decimal strings, including zero. Missing, null or empty scores can be ungraded. Whitespace, invalid numbers and contradictory column identifiers make the section partial. A failed or sparse column lookup preserves compatible details from current and legacy columns, including titles, marks available, due dates and links to tests. Older grades with titles, due dates and marks available stored directly on the grade are also supported. A lookup that supplies only an identifier makes the section partial. New service errors and conflicting column or test identifiers leave the previous grade batch in place. A healthy refresh can replace an older cached error when the identities agree. Failed details are excluded from fallback. A column key can replace a primary grade key only when the column IDs agree. HTTP 206 or a Content-Range header cannot establish a complete JSON response. Advertised counts remain a lower bound even if later pages omit or reduce them. The CLI requests the next offset on the original route by counting received rows. It treats opaque continuation hints as a promise of another page and rejects conflicting explicit offsets. A referenced completed assessment that cannot be verified keeps its previous snapshot. Inspect the section status before treating results as current.

Each refresh enumerates folders, including empty ones; parent timestamps are not assumed to reflect descendant changes. It compares meaningful metadata and fetches individual details when changed, incomplete or due for a deeper check (24 hours by default, configurable with `deepCheckHours`). `--deep` forces detail reconciliation.

A failed detail request, including a JSON reply reporting an error, preserves the previous complete body and is retried on the next check. Failed rows prevent the CLI from treating a collection as complete. Recoverable folder failures do not prevent sibling traversal. Authentication expiry stops the run with exit 2; access denial remains distinct from an empty course. Rows absent from a **complete successful** section check become historical. Partial/unavailable checks never infer removal. Historical files and data are retained.

Downloads save opaque ETag/Last-Modified validators alongside a verified file. Subsequent conditional requests can return 304 without transferring a file body. Conditions survive approved Blackboard file redirects; authentication headers and browser cookies do not. Missing or changed local files trigger a full fetch. Legacy files have no trustworthy validator pair, so their first refresh may need one bounded baseline download. A current HEAD response alone does not prove that an older local file matches it.

SHA-256 remains the local integrity check. Changed versions get a hash suffix; earlier versions are kept and catalogued. Unchanged content is not rewritten. Files, JSON and generated Markdown are written atomically. API/file errors and browser navigation diagnostics redact authentication URLs and headers. Blackboard video attachments are skipped by default. Use `--include-videos` with `download`, `refresh` or `sync --download-files` to include them alongside other files. Videos count towards the normal file-attempt limit, and a resumed run retains the video setting. Panopto uses its [separate download command](panopto.md).

```sh
myab refresh --course CS1000_27 --limit-files 1
myab refresh --resume <run-id> --limit-files 5
myab verify-files --active
myab doctor
```

A file limit caps attempts, including failures. Repeated limited refreshes rotate courses by their last file-attempt run and check unattempted/oldest-attempted files first, so failed or unchanged files do not monopolise the budget. `--resume` still follows its original bounded selection. Deferred files make the run `limited`; resume advances past successful file checks and completed courses in that run. It retains the original file-attempt limit and deep-check setting unless overridden; a resume preview shows only the remaining selection. Normal cancellation records its status and releases Chrome and the archive lock. A later writer marks abandoned `running` entries interrupted. A process lock prevents simultaneous archive writers; Chrome's own profile locks are never deleted.

Transient network/429/5xx errors receive at most two retries, with bounded backoff/Retry-After. 401/403/404 are not retried. API shape changes, repeated pages and pagination caps become explicit failures instead of silent success.

### Recovering an interrupted export

A completed collection can leave SQLite newer than the files on disk if export stops. `--resume` only continues collection. A result of `nothing-to-resume` says nothing about export freshness. After fixing the original problem, run the offline export for the same courses. For example, if the original selection was one course, use the same exact ID.

```sh
myab export --course COURSE_ID --dry-run
myab export --course COURSE_ID
```

Use `--active` only if it still selects the intended courses. Export preview checks paths. Apply verifies individual files before replacing them, so an edited file can stop an export even after a successful preview. If generated files are edited, unknown or linked, preserve them and choose fresh private destinations. Preview and repeat any interrupted vault merge separately.

Two course codes can resolve to the same folder after filename conversion or case folding. Live preview checks membership codes and terms against archived courses, the existing index and saved folder ownership. On case-insensitive storage, even a change in capitalisation for the same course can cause a refusal. Keep the old files and choose an empty private `downloadDir` before retrying. A course can return to its previous folder after a code change. That folder remains reserved for the original internal course ID, even after the index moves on. If a new course needs that path, preserve the original folder and use a fresh private download folder. Collection checks the actual course detail before storing the course or downloading attachments. If Blackboard has corrected a course, retry a scoped check using its internal ID, then export the affected courses. A fresh download folder alone cannot separate two current courses with the same destination. Keep them in separate archives if the conflict persists.

## Cached text

```sh
myab extract --active
myab refresh --active --extract
```

Text extraction is cached by file SHA-256 and extractor version. Supported inputs include PDF (requires Poppler's `pdftotext`), DOCX/PPTX (read by a built-in ZIP reader; no external tool needed; slides are kept in numeric order), notebooks and common text formats. Cached text is reused without rerunning the extractor. Image-only/scanned files need separate inspection; extraction does not claim to preserve diagrams or full visual layout. `brief` distinguishes section checks, file checks and the last text extraction time.

Refreshes are on demand unless a background schedule is separately configured. The command is deterministic and can be called by a local scheduler; overlapping invocations stop at the process lock. The tool does not install a schedule or keep an SSO session alive automatically.

## Migration and moved archives

Read [archive ownership](authentication.md#archive-ownership) first. For live writes, account and selection checks precede schema upgrades and recovery. A resume only recovers its requested run, including when combined with `--panopto`. Closing a running entry with no remaining courses requires the original account. An already completed scope needs no login.

Start a new archive with a scoped `check`. `repair` requires an existing database. Before moving or restoring one, read the [same-path restore warning](authentication.md#archive-ownership) and choose separate output paths.

The first writable open of a legacy database makes a private SQLite backup before upgrading. `repair` upgrades, corrects availability from saved source payloads, and reindexes vault file hashes/course associations without generating notes or deleting duplicates.

```sh
myab repair
myab relocate-files --all --from /old/archive --to /mounted/archive
myab relocate-files --all --from /old/archive --to /mounted/archive --apply
```

Relocation covers Blackboard files, retained file versions and downloaded Panopto videos. Each plan item identifies its kind; all catalogue updates use one transaction and are rolled back if a destination or catalogue row changes. Relocation first produces a plan. `--apply` rechecks destination hashes and changes catalogue paths in a transaction. It never moves or deletes source files. Unavailable mounts and mismatched destinations are reported; a missing local path is not proof of data loss. Existing file versions retain their history.

## Paths and exits

Defaults: state `~/.local/share/myaberdeen-cli`, profile `chrome-profile` inside state, database `myaberdeen.sqlite` inside state, downloads `~/Documents/MyAberdeen`. Text caches also live under state. `myab paths` shows the resolved configuration.

Override using `MYAB_STATE_DIR`, `MYAB_PROFILE_DIR`, `MYAB_DATABASE`, `MYAB_DOWNLOAD_DIR`, `MYAB_CHROME`, `MYAB_VAULT`, or `MYAB_CONFIG`. Runtime profiles, databases, backups, downloaded materials and extracted text must stay out of source control.

Exit codes: `0` success; `1` fatal/usage error; `2` authentication required; `3` partial, deliberately limited, or missing/mismatched files; `130`/`143` cancelled by SIGINT/SIGTERM. Structured output uses stdout; progress and safe errors use stderr.

Development checks:

```sh
npm run check
```

Tests use synthetic data, temporary directories and mocked endpoints. CI needs no university credentials. Blackboard's internal endpoints can change; a successful local test suite does not replace a small live smoke check. Grades/schedules do not guarantee a complete assessment calendar.

## Completed test reviews

Scoped `check`, `sync`, `refresh` and `download` automatically read existing completed test attempts referenced by the current gradebook (first, last, highest and lowest, deduplicated). They never create, start, resume or submit an assessment attempt, and do not request instructor question banks. Other intermediate historical attempts and external LTI assessments are not enumerated.

```sh
myab check --course CODE
myab test-reviews --course CODE
myab test-reviews --course CODE --id ATTEMPT_ID --format text
```

The offline command defaults to JSON. Reviews retain original question HTML, options, question IDs, answer ordering, structured student responses and the visibility flags supplied by Blackboard. Text output includes readable question/option text and original response values; it does not infer hidden correct answers or per-question scores. Images, attachments and other embedded media remain references in JSON and are not downloaded by review archiving.

Before replacing a completed review, the CLI checks pagination, student and question identities, option IDs and supplied counts. Counts must be non-negative integers. If the counts are absent, a refresh must retain the previously archived questions and options for that attempt. Denied, malformed or incomplete reviews make the sync partial and retain the previous successful snapshot. Check the separate `assessment-reviews` section freshness; a successful gradebook read does not prove questions were archived. Old archived reviews are retained when a reference disappears, with historical provenance. A missing test-review table in an older read-only database yields no reviews; run a scoped check to upgrade and collect them. The first writable upgrade backs up the SQLite database.

Course exports include private `_course-data/assessment-reviews.json` and `assessment-reviews.md`. An explicitly requested vault merge adds `MyAberdeen/Assessment-reviews.md` and an index link. Test questions, answers and grades are private runtime data: never include them in source control, public fixtures or shared diagnostics.

## Class Register

Class Register collection is opt-in. Add `--roster` to a scoped `check`, `sync`, `refresh` or `download`, then read the local snapshot without opening Chrome:

```sh
myab check --course EX1000 --roster
myab roster --course EX1000
myab roster --course EX1000 --format text
```

`EX1000` is a synthetic example; use an actual course selector. Repeated `--course`, `--active`, `--profile`, `--term` and explicit `--all` follow the usual scope rules. Resume retains the original roster opt-in. Ordinary refreshes without `--roster` leave the roster and its check time untouched.

JSON output contains one object per selected course, its latest roster `section` status/check time and its `members`. Member records contain membership/course/user IDs, given/family/display names, pronouns where supplied, role code/identifier/label, archive time and presence provenance. Display names are built from the supplied given and family names; Blackboard's `preferredDisplayName` is a setting rather than a name. Custom literal role labels are retained; unresolved localisation keys fall back to a standard role label or identifier.

Only memberships exposed to the signed-in account are read. A completed traversal is not a guarantee that Blackboard exposes every enrolled user. Check `section.status` and `checked_at` before treating a snapshot as current: `never-checked`, `partial` and `unavailable` do not mean an empty register. Failed/incomplete reads preserve the previous successful member data. After a successful complete traversal, disappeared members remain archived with `_archive.presence: historical`; text output labels them. JSON/text are cached views and do not refresh automatically. `brief` exposes roster freshness separately after a roster check.

Expanded email addresses, student numbers, other profile identifiers, avatars, pronunciation media and permission metadata are not stored. No accommodation data is collected. These exclusions also apply to private exports and vault notes. The first writable v5 upgrade makes a private database backup; old read-only archives report the roster as never checked until collected.

Exports add private `_course-data/roster.json` and `roster.md`. An explicitly requested vault merge adds `MyAberdeen/Roster.md` and an index link. These outputs contain personal data: keep them, their backups and diagnostics out of source control and public handoffs. Tests and public examples use synthetic data only.

## Offline reading commands

Read the existing local archive with `announcements`, `grades`, `messages` or `discussions`. These commands do not open Chrome, make network requests, refresh data, mark messages read or modify the database. Populate or refresh the relevant course first with a scoped `check` when needed.

```sh
myab announcements --course EX1000 --format text
myab grades --course EX1000 --format text
myab messages --course EX1000 --search "example topic" --format text
myab discussions --course EX1000 --id EXAMPLE_POST_ID
myab announcements --active --limit 5
```

All identifiers and topics above are synthetic examples. Use your actual course selection. Each command requires explicit scope: repeated `--course`, `--term`, `--profile`, `--active` or explicit `--all`. Output defaults to JSON; `--format text` renders readable Markdown. `--json` is also accepted.

JSON is an array of selected courses with `courseId`, `courseCode`, `command`, `section`, `totalItems`, `matchedItems` and `items`. Each item retains its original archived fields plus `_context` and `_archive`. Context supplies normalised titles/dates/authors, grade score/status/due information, message conversation IDs and cached conversation metadata, or discussion forum/thread/parent IDs. Provenance includes archive time and presence. Original HTML and any attachment references remain in JSON; these reading commands do not download attachments. Text output removes HTML/scripts/styles, preserves paragraph breaks, escapes Markdown and removes terminal controls. Missing scores are labelled as not supplied; a zero score remains zero.

`--id ID` matches exact archived record IDs. It reads the matching records and their context, so a malformed body in an unrelated record does not prevent a lookup. The total still counts every record in the course. Message IDs may occur in several conversations and discussion IDs in several forums; all matches remain separate and carry their context. `--search TEXT` is case-insensitive and matches IDs, readable bodies and normalised title/author/context strings. `--limit N` applies separately to each course after filtering. Results are newest first by posted/created time (due date for grades), with undated records last and stable ID/context tie-breaks. Total and matching counts describe the full cached selection before the limit.

Read `section.status`, `checkedAt`, `stale` and `accessible` before using the results as current evidence. Freshness uses the configured `freshnessMinutes` (60 by default). Never-checked, partial or denied sections may have no cached records or retain an older snapshot; neither proves an empty section. Historical records remain visible and labelled. Filtering to no matches is distinguished from having no cached records. Grade output covers archived grades, not a complete assessment catalogue. Message/discussion context does not establish complete conversation or thread coverage when a refresh was partial.

These outputs can contain private course material, grades and correspondence. Do not copy real outputs, screenshots, identifiers or personal paths into public fixtures, commits or PR descriptions.

## Content history

Content history is optional and off by default, including after migration. It records course content pages, their original JSON bodies, titles and other meaningful metadata in the private SQLite database. It does not version announcements, grades, messages, recordings or exports; existing downloaded-file versioning remains separate.

```sh
myab content-history --active --enable
myab content-history --active
myab content-history --course CODE --id CONTENT_ID
myab content-history --course CODE --id CONTENT_ID --version 42
myab content-history --active --disable
myab content-history --active --keep 5
myab content-history --active --keep 5 --apply
```

Every command requires `--course`, `--active`, `--profile`, `--term` or explicit `--all`. Enable/disable applies only to selected courses and persists in this archive's database, independently of profiles. Enabling seeds current cached content, including historically retained items; it does not refresh the network. New content and changed content are then retained during normal refreshes. Disabling stops recording and keeps all history. Re-enabling seeds the then-current cached content; changes made while disabled cannot be reconstructed.

Without an action, the command reports enabled state per course, version count and `payloadBytes` (UTF-8 JSON plus provenance bytes, excluding SQLite/index overhead, backups and WAL). With `--id`, select exactly one course to list version IDs and observation metadata. Add `--version N` to return the selected `after` snapshot and its immediately preceding retained `before` snapshot, both with readable `text` and original `item` JSON. The first retained version has `before: null`. Version IDs are archive-wide and may have gaps. These reads are local and do not consume change-feed cursors.

A new version is stored only when the meaningful payload or parent changes. Key ordering, known view/completion counters, token rotation in standalone signed-URL fields and top-level modification timestamps alone do not create versions. HTML/body changes are preserved exactly; repeated unchanged refreshes do not accumulate copies. Reverting to old wording records a new observation. Snapshots and the current-content/change-feed update commit together. Existing refresh completeness and historical-visibility rules still apply.

`observedAt` is when that cached payload was retrieved; `capturedAt` is when it was saved to history. `source: baseline` identifies cached content saved on enable or before replacement, with its original observation time, not a new live check. `source: refresh` includes the observing run ID when available. Each snapshot also retains archive presence/detail provenance; source modification dates, if supplied, remain in `item`. Detection time is **not the actual edit time**. Routine incremental checks can reuse cached detail; use a scoped `check --deep` when explicitly requesting fresh bodies. Edits between observations and edits made before history was enabled cannot be recovered. History is a private local record, not independent proof of when Blackboard was edited.

Retention is manual: `--keep N` previews removal of all but the newest N versions **per item** in the selected courses; only `--apply` deletes those older snapshots. It retains at least one version and does not change current content, existing file versions or the change feed. There is no silent pruning on disable or automatic age limit. History can grow with genuine changes. Pruning makes SQLite pages reusable but does not necessarily shrink the database file; existing private migration backups are separate and still contain their original data. Back up the database, including history, with the rest of your archive. Exports and vault merges continue to show current content only. Use an updated CLI for refreshes; older CLI versions do not record history.
