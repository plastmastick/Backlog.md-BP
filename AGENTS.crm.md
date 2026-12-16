# CRM Fork Addendum

## Document the Extensions

- Update [CRM-EXTENSIONS.md](CRM-EXTENSIONS.md) whenever an extension is added, changed, or removed. Describe its purpose, supported behavior and requirements, and the source files and tests that implement it.
- Document only the extensions and their public interfaces. Do not copy data from any project that uses the tool: task numbers or titles, repository names or URLs, branch names, absolute paths, people, settings with real project values, logs, or Markdown content. Use synthetic data when an example is necessary. Relative paths to this fork's implementation and public configuration keys are appropriate.
- Keep work tracking in the originating project. Do not add its cards to this fork or copy their identifiers into commits, pull requests, or release notes. Use descriptive subjects without external task identifiers.
- Apply the same rule to build inputs and release notes. Do not bundle worktrees, project boards, workspace settings, or credentials in a release.

## Number and Publish Releases

- Display versions as `<upstream-version>-С<revision>`, where `С` is Cyrillic (U+0421) and the revision is a positive integer. For example, `1.57.4-С1` is the first extension release on base `1.57.4`; `1.57.4-С2` is the next one on that base. Restart at `1` when the upstream base changes. Never reuse a released version or move its tag.
- For new GitHub releases, use only the displayed version as the title (for example, `1.57.4-С8`), without the `WorkCRM` prefix. Do not rename published releases.
- Keep `package.json`'s `version` at the upstream base, and set `backlogForkSuffix` to the corresponding `С` and revision. The displayed fork version is not an npm SemVer version. Use an ASCII GitHub tag `workcrm-<upstream-version>-c<revision>`; do not use a `v` tag or invoke the upstream npm release workflow.
- Release from a verified commit in the fork's `main`. Run the packaging smoke check and attach the standalone Windows x64 binary as `backlog-windows-x64.exe`. Verify that the exact public download works without credentials and matches the local SHA-256. A direct download URL is specific to its tag; removing the asset breaks consumers pinned to that URL.
