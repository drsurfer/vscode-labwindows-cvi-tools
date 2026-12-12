import * as fs from 'fs';
import * as path from 'path';
import { CviInstallation } from '../model/types';
import { readPeFileVersion } from './peVersionReader';

function exists(filePath: string | undefined): filePath is string {
  return !!filePath && fs.existsSync(filePath);
}

export function uniqueWin32Paths(values: string[]): string[] {
  const seen = new Set<string>();
  const result: string[] = [];
  for (const value of values) {
    const normalized = path.win32.normalize(value);
    const key = normalized.toLowerCase();
    if (!seen.has(key)) {
      seen.add(key);
      result.push(normalized);
    }
  }
  return result;
}

function findExecutable(root: string, names: string[], recursive = false): string | undefined {
  const commonDirectories = [
    root,
    path.win32.join(root, 'bin'),
    path.win32.join(root, 'Bin'),
    path.win32.join(root, 'bin', 'clang'),
    path.win32.join(root, 'Bin', 'clang')
  ];
  for (const directory of commonDirectories) {
    for (const name of names) {
      const candidate = path.win32.join(directory, name);
      if (exists(candidate)) {
        return candidate;
      }
    }
  }
  return recursive
    ? findExecutableBelow(path.win32.join(root, 'bin'), names, 5) ?? findExecutableBelow(path.win32.join(root, 'Bin'), names, 5)
    : undefined;
}

function findExecutableBelow(root: string, names: string[], maxDepth: number): string | undefined {
  if (!fs.existsSync(root)) {
    return undefined;
  }
  const expected = new Set(names.map((name) => name.toLowerCase()));
  const queue: Array<{ directory: string; depth: number }> = [{ directory: root, depth: 0 }];
  while (queue.length) {
    const current = queue.shift()!;
    let entries: fs.Dirent[];
    try {
      entries = fs.readdirSync(current.directory, { withFileTypes: true });
    } catch {
      continue;
    }
    for (const entry of entries) {
      if (entry.isFile() && expected.has(entry.name.toLowerCase())) {
        return path.win32.join(current.directory, entry.name);
      }
    }
    if (current.depth >= maxDepth) {
      continue;
    }
    for (const entry of entries) {
      if (entry.isDirectory()) {
        queue.push({ directory: path.win32.join(current.directory, entry.name), depth: current.depth + 1 });
      }
    }
  }
  return undefined;
}

function findClang(root: string): string | undefined {
  const direct33 = path.win32.join(root, 'bin', 'clang', '3.3', 'clang.exe');
  if (exists(direct33)) return direct33;
  const directBin = path.win32.join(root, 'bin', 'clang', 'clang.exe');
  if (exists(directBin)) return directBin;
  return findExecutableBelow(path.win32.join(root, 'bin', 'clang'), ['clang.exe'], 3);
}

function findRcExe(): string | undefined {
  const progFilesX86 = process.env['ProgramFiles(x86)'] ?? 'C:\\Program Files (x86)';
  const niSharedTools = path.win32.join(progFilesX86, 'National Instruments', 'Shared', 'MSDTRedistributables', 'BuildTools');
  if (fs.existsSync(niSharedTools)) {
    const rc81 = path.win32.join(niSharedTools, '8.1', 'rc.exe');
    if (exists(rc81)) return rc81;
    try {
      for (const entry of fs.readdirSync(niSharedTools, { withFileTypes: true })) {
        if (entry.isDirectory()) {
          const candidate = path.win32.join(niSharedTools, entry.name, 'rc.exe');
          if (exists(candidate)) return candidate;
        }
      }
    } catch { /* ignored */ }
  }

  const kits = [path.win32.join(progFilesX86, 'Windows Kits', '10', 'bin'), path.win32.join(progFilesX86, 'Windows Kits', '8.1', 'bin')];
  for (const kit of kits) {
    if (fs.existsSync(kit)) {
      const candidate86 = path.win32.join(kit, 'x86', 'rc.exe');
      if (exists(candidate86)) return candidate86;
      try {
        for (const sub of fs.readdirSync(kit, { withFileTypes: true })) {
          if (sub.isDirectory()) {
            const deepCandidate = path.win32.join(kit, sub.name, 'x86', 'rc.exe');
            if (exists(deepCandidate)) return deepCandidate;
          }
        }
      } catch { /* ignored */ }
    }
  }
  return undefined;
}

function findSdkHeaderPath(): string | undefined {
  const progFilesX86 = process.env['ProgramFiles(x86)'] ?? 'C:\\Program Files (x86)';
  const niSdkHeaders = path.win32.join(progFilesX86, 'National Instruments', 'Shared', 'MSDTRedistributables', 'SDKHeaderFiles');
  if (fs.existsSync(niSdkHeaders)) {
    const sdk81 = path.win32.join(niSdkHeaders, '8.1');
    if (fs.existsSync(sdk81)) return sdk81;
    try {
      for (const entry of fs.readdirSync(niSdkHeaders, { withFileTypes: true })) {
        if (entry.isDirectory()) {
          return path.win32.join(niSdkHeaders, entry.name);
        }
      }
    } catch { /* ignored */ }
  }
  return undefined;
}

function findWindowsSdkLibPath(is64: boolean): string | undefined {
  const archDir = is64 ? 'x64' : 'x86';
  const progFilesX86 = process.env['ProgramFiles(x86)'] ?? 'C:\\Program Files (x86)';

  const kit81 = path.win32.join(progFilesX86, 'Windows Kits', '8.1', 'Lib', 'winv6.3', 'um', archDir);
  if (fs.existsSync(kit81)) return kit81;

  const kit10 = path.win32.join(progFilesX86, 'Windows Kits', '10', 'Lib');
  if (fs.existsSync(kit10)) {
    try {
      const entries = fs.readdirSync(kit10, { withFileTypes: true })
        .filter((e) => e.isDirectory() && /^\d+\./.test(e.name))
        .map((e) => e.name)
        .sort()
        .reverse();
      for (const ver of entries) {
        const candidate = path.win32.join(kit10, ver, 'um', archDir);
        if (fs.existsSync(candidate)) return candidate;
      }
    } catch { /* ignored */ }
  }
  return undefined;
}

