import * as fs from 'node:fs/promises';
import * as path from 'node:path';
import * as vscode from 'vscode';

const STORAGE_KEY = 'keepLastCommitMessage.lastCommitMessage';
const RESTORE_AFTER_COMMIT_DELAY_MS = 150;
const SPECIAL_GIT_MARKERS = [
  'MERGE_HEAD',
  'REBASE_HEAD',
  'CHERRY_PICK_HEAD',
  'REVERT_HEAD',
  'rebase-merge',
  'rebase-apply',
  'sequencer'
];

interface GitExtension {
  readonly enabled: boolean;
  getAPI(version: 1): GitApi;
}

interface GitApi {
  readonly repositories: Repository[];
  readonly onDidOpenRepository: vscode.Event<Repository>;
}

interface Repository {
  readonly rootUri: vscode.Uri;
  readonly inputBox: vscode.SourceControlInputBox;
  readonly state: RepositoryState;
  readonly onDidCommit: vscode.Event<void>;
  log(options?: LogOptions): Promise<Commit[]>;
}

interface RepositoryState {
  readonly rebaseCommit?: Commit;
}

interface LogOptions {
  readonly maxEntries?: number;
}

interface Commit {
  readonly message?: string;
  readonly parents?: string[];
}

interface ExtensionConfiguration {
  readonly enabled: boolean;
  readonly restoreOnStartup: boolean;
  readonly restoreAfterCommit: boolean;
}

export async function activate(context: vscode.ExtensionContext): Promise<void> {
  const controller = new KeepLastCommitMessageController(context);
  context.subscriptions.push(controller);
  await controller.activate();
}

export function deactivate(): void {}

class KeepLastCommitMessageController implements vscode.Disposable {
  private readonly disposables: vscode.Disposable[] = [];
  private readonly attachedRepositories = new WeakSet<Repository>();

  private gitApi?: GitApi;
  private cachedLastCommitMessage: string | null | undefined;
  private initializingGit = false;

  constructor(private readonly context: vscode.ExtensionContext) {}

  async activate(): Promise<void> {
    this.disposables.push(
      vscode.extensions.onDidChange(() => {
        void this.initializeGitIntegration();
      })
    );

    await this.initializeGitIntegration();
  }

  dispose(): void {
    vscode.Disposable.from(...this.disposables).dispose();
  }

  private async initializeGitIntegration(): Promise<void> {
    if (this.gitApi || this.initializingGit) {
      return;
    }

    this.initializingGit = true;

    try {
      const gitApi = await getGitApi();
      if (!gitApi) {
        return;
      }

      this.gitApi = gitApi;
      this.disposables.push(
        gitApi.onDidOpenRepository((repository) => {
          this.attachRepository(repository);

          const configuration = this.getConfiguration();
          if (configuration.enabled && configuration.restoreOnStartup) {
            void this.restoreMessageInRepositoryFromState(repository);
          }
        })
      );

      for (const repository of gitApi.repositories) {
        this.attachRepository(repository);
      }

      const configuration = this.getConfiguration();
      if (configuration.enabled && configuration.restoreOnStartup) {
        await this.restoreMessageInRepositories(gitApi.repositories);
      }
    } catch (error) {
      console.warn('[keep-last-commit-message] Failed to initialize Git integration.', error);
    } finally {
      this.initializingGit = false;
    }
  }

  private attachRepository(repository: Repository): void {
    if (this.attachedRepositories.has(repository)) {
      return;
    }

    this.attachedRepositories.add(repository);
    this.disposables.push(
      repository.onDidCommit(() => {
        void this.handleRepositoryCommit(repository);
      })
    );
  }

  private async handleRepositoryCommit(repository: Repository): Promise<void> {
    const configuration = this.getConfiguration();
    if (!configuration.enabled) {
      return;
    }

    if (await isRepositoryInSpecialState(repository)) {
      return;
    }

    const latestReflogAction = await readLatestHeadReflogAction(repository);
    if (isSpecialReflogAction(latestReflogAction)) {
      return;
    }

    const lastCommit = await getLastCommit(repository);
    if (!lastCommit) {
      return;
    }

    if (Array.isArray(lastCommit.parents) && lastCommit.parents.length > 1) {
      return;
    }

    const lastCommitMessage = normalizeCommitMessage(lastCommit.message);
    if (!lastCommitMessage) {
      return;
    }

    await this.saveLastCommitMessage(lastCommitMessage);

    if (!configuration.restoreAfterCommit) {
      return;
    }

    setTimeout(() => {
      const latestConfiguration = this.getConfiguration();
      if (!latestConfiguration.enabled || !latestConfiguration.restoreAfterCommit) {
        return;
      }

      void this.restoreMessageInRepositories(this.getRepositories());
    }, RESTORE_AFTER_COMMIT_DELAY_MS);
  }

  private getRepositories(): readonly Repository[] {
    return this.gitApi?.repositories ?? [];
  }

  private getConfiguration(): ExtensionConfiguration {
    const configuration = vscode.workspace.getConfiguration('keepLastCommitMessage');
    return {
      enabled: configuration.get<boolean>('enabled', true),
      restoreOnStartup: configuration.get<boolean>('restoreOnStartup', true),
      restoreAfterCommit: configuration.get<boolean>('restoreAfterCommit', true)
    };
  }

