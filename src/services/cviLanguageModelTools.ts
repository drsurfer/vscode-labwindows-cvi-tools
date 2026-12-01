import * as path from 'path';
import * as vscode from 'vscode';
import { CviBuildService } from './cviBuildService';
import { CviWorkspaceService } from './cviWorkspaceService';

export interface CompileFileToolInput {
  filePath?: string;
  projectPath?: string;
  configuration?: string;
}

export interface BuildProjectToolInput {
  projectPath?: string;
  configuration?: string;
  rebuild?: boolean;
  projectOnly?: boolean;
}

export interface GetToolchainInfoToolInput {
  projectPath?: string;
  configuration?: string;
}

function asJsonToolResult(payload: unknown): vscode.LanguageModelToolResult {
  return new vscode.LanguageModelToolResult([
    new vscode.LanguageModelTextPart(JSON.stringify(payload, null, 2))
  ]);
}

async function saveMatchingOpenDocuments(targetPath?: string): Promise<void> {
  const normTarget = targetPath ? path.normalize(targetPath).toLowerCase() : undefined;
  for (const doc of vscode.workspace.textDocuments) {
    if (!doc.isDirty || doc.uri.scheme !== 'file') {
      continue;
    }
    const normDoc = path.normalize(doc.uri.fsPath).toLowerCase();
    if (normTarget) {
      if (normDoc === normTarget || /\.(h|hh|hpp|inc|prj)$/i.test(normDoc)) {
        await doc.save();
      }
    } else if (/\.(c|h|hh|hpp|inc|uir|rc|prj|cws)$/i.test(normDoc)) {
      await doc.save();
    }
  }
}

export function registerCviLanguageModelTools(
  context: vscode.ExtensionContext,
  workspaces: CviWorkspaceService,
  builds: CviBuildService
): vscode.Disposable[] {
  const lmAny = (vscode as any).lm;
  if (!lmAny || typeof lmAny.registerTool !== 'function') {
    return [];
  }

  const compileFileTool: vscode.LanguageModelTool<CompileFileToolInput> = {
    prepareInvocation(options) {
      const targetName = options.input?.filePath ? path.basename(options.input.filePath) : 'active C file';
      return {
        invocationMessage: `Compiling CVI file (${targetName})...`
      };
    },
    async invoke(options) {
      const rawFile = options.input?.filePath?.trim();
      let resolvedFile = rawFile
        ? workspaces.resolveInputPath(rawFile)
        : vscode.window.activeTextEditor?.document.uri.scheme === 'file'
          ? vscode.window.activeTextEditor.document.uri.fsPath
          : '';

      if (!resolvedFile) {
        return asJsonToolResult({
          success: false,
          exitCode: 1,
          error: 'No C source file path was specified and no file is currently open in the editor.'
        });
      }

      await saveMatchingOpenDocuments(resolvedFile);
      const projectRef = options.input?.projectPath?.trim()
        ? workspaces.resolveProjectRef(options.input.projectPath.trim())
        : workspaces.findProjectOwningFile(resolvedFile) ?? workspaces.activeProjectRef;

      const result = await builds.compileFileStructured(resolvedFile, projectRef, {
        silent: true,
        configOverride: options.input?.configuration
      });
      return asJsonToolResult(result);
    }
  };

  const buildProjectTool: vscode.LanguageModelTool<BuildProjectToolInput> = {
    prepareInvocation(options) {
      const targetName = options.input?.projectPath || workspaces.activeProjectRef?.name || 'active CVI project';
      return {
        invocationMessage: `${options.input?.rebuild ? 'Rebuilding' : 'Building'} CVI project (${targetName})...`
      };
    },
    async invoke(options) {
      await saveMatchingOpenDocuments();
      const projectRef = options.input?.projectPath?.trim()
        ? workspaces.resolveProjectRef(options.input.projectPath.trim())
        : workspaces.activeProjectRef;

      const result = await builds.buildStructured(
        Boolean(options.input?.rebuild),
        projectRef,
        Boolean(options.input?.projectOnly),
        {
          silent: true,
          configOverride: options.input?.configuration
        }
      );
      return asJsonToolResult(result);
    }
  };

  const getToolchainInfoTool: vscode.LanguageModelTool<GetToolchainInfoToolInput> = {
    prepareInvocation() {
      return {
        invocationMessage: 'Reading resolved LabWindows/CVI toolchain and build configuration...'
      };
    },
    async invoke(options) {
      const projectRef = options.input?.projectPath?.trim()
        ? workspaces.resolveProjectRef(options.input.projectPath.trim())
        : workspaces.activeProjectRef;

      const info = builds.getSanitizedToolchainInfo(
        projectRef,
        options.input?.configuration,
        context.extensionPath
      );
      return asJsonToolResult(info);
    }
  };

  return [
    lmAny.registerTool('cvi_compile_file', compileFileTool),
    lmAny.registerTool('cvi_build_project', buildProjectTool),
    lmAny.registerTool('cvi_get_toolchain_info', getToolchainInfoTool)
  ];
}
