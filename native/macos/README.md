# PondPilot for Apple Silicon

This build targets macOS 15 or newer on Apple Silicon with Metal. It uses Blood UI's AppKit and Metal host. The app contains DuckDB 2.0.1, Excel, ReadStat, the HTTP/S3 and Avro extensions, the chart renderer, a sample CSV and a scalable emoji font. These components work without installing a compiler or a package manager.

## Release

The **Desktop release** workflow signs and notarizes the app and puts it on a disk image. A person publishes the result.

1. Set the version in `native/VERSION` and `app/settings_releases.blood`, write `native/RELEASE.md`, and merge that.
2. To try the signing, run the workflow on `main`. It stops before the release.
3. Push the tag `desktop-v<version>`, approve the signing job and check the draft release. Publish it as a pre-release while the version is a preview, so that the web app stays the latest release.

`macos/sign.sh` signs with the hardened runtime. The one entitlement lets the app load the extensions that a user downloads, which DuckDB signed. `tests/macos-dmg.sh` then opens the finished image and starts the app from it.

HTTPFS and Avro come with the app. DuckDB puts a description and its signature behind each library, and Apple refuses to notarize a file like that, also inside of an archive. The build checks DuckDB's signature, keeps the library in front of it, and `sign.sh` signs that like the rest of the app. `macos/extensions.tsv` has the size and digest of both libraries. Update it together with `duck-extensions.sha256`.

## Install a local build

This is a local development package. It has no Developer ID signature or notarization. Gatekeeper may prevent opening a downloaded copy. Keep system security settings enabled. Verify the ZIP against the checksum from its builder before extraction. The inner checksums detect damaged files, and do not establish publisher identity.

For a local build, extract the ZIP, close PondPilot and run the following commands from the extracted PondPilot folder.

~~~sh
./install.sh --check
./install.sh
open "$HOME/Applications/PondPilot.app"
~~~

Re-run the installer from a newer package to upgrade. It keeps one rollback copy in ~/Applications/.PondPilot.previous. Run ./install.sh --rollback to exchange the two builds. Run ./install.sh --uninstall to remove both. No administrator privileges are required. The installer refuses to replace unrecognized or modified bundles and leaves workspaces, imported data and optional plug-ins alone. If an interrupted update leaves ~/Applications/.PondPilot.installing, inspect any active and old copies there before recovering or removing it.

Workspace state defaults to ~/.local/state/pondpilot, or $XDG_STATE_HOME/pondpilot when XDG_STATE_HOME is absolute. Back it up before changing versions. Application rollback does not roll back database or workspace content.

Finder offers an alternate viewer for supported local data files, SQL scripts and query ZIPs. Opening a script imports it. Execute it explicitly in the editor when ready.

## Extensions on demand

Postgres, MySQL, SQL Server, Snowflake, Databricks, BigQuery, Iceberg, DuckLake, Quack, SQLite and MotherDuck support is not part of the app. PondPilot offers each one as a download from extensions.duckdb.org when it is first needed, or under Extensions in Settings. It accepts only the pinned archive and checks DuckDB's signature again before loading it. SQL Server, Snowflake, Databricks and BigQuery come from community-extensions.duckdb.org, where only the signature of the DuckDB community is checked. Snowflake also needs a pinned driver from GitHub. Downloads are kept in ~/Library/Application Support/PondPilot/extensions and stay there when the app is updated or uninstalled. MotherDuck is distributed under [its own terms](https://motherduck.com/terms-of-service/), and its extension fetches a further component from MotherDuck.

## Build and qualify

Use an Apple Silicon Mac with current Xcode command line tools supporting C23, just and uv. The build downloads pinned Blood 0.0.23, DuckDB and renderer binaries and libarchive headers and verifies all archives before use. Run these commands from native/ in a checkout or in the extracted source. Choose an absolute disk-backed scratch location and an output directory.

~~~sh
mkdir -p "$HOME/Library/Caches/PondPilot/build-tmp" "$HOME/Downloads"
export TMPDIR="$HOME/Library/Caches/PondPilot/build-tmp"
output="$HOME/Downloads/pondpilot-macos-arm64.zip"
just package-macos "$output"
just test-macos "$output"
~~~

The package gate compiles the C and C++ adapters against the shipped dylib, runs database, export, loopback connector, AppKit host and Blood tests, then checks the release dependencies. The installed product gate uses an isolated home, exercises the real offscreen Metal renderer, checks import without SQL execution, restart, prototype migration, update, rollback and uninstall. Run it from a logged-in graphical session. It does not alter the general pasteboard or request Accessibility control of other apps.

The **Native macOS installer** GitHub Actions workflow runs only on manual dispatch. It builds in a clean Apple Silicon runner with a temporary home, no signing credentials and no artifact publication. It tests the installed app and bundled chart renderer. If the runner exposes no Metal device, the job verifies the window-open error, recovery of imported SQL and migration of a script-only workspace. The job summary identifies this case. Run `just test-macos` on a Mac with Metal to qualify offscreen rendering and CSV import. A failure with a detected GPU fails the job.

Before release, also verify a clean Mac without development tools, offline startup, Finder multi-open before and after launch, file drops, cancel and accept in each file panel, text and PNG paste in another app, light and dark appearance changes, VoiceOver reading and editing, input method composition, display scaling, keyboard focus, remote data and signing. These require separate runtime evidence.

The exact build source is in PondPilot.app/Contents/Resources/docs/native-source.tar.gz alongside VERSION, COMPONENTS.tsv and MACOS-ABI.tsv. License texts and the vendored resvg source are in Contents/Resources/licenses. Unpack the source into a fresh directory for a rebuild. The source archive and ZIP use stable ordering and metadata. Compiler, SDK and linker output can still vary.

On other hosts, run `uv run --offline --no-project python tests/macos-package.py --portable` from native/ to test the archive, metadata and installer against a disposable fixture. Inspect real Mach-O files with `bash tests/macos-link.sh --objects /path/to/libduckdb.dylib` and LLVM tools. These checks leave the Apple Silicon execution gate open.
