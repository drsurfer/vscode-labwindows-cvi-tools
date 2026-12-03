import * as fs from 'fs';
import * as path from 'path';
import { spawn } from 'child_process';
import * as vscode from 'vscode';
import { CviMacroContext, buildCviProcessEnv } from './cviMacroService';
import { ensureProjectBuildDirectory } from '../utils/pathUtils';
import { normalizeOutputText } from '../utils/textUtils';

/**
 * Options passed to {@link CviBuildStepService.executeStep} describing the build step phase,
 * shell commands to run, macro context, and output channels.
 */
export interface ExecuteStepOptions {
  stepType: 'custom' | 'pre' | 'post';
  actions: string[];
  context: CviMacroContext;
  outputChannel: vscode.OutputChannel;
  outputDir: string;
  traceChannel?: vscode.OutputChannel;
  conciseMode?: boolean;
}

/**
 * Generates and executes NI-compatible `BuildStep.bat` + step scripts (`customBuild.bat`,
 * `preBuild.bat`, `postBuild.bat`) with `%CVI...%` environment variables injected.
 */
export class CviBuildStepService {
  private activeChild?: any;
  private _abortRequested = false;

  /** Signals cancellation and terminates the active child `cmd.exe` process tree, if any. */
  cancel(): void {
    this._abortRequested = true;
    if (this.activeChild?.pid) {
      try {
        if (process.platform === 'win32') {
          spawn('taskkill', ['/pid', String(this.activeChild.pid), '/T', '/F']);
        } else {
          this.activeChild.kill('SIGTERM');
        }
      } catch { /* ignored */ }
    }
  }

