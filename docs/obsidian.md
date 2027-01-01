# Optional Obsidian export

[README](../README.md) · [Archive walkthrough](demo.md)

You can read downloaded files and Markdown transcripts in any editor. To regenerate local exports from your existing archive, run `myab export --active`. This needs no vault. It updates the selected course directories and preserves other entries in the main index. The `_course-data` directory includes JSON records, visibility and change metadata, and a separate `freshness.json` with section outcomes and observation times.

## Choose a vault only if you want course notes

Use a private vault with a `Uni` directory inside it. There is no default location. To keep your existing course selection, set `vaultRoot` in the configuration file shown by `myab paths`, or set `MYAB_VAULT` to the vault root. The environment variable takes precedence.

To configure the vault while selecting courses after sign-in, pass `--vault` explicitly. Replace the example values and repeat `--course` for **every** course you want in `--active`. Setup replaces the current selection.

```sh
myab setup --course YOUR_COURSE_ID --vault "/path/to/your/vault"
```

Guided setup in the current source asks for courses only. Omitting `--vault` preserves any existing vault setting. Without a configured vault, `merge-vault` refuses to run and `repair` skips vault indexing.

## Preview the merge

```sh
myab merge-vault --active --keep-duplicates --dry-run
```

Check the course directories and generated note names. Preview and apply check the whole selection for conflicting destinations, linked directories, linked notes and collisions with archived files, retained versions, recording assets, extracted text and SQLite files. If a path cannot be checked, reconnect the storage or choose a separate directory and preview again. Preview does not scan file contents for optional vault copies.

If the preview looks right, run the same selection without `--dry-run`.

```sh
myab merge-vault --active --keep-duplicates
```

The CLI checks the vault destinations, then refreshes the selected courses’ [private raw exports](authentication.md#archive-ownership) before writing generated notes under `MyAberdeen`. This keeps folder and transcript links usable on the first merge. If an export fails, the merge stops before writing notes. Some raw exports may already have been refreshed. Keep personal notes and original downloads, check `myab paths`, resolve any conflicts and preview again. The current source accepts `--keep-duplicates` for compatibility. Keep the flag with older releases that may otherwise delete duplicates. This change cannot restore earlier losses.

On apply, the CLI scans non-Markdown files under `Uni` outside `.obsidian` in memory. It keeps each original link in `Files.md` and adds a **Vault copy** link if a separate file and the original both match the archived SHA-256. It prefers a matching course code. Repeat the merge if a copy moves. An unavailable optional copy can cause a warning and an omitted link. Only the JSON preview includes `duplicateRemovals: []`. On apply, `linkedRecords` counts these extra links. Both `removedFiles` and `removedBytes` are zero.

Course folders normally include the academic year. For existing layouts, `courseDirectories` maps Blackboard course IDs to directories relative to `Uni`. Use ordinary directories with distinct names and a filesystem that supports hard links. Keep the vault and raw export folders separate.
When a vault is configured, both merge and raw export look for earlier `MyAberdeen/Index.md` ownership records throughout `Uni`, including custom folders such as `Faculty/Autumn/Systems`. Keep the index in place when changing a mapping. Previous custom folders remain protected without becoming automatic destinations. Discovery skips directory links. If a folder or index cannot be read, restore access and retry the preview before publishing.

Every merge checks each destination against other courses’ default folders, configured paths, earlier owner indexes and links to existing or future notes. Selecting both courses or using `--all` keeps these checks in force. Raw export planning checks current courses and retained index paths before selecting output. Links in generated data or recording folders can block the operation even for an unselected course. With a configured vault, raw export also checks known vault directories and generated note links against the planned raw paths. Preserve linked notes and separate the destinations before retrying. The CLI cannot discover unrelated links elsewhere on disk. Offline links appear only when the folder or transcript exists.

## Repeat merges and upgrades

If a process stops just after creating a new file, its temporary name may survive as a second hard link. The CLI refuses to replace linked files on retry. Preserve both names, choose a fresh `courseDirectories` path for notes or an empty private `downloadDir` for raw exports, then preview again. Always use fresh output paths for [restored archives](authentication.md#archive-ownership).

Each new note includes a checksum covering its contents, archive identity, course ID and path relative to `Uni`. The CLI refreshes only intact generated notes. It stops on edited, relocated or older unmarked notes, even when an old index names the same course. Keep those notes and point `courseDirectories` at a fresh folder, then preview again. Add links from personal notes to `MyAberdeen/Index.md` yourself if wanted.

Writes are individual. After an interruption some notes may already have been refreshed. Pause other writers, check the preview and retry. If a conflict persists, preserve both copies and use a separate folder.

## What the index contains

This is an excerpt from `MyAberdeen/Index.md` generated in an empty temporary vault for the [fictional course](media/demo.json). The links point to neighbouring notes in the generated folder.

```markdown
## Offline sections

- [Content](Content.md) — 2 records
- [Files](Files.md) — 2 records
- [Recordings](Recordings.md) — 1 Panopto recording
- [Announcements](Announcements.md) — 0 announcements
```

Imported HTML in section notes is decoded once and escaped as text, including Markdown image syntax. Recording transcripts retain their own formatting. The index can include local paths, and the notes can include grades, messages and assessment reviews. Keep the vault and raw archive private.
