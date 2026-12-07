import * as cp from 'child_process';
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import { CviInstallation } from '../model/types';
import { toCviPath } from './pathUtils';
import { readPeCompanyName } from './peVersionReader';

export interface CompanyProbeResult {
  ok: boolean;
  companyName?: string;
  error?: string;
}

/**
 * Extracts and unescapes `VALUE "CompanyName", "<value>\0"` from a generated CVI `.rc` file.
 */
export function parseCompanyNameFromRc(rcContent: string): string | undefined {
  const match = rcContent.match(/VALUE\s+"CompanyName"\s*,\s*"((?:[^"\\]|\\.)*)"/i);
  if (!match) {
    return undefined;
  }
  let raw = match[1];
  if (raw.endsWith('\\0')) {
    raw = raw.slice(0, -2);
  }
  return raw.replace(/\\(.)/g, (_full, escaped: string) => {
    switch (escaped) {
      case 'n':
        return '\n';
      case 'r':
        return '\r';
      case 't':
        return '\t';
      case '0':
        return '';
      case '\\':
        return '\\';
      case '"':
        return '"';
      default:
        return escaped;
    }
  });
}

function buildCompanyProbeProjectContent(tempDir: string, installation: CviInstallation): string {
  const prjCvi = toCviPath(path.win32.join(tempDir, 'probe.prj'));
  const srcCvi = toCviPath(path.win32.join(tempDir, 'probe.c'));
  const exeCvi = toCviPath(path.win32.join(tempDir, 'probe.exe'));
  const cviDirCvi = toCviPath(installation.root);

  return [
    '[Project Header]',
    'Version = 2000',
    'Encoding = "ANSI"',
    `Pathname = "${prjCvi}"`,
    `CVI Dir = "${cviDirCvi}"`,
    'Number of Files = 1',
    'Target Type = "Executable"',
    'Flags = 3088',
    'Copied From Locked InstrDrv Directory = False',
    'Copied from VXIPNP Directory = False',
    'Locked InstrDrv Name = ""',
    'Don\'t Display Deploy InstrDrv Dialog = False',
    '',
    '[Folders]',
    'Include Files Folder Not Added Yet = True',
    'User Interface Files Folder Not Added Yet = True',
    'Instrument Files Folder Not Added Yet = True',
    'Library Files Folder Not Added Yet = True',
    'Folder 0 = "Source Files"',
    'FolderEx 0 = "Source Files"',
    '',
    '[File 0001]',
    'File Type = "CSource"',
    'Res Id = 1',
    'Path Is Rel = True',
    'Path Rel To = "Project"',
    'Path Rel Path = "probe.c"',
    `Path = "${srcCvi}"`,
    'Exclude = False',
    'Compile Into Object File = False',
    'Project Flags = 0',
    'Folder = "Source Files"',
    'Folder Id = 0',
    '',
    '[Custom Build Configs]',
    'Num Custom Build Configs = 0',
    '',
    '[Default Build Config Debug]',
    'Config Name = "Debug"',
    'Is 64-Bit = False',
    'Is Release = False',
    'Create Console Application = True',
    'Numeric File Version = "1,0,0,0"',
    'Numeric Prod Version = "1,0,0,0"',
    'Company Name = ""',
    'Company Name Ex = "%company"',
    '',
    '[Default Build Config Release]',
    'Config Name = "Release"',
    'Is 64-Bit = False',
    'Is Release = True',
    'Default Calling Convention = "cdecl"',
    'Optimization Level = "No optimizations"',
    'Enable C99 Extensions = True',
    'Compiler Defines = "/DWIN32_LEAN_AND_MEAN"',
    'Create Console Application = True',
    'Runtime Support = "Full Runtime Support"',
    'Runtime Binding = "Shared"',
    'Embed Project .UIRs = False',
    'Generate Map File = False',
    'Embed Timestamp = False',
    'Manifest Embed = False',
    'Numeric File Version = "1,0,0,0"',
    'Numeric Prod Version = "1,0,0,0"',
    'Company Name = ""',
    'Company Name Ex = "%company"',
    '',
    '[Create Executable]',
    `Executable File_Release Is Rel = True`,
    `Executable File_Release Rel To = "Project"`,
    `Executable File_Release Rel Path = "probe.exe"`,
    `Executable File_Release = "${exeCvi}"`,
    'Icon File Is Rel = False',
    'Icon File = ""',
    ''
  ].join('\r\n');
}

