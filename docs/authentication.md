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

## Sign in and verify access

1. Run `myab login` and complete the university sign-in and MFA yourself in Chrome. Choose **Stay signed in** only if you want remembered single sign-on. The CLI waits up to 15 minutes for verification.
2. Let the window close automatically. The CLI then checks that it can reuse the session headlessly.
3. Run `myab doctor --live` to test Blackboard access. `myab doctor` alone checks local health. [Panopto](panopto.md) uses the same profile and has its own `myab panopto-login` command.

If a live command exits with code 2, sign in again for that service and retry the same selection. Run one live operation at a time. If the profile is busy, let the active command finish and close only a leftover dedicated window. Leave Chrome's lock files intact.

## Stop local reuse

To stop local session reuse, finish all CLI operations, close the dedicated CLI Chrome window, run `myab paths` to identify `profileDir`, and delete **that dedicated profile directory only**. A fresh `myab login` is then required. This does not delete your course archive or revoke already-copied sessions; use the provider's sign-out/revocation controls for those.

## Share diagnostics safely

Remove names, IDs, paths, URLs and course data before sharing any diagnostic details. Never post cookies, sign-in links, headers, profiles, databases or raw network captures. If a session may have leaked, revoke it with the provider, contact university IT and follow the [private reporting instructions](../SECURITY.md).