const DISCOVERY_TOOL_CACHE_TTL_MS = 15_000;
let cachedEnvironmentTools:
  | {
      expiresAt: number;
      rcExe: string | undefined;
      sdkHeaderPath: string | undefined;
      windowsSdkLibPath32: string | undefined;
      windowsSdkLibPath64: string | undefined;
    }
  | undefined;

function getEnvironmentToolchainPaths(): {
  rcExe: string | undefined;
  sdkHeaderPath: string | undefined;
  windowsSdkLibPath32: string | undefined;
  windowsSdkLibPath64: string | undefined;
} {
  const now = Date.now();
  if (cachedEnvironmentTools && now < cachedEnvironmentTools.expiresAt) {
    return cachedEnvironmentTools;
  }
  cachedEnvironmentTools = {
    expiresAt: now + DISCOVERY_TOOL_CACHE_TTL_MS,
    rcExe: findRcExe(),
    sdkHeaderPath: findSdkHeaderPath(),
    windowsSdkLibPath32: findWindowsSdkLibPath(false),
    windowsSdkLibPath64: findWindowsSdkLibPath(true)
  };
  return cachedEnvironmentTools;
}

export function describeCviInstallation(root: string, source: CviInstallation['source']): CviInstallation {
  let normalizedRoot = path.win32.normalize(root);
  try {
    normalizedRoot = fs.realpathSync.native(normalizedRoot);
  } catch {
    // ignore if path does not exist on disk
  }
  const label = path.win32.basename(normalizedRoot);
  const versionMatch = label.match(/cvi(\d+)/i) ?? normalizedRoot.match(/cvi(\d+)/i);
  const version = versionMatch ? versionMatch[1] : undefined;
  const clangExe = findClang(normalizedRoot);
  const ideExe = findExecutable(normalizedRoot, ['cvi.exe', 'CVI.exe']);
  const cviFileVersion = ideExe ? readPeFileVersion(ideExe) : undefined;
  const envTools = getEnvironmentToolchainPaths();

  return {
    root: normalizedRoot,
    label,
    version,
    cviFileVersion,
    compileExe: findExecutable(normalizedRoot, ['compile.exe']),
    ideExe,
    clangCcExe: clangExe ?? findExecutable(normalizedRoot, ['clang.exe', 'clang-cl.exe', 'clang-cc.exe'], true),
    clangExe,
    cvilinkExe: findExecutable(normalizedRoot, ['cvilink.exe']),
    cviprelinkExe: findExecutable(normalizedRoot, ['cviprelink.exe']),
    rcExe: envTools.rcExe,
    sdkHeaderPath: envTools.sdkHeaderPath,
    windowsSdkLibPath32: envTools.windowsSdkLibPath32,
    windowsSdkLibPath64: envTools.windowsSdkLibPath64,
    source
  };
}

export function scanCviInstallations(): CviInstallation[] {
  const roots: string[] = [];
  const environmentCandidate = process.env.CVI_DIR;
  if (environmentCandidate) {
    roots.push(environmentCandidate);
  }

  const nationalInstrumentsRoots = [
    path.win32.join(process.env['ProgramFiles(x86)'] ?? 'C:\\Program Files (x86)', 'National Instruments'),
    path.win32.join(process.env.ProgramFiles ?? 'C:\\Program Files', 'National Instruments')
  ];

  for (const niRoot of nationalInstrumentsRoots) {
    if (!fs.existsSync(niRoot)) {
      continue;
    }
    try {
      for (const entry of fs.readdirSync(niRoot, { withFileTypes: true })) {
        if (entry.isDirectory() && /^cvi/i.test(entry.name)) {
          roots.push(path.win32.join(niRoot, entry.name));
        }
      }
    } catch { /* ignored */ }
  }

  return uniqueWin32Paths(roots)
    .filter((root) => fs.existsSync(root))
    .map((root) => describeCviInstallation(root, 'scan'))
    .filter((installation) => !!installation.compileExe || !!installation.ideExe);
}

/**
 * Checks whether LabWindows/CVI Full Development System license is active on this system.
 */
export function hasFullDevelopmentSystemLicense(): boolean {
  const progData = process.env.ProgramData ?? 'C:\\ProgramData';
  const licensesDir = path.win32.join(progData, 'National Instruments', 'License Manager', 'Licenses');
  if (!fs.existsSync(licensesDir)) {
    return false;
  }

  try {
    const files = fs.readdirSync(licensesDir);
    for (const file of files) {
      if (!file.toLowerCase().endsWith('.lc')) {
        continue;
      }
      if (/^cvi_fds/i.test(file)) {
        const content = fs.readFileSync(path.win32.join(licensesDir, file), 'utf8');
        if (content.includes('LABEL=Full Development System') || content.includes('PACKAGE CVI_FDS_PKG')) {
          if (content.includes('permanent') || !content.includes('1-jan-1900')) {
            return true;
          }
        }
      }
    }
  } catch {
    // ignore filesystem read errors
  }

  return false;
}

export function resolveBundledToolchainBinary(extensionRoot: string, exeName: string): string | undefined {
  const candidate = path.join(extensionRoot, 'bin', 'toolchain', exeName);
  return fs.existsSync(candidate) ? candidate : undefined;
}