function findFileRecursively(dir: string, fileNameLower: string, maxDepth = 4): string | undefined {
  if (!fs.existsSync(dir) || maxDepth < 0) {
    return undefined;
  }
  let entries: fs.Dirent[];
  try {
    entries = fs.readdirSync(dir, { withFileTypes: true });
  } catch {
    return undefined;
  }
  for (const entry of entries) {
    if (entry.isFile() && entry.name.toLowerCase() === fileNameLower) {
      return path.join(dir, entry.name);
    }
  }
  for (const entry of entries) {
    if (entry.isDirectory()) {
      const found = findFileRecursively(path.join(dir, entry.name), fileNameLower, maxDepth - 1);
      if (found) {
        return found;
      }
    }
  }
  return undefined;
}

async function cleanupTempDirectory(tempDir: string): Promise<void> {
  for (let attempt = 0; attempt < 3; attempt++) {
    try {
      if (fs.existsSync(tempDir)) {
        fs.rmSync(tempDir, { recursive: true, force: true });
      }
      return;
    } catch {
      await new Promise((resolve) => setTimeout(resolve, 120));
    }
  }
}

/**
 * Compiles a minimal disposable CVI project containing `%company` in a temporary directory,
 * extracts the license-resolved `CompanyName` from the generated resources, and removes
 * the temporary project and its `cvibuild.*` folder afterwards.
 */
export async function probeCviCompanyName(
  installation: CviInstallation,
  options?: { timeoutMs?: number }
): Promise<CompanyProbeResult> {
  if (!installation.compileExe || !fs.existsSync(installation.compileExe)) {
    return { ok: false, error: 'LabWindows/CVI compile.exe is not available for this installation.' };
  }

  const timeoutMs = options?.timeoutMs ?? 20_000;
  let tempDir: string | undefined;
  try {
    tempDir = fs.mkdtempSync(path.join(os.tmpdir(), 'cvi-company-probe-'));
    const probeC = path.join(tempDir, 'probe.c');
    const probePrj = path.join(tempDir, 'probe.prj');
    const probeLog = path.join(tempDir, 'probe.log');
    fs.writeFileSync(probeC, 'int main(void) { return 0; }\r\n', 'ascii');
    fs.writeFileSync(probePrj, buildCompanyProbeProjectContent(tempDir, installation), 'ascii');

    const run = await new Promise<{ code: number | null; stderr: string; timedOut: boolean; error?: string }>((resolve) => {
      let stderr = '';
      let timedOut = false;
      let settled = false;
      const finish = (result: { code: number | null; stderr: string; timedOut: boolean; error?: string }): void => {
        if (settled) {
          return;
        }
        settled = true;
        clearTimeout(timer);
        resolve(result);
      };

      const child = cp.spawn(
        installation.compileExe!,
        [probePrj, '-release', '-log', probeLog],
        {
          cwd: tempDir,
          env: { ...process.env, CVIBUILDENGINE: 'LEGACY' },
          windowsHide: true,
          shell: false
        }
      );

      const timer = setTimeout(() => {
        timedOut = true;
        try {
          if (child.pid && process.platform === 'win32') {
            cp.spawn('taskkill', ['/pid', String(child.pid), '/T', '/F'], { windowsHide: true });
          } else {
            child.kill('SIGKILL');
          }
        } catch {
          // ignore kill failures
        }
        finish({ code: null, stderr, timedOut: true, error: `Timed out after ${timeoutMs}ms.` });
      }, timeoutMs);

      child.stderr.on('data', (chunk: Buffer) => {
        stderr += chunk.toString();
      });
      child.on('error', (err) => {
        finish({ code: null, stderr, timedOut: false, error: err.message });
      });
      child.on('close', (code) => {
        finish({ code, stderr, timedOut });
      });
    });

    if (run.error) {
      return { ok: false, error: run.error };
    }

    const expectedRc = path.join(tempDir, 'cvibuild.probe', 'Release', 'resources.in.rc');
    const rcPath = fs.existsSync(expectedRc)
      ? expectedRc
      : findFileRecursively(tempDir, 'resources.in.rc');
    if (rcPath && fs.existsSync(rcPath)) {
      const rcText = fs.readFileSync(rcPath, 'utf8');
      const company = parseCompanyNameFromRc(rcText);
      if (company !== undefined) {
        return { ok: true, companyName: company };
      }
    }

    const expectedExe = path.join(tempDir, 'probe.exe');
    const exePath = fs.existsSync(expectedExe) ? expectedExe : findFileRecursively(tempDir, 'probe.exe');
    if (exePath && fs.existsSync(exePath)) {
      const peCompany = readPeCompanyName(exePath);
      if (peCompany !== undefined) {
        return { ok: true, companyName: peCompany };
      }
    }

    return {
      ok: false,
      error: `Probe exited with code ${run.code ?? 'null'}${run.stderr ? `: ${run.stderr.trim()}` : ''}`
    };
  } catch (err: any) {
    return { ok: false, error: err?.message ?? String(err) };
  } finally {
    if (tempDir) {
      await cleanupTempDirectory(tempDir);
    }
  }
}
