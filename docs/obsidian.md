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

Check the course directories, generated note names and proposed removals. Keep personal notes in separate files. The exporter owns the generated files in each course’s `MyAberdeen` directory and can overwrite them.

If the preview looks right, run the same selection without `--dry-run`.

```sh
myab merge-vault --active --keep-duplicates
```

The merge indexes non-Markdown files under `Uni` and updates notes and exports for the selected courses. It can link records to identical copies in your vault. **Keep `--keep-duplicates` to retain the raw downloads.** Without it, a merge may remove byte-identical raw copies. Preview again with the exact flags you intend to use before allowing removals.

Course folders normally include the academic year. For existing layouts, `courseDirectories` maps Blackboard course IDs to directories relative to `Uni`. Conflicting ownership is rejected.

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
