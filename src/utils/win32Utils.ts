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

export interface WindowsRegionalFormatConfig {
  localeName?: string;
  shortDate?: string;
  timeFormat?: string;
  amDesignator?: string;
  pmDesignator?: string;
}

let cachedRegionalFormatConfig: WindowsRegionalFormatConfig | null | undefined;

/**
 * Queries Windows user regional formatting settings (`HKCU\Control Panel\International`) once per session
 * so timestamps stay aligned with Windows settings even when the VS Code UI language differs.
 */
export function getWindowsRegionalFormatConfig(): WindowsRegionalFormatConfig | undefined {
  if (cachedRegionalFormatConfig !== undefined) {
    return cachedRegionalFormatConfig ?? undefined;
  }
  if (process.platform !== 'win32') {
    cachedRegionalFormatConfig = null;
    return undefined;
  }
  try {
    const res = cp.spawnSync('reg', ['query', 'HKCU\\Control Panel\\International'], {
      encoding: 'utf8',
      windowsHide: true,
      timeout: 1500
    });
    if (res.status !== 0 || !res.stdout) {
      cachedRegionalFormatConfig = null;
      return undefined;
    }
    const map = new Map<string, string>();
    for (const rawLine of res.stdout.split(/\r?\n/)) {
      const match = rawLine.match(/^\s*([^\s]+)\s+REG_[A-Z_]+\s*(.*)$/);
      if (match) {
        map.set(match[1], match[2].replace(/\r$/, ''));
      }
    }
    const cfg: WindowsRegionalFormatConfig = {
      localeName: map.get('LocaleName')?.trim() || undefined,
      shortDate: map.get('sShortDate')?.trim() || undefined,
      timeFormat: map.get('sTimeFormat')?.trim() || undefined,
      amDesignator: map.get('s1159'),
      pmDesignator: map.get('s2359')
    };
    cachedRegionalFormatConfig = cfg;
    return cfg;
  } catch {
    cachedRegionalFormatConfig = null;
    return undefined;
  }
}

/**
 * Formats a `Date` using a Windows Control Panel date/time pattern (e.g. `dd/MM/yyyy`, `HH:mm:ss`).
 */
export function formatWindowsDateTimePattern(
  date: Date,
  pattern: string,
  cfg?: WindowsRegionalFormatConfig
): string {
  const locale = cfg?.localeName || undefined;
  const hours24 = date.getHours();
  const hours12 = ((hours24 + 11) % 12) + 1;
  const isPm = hours24 >= 12;
  const amPmFallback =
    new Intl.DateTimeFormat(locale, { hour: 'numeric', hour12: true })
      .formatToParts(date)
      .find((part) => part.type === 'dayPeriod')?.value ?? (isPm ? 'PM' : 'AM');
  const amPm = isPm
    ? (cfg?.pmDesignator !== undefined && cfg.pmDesignator.length > 0 ? cfg.pmDesignator : amPmFallback)
    : (cfg?.amDesignator !== undefined && cfg.amDesignator.length > 0 ? cfg.amDesignator : amPmFallback);

  return pattern.replace(
    /'((?:''|[^'])*)'|yyyy|yyy|yy|y|MMMM|MMM|MM|M|dddd|ddd|dd|d|HH|H|hh|h|mm|m|ss|s|tt|t/g,
    (token, quoted?: string) => {
      if (quoted !== undefined) {
        return quoted.replace(/''/g, "'");
      }
      switch (token) {
        case 'yyyy':
        case 'yyy':
          return String(date.getFullYear()).padStart(4, '0');
        case 'yy':
          return String(date.getFullYear() % 100).padStart(2, '0');
        case 'y':
          return String(date.getFullYear() % 100);
        case 'MMMM':
          return new Intl.DateTimeFormat(locale, { month: 'long' }).format(date);
        case 'MMM':
          return new Intl.DateTimeFormat(locale, { month: 'short' }).format(date);
        case 'MM':
          return String(date.getMonth() + 1).padStart(2, '0');
        case 'M':
          return String(date.getMonth() + 1);
        case 'dddd':
          return new Intl.DateTimeFormat(locale, { weekday: 'long' }).format(date);
        case 'ddd':
          return new Intl.DateTimeFormat(locale, { weekday: 'short' }).format(date);
        case 'dd':
          return String(date.getDate()).padStart(2, '0');
        case 'd':
          return String(date.getDate());
        case 'HH':
          return String(hours24).padStart(2, '0');
        case 'H':
          return String(hours24);
        case 'hh':
          return String(hours12).padStart(2, '0');
        case 'h':
          return String(hours12);
        case 'mm':
          return String(date.getMinutes()).padStart(2, '0');
        case 'm':
          return String(date.getMinutes());
        case 'ss':
          return String(date.getSeconds()).padStart(2, '0');
        case 's':
          return String(date.getSeconds());
        case 'tt':
          return amPm;
        case 't':
          return amPm.slice(0, 1);
        default:
          return token;
      }
    }
  );
}

/**
 * Formats a time value consistently with the current Windows regional time settings.
 */
export function formatWindowsLocalTime(date: Date, cfgOverride?: WindowsRegionalFormatConfig): string {
  const cfg = cfgOverride ?? getWindowsRegionalFormatConfig();
  if (cfg?.timeFormat) {
    return formatWindowsDateTimePattern(date, cfg.timeFormat, cfg);
  }
  if (cfg?.localeName) {
    return new Intl.DateTimeFormat(cfg.localeName, {
      hour: '2-digit',
      minute: '2-digit',
      second: '2-digit'
    }).format(date);
  }
  return date.toLocaleTimeString();
}

/**
 * Formats a date value consistently with the current Windows regional short-date settings.
 */
export function formatWindowsLocalDate(date: Date, cfgOverride?: WindowsRegionalFormatConfig): string {
  const cfg = cfgOverride ?? getWindowsRegionalFormatConfig();
  if (cfg?.shortDate) {
    return formatWindowsDateTimePattern(date, cfg.shortDate, cfg);
  }
  if (cfg?.localeName) {
    return new Intl.DateTimeFormat(cfg.localeName, {
      year: 'numeric',
      month: '2-digit',
      day: '2-digit'
    }).format(date);
  }
  return date.toLocaleDateString();
}

/**
 * Formats a date and time value consistently with the current Windows regional settings.
 */
export function formatWindowsLocalDateTime(date: Date, cfgOverride?: WindowsRegionalFormatConfig): string {
  const cfg = cfgOverride ?? getWindowsRegionalFormatConfig();
  if (cfg?.shortDate || cfg?.timeFormat || cfg?.localeName) {
    return `${formatWindowsLocalDate(date, cfg)} ${formatWindowsLocalTime(date, cfg)}`;
  }
  return date.toLocaleString();
}
