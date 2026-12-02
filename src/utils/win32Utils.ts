import * as cp from 'child_process';
import * as fs from 'fs';
import * as path from 'path';
import * as vscode from 'vscode';

const pathExecutableCache = new Map<string, { pathEnv: string; result: string | undefined }>();

/**
 * Searches the Windows system PATH for an executable without spawning a subprocess.
 * Resolves extensions using PATHEXT when no extension is provided, normalizes with path.win32,
 * and validates existence on disk.
 */
export function findExecutableOnPath(executableName: string): string | undefined {
  const pathEnv = process.env.PATH ?? process.env.Path ?? '';
  const cacheKey = executableName.toLowerCase();
  const cached = pathExecutableCache.get(cacheKey);
  if (cached && cached.pathEnv === pathEnv && (!cached.result || fs.existsSync(cached.result))) {
    return cached.result;
  }

  const hasExt = path.win32.extname(executableName).length > 0;
  const pathExts = hasExt
    ? ['']
    : (process.env.PATHEXT ?? '.COM;.EXE;.BAT;.CMD')
        .split(';')
        .map((ext) => ext.trim())
        .filter(Boolean);

  let found: string | undefined;
  const entries = pathEnv.split(path.win32.delimiter);
  for (const rawDir of entries) {
    const dir = rawDir.trim().replace(/^"(.*)"$/, '$1');
    if (!dir) {
      continue;
    }
    for (const ext of pathExts) {
      const candidate = path.win32.normalize(path.win32.join(dir, `${executableName}${ext}`));
      try {
        if (fs.existsSync(candidate) && fs.statSync(candidate).isFile()) {
          found = candidate;
          break;
        }
      } catch {
        // Ignore inaccessible PATH entries
      }
    }
    if (found) {
      break;
    }
  }

  pathExecutableCache.set(cacheKey, { pathEnv, result: found });
  return found;
}

/**
 * Returns the default local WinGet Packages directory on Windows.
 */
export function getWinGetPackagesDirectory(): string {
  const localAppData = process.env.LOCALAPPDATA
    || (process.env.USERPROFILE ? path.win32.join(process.env.USERPROFILE, 'AppData', 'Local') : 'C:\\Users\\Default\\AppData\\Local');
  return path.win32.join(localAppData, 'Microsoft', 'WinGet', 'Packages');
}

/**
 * Searches the WinGet Packages directory for a specific binary matching folder name patterns and subpaths.
 */
export function findExecutableInWinGetPackages(
  executableName: string,
  folderPattern: RegExp,
  subdirectories: string[] = ['']
): string | undefined {
  const packagesDir = getWinGetPackagesDirectory();
  if (!fs.existsSync(packagesDir)) {
    return undefined;
  }
  try {
    const entries = fs.readdirSync(packagesDir, { withFileTypes: true });
    for (const entry of entries) {
      if (entry.isDirectory() && folderPattern.test(entry.name)) {
        for (const sub of subdirectories) {
          const candidate = sub
            ? path.win32.join(packagesDir, entry.name, sub, executableName)
            : path.win32.join(packagesDir, entry.name, executableName);
          const normalized = path.win32.normalize(candidate);
          if (fs.existsSync(normalized)) {
            return normalized;
          }
        }
      }
    }
  } catch {
    // Ignore directory access errors
  }
  return undefined;
}

export interface WinGetExecutionResult {
  success: boolean;
  exitCode: number | null;
  errorMessage?: string;
}

/**
 * Executes a winget command directly via child_process.spawn without any intermediate shell.
 * Streams stdout and stderr to the output channel in real time.
 */
