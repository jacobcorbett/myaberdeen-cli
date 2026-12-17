# Installation and updates

[← Back to the README](../README.md)

**Use the current source until a new portable release ships.** The published v0.7.0 includes Node 26.13.1, below the security minimum of 26.15.0. Updating system Node leaves the bundled runtime unchanged. The published launchers also lack `demo`, command-specific help, shell completion and the new text summaries.

## Install from source and sign in

Install Git, npm and **Node 26.15.0 or newer within Node 26**. Other majors are unsupported. Development, CI and portable builds use the exact version in `.node-version`. SQLite is built into Node.

```sh
git clone https://github.com/jacobcorbett/myaberdeen-cli.git
cd myaberdeen-cli
npm ci
npm run check
npm link
myab help
```

Node runs the TypeScript entry point directly. Keep the checkout in place because `npm link` points to it. If you cannot write to the global npm directory, skip the link and run `node src/cli.ts help` from the checkout, replacing `help` with the desired command. Run `myab demo` to explore a fictional course offline. For real courses, continue to [sign-in and course selection](#sign-in-and-course-selection).

## Download a portable release

These steps apply to a [development build from this revision](development.md#build-portable-downloads-yourself) or a future compatible [GitHub release](https://github.com/jacobcorbett/myaberdeen-cli/releases/latest). A local build can still say `0.7.0` until the version is bumped.

| Computer | Asset suffix | Command after extracting |
| --- | --- | --- |
| Mac with Apple Silicon | `macos-arm64.tar.gz` | `./myab help` |
| Linux x64 | `linux-x64.tar.gz` | `./myab help` |
| Windows x64 | `windows-x64.zip` | `.\myab.cmd help` |

**The bundle includes Node. You do not need npm.** The launcher runs the compiled entry point at `lib/app/src/cli.js`. Download the matching `.sha256` file alongside the archive. In that directory, replace `ARCHIVE` with the full filename including `.zip` or `.tar.gz`.

| System | Verify before extracting |
| --- | --- |
| macOS | `shasum -a 256 -c ARCHIVE.sha256` |
| Linux | `sha256sum -c ARCHIVE.sha256` |
| Windows PowerShell | Compare `(Get-FileHash ARCHIVE -Algorithm SHA256).Hash` with the first value in `Get-Content ARCHIVE.sha256`. |

Stop if the hashes differ. Bundles are unsigned and have no macOS notarisation. A checksum verifies the download against the published file. If your OS blocks it, check the source and your device policy before continuing.

Extract the **whole folder**. Before running anything, inspect `BUILD.json` for the revision, architecture and bundled `node` version. Check for Node 26.15.0 or newer within Node 26. Keep `lib/` beside the launcher and run the command above from a terminal. Add the folder to `PATH` to use `myab` elsewhere. Otherwise substitute `./myab` or `.\myab.cmd` for `myab` in the examples. The example configuration and operator skill are under `lib/app/`.

Check that `help` lists `demo` before trying `./myab demo` or `.\myab.cmd demo`. The [offline walkthrough](demo.md) is also available under `lib/app/docs/`.

## Sign-in and course selection

Both installation routes use installed Google Chrome for live access. Read [Authentication and local data](authentication.md) before signing in. **Check the destination before your first course check.** Run `myab paths` privately. Even metadata-only checks write exports such as grades and messages under `downloadDir`. If the default `~/Documents/MyAberdeen` is shared or synced, [set a private folder](authentication.md#protect-your-archive) first.

```sh
myab doctor
myab login
myab doctor --live
myab setup
```

Complete sign-in and MFA yourself in Chrome. Select your current courses by number and check the term. Setup saves the selection as `profiles.current` for `--active`. It leaves other profiles and unrelated settings intact and downloads no course materials.

Without an interactive terminal, use `myab courses --json` after sign-in, then `myab setup --course CODE_A --course CODE_B`. Replace the examples with exact, unambiguous IDs or codes. Supply the **full** selection each time because setup replaces the current list.

Run `myab check --active` to save metadata and exports, then `myab brief --active --format text` to inspect the archive. Use `myab refresh --active` when you also want files. PDF text extraction needs Poppler's `pdftotext`. Word and PowerPoint extraction is built in. See [Using your archive](usage.md).

### Optional Obsidian integration

Guided setup asks only for courses. Earlier releases may offer a vault prompt, which you can leave blank. To opt in, use `myab setup --course CODE --vault "PATH"` with your complete selection and a vault containing a `Uni` directory. To configure a vault without reselecting courses, set `vaultRoot` in the file shown by `myab paths` or use `MYAB_VAULT`. Omitting `--vault` preserves existing settings. An academic start year is optional. Preview any merge first with `myab merge-vault --active --dry-run`. See [Exports and Obsidian](obsidian.md).

## Update a portable installation

Until a compatible replacement ships, use the [source instructions](#install-from-source-and-sign-in). Remove the old bundle from `PATH` or use `node src/cli.ts` in the checkout to avoid launching it by mistake.

When a replacement ships, download and verify it as above. Extract it into a **new folder**, run that folder's launcher with `help` and `doctor`, then update `PATH`. Confirm `myab version` matches the new release and `myab help` lists the expected commands. Preserve the external profile, settings and archive. Refresh copied skills or repoint links to the new `lib/app/skills/myaberdeen-cli/`. Git and npm update commands apply only to source checkouts.

## AI agent skill and updates

The portable [MyAberdeen CLI skill](../skills/myaberdeen-cli/SKILL.md) covers installation, authentication, archive-first queries, scoped refreshes, troubleshooting and updates from GitHub. Give an AI assistant the repository URL and ask it to read that file. It contains no account data and works without this author's personal vault or agent setup.

For an agent that supports installed skills, copy or link the whole `skills/myaberdeen-cli` directory into its configured skills directory. A link follows checkout updates; a copied skill must be refreshed after updating. Agents working in this repository are routed to it by `AGENTS.md`.

Example request:

> Read `skills/myaberdeen-cli/SKILL.md`, install this CLI, help me sign in, and configure only the courses I select. When I ask for an update, check GitHub, preserve my local state and changes, update the CLI and skill, and verify the installed revision.

## Update a source checkout

There is no published npm package or built-in self-updater. The following updates a **source checkout**; portable downloads use the replacement procedure above. For source updates, first inspect `git status`, verify `origin`, run `git fetch origin`, and review incoming changes. Check the incoming `.node-version` and install a compatible runtime first. On a clean `main` checkout that can fast-forward, run these commands in order. Skip `npm link` if using the direct entry point. Stop if any command fails.

```sh
git merge --ff-only origin/main
npm ci
npm run check
npm link
myab help
myab doctor
git rev-parse HEAD
```

Preserve local edits and pinned/forked installations instead of resetting them. Re-read the updated README and skill for changed requirements. State, authentication and downloads remain outside the checkout. `myab doctor` checks local health; `myab doctor --live` separately checks authentication. Neither a software update nor skill installation automatically downloads courses or creates a schedule.