  private readSavedMessage(): string | undefined {
    if (this.cachedLastCommitMessage !== undefined) {
      return this.cachedLastCommitMessage ?? undefined;
    }

    const storedMessage = this.context.workspaceState.get<string>(STORAGE_KEY);
    const normalizedMessage = normalizeCommitMessage(storedMessage);
    this.cachedLastCommitMessage = normalizedMessage ?? null;
    return normalizedMessage;
  }

  private async saveLastCommitMessage(message: string): Promise<void> {
    const normalizedMessage = normalizeCommitMessage(message);
    if (!normalizedMessage) {
      return;
    }

    this.cachedLastCommitMessage = normalizedMessage;
    await this.context.workspaceState.update(STORAGE_KEY, normalizedMessage);
  }

  private async restoreMessageInRepositories(repositories: readonly Repository[]): Promise<number> {
    const savedMessage = this.readSavedMessage();
    if (!savedMessage) {
      return 0;
    }

    let restoredCount = 0;

    for (const repository of repositories) {
      if (await restoreMessageInRepository(repository, savedMessage)) {
        restoredCount += 1;
      }
    }

    return restoredCount;
  }

  private async restoreMessageInRepositoryFromState(repository: Repository): Promise<boolean> {
    const savedMessage = this.readSavedMessage();
    if (!savedMessage) {
      return false;
    }

    return restoreMessageInRepository(repository, savedMessage);
  }
}

async function getGitApi(): Promise<GitApi | undefined> {
  const gitExtension = vscode.extensions.getExtension<GitExtension>('vscode.git');
  if (!gitExtension) {
    return undefined;
  }

  try {
    if (!gitExtension.isActive) {
      await gitExtension.activate();
    }
  } catch (error) {
    console.warn('[keep-last-commit-message] Failed to activate the built-in Git extension.', error);
    return undefined;
  }

  const gitExports = gitExtension.exports;
  if (!gitExports?.enabled) {
    return undefined;
  }

  return gitExports.getAPI(1);
}

async function getLastCommit(repository: Repository): Promise<Commit | undefined> {
  try {
    const commits = await repository.log({ maxEntries: 1 });
    return commits[0];
  } catch (error) {
    console.warn(
      `[keep-last-commit-message] Failed to read the latest commit for ${repository.rootUri.fsPath}.`,
      error
    );
    return undefined;
  }
}

function normalizeCommitMessage(message: string | undefined): string | undefined {
  if (typeof message !== 'string') {
    return undefined;
  }

  return message.trim().length > 0 ? message : undefined;
}

async function restoreMessageInRepository(repository: Repository, message: string): Promise<boolean> {
  if (!normalizeCommitMessage(message)) {
    return false;
  }

  if (repository.inputBox.value.length > 0) {
    return false;
  }

  if (await isRepositoryInSpecialState(repository)) {
    return false;
  }

  repository.inputBox.value = message;
  return true;
}

async function isRepositoryInSpecialState(repository: Repository): Promise<boolean> {
  if (repository.state.rebaseCommit) {
    return true;
  }

  const gitDirectory = await resolveGitDirectory(repository);
  if (!gitDirectory) {
    return false;
  }

  for (const marker of SPECIAL_GIT_MARKERS) {
    if (await pathExists(path.join(gitDirectory, marker))) {
      return true;
    }
  }

  return false;
}

async function resolveGitDirectory(repository: Repository): Promise<string | undefined> {
  const dotGitPath = path.join(repository.rootUri.fsPath, '.git');

  try {
    const dotGitStats = await fs.stat(dotGitPath);
    if (dotGitStats.isDirectory()) {
      return dotGitPath;
    }

    if (!dotGitStats.isFile()) {
      return undefined;
    }
  } catch {
    return undefined;
  }

  try {
    const dotGitFileContents = await fs.readFile(dotGitPath, 'utf8');
    const match = /^gitdir:\s*(.+)\s*$/im.exec(dotGitFileContents);
    if (!match) {
      return undefined;
    }

    const gitDirectory = match[1].trim();
    return path.isAbsolute(gitDirectory)
      ? path.normalize(gitDirectory)
      : path.resolve(path.dirname(dotGitPath), gitDirectory);
  } catch {
    return undefined;
  }
}

async function readLatestHeadReflogAction(repository: Repository): Promise<string | undefined> {
  const gitDirectory = await resolveGitDirectory(repository);
  if (!gitDirectory) {
    return undefined;
  }

  try {
    const reflogContents = await fs.readFile(path.join(gitDirectory, 'logs', 'HEAD'), 'utf8');
    const reflogLines = reflogContents.split(/\r?\n/).filter((line) => line.length > 0);
    const latestLine = reflogLines.at(-1);
    if (!latestLine) {
      return undefined;
    }

    const tabIndex = latestLine.indexOf('\t');
    if (tabIndex < 0) {
      return undefined;
    }

    const action = latestLine.slice(tabIndex + 1).trim();
    return action.length > 0 ? action : undefined;
  } catch {
    return undefined;
  }
}

function isSpecialReflogAction(action: string | undefined): boolean {
  if (!action) {
    return false;
  }

  const normalizedAction = action.toLowerCase();
  return (
    normalizedAction.includes('(amend)') ||
    normalizedAction.includes('(merge)') ||
    normalizedAction.includes('cherry-pick') ||
    normalizedAction.startsWith('rebase') ||
    normalizedAction.startsWith('revert') ||
    normalizedAction.includes('(squash)')
  );
}

async function pathExists(targetPath: string): Promise<boolean> {
  try {
    await fs.access(targetPath);
    return true;
  } catch {
    return false;
  }
}