export function executeWinGetCommand(
  args: string[],
  output: vscode.OutputChannel,
  options?: { timeoutMs?: number; progress?: vscode.Progress<{ message?: string }> }
): Promise<WinGetExecutionResult> {
  return new Promise((resolve) => {
    const wingetExe = findExecutableOnPath('winget.exe')
      || (process.env.LOCALAPPDATA
          ? path.win32.join(process.env.LOCALAPPDATA, 'Microsoft', 'WindowsApps', 'winget.exe')
          : undefined);

    if (!wingetExe || !fs.existsSync(wingetExe)) {
      output.appendLine('[WinGet] Error: winget.exe was not found on this system.');
      return resolve({
        success: false,
        exitCode: -1,
        errorMessage: 'winget.exe was not found on this system.'
      });
    }

    output.appendLine(`[WinGet] Executing: "${wingetExe}" ${args.join(' ')}`);

    let timedOut = false;
    let timer: NodeJS.Timeout | undefined;
    const timeoutMs = options?.timeoutMs ?? 300000; // Default 5 minutes timeout

    const proc = cp.spawn(wingetExe, args, {
      windowsHide: true,
      stdio: ['ignore', 'pipe', 'pipe']
    });

    if (timeoutMs > 0) {
      timer = setTimeout(() => {
        timedOut = true;
        try {
          proc.kill();
        } catch {
          // Ignore kill error
        }
      }, timeoutMs);
    }

    proc.stdout?.on('data', (data: Buffer) => {
      const text = data.toString('utf8');
      output.append(text);
      if (options?.progress) {
        const lastLine = text.trim().split(/\r?\n/).pop();
        if (lastLine && lastLine.length > 2) {
          options.progress.report({ message: lastLine });
        }
      }
    });

    proc.stderr?.on('data', (data: Buffer) => {
      output.append(data.toString('utf8'));
    });

    proc.on('error', (err: Error) => {
      if (timer) clearTimeout(timer);
      output.appendLine(`[WinGet] Process invocation error: ${err.message}`);
      resolve({
        success: false,
        exitCode: -1,
        errorMessage: err.message
      });
    });

    proc.on('close', (code: number | null) => {
      if (timer) clearTimeout(timer);
      if (timedOut) {
        output.appendLine(`[WinGet] Process timed out after ${timeoutMs} ms.`);
        resolve({
          success: false,
          exitCode: -1,
          errorMessage: 'Operation timed out.'
        });
      } else {
        const success = code === 0;
        output.appendLine(`[WinGet] Process finished with exit code ${code}.`);
        resolve({
          success,
          exitCode: code
        });
      }
    });
  });
}

/**
 * Downloads a binary archive using standard global fetch and extracts it using Windows built-in tar.exe.
 * Completely eliminates any dependency on PowerShell or external unzip tools.
 */
export async function downloadAndExtractZipNative(
  url: string,
  destinationDir: string,
  output: vscode.OutputChannel,
  options?: { targetFile?: string }
): Promise<boolean> {
  const systemRoot = process.env.SystemRoot || 'C:\\Windows';
  const tarExe = path.win32.join(systemRoot, 'System32', 'tar.exe');
  if (!fs.existsSync(tarExe)) {
    output.appendLine(`[Archive Extractor] Error: System utility tar.exe not found at ${tarExe}.`);
    return false;
  }

  const tempZipPath = path.win32.join(destinationDir, `archive_${Date.now()}.zip`);
  try {
    fs.mkdirSync(destinationDir, { recursive: true });
    output.appendLine(`[Archive Extractor] Downloading archive from ${url}...`);

    const response = await fetch(url);
    if (!response.ok) {
      output.appendLine(`[Archive Extractor] HTTP error ${response.status} (${response.statusText}) during download.`);
      return false;
    }

    const arrayBuffer = await response.arrayBuffer();
    const buffer = Buffer.from(arrayBuffer);
    fs.writeFileSync(tempZipPath, buffer);
    output.appendLine(`[Archive Extractor] Downloaded ${buffer.length} bytes. Unpacking with ${tarExe}...`);

    const extractResult = cp.spawnSync(tarExe, ['-xf', tempZipPath, '-C', destinationDir], {
      windowsHide: true,
      encoding: 'utf8',
      timeout: 30000
    });

    if (extractResult.status !== 0) {
      output.appendLine(`[Archive Extractor] Extraction failed: ${extractResult.stderr || extractResult.stdout}`);
      return false;
    }

    output.appendLine(`[Archive Extractor] Archive extracted successfully into ${destinationDir}.`);
    if (options?.targetFile) {
      return fs.existsSync(options.targetFile);
    }
    return true;
  } catch (err: any) {
    output.appendLine(`[Archive Extractor] Unexpected download/extraction error: ${err?.message || err}`);
    return false;
  } finally {
    try {
      if (fs.existsSync(tempZipPath)) {
        fs.unlinkSync(tempZipPath);
      }
    } catch {
      // Ignore cleanup error
    }
  }
}
