import * as cp from 'child_process';
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import { CviBuildMode, CviInstallation, CviWorkspace } from '../model/types';
import { resolveBuildConfigFlags } from '../model/cviBuildOptionsModel';
import { CviParser } from '../model/cviParser';
import { syncDllImportLibrary } from '../model/cviTargetSettings';
import { CviNinjaGenerator } from '../services/cviNinjaGenerator';
import { parseCviDiagnostics } from '../services/cviBuildDiagnostics';
import {
  describeCviInstallation,
  resolveBundledToolchainBinary,
  scanCviInstallations
} from '../utils/cviInstallationDiscovery';
import { buildSanitizedToolchainInfo } from '../utils/cviToolchainInfo';
import { getProjectBuildDirectory } from '../utils/pathUtils';

export interface CviCliArgs {
  command: 'toolchain' | 'compile' | 'build' | 'help';
  file?: string;
  project?: string;
  config?: string;
  rebuild: boolean;
  projectOnly: boolean;
  json: boolean;
}

export function parseCviCliArgs(argv: string[]): CviCliArgs {
  const result: CviCliArgs = {
    command: 'help',
    rebuild: false,
    projectOnly: false,
    json: false
  };
  const args = argv.slice();
  if (args.length === 0 || args[0] === '--help' || args[0] === '-h') {
    return result;
  }
  const cmd = args.shift()!.toLowerCase();
  if (cmd === 'toolchain' || cmd === 'compile' || cmd === 'build') {
    result.command = cmd;
  } else {
    return result;
  }

  for (let i = 0; i < args.length; i++) {
    const a = args[i];
    if (a === '--json') {
      result.json = true;
    } else if (a === '--rebuild' || a === '-r') {
      result.rebuild = true;
    } else if (a === '--project-only') {
      result.projectOnly = true;
    } else if ((a === '--project' || a === '-p') && i + 1 < args.length) {
      result.project = args[++i];
    } else if ((a === '--config' || a === '-c') && i + 1 < args.length) {
      result.config = args[++i];
    } else if ((a === '--file' || a === '-f') && i + 1 < args.length) {
      result.file = args[++i];
    } else if (a === '--help' || a === '-h') {
      result.command = 'help';
      return result;
    } else if (!a.startsWith('-') && !result.file && result.command === 'compile') {
      result.file = a;
    }
  }
  return result;
}

interface WorkspaceSettingsHints {
  workspaceFile?: string;
  buildMode?: CviBuildMode;
  customBuildConfiguration?: string;
  activeInstallation?: string;
  buildEngine?: 'ninja' | 'compileDriver';
}

function readWorkspaceSettingsHints(startDir: string): { settingsDir?: string; hints: WorkspaceSettingsHints } {
  let cur = path.resolve(startDir);
  for (let depth = 0; depth < 6; depth++) {
    const candidate = path.join(cur, '.vscode', 'settings.json');
    if (fs.existsSync(candidate)) {
      try {
        const raw = fs.readFileSync(candidate, 'utf8');
        const parsed = JSON.parse(raw);
        return {
          settingsDir: cur,
          hints: {
            workspaceFile: typeof parsed['labwindowsCvi.workspaceFile'] === 'string' ? parsed['labwindowsCvi.workspaceFile'] : undefined,
            buildMode:
              parsed['labwindowsCvi.buildMode'] === 'debug' ||
              parsed['labwindowsCvi.buildMode'] === 'release' ||
              parsed['labwindowsCvi.buildMode'] === 'debug64' ||
              parsed['labwindowsCvi.buildMode'] === 'release64'
                ? parsed['labwindowsCvi.buildMode']
                : undefined,
            customBuildConfiguration: typeof parsed['labwindowsCvi.customBuildConfiguration'] === 'string'
              ? parsed['labwindowsCvi.customBuildConfiguration']
              : undefined,
            activeInstallation: typeof parsed['labwindowsCvi.activeInstallation'] === 'string'
              ? parsed['labwindowsCvi.activeInstallation']
              : undefined,
            buildEngine: parsed['labwindowsCvi.buildEngine'] === 'compileDriver' ? 'compileDriver' : 'ninja'
          }
        };
      } catch { /* ignore malformed settings.json */ }
    }
    const parent = path.dirname(cur);
    if (parent === cur) break;
    cur = parent;
  }
  return { hints: {} };
}