  /**
   * Executes custom, pre-build, or post-build batch actions inside `options.outputDir`
   * after populating `%CVI...%` environment variables from `options.context`.
   */
  async executeStep(options: ExecuteStepOptions): Promise<boolean> {
    this._abortRequested = false;
    const { stepType, actions, context, outputChannel, outputDir, traceChannel, conciseMode = false } = options;
    const verboseChannel = traceChannel ?? outputChannel;
    const activeActions = (actions || [])
      .map((a) => String(a ?? '').trim())
      .filter((a) => a.length > 0 && !a.startsWith('rem ') && !a.startsWith('REM ') && !a.startsWith('::'));

    if (activeActions.length === 0) {
      return true;
    }

    const stepName = stepType === 'custom'
      ? 'customBuild'
      : stepType === 'pre'
        ? 'preBuild'
        : 'postBuild';

    const stepLabel = stepType === 'custom'
      ? 'Custom build actions'
      : stepType === 'pre'
        ? 'Pre-build actions'
        : 'Post-build actions';

    if (conciseMode) {
      outputChannel.appendLine(` ${stepLabel}:`);
      if (traceChannel && traceChannel !== outputChannel) {
        traceChannel.appendLine(`[CVI] Running ${stepLabel} for ${context.projectName} (${context.buildConfig})...`);
      }
    } else {
      verboseChannel.appendLine(`[CVI] Running ${stepLabel} for ${context.projectName} (${context.buildConfig})...`);
    }

    // Ensure output directory exists
    ensureProjectBuildDirectory(outputDir, context.projectPath);

    // 1. Generate runner script BuildStep.bat
    const runnerBatPath = path.join(outputDir, 'BuildStep.bat');
    const runnerLines = [
      '@call %1.bat > %1.out 2>&1',
      '@if %errorlevel% neq 0 (',
      '  @echo Build Step failed for %1',
      '  @exit /b %errorlevel%',
      ')',
      '@echo Build Step complete for %1',
      ''
    ];
    fs.writeFileSync(runnerBatPath, runnerLines.join('\r\n'), 'utf8');

    // 2. Generate per-step batch file <stepName>.bat
    const stepBatPath = path.join(outputDir, `${stepName}.bat`);
    const envVars = buildCviProcessEnv(context);

    const stepLines: string[] = [];
    for (const [key, val] of Object.entries(envVars)) {
      stepLines.push(`@set ${key}=${val}`);
    }
    stepLines.push('@pushd "%CVIPROJDIR%"');
    stepLines.push('@setlocal');
    stepLines.push('@set _some_build_step_failed=0');

    for (const action of actions) {
      const trimmed = String(action ?? '').trim();
      if (!trimmed) {
        continue;
      }
      stepLines.push(trimmed);
      stepLines.push('@if %errorlevel% neq 0 @set _some_build_step_failed=1');
    }

    stepLines.push('@endlocal');
    stepLines.push('@popd');
    stepLines.push('@exit /b %_some_build_step_failed%');
    stepLines.push('');

    fs.writeFileSync(stepBatPath, stepLines.join('\r\n'), 'utf8');

    // 3. Prepare .out file tracking
    const outFilePath = path.join(outputDir, `${stepName}.out`);
    try {
      if (fs.existsSync(outFilePath)) {
        fs.unlinkSync(outFilePath);
      }
    } catch { /* ignore */ }

    let outOffset = 0;
    let outLineBuffer = '';
    const appendConciseLines = (chunkText: string, flushRemainder = false): void => {
      outLineBuffer += chunkText;
      const lines = outLineBuffer.split('\n');
      outLineBuffer = flushRemainder ? '' : (lines.pop() ?? '');
      for (const rawLine of lines) {
        const cleanLine = rawLine.replace(/\r$/, '').trimEnd();
        if (cleanLine.trim().length > 0) {
          outputChannel.appendLine(`  ${cleanLine}`);
        }
      }
    };

    const drainOut = (flushRemainder = false): void => {
      if (fs.existsSync(outFilePath)) {
        try {
          const stat = fs.statSync(outFilePath);
          if (stat.size > outOffset) {
            const fd = fs.openSync(outFilePath, 'r');
            const buffer = Buffer.alloc(stat.size - outOffset);
            fs.readSync(fd, buffer, 0, buffer.length, outOffset);
            fs.closeSync(fd);
            outOffset = stat.size;
            const text = normalizeOutputText(buffer.toString('utf8'));
            if (conciseMode) {
              if (traceChannel && traceChannel !== outputChannel) {
                traceChannel.append(text);
              }
              appendConciseLines(text, false);
            } else {
              verboseChannel.append(text);
            }
          }
        } catch {
          // file might be locked temporarily by cmd.exe; retry on next interval
        }
      }
      if (flushRemainder && conciseMode && outLineBuffer.length > 0) {
        appendConciseLines('', true);
      }
    };

    const pollInterval = setInterval(() => drainOut(false), 100);

    // 4. Build process environment with all 17 CVI variables
    const env: NodeJS.ProcessEnv = {
      ...process.env,
      ...envVars
    };

    // 5. Execute runner BuildStep.bat with argument <stepName>
    return new Promise<boolean>((resolve) => {
      const child = spawn('cmd.exe', ['/d', '/c', 'BuildStep.bat', stepName], {
        cwd: outputDir,
        env,
        windowsHide: true
      });
      this.activeChild = child;

      child.stdout.on('data', (data: Buffer) => {
        if (!this._abortRequested) {
          if (!conciseMode) {
            verboseChannel.append(data.toString());
          } else if (traceChannel && traceChannel !== outputChannel) {
            traceChannel.append(data.toString());
          }
        }
      });

      child.stderr.on('data', (data: Buffer) => {
        if (!this._abortRequested) {
          if (!conciseMode) {
            verboseChannel.append(data.toString());
          } else if (traceChannel && traceChannel !== outputChannel) {
            traceChannel.append(data.toString());
          }
        }
      });

      child.on('error', (err) => {
        this.activeChild = undefined;
        clearInterval(pollInterval);
        drainOut(true);
        if (!this._abortRequested) {
          if (conciseMode) {
            outputChannel.appendLine(`  [X] Unable to execute ${stepLabel}: ${err.message}`);
            if (traceChannel && traceChannel !== outputChannel) {
              traceChannel.appendLine(`[X] Unable to execute ${stepLabel}: ${err.message}`);
            }
          } else {
            verboseChannel.appendLine(`[X] Unable to execute ${stepLabel}: ${err.message}`);
          }
        }
        resolve(false);
      });

      child.on('close', async (code: number | null) => {
        this.activeChild = undefined;
        clearInterval(pollInterval);
        for (let attempt = 0; attempt < 5; attempt++) {
          drainOut(attempt === 4);
          if (attempt < 4) {
            await new Promise((r) => setTimeout(r, 40));
          }
        }
        if (this._abortRequested) {
          resolve(false);
          return;
        }
        if (code === 0) {
          if (!conciseMode) {
            verboseChannel.appendLine(`[OK] ${stepLabel} completed successfully.`);
          } else if (traceChannel && traceChannel !== outputChannel) {
            traceChannel.appendLine(`[OK] ${stepLabel} completed successfully.`);
          }
          resolve(true);
        } else {
          if (conciseMode) {
            outputChannel.appendLine(`  [X] ${stepLabel} failed (exit code ${String(code)}).`);
            if (traceChannel && traceChannel !== outputChannel) {
              traceChannel.appendLine(`[X] ${stepLabel} failed with exit code ${String(code)}.`);
            }
          } else {
            verboseChannel.appendLine(`[X] ${stepLabel} failed with exit code ${String(code)}.`);
          }
          resolve(false);
        }
      });
    });
  }
}
