import * as fs from 'fs';
import * as path from 'path';
import { spawn } from 'child_process';
import * as vscode from 'vscode';
import { CviMacroContext, buildCviProcessEnv } from './cviMacroService';
import { normalizeOutputText } from '../utils/textUtils';

export interface ExecuteStepOptions {
  stepType: 'custom' | 'pre' | 'post';
  actions: string[];
  context: CviMacroContext;
  outputChannel: vscode.OutputChannel;
  outputDir: string;
}

export class CviBuildStepService {
  private activeChild?: any;
  private _abortRequested = false;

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

  async executeStep(options: ExecuteStepOptions): Promise<boolean> {
    this._abortRequested = false;
    const { stepType, actions, context, outputChannel, outputDir } = options;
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

    outputChannel.appendLine(`[CVI] Running ${stepLabel} for ${context.projectName} (${context.buildConfig})...`);

    // Ensure output directory exists
    fs.mkdirSync(outputDir, { recursive: true });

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
    const drainOut = (): void => {
      if (!fs.existsSync(outFilePath)) {
        return;
      }
      try {
        const stat = fs.statSync(outFilePath);
        if (stat.size > outOffset) {
          const fd = fs.openSync(outFilePath, 'r');
          const buffer = Buffer.alloc(stat.size - outOffset);
          fs.readSync(fd, buffer, 0, buffer.length, outOffset);
          fs.closeSync(fd);
          outOffset = stat.size;
          outputChannel.append(normalizeOutputText(buffer.toString('utf8')));
        }
      } catch {
        // file might be locked temporarily by cmd.exe; retry on next interval
      }
    };

    const pollInterval = setInterval(drainOut, 100);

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
          outputChannel.append(data.toString());
        }
      });

      child.stderr.on('data', (data: Buffer) => {
        if (!this._abortRequested) {
          outputChannel.append(data.toString());
        }
      });

      child.on('error', (err) => {
        this.activeChild = undefined;
        clearInterval(pollInterval);
        drainOut();
        if (!this._abortRequested) {
          outputChannel.appendLine(`[X] Unable to execute ${stepLabel}: ${err.message}`);
        }
        resolve(false);
      });

      child.on('close', async (code: number | null) => {
        this.activeChild = undefined;
        clearInterval(pollInterval);
        for (let attempt = 0; attempt < 5; attempt++) {
          drainOut();
          if (attempt < 4) {
            await new Promise((r) => setTimeout(r, 40));
          }
        }
        if (this._abortRequested) {
          resolve(false);
          return;
        }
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