function findFirstWorkspaceOrProject(cwd: string, parser: CviParser, hints: WorkspaceSettingsHints): CviWorkspace | undefined {
  if (hints.workspaceFile) {
    const abs = path.isAbsolute(hints.workspaceFile) ? hints.workspaceFile : path.resolve(cwd, hints.workspaceFile);
    if (fs.existsSync(abs)) {
      return path.extname(abs).toLowerCase() === '.cws' ? parser.parseWorkspace(abs) : parser.parseStandaloneProject(abs);
    }
  }
  let cur = path.resolve(cwd);
  for (let depth = 0; depth < 5; depth++) {
    try {
      const entries = fs.readdirSync(cur, { withFileTypes: true });
      const cws = entries.find((e) => e.isFile() && e.name.toLowerCase().endsWith('.cws'));
      if (cws) {
        return parser.parseWorkspace(path.join(cur, cws.name));
      }
      const prj = entries.find((e) => e.isFile() && e.name.toLowerCase().endsWith('.prj'));
      if (prj) {
        return parser.parseStandaloneProject(path.join(cur, prj.name));
      }
    } catch { /* ignored */ }
    const parent = path.dirname(cur);
    if (parent === cur) break;
    cur = parent;
  }
  return undefined;
}

function resolveProjectForCli(
  parser: CviParser,
  cwd: string,
  ws: CviWorkspace | undefined,
  projectArg?: string,
  fileArg?: string
): string | undefined {
  if (projectArg) {
    const abs = path.isAbsolute(projectArg) ? projectArg : path.resolve(cwd, projectArg);
    if (fs.existsSync(abs) && abs.toLowerCase().endsWith('.prj')) {
      return abs;
    }
    const targetLower = projectArg.toLowerCase().replace(/\.prj$/i, '');
    const hit = ws?.projects.find((p) => p.exists && (p.name.toLowerCase() === targetLower || path.basename(p.absolutePath).toLowerCase() === projectArg.toLowerCase()));
    if (hit) {
      return hit.absolutePath;
    }
  }
  if (fileArg && ws) {
    const normFile = path.normalize(fileArg).toLowerCase();
    for (const p of ws.projects) {
      if (!p.exists) continue;
      try {
        const prj = parser.parseProject(p.absolutePath);
        if (prj.files.some((f) => !f.excluded && path.normalize(f.absolutePath).toLowerCase() === normFile)) {
          return p.absolutePath;
        }
      } catch { /* ignored */ }
    }
  }
  if (ws) {
    const active = ws.projects.find((p) => p.index === ws.activeProjectIndex && p.exists) ?? ws.projects.find((p) => p.exists);
    return active?.absolutePath;
  }
  return undefined;
}

function resolveConfigForCli(
  projectPath: string,
  hints: WorkspaceSettingsHints,
  configOverride?: string
): { mode: CviBuildMode; customConfig: string; isCustom: boolean; is64: boolean; isRelease: boolean; label: string } {
  const override = configOverride?.trim();
  let mode: CviBuildMode = hints.buildMode ?? 'debug';
  let custom = hints.customBuildConfiguration?.trim() ?? '';
  if (override) {
    const lower = override.toLowerCase();
    if (lower === 'debug' || lower === 'release' || lower === 'debug64' || lower === 'release64') {
      mode = lower as CviBuildMode;
      custom = '';
    } else {
      custom = override;
    }
  }
  const flags = resolveBuildConfigFlags(projectPath, mode, custom || undefined);
  const resolvedMode: CviBuildMode = flags.is64
    ? (flags.isDebug ? 'debug64' : 'release64')
    : (flags.isDebug ? 'debug' : 'release');
  const isCustom = custom.length > 0;
  return {
    mode: resolvedMode,
    customConfig: custom,
    isCustom,
    is64: flags.is64,
    isRelease: !flags.isDebug,
    label: isCustom ? custom : resolvedMode
  };
}

function runSpawnSync(exe: string, args: string[], cwd: string, extraEnv?: Record<string, string>): { exitCode: number; stdout: string; stderr: string } {
  const res = cp.spawnSync(exe, args, {
    cwd,
    env: extraEnv ? { ...process.env, ...extraEnv } : process.env,
    encoding: 'utf8',
    windowsHide: true
  });
  return {
    exitCode: res.status ?? 1,
    stdout: res.stdout ?? '',
    stderr: res.stderr ?? (res.error ? res.error.message : '')
  };
}

