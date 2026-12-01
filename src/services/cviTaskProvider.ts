import * as vscode from 'vscode';
import { CviBuildService } from './cviBuildService';
import { CviWorkspaceService } from './cviWorkspaceService';

export interface CviTaskDefinition extends vscode.TaskDefinition {
  type: 'cvi';
  action: 'compileFile' | 'build' | 'rebuild';
  file?: string;
  project?: string;
  configuration?: string;
  projectOnly?: boolean;
}

export class CviTaskProvider implements vscode.TaskProvider {
  public static readonly taskType = 'cvi';

  constructor(
    private readonly workspaces: CviWorkspaceService,
    private readonly builds: CviBuildService
  ) {}

  provideTasks(): vscode.Task[] {
    return [
      this.createTask(
        { type: 'cvi', action: 'compileFile' },
        'Compile Active File',
        'Compile the currently active .c file with active CVI project defines and configuration'
      ),
      this.createTask(
        { type: 'cvi', action: 'build' },
        'Build Active Project',
        'Build active CVI project and dependencies'
      ),
      this.createTask(
        { type: 'cvi', action: 'rebuild' },
        'Rebuild Active Project',
        'Clean and rebuild active CVI project and dependencies'
      )
    ];
  }

  resolveTask(task: vscode.Task): vscode.Task | undefined {
    const def = task.definition as Partial<CviTaskDefinition>;
    if (def?.type !== CviTaskProvider.taskType) {
      return undefined;
    }
    const normalized: CviTaskDefinition = {
      type: 'cvi',
      action: def.action === 'rebuild' || def.action === 'compileFile' ? def.action : 'build',
      file: def.file,
      project: def.project,
      configuration: def.configuration,
      projectOnly: def.projectOnly
    };
    return this.createTask(normalized, task.name || normalized.action, task.detail);
  }

  private createTask(definition: CviTaskDefinition, label: string, detail?: string): vscode.Task {
    const execution = new vscode.CustomExecution(async () => {
      const writeEmitter = new vscode.EventEmitter<string>();
      const closeEmitter = new vscode.EventEmitter<number>();

      const pty: vscode.Pseudoterminal = {
        onDidWrite: writeEmitter.event,
        onDidClose: closeEmitter.event,
        open: async () => {
          const printBlock = (text: string): void => {
            if (!text) return;
            writeEmitter.fire(text.replace(/\r?\n/g, '\r\n') + '\r\n');
          };

          try {
            if (definition.action === 'compileFile') {
              const rawFile = definition.file?.trim();
              const activeFile = vscode.window.activeTextEditor?.document.uri.scheme === 'file'
                ? vscode.window.activeTextEditor.document.uri.fsPath
                : '';
              const resolvedFile = rawFile ? this.workspaces.resolveInputPath(rawFile) : activeFile;
              if (!resolvedFile) {
                printBlock('[X] No C source file specified and no active editor file open.');
                closeEmitter.fire(1);
                return;
              }
              const doc = vscode.workspace.textDocuments.find(
                (d) => d.uri.scheme === 'file' && d.uri.fsPath.toLowerCase() === resolvedFile.toLowerCase()
              );
              if (doc?.isDirty) {
                await doc.save();
              }
              const ref = definition.project
                ? this.workspaces.resolveProjectRef(definition.project)
                : this.workspaces.findProjectOwningFile(resolvedFile) ?? this.workspaces.activeProjectRef;
              const result = await this.builds.compileFileStructured(resolvedFile, ref, {
                silent: true,
                configOverride: definition.configuration
              });
              printBlock(result.output);
              closeEmitter.fire(result.exitCode);
              return;
            }

            const ref = definition.project
              ? this.workspaces.resolveProjectRef(definition.project)
              : this.workspaces.activeProjectRef;
            const result = await this.builds.buildStructured(
              definition.action === 'rebuild',
              ref,
              Boolean(definition.projectOnly),
              {
                silent: true,
                configOverride: definition.configuration
              }
            );
            printBlock(result.output);
            closeEmitter.fire(result.exitCode);
          } catch (err: any) {
            printBlock(`[X] CVI task error: ${err?.message || err}`);
            closeEmitter.fire(1);
          }
        },
        close: () => {}
      };
      return pty;
    });

    const task = new vscode.Task(
      definition,
      vscode.TaskScope.Workspace,
      label,
      'LabWindows/CVI',
      execution,
      '$gcc'
    );
    task.group = definition.action === 'rebuild' ? vscode.TaskGroup.Rebuild : vscode.TaskGroup.Build;
    if (detail) {
      task.detail = detail;
    }
    return task;
  }
}
