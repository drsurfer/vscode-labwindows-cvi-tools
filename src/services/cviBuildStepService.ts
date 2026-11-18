import * as fs from 'fs';
import * as path from 'path';
import { spawn } from 'child_process';
import * as vscode from 'vscode';
import { CviMacroContext, buildCviProcessEnv } from './cviMacroService';

export interface ExecuteStepOptions {
  stepType: 'custom' | 'pre' | 'post';
  actions: string[];
  context: CviMacroContext;
  outputChannel: vscode.OutputChannel;
  outputDir: string;
}

export class CviBuildStepService {
  async executeStep(options: ExecuteStepOptions): Promise<boolean> {
    const { stepType, actions, context, outputChannel, outputDir } = options;
    const activeActions = (actions || [])
      .map((a) => String(a ?? '').trim())
      .filter((a) => a.length > 0 && !a.startsWith('rem ') && !a.startsWith('REM ') && !a.startsWith('::'));

    if (activeActions.length === 0) {
      return true;
    }

    const stepLabel = stepType === 'custom'
      ? 'Custom build actions'
      : stepType === 'pre'
        ? 'Pre-build actions'
        : 'Post-build actions';

    outputChannel.appendLine(`[CVI] Running ${stepLabel} for ${context.projectName} (${context.buildConfig})...`);

    // Ensure output directory exists
    fs.mkdirSync(outputDir, { recursive: true });
    const batFilePath = path.join(outputDir, `build_step_${stepType}.bat`);

    // Generate batch script content verbatim without any string replacement
    const lines: string[] = [
      '@echo off',
      `rem LabWindows/CVI Tools — ${stepLabel}`,
      `cd /d "%~dp0"`,
      `cd /d "%CVIPROJDIR%"`
    ];

    for (const action of actions) {
      const trimmed = String(action ?? '').trim();
      if (!trimmed) {
        continue;
      }
      lines.push(trimmed);
      lines.push('if errorlevel 1 exit /b %errorlevel%');
    }

    lines.push('exit /b 0');
    lines.push('');

    fs.writeFileSync(batFilePath, lines.join('\r\n'), 'utf8');

    // Build process environment with all 16 CVI variables
    const env: NodeJS.ProcessEnv = {
      ...process.env,
      ...buildCviProcessEnv(context)
    };

    // Execute via cmd.exe with CWD set to CVIPROJDIR and injected environment
    return new Promise<boolean>((resolve) => {
      const child = spawn('cmd.exe', ['/d', '/c', 'call', batFilePath], {
        cwd: context.projectDir,
        env,
        windowsHide: true
      });

      child.stdout.on('data', (data: Buffer) => {
        outputChannel.append(data.toString());
      });

      child.stderr.on('data', (data: Buffer) => {
        outputChannel.append(data.toString());
      });

      child.on('error', (err) => {
        outputChannel.appendLine(`[X] Unable to execute ${stepLabel}: ${err.message}`);
        resolve(false);
      });

      child.on('close', (code) => {
        if (code === 0) {
          outputChannel.appendLine(`[OK] ${stepLabel} completed successfully.`);
          resolve(true);
        } else {
          outputChannel.appendLine(`[X] ${stepLabel} failed with exit code ${String(code)}.`);
          resolve(false);
        }
      });
    });
  }
}
