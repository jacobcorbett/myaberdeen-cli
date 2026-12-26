# Panopto recordings

[← Back to the README](../README.md)

## Sign in and refresh one course

Panopto is optional. It uses the [dedicated Chrome profile](authentication.md) and normal university sign-in, with no OAuth client or administrator access. Replace `CODE` with the exact course ID or code. Before checking Blackboard for course links, [choose private storage](authentication.md#protect-your-archive). A metadata check also writes exports that can include grades and messages.

```sh
myab check --course CODE
myab panopto-login
myab panopto-sync --course CODE --dry-run
myab panopto-sync --course CODE
```

Complete any sign-in and MFA in Chrome yourself. Subsequent reads normally run headlessly. The sync preview shows the local course selection without contacting Panopto. The full sync archives recording details and captions. For later refreshes, `myab check --course CODE --panopto` checks both services. Use `--active` in place of `--course CODE` to check your configured courses.

Recording writes and live download previews require the archive owner's Blackboard login in the same profile. Use `myab login` as well as `myab panopto-login` if needed. Keep profiles separate. The CLI checks the active Blackboard account and cannot independently compare a Panopto identity with it. The `panopto-sync --dry-run` course preview remains offline.

The CLI rejects partial HTTP responses, including a Content-Range header on an HTTP 200 reply, for recording lists, viewer data, captions and media. A failed refresh preserves the previous verified recording or transcript. Each advertised caption language needs a non-empty track. Conflicting viewer evidence, empty cues and explicit service errors make the refresh partial. Recordings with no advertised captions remain supported. Retry the same scoped operation after the service returns complete data.

Use `--limit-recordings N` to cap recording attempts across the selection, including failures. Exit 2 means sign-in is required. Exit 3 indicates partial results or deferred recordings. Inspect the errors and repeat `panopto-sync` after resolving the issue or raising the limit. Blackboard's `--resume` does not resume a Panopto sync.

## Read and search offline

```sh
myab recordings --course CODE --format text
myab recordings --course CODE --search "access control" --format text
myab recording --course CODE --id UUID
myab transcript --course CODE --id UUID --format srt
```

Replace `UUID` with a recording ID from the listing. Search matches titles, descriptions, AI summaries and captions. Text output shows timestamps for caption matches. Omit `--format text` for JSON with playback links. Text search output requires [current source or a portable build made from it](installation.md). The published v0.7.0 predates this option and the current Node minimum.

Inspect `recording` for language IDs, then add `--language ID` to the transcript command. Transcript formats are `text` (default), `json`, `srt` and `vtt`. These commands read the local archive without opening Chrome.

The archive includes titles, descriptions, dates, durations, owners, visible folder information, viewing progress, available caption languages and timed segments, contents markers and any AI-generated chapters, key points and summaries. Check automatic captions and generated summaries against the original recording before relying on them.

## Interpret discovery results

A student may be able to watch a recording without permission to list its folder. **An empty result does not establish that a course has no recordings.** Inspect each course in the sync result's `discovery` array.

- `coverage: course-links-and-search` covers accessible viewer, embed and Panopto LTI links plus course search. Search checks both course code and academic year. Unseen recordings stay in the archive.
- `coverage: folders` means at least one folder was listed. The CLI follows exposed subfolders and keeps the highest advertised recording total across pages. Reaching an empty page before that total makes the run partial. If any folder read fails, search supplements discovery and the run remains partial.
- Check `folderInventoryComplete` alongside the run status. Only a successful complete traversal of known linked or configured folders can mark unseen recordings historical. A partial or limited run preserves previous transcripts for recordings it could not refresh.

Use `myab panopto-sync --course CODE --folder UUID` to add a known folder for one invocation and one course. This keeps other archived recordings current and reports `folderInventoryComplete: false`. To save a mapping, set `panoptoFolders` in local configuration to an object keyed by exact Blackboard course ID or code, with an array of folder UUIDs for each course. Discovery stays within the selected courses and their accessible sources.

## Exports and freshness

Exports include `_course-data/recordings.json` and `recordings/<uuid>/` containing JSON, a linked Markdown transcript, and text/SRT/WebVTT files. `merge-vault` previews and generates a Recordings.md index linking to the offline transcripts. `brief` reports recording data and separate Panopto section freshness; `changes` includes recording changes. The schema upgrade makes a private SQLite backup first. Refresh failures retain old transcripts; earlier media versions are kept. Cookies, user-account identifiers from player responses, and expiring/signed media URLs are not saved in the recording archive.

## Download one permitted video

Neither `--panopto` nor Blackboard's `--include-videos` downloads Panopto media. Select one course and one current archived recording. Preview permission with a live request, then omit `--dry-run` only when you want the MP4.

```sh
myab panopto-download --course CODE --id UUID --dry-run
myab panopto-download --course CODE --id UUID
myab verify-files --course CODE
```

Video downloads are explicit and use Panopto's permitted podcast-download endpoint. A link being exposed is not a guarantee the server will allow the download. Disabled/denied downloads fail without falling back to player streams. The default maximum is 2 GiB; override with `--max-bytes N`. Downloads stream to a temporary file, enforce the byte limit, reject login/error HTML, verify the transfer length when provided, compute SHA-256, and catalogue the completed MP4. Partial files are removed on failure. `verify-files` includes downloaded recordings. Audio-only downloads, uploading/editing, quizzes, discussion/notes writes and restoration of archived recordings are not supported.
