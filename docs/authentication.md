# Authentication and local data

[← Back to the README](../README.md)

## Before signing in

Use an installed copy of Google Chrome. Run `myab doctor` to check the local configuration and Chrome path. Override the executable with `MYAB_CHROME` or save `chromePath` in the configuration file shown by `myab paths`. The CLI uses a dedicated profile. Keep it separate from your everyday browser profile.

`myab login` saves your session in a dedicated Chrome profile. After successful sign-in, the CLI changes session-only cookies for all sites in that profile, including the sign-in provider, into persistent cookies with an expiry seven days later. Existing expiry dates are preserved. Provider-side expiry, revocation and MFA requirements still apply; this does not guarantee seven days of access.

Chrome runs with `--password-store=basic` and `--use-mock-keychain` to support headless reuse. Do not assume the profile's cookies have normal OS keychain protection. POSIX permissions are restricted, while Windows uses your account's inherited ACLs. Anyone who obtains a usable copy of the profile may be able to reuse your session. Use this only on a trusted personal account; never share or sync the profile, and exclude it from shared backups.

## Protect your archive

**Choose a private destination before the first `check`, even if you only want metadata.** The CLI updates its SQLite database and writes exports under `downloadDir`. A course’s `_course-data` folder can include `grades.json`, `messages.json` and completed test responses. This happens without downloading attachments or running `myab export` separately.

1. Run `myab paths` privately. Check `downloadDir`, the database and profile paths, and who can access their backups. The default `~/Documents/MyAberdeen` may sync through OneDrive or iCloud.
2. Choose a folder accessible only to your account, outside shared or synced locations. If necessary, set `downloadDir` in the JSON file shown as `configPath`. Preserve other settings. The `MYAB_DOWNLOAD_DIR` environment variable takes precedence while set.
3. Run `myab paths` again in the shell you will use. Confirm the resolved destination before collecting anything. Keep exported records, downloaded materials, transcripts and database backups private.

Changing the setting leaves existing files and any synced copies in place. Review those locations separately. See [moving an existing archive](usage.md#migration-and-moved-archives).

## Archive ownership

Choose a separate private state directory, Chrome profile, database, download folder and optional vault for each account. Changing `MYAB_STATE_DIR` alone leaves the default download folder unchanged. Check environment overrides in `myab paths`. Never use an older CLI on a protected archive.

The first successful nonempty course selection binds a fresh database to the exact Blackboard account ID, even if subsequent course reads fail. The marker in `.myab-archive` links an empty download folder to a random archive identifier and the database’s canonical path. Keep it with the folder. A second database needs a separate folder even for the same account. Use ordinary directories, without links or nested archives, on storage supporting hard links. An interrupted initial setup may leave an unmatched marker. Preserve it and choose a fresh folder.

**Moving or restoring a database** requires care. Preserve the old database, its sidecars, raw files and vault. Use a separate database path, a new empty private download folder and fresh vault course directories for the restored copy. A copy at a different database path cannot refresh the original exports or notes. Restoring older data **at the original path** can still overwrite newer generated material because the identity and path match. Never reuse those destinations for a rollback.

During a refresh, each Blackboard data response is followed by an account check before processing. This adds requests, including for empty pages and conditional file downloads. If verification fails, sign back in to the original account. Earlier verified sections may already have completed. Keep the dedicated profile private and avoid switching accounts during a run. The CLI cannot detect a switch away and back between checks.

Keep the hidden `.myab-exports` directory alongside your exports. It records checksums for generated files so that refreshes, offline exports and vault merges can recognise earlier output. The CLI stops before replacing an unrecognised or edited file. Keep the original and regenerate in a new empty private folder. Other files in a batch may have been updated already. These checks prevent accidental collisions and cannot protect against a writer that can modify both the files and their checksums.

**Older databases** recorded the last account even after some failed selections. That value alone cannot prove ownership. Keep a verified independent backup before upgrading. If you cannot independently confirm the entire archive belongs to one account, or any records conflict, preserve it separately for offline inspection. Start again with new private paths. Never edit owner fields or copy a marker to claim a folder.

For a verified single-account archive with a matching saved ID, sign in to that account, set a new empty private `downloadDir`, check `myab paths`, then preview and apply one explicit selection.

```sh
myab check --course CODE --confirm-archive-owner --dry-run
myab check --course CODE --confirm-archive-owner
```

This confirms ownership and runs the selected check. The CLI rejects a missing or mismatched ID and conflicting user or course IDs in stored grades, columns, attempts or answers. Some records have no account ID, so it cannot identify or repair all prior mixing. Existing downloads stay where they are. A schema upgrade backup or `repair` alone does not establish ownership. If the CLI reports an incomplete SQLite file set, preserve the main file and all sidecars together and restore a complete backup before retrying.

## Sign in and verify access

1. Run `myab login` and complete the university sign-in and MFA yourself in Chrome. Choose **Stay signed in** only if you want remembered single sign-on. The CLI waits up to 15 minutes for verification.
2. Let the window close automatically. The CLI then checks that it can reuse the session headlessly.
3. Run `myab doctor --live` to test Blackboard access. `myab doctor` alone checks local health. [Panopto](panopto.md) uses the same profile and has its own `myab panopto-login` command.

If a live command exits with code 2, sign in again for that service and retry the same selection. Run one live operation at a time. If the profile is busy, let the active command finish and close only a leftover dedicated window. Leave Chrome's lock files intact.

## Stop local reuse

To stop local session reuse, finish all CLI operations, close the dedicated CLI Chrome window, run `myab paths` to identify `profileDir`, and delete **that dedicated profile directory only**. A fresh `myab login` is then required. This does not delete your course archive or revoke already-copied sessions; use the provider's sign-out/revocation controls for those.

## Share diagnostics safely

Remove names, IDs, paths, URLs and course data before sharing any diagnostic details. Never post cookies, sign-in links, headers, profiles, databases or raw network captures. If a session may have leaked, revoke it with the provider, contact university IT and follow the [private reporting instructions](../SECURITY.md).
