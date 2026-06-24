# Keep Last Commit Message

`keep-last-commit-message` is a VS Code extension written in TypeScript that keeps the last Source Control commit message available for reuse in the current workspace.

## What it does

- Reads and writes the last saved message through `ExtensionContext.workspaceState`
- Restores the message only when the Source Control input is empty
- Shares one saved message across all Git repositories in the same workspace
- Avoids restoring while Git is in special states such as merge, rebase, or cherry-pick
- Updates the saved message from the latest commit returned by `repository.log({ maxEntries: 1 })`

## Settings

- `keepLastCommitMessage.enabled`
- `keepLastCommitMessage.restoreOnStartup`
- `keepLastCommitMessage.restoreAfterCommit`

## Run locally

1. Open this folder in VS Code.
2. Run `npm install`.
3. Run `npm run compile`.
4. Press `F5` to launch a new Extension Development Host window.
5. Open a Git workspace in the development host and use Source Control commits to verify the behavior.