export async function runCviCli(argv: string[], cwd = process.cwd()): Promise<number> {
  const parsedArgs = parseCviCliArgs(argv);
  if (parsedArgs.command === 'help') {
    const helpText = [
      'LabWindows/CVI Tools CLI (cvi-build)',
      '',
      'Usage:',
      '  cvi-build toolchain [--project <path|name>] [--config <cfg>] [--json]',
      '  cvi-build compile <file.c> [--project <path|name>] [--config <cfg>] [--json]',
      '  cvi-build build [--project <path|name>] [--config <cfg>] [--rebuild] [--json]',
      '',
      'Configurations: debug | release | debug64 | release64 | <custom-config-name>'
    ].join('\n');
    process.stdout.write(helpText + '\n');
    return 0;
  }

  const extensionRoot = path.resolve(__dirname, '..', '..');
  const parser = new CviParser();
  const { settingsDir, hints } = readWorkspaceSettingsHints(cwd);
  const ws = findFirstWorkspaceOrProject(settingsDir ?? cwd, parser, hints);

  const absFile = parsedArgs.file
    ? (path.isAbsolute(parsedArgs.file) ? path.normalize(parsedArgs.file) : path.resolve(cwd, parsedArgs.file))
    : undefined;
  const projectPath = resolveProjectForCli(parser, cwd, ws, parsedArgs.project, absFile);

  let installation: CviInstallation | undefined;
  if (hints.activeInstallation && fs.existsSync(hints.activeInstallation)) {
    installation = describeCviInstallation(hints.activeInstallation, 'configured');
  } else if (ws?.cviDir && fs.existsSync(ws.cviDir)) {
    installation = describeCviInstallation(ws.cviDir, 'workspace');
  } else {
    installation = scanCviInstallations()[0];
  }

  const ninjaExe = resolveBundledToolchainBinary(extensionRoot, 'ninja.exe');
  const buildMode: CviBuildMode = hints.buildMode ?? 'debug';

  if (parsedArgs.command === 'toolchain') {
    const info = buildSanitizedToolchainInfo({
      parser,
      extensionRoot,
      installation,
      buildEngine: hints.buildEngine === 'compileDriver' ? 'legacy' : 'ninja',
      buildMode,
      customConfig: parsedArgs.config?.trim() || hints.customBuildConfiguration,
      workspacePath: ws?.path,
      activeProjectPath: projectPath,
      workspaceProjects: ws?.projects,
      projectPath,
      ninjaExe
    });
    process.stdout.write(JSON.stringify(info, null, 2) + '\n');
    return 0;
  }

  if (!projectPath || !fs.existsSync(projectPath)) {
    const errObj = { success: false, exitCode: 1, error: 'No LabWindows/CVI project (.prj/.cws) found from current working directory.' };
    process.stdout.write(parsedArgs.json ? JSON.stringify(errObj, null, 2) + '\n' : `[X] ${errObj.error}\n`);
    return 1;
  }

  if (!installation?.root) {
    const errObj = { success: false, exitCode: 1, error: 'No valid LabWindows/CVI installation detected.' };
    process.stdout.write(parsedArgs.json ? JSON.stringify(errObj, null, 2) + '\n' : `[X] ${errObj.error}\n`);
    return 1;
  }

  const cfg = resolveConfigForCli(projectPath, hints, parsedArgs.config);
  const project = parser.parseProject(projectPath);
  const prjDir = path.dirname(projectPath);
  const safeCfg = (cfg.isCustom ? cfg.customConfig : cfg.mode).replace(/[^a-zA-Z0-9_\-]/g, '_');
  const outputDir = getProjectBuildDirectory(projectPath, safeCfg);
  const normTarget = parser.getTargetPath(projectPath, cfg.label) || path.join(prjDir, `${project.name}.exe`);

  if (!ninjaExe) {
    const errObj = { success: false, exitCode: 1, error: 'Bundled ninja.exe toolchain binary was not found.' };
    process.stdout.write(parsedArgs.json ? JSON.stringify(errObj, null, 2) + '\n' : `[X] ${errObj.error}\n`);
    return 1;
  }

  const generator = new CviNinjaGenerator(parser);
  let buildOptions: ReturnType<CviParser['getNativeBuildOptions']> | undefined;
  try {
    buildOptions = parser.getNativeBuildOptions(projectPath, ws?.path, cfg.label);
  } catch { /* fallback if config section missing */ }
  let targetSettings: ReturnType<CviParser['getNativeTargetSettings']> | undefined;
  try {
    targetSettings = parser.getNativeTargetSettings(projectPath, cfg.label);
  } catch { /* ignored */ }
  const projectRef = {
    index: 0,
    name: project.name,
    relativePath: path.basename(projectPath),
    absolutePath: projectPath,
    exists: true
  };
  const genOpts = {
    projectRef,
    project,
    installation,
    buildMode: cfg.mode,
    effectiveConfig: {
      mode: cfg.mode,
      customName: cfg.isCustom ? cfg.customConfig : undefined,
      displayLabel: cfg.label,
      is64Bit: cfg.is64,
      isRelease: cfg.isRelease
    },
    outputDir,
    finalTargetPath: normTarget,
    compilerDefines: buildOptions?.compilerDefines ?? '',
    buildOptions,
    targetSettings
  };

  if (parsedArgs.command === 'compile') {
    if (!absFile || !fs.existsSync(absFile)) {
      const errObj = { success: false, exitCode: 1, error: `Source file not found: ${parsedArgs.file ?? '<missing>'}` };
      process.stdout.write(parsedArgs.json ? JSON.stringify(errObj, null, 2) + '\n' : `[X] ${errObj.error}\n`);
      return 1;
    }

    generator.generate(genOpts);
    const normInput = path.normalize(absFile).toLowerCase();
    const fpInfo = generator.resolveFunctionPanels(genOpts);
    const isListed =
      project.files.some((f) => !f.excluded && f.type === 'CSource' && path.normalize(f.absolutePath).toLowerCase() === normInput) ||
      fpInfo.sourceFiles.some((s) => path.normalize(s).toLowerCase() === normInput);
    const objName = `${path.basename(absFile, path.extname(absFile))}.obj`;
    const objTargetPath = path.join(outputDir, objName);

    let execRes: { exitCode: number; stdout: string; stderr: string };
    if (isListed) {
      runSpawnSync(ninjaExe, ['-t', 'clean', objTargetPath], outputDir);
      execRes = runSpawnSync(ninjaExe, ['-j', '1', objTargetPath], outputDir, { CVIBUILDENGINE: 'NINJA' });
    } else {
      const directCmd = generator.buildSingleFileClangCommand(absFile, objTargetPath, genOpts);
      execRes = runSpawnSync(directCmd.clangExe, directCmd.args, outputDir, { CVIBUILDENGINE: 'NINJA' });
    }

    const combined = [execRes.stdout, execRes.stderr].filter(Boolean).join('\n').trim();
    const diagnostics = parseCviDiagnostics(combined, 'CVI CLI', outputDir).map((d) => ({
      severity: d.severity,
      file: d.file,
      line: d.line,
      column: d.column,
      message: d.message
    }));
    const payload = {
      success: execRes.exitCode === 0,
      exitCode: execRes.exitCode,
      engine: 'ninja',
      action: 'compileFile',
      projectPath,
      filePath: absFile,
      configuration: cfg.label,
      output: combined,
      diagnostics
    };
    process.stdout.write(parsedArgs.json ? JSON.stringify(payload, null, 2) + '\n' : `${combined || (payload.success ? `${path.basename(absFile)} compiled successfully.` : 'Compilation failed.')}\n`);
    return execRes.exitCode === 0 ? 0 : 1;
  }

  // Build command
  if (parsedArgs.rebuild && fs.existsSync(outputDir)) {
    fs.rmSync(outputDir, { recursive: true, force: true });
  }
  generator.generate(genOpts);
  const hostCores = Math.max(1, os.cpus()?.length || 4);
  const concurrency = Math.max(1, Math.min(buildOptions?.concurrentCompiles || hostCores, hostCores));
  const execRes = runSpawnSync(ninjaExe, ['-j', String(concurrency)], outputDir, { CVIBUILDENGINE: 'NINJA' });
  if (execRes.exitCode === 0 && project.targetType === 'Dynamic Link Library') {
    syncDllImportLibrary({
      projectDir: path.dirname(projectPath),
      outputDir,
      finalTargetPath: normTarget,
      is64Bit: cfg.is64,
      didBuildTarget: !/no work to do/i.test(`${execRes.stdout}\n${execRes.stderr}`),
      targetSettings
    });
  }
  const combined = [execRes.stdout, execRes.stderr].filter(Boolean).join('\n').trim();
  const diagnostics = parseCviDiagnostics(combined, 'CVI CLI', outputDir).map((d) => ({
    severity: d.severity,
    file: d.file,
    line: d.line,
    column: d.column,
    message: d.message
  }));
  const payload = {
    success: execRes.exitCode === 0,
    exitCode: execRes.exitCode,
    engine: 'ninja',
    action: parsedArgs.rebuild ? 'rebuild' : 'build',
    projectPath,
    configuration: cfg.label,
    output: combined,
    diagnostics
  };
  process.stdout.write(parsedArgs.json ? JSON.stringify(payload, null, 2) + '\n' : `${combined}\n`);
  return execRes.exitCode === 0 ? 0 : 1;
}

if (require.main === module) {
  runCviCli(process.argv.slice(2)).then((code) => {
    process.exitCode = code;
  }).catch((err) => {
    process.stderr.write(`[X] CLI error: ${err?.message || err}\n`);
    process.exitCode = 1;
  });
}
