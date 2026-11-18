import * as fs from 'fs';
import * as path from 'path';
import { CviBuildMode, CviInstallation, CviProject, CviWorkspaceProjectRef } from '../model/types';
import { CviParser } from '../model/cviParser';

export interface NinjaGenerationOptions {
  projectRef: CviWorkspaceProjectRef;
  project: CviProject;
  installation: CviInstallation;
  buildMode: CviBuildMode;
  effectiveConfig: {
    mode: CviBuildMode;
    customName?: string;
    displayLabel: string;
    is64Bit: boolean;
    isRelease: boolean;
  };
  outputDir: string;
  finalTargetPath: string;
  targetType?: string;
  customRcPath?: string;
  preBuildActions?: string[];
  customBuildActions?: string[];
  postBuildActions?: string[];
  embedProjectUirs?: boolean;
  iconFile?: string;
  manifestEmbed?: boolean;
  manifestPath?: string;
  compilerDefines?: string;
}

export interface ResolvedFunctionPanels {
  objectsAndLibs: string[];
  sourceFiles: string[];
  includeDirs: string[];
}

export class CviNinjaGenerator {
  constructor(private readonly parser: CviParser) {}

  /**
   * Generates all required discrete build files in outputDir.
   */
  generate(options: NinjaGenerationOptions): { ninjaFile: string; intermediateTarget: string } {
    const { outputDir, project } = options;
    fs.mkdirSync(outputDir, { recursive: true });

    const targetType = options.targetType || project.targetType || 'Executable';
    const isLib = targetType === 'Static Library';

    // 0. Resolve Function Panel (Instrument Driver) dependencies
    const fpInfo = this.resolveFunctionPanels(options);

    // 1 & 2. Manifest and Resources (not applicable for Static Libraries)
    let rcPath = '';
    if (!isLib) {
      const manifestPath = path.join(outputDir, 'manifest.xml');
      if (options.manifestEmbed !== false && !options.manifestPath) {
        this.generateManifest(manifestPath);
      }

      rcPath = path.join(outputDir, 'resources.in.rc');
      this.generateRcFile(rcPath, options);
    }

    // 3. Generate CC_options.txt & CC_no_dep_options.txt
    const ccOptionsPath = path.join(outputDir, 'CC_options.txt');
    const ccNoDepPath = path.join(outputDir, 'CC_no_dep_options.txt');
    this.generateCompilerOptions(ccOptionsPath, ccNoDepPath, options, fpInfo);

    // 4. Generate link_options.txt
    const intermediateTarget = path.join(outputDir, path.basename(options.finalTargetPath));
    const linkOptionsPath = path.join(outputDir, 'link_options.txt');
    this.generateLinkOptions(linkOptionsPath, intermediateTarget, rcPath, options, fpInfo);

    // 5. Generate build.ninja
    const ninjaFile = path.join(outputDir, 'build.ninja');
    this.generateNinjaFile(ninjaFile, intermediateTarget, rcPath, options, fpInfo);

    return { ninjaFile, intermediateTarget };
  }

  private generateManifest(manifestPath: string): void {
    const xml =
      '<assembly xmlns="urn:schemas-microsoft-com:asm.v1" manifestVersion="1.0" xmlns:asmv3="urn:schemas-microsoft-com:asm.v3" >\n' +
      '  <asmv3:application>\n' +
      '    <asmv3:windowsSettings xmlns="http://schemas.microsoft.com/SMI/2005/WindowsSettings">\n' +
      '      <dpiAware>False</dpiAware>\n' +
      '    </asmv3:windowsSettings>\n' +
      '  </asmv3:application>\n' +
      '</assembly>\n';
    fs.writeFileSync(manifestPath, xml, 'utf-8');
  }

  private generateRcFile(rcPath: string, options: NinjaGenerationOptions): void {
    const { project, projectRef, installation, effectiveConfig, customRcPath, embedProjectUirs, outputDir } = options;
    const projectDir = path.dirname(projectRef.absolutePath);
    const lines: string[] = [];

    lines.push('#pragma code_page(65001)');
    const sdkHeader = installation.sdkHeaderPath
      ? path.join(installation.sdkHeaderPath, 'winver.h').replace(/\\/g, '\\\\')
      : 'winver.h';
    lines.push(`#include "${sdkHeader}"`);
    lines.push('');

    const targetType = options.targetType || project.targetType || 'Executable';
    const isLib = targetType === 'Static Library';
    const isDll = targetType === 'Dynamic Link Library';
    const isExe = !isLib && !isDll;

    // Application Icon (only for Executable by default, or if explicitly provided)
    if (isExe) {
      let icon = options.iconFile && fs.existsSync(options.iconFile) ? options.iconFile : undefined;
      if (!icon) {
        const defaultIcon = path.join(installation.root, 'bin', 'default.ico');
        if (fs.existsSync(defaultIcon)) {
          icon = defaultIcon;
        }
      }
      if (icon) {
        lines.push(`2 ICON "${icon.replace(/\\/g, '\\\\')}"`);
      }
    } else if (options.iconFile && fs.existsSync(options.iconFile)) {
      lines.push(`2 ICON "${options.iconFile.replace(/\\/g, '\\\\')}"`);
    }

    // Windows Application / DLL Manifest
    if (options.manifestEmbed !== false) {
      const manifestFile = options.manifestPath && fs.existsSync(options.manifestPath)
        ? options.manifestPath
        : path.join(outputDir, 'manifest.xml');
      if (fs.existsSync(manifestFile)) {
        const manifestResId = isDll ? 2 : 1;
        lines.push(`${manifestResId} 24 "${manifestFile.replace(/\\/g, '\\\\')}"`);
      }
    }
    lines.push('');

    // Embed project .UIRs if enabled
    if (embedProjectUirs) {
      lines.push('// Embedded Project .UIRs');
      for (const file of project.files) {
        if (!file.excluded && (file.type === 'User Interface Resource' || file.absolutePath.toLowerCase().endsWith('.uir'))) {
          const uirFileName = path.basename(file.absolutePath);
          lines.push(`${uirFileName} UIRFileType "${file.absolutePath.replace(/\\/g, '\\\\')}"`);
        }
      }
      lines.push('');
    }

    // Stringtable
    lines.push('STRINGTABLE DISCARDABLE');
    lines.push('BEGIN');
    lines.push(`  65535  "${projectRef.name}"`);
    lines.push('END');
    lines.push('');

    // Version Info
    const isDebug = !effectiveConfig.isRelease;
    const desc = `${projectRef.name} (${effectiveConfig.displayLabel})`;
    lines.push('VS_VERSION_INFO VERSIONINFO');
    lines.push(' FILEVERSION 1,0,0,0');
    lines.push(' PRODUCTVERSION 1,0,0,0');
    lines.push(' FILEFLAGSMASK VS_FFI_FILEFLAGSMASK');
    lines.push(` FILEFLAGS ${isDebug ? '0x1L' : '0x0L'}`);
    lines.push(' FILEOS VOS__WINDOWS32');
    const fileType = isDll ? 'VFT_DLL' : isLib ? 'VFT_STATIC_LIB' : 'VFT_APP';
    lines.push(` FILETYPE ${fileType}`);
    lines.push(' FILESUBTYPE VFT_UNKNOWN');
    lines.push('BEGIN');
    lines.push('    BLOCK "StringFileInfo"');
    lines.push('    BEGIN');
    lines.push('        BLOCK "040904b0"');
    lines.push('        BEGIN');
    lines.push(`            VALUE "CompanyName", "Megaris s.r.l.\\0"`);
    lines.push(`            VALUE "FileDescription", "${desc}\\0"`);
    lines.push(`            VALUE "FileVersion", "1.0\\0"`);
    lines.push(`            VALUE "InternalName", "${projectRef.name}\\0"`);
    lines.push(`            VALUE "LegalCopyright", "Copyright 2026\\0"`);
    lines.push(`            VALUE "OriginalFilename", "${path.basename(options.finalTargetPath)}\\0"`);
    lines.push(`            VALUE "ProductName", "${projectRef.name}\\0"`);
    lines.push(`            VALUE "ProductVersion", "1.0\\0"`);
    lines.push('        END');
    lines.push('    END');
    lines.push('    BLOCK "VarFileInfo"');
    lines.push('    BEGIN');
    lines.push('        VALUE "Translation", 0x409, 0x4b0');
    lines.push('    END');
    lines.push('END');
    lines.push('');

    // Automatic custom RC include (Hybrid approach)
    let userRc: string | undefined;
    if (customRcPath) {
      userRc = path.isAbsolute(customRcPath) ? customRcPath : path.join(projectDir, customRcPath);
    } else {
      const defaultPrjRc = path.join(projectDir, `${projectRef.name}.rc`);
      if (fs.existsSync(defaultPrjRc)) {
        userRc = defaultPrjRc;
      }
    }

    if (userRc && fs.existsSync(userRc)) {
      lines.push('// User-defined Custom Resource File');
      lines.push(`#include "${userRc.replace(/\\/g, '\\\\')}"`);
      lines.push('');
    }

    fs.writeFileSync(rcPath, lines.join('\n'), 'utf-8');
  }

  private generateCompilerOptions(
    ccOptionsPath: string,
    ccNoDepPath: string,
    options: NinjaGenerationOptions,
    fpInfo?: ResolvedFunctionPanels
  ): void {
    const { installation, effectiveConfig, projectRef, project } = options;
    const is64 = effectiveConfig.is64Bit;
    const projectDir = path.dirname(projectRef.absolutePath);

    // CC_no_dep_options.txt: -force-include-file mappings
    const noDepTokens: string[] = [];
    for (const f of project.files) {
      if (f.type === 'CSource' || f.type === 'Include') {
        const rel = path.basename(f.absolutePath);
        noDepTokens.push(`-force-include-file "${rel}";"${f.absolutePath}"`);
      }
    }
    if (fpInfo) {
      for (const src of fpInfo.sourceFiles) {
        const rel = path.basename(src);
        noDepTokens.push(`-force-include-file "${rel}";"${src}"`);
      }
    }
    fs.writeFileSync(ccNoDepPath, noDepTokens.join(' ') + '\n', 'utf-8');

    // CC_options.txt
    const includeDirs = this.getStandardIncludeDirectories(installation, is64, projectDir);
    if (project.includePaths) {
      for (const inc of project.includePaths) {
        if (!includeDirs.some((d) => path.normalize(d).toLowerCase() === path.normalize(inc).toLowerCase())) {
          includeDirs.push(inc);
        }
      }
    }
    if (fpInfo) {
      for (const inc of fpInfo.includeDirs) {
        if (!includeDirs.some((d) => path.normalize(d).toLowerCase() === path.normalize(inc).toLowerCase())) {
          includeDirs.push(inc);
        }
      }
    }
    const triple = is64 ? 'amd64-pc-win32' : 'i386-pc-win32';
    const stackAlign = is64 ? '16' : '8';

    const opts: string[] = [
      `-triple ${triple}`,
      `-mstack-alignment=${stackAlign}`,
      '-fno-caret-diagnostics',
      '-fno-gnu-keywords',
      '-fms-compatibility',
      '-mms-bitfields',
      '-fmath-errno',
      '-Wno-everything',
      '-Werror=gnu',
      '-Werror=pointer-arith',
      '-Werror=invalid-return',
      '-fascii-in-identifiers',
      '-mdisable-fp-elim',
      '-Wuninitialized',
      '-Wreturn-type',
      '-Werror=implicit-function-declaration',
      '-Wchar-init',
      '-Wpointer-int-conv',
      '-Wint-conversion',
      '-Wpointer-conv',
      '-Wmissing-return-value',
      '-Winvalid-return',
      '-Wduplicate-decl-specifier',
      '-Wknr-promoted-parameter',
      '-fdiagnostics-show-option',
      '-cvi-debugging=standard',
      '-cvi-no-builtin-functions',
      '-Wuninitialized-runtime'
    ];

    if (!is64) {
      opts.push('-Wpointer-sign', '-Wunreachable-code', '-Wparentheses', '-Wunused-variable');
    }

    for (const inc of includeDirs) {
      if (fs.existsSync(inc)) {
        opts.push(`-I "${inc}"`);
      }
    }

    fs.writeFileSync(ccOptionsPath, opts.join(' ') + '\n', 'utf-8');
  }

  private getStandardIncludeDirectories(installation: CviInstallation, is64: boolean, projectDir: string): string[] {
    const root = installation.root;
    const progFilesX86 = process.env['ProgramFiles(x86)'] ?? 'C:\\Program Files (x86)';
    const progData = process.env.ProgramData ?? 'C:\\ProgramData';
    const niShared = path.join(progFilesX86, 'National Instruments', 'Shared', 'CVI');
    const label = installation.label || 'CVI2020';

    const dirs: string[] = [
      projectDir,
      path.join(root, 'toolslib', 'activex', 'word'),
      path.join(root, 'toolslib', 'activex', 'excel'),
      path.join(root, 'toolslib', 'custctrl'),
      path.join(root, 'toolslib', 'custctrl', 'custsupp'),
      path.join(root, 'toolslib', 'cvirtsup'),
      path.join(root, 'toolslib', 'datasock'),
      path.join(root, 'toolslib', 'daqUtil'),
      path.join(root, 'toolslib', 'printing'),
      path.join(root, 'toolslib', 'toolbox'),
      path.join(root, 'toolslib', 'reportgen'),
      path.join(root, 'toolslib', 'localui'),
      path.join(root, 'instr'),
      path.join(niShared, 'toolslib', 'custctrl'),
      path.join(niShared, 'toolslib', 'custctrl', 'custsupp'),
      path.join(niShared, 'instr'),
      path.join(progData, 'National Instruments', label, 'instr'),
      path.join(root, 'include'),
      path.join(niShared, 'include'),
      path.join(progData, 'National Instruments', label, 'include'),
      path.join(progData, 'National Instruments', 'CVI', 'include'),
      path.join(root, 'include', 'ansi'),
      path.join(root, 'include', 'clang', '3.3'),
      'C:\\Program Files\\IVI Foundation\\IVI\\Include',
      is64
        ? 'C:\\Program Files\\IVI Foundation\\VISA\\win64\\include'
        : 'C:\\Program Files (x86)\\IVI Foundation\\VISA\\winnt\\include',
      installation.sdkHeaderPath ?? path.join(progFilesX86, 'National Instruments', 'Shared', 'MSDTRedistributables', 'SDKHeaderFiles', '8.1'),
      path.join(root, 'bin'),
      path.join(niShared, 'Bin')
    ];

    return dirs;
  }

  private generateLinkOptions(
    linkOptionsPath: string,
    intermediateTarget: string,
    rcPath: string,
    options: NinjaGenerationOptions,
    fpInfo?: ResolvedFunctionPanels
  ): void {
    const { project, projectRef, installation, effectiveConfig, outputDir } = options;
    const is64 = effectiveConfig.is64Bit;
    const isRelease = effectiveConfig.isRelease;
    const targetType = options.targetType || project.targetType || 'Executable';
    const isLib = targetType === 'Static Library';
    const isDll = targetType === 'Dynamic Link Library';

    // Static Library link options
    if (isLib) {
      const lines: string[] = ['-nologo', `-out:${intermediateTarget}`, `-arch:${is64 ? 'x64' : 'x86'}`];
      for (const f of project.files) {
        if (!f.excluded && f.type === 'CSource') {
          const objName = `${path.basename(f.absolutePath, path.extname(f.absolutePath))}.obj`;
          lines.push(`-in:${path.join(outputDir, objName)}`);
        }
      }
      if (fpInfo) {
        for (const src of fpInfo.sourceFiles) {
          const objName = `${path.basename(src, path.extname(src))}.obj`;
          lines.push(`-in:${path.join(outputDir, objName)}`);
        }
      }
      for (const f of project.files) {
        if (!f.excluded && f.type === 'Object') {
          lines.push(`-in:${f.absolutePath}`);
        }
      }
      if (fpInfo) {
        for (const obj of fpInfo.objectsAndLibs) {
          if (obj.toLowerCase().endsWith('.obj')) {
            lines.push(`-in:${obj}`);
          }
        }
      }
      fs.writeFileSync(linkOptionsPath, lines.join('\n') + '\n', 'utf-8');
      return;
    }

    const lines: string[] = ['-nologo', `-out:${intermediateTarget}`, `-arch:${is64 ? 'x64' : 'x86'}`, '-timestamp'];

    if (isDll) {
      const intermediateLib = path.join(outputDir, `${path.basename(intermediateTarget, path.extname(intermediateTarget))}.lib`);
      lines.push(`-implib:${intermediateLib}`);
    }

    if (!isRelease) {
      lines.push('-debug:2');
    }

    lines.push(`-project:${projectRef.absolutePath}`);
    const resFile = path.join(outputDir, 'resources.res');
    lines.push(`-res:${resFile}`);

    // Entry point based on target type
    if (isDll) {
      if (isRelease) {
        lines.push(is64 ? '-entry:CVIDllMainStartupCode' : '-entry:_CVIDllMainStartupCode@12');
      } else {
        lines.push(is64 ? '-entry:CVIDllMainStartupCodeForDebugging' : '-entry:_CVIDllMainStartupCodeForDebugging@12');
      }
      lines.push('-base:0x10000000');
    } else {
      if (isRelease) {
        lines.push(is64 ? '-entry:CVIWinMainStartupCode' : '-entry:_CVIWinMainStartupCode@0');
      } else {
        lines.push(is64 ? '-entry:CVIWinMainStartupCodeForDebugging' : '-entry:_CVIWinMainStartupCodeForDebugging@0');
      }
      lines.push('-base:0x400000');
    }
    lines.push(`-linked:${path.join(outputDir, 'linkersummary.txt')}`);
    lines.push(`-dlldeps:${path.join(outputDir, 'dlldependencies.txt')}`);
    lines.push(`-licensing:${path.join(outputDir, 'linkerlicensing.txt')}`);
    lines.push(`-browsedeps:${path.join(outputDir, 'moduledependencies.txt')}`);
    lines.push(`-stackreserve:${is64 ? '1048576' : '250000'}`);
    lines.push('-stackcommit:4096');

    // Input objects
    for (const f of project.files) {
      if (!f.excluded && f.type === 'CSource') {
        const objName = `${path.basename(f.absolutePath, path.extname(f.absolutePath))}.obj`;
        lines.push(`-in:${path.join(outputDir, objName)}`);
      }
    }
    if (fpInfo) {
      for (const src of fpInfo.sourceFiles) {
        const objName = `${path.basename(src, path.extname(src))}.obj`;
        lines.push(`-in:${path.join(outputDir, objName)}`);
      }
    }

    // Input library / object files defined in .prj
    for (const f of project.files) {
      if (!f.excluded && (f.type === 'Library' || f.type === 'Object')) {
        lines.push(`-more:${f.absolutePath}`);
      }
    }

    // Function Panel (Instrument Driver) objects and libraries
    if (fpInfo) {
      for (const objOrLib of fpInfo.objectsAndLibs) {
        lines.push(`-more:${objOrLib}`);
      }
    }

    // Standard CVI and Windows libraries
    const stdLibs = this.getStandardLibraries(installation, is64);
    for (const lib of stdLibs) {
      if (fs.existsSync(lib)) {
        lines.push(`-more:${lib}`);
      }
    }

    fs.writeFileSync(linkOptionsPath, lines.join('\n') + '\n', 'utf-8');
  }

  private getStandardLibraries(installation: CviInstallation, is64: boolean): string[] {
    const root = installation.root;
    const progFilesX86 = process.env['ProgramFiles(x86)'] ?? 'C:\\Program Files (x86)';
    const niShared = path.join(progFilesX86, 'National Instruments', 'Shared', 'CVI', 'Bin');
    const msvcDir = path.join(root, 'bin', is64 ? 'msvc64' : 'msvc');
    const niSharedMsvc = path.join(niShared, is64 ? 'msvc64' : 'msvc');
    const sdkLib = is64 ? installation.windowsSdkLibPath64 : installation.windowsSdkLibPath32;

    const libs: string[] = [
      path.join(msvcDir, 'cvistart.lib'),
      path.join(msvcDir, 'cvi.lib'),
      path.join(msvcDir, 'advanlys.lib'),
      ...(sdkLib ? [path.join(sdkLib, 'advapi32.lib'), path.join(sdkLib, 'bufferoverflowu.lib')] : []),
      path.join(msvcDir, 'cviauto.lib'),
      path.join(msvcDir, 'cvidotnet.lib'),
      path.join(msvcDir, 'cvinetstreams.lib'),
      path.join(msvcDir, 'cvinetv.lib'),
      path.join(msvcDir, 'cvintwrk.lib'),
      path.join(msvcDir, 'cvitdms.lib'),
      ...(sdkLib ? [path.join(sdkLib, 'gdi32.lib'), path.join(sdkLib, 'kernel32.lib')] : []),
      path.join(niSharedMsvc, 'NIDAQmx.lib'),
      path.join(niSharedMsvc, 'nisyscfg.lib'),
      path.join(msvcDir, 'omp.lib'),
      path.join(root, 'toolslib', 'toolbox', is64 ? 'msvc64' : 'msvc', 'toolbox.obj'),
      ...(sdkLib ? [path.join(sdkLib, 'user32.lib'), path.join(sdkLib, 'uuid.lib')] : []),
      path.join(niSharedMsvc, 'visa.lib'),
      ...(sdkLib ? [path.join(sdkLib, 'winmm.lib')] : [])
    ];

    return libs;
  }

  private generateNinjaFile(
    ninjaFile: string,
    intermediateTarget: string,
    rcPath: string,
    options: NinjaGenerationOptions,
    fpInfo?: ResolvedFunctionPanels
  ): void {
    const { installation, effectiveConfig, project, outputDir, finalTargetPath } = options;
    const is64 = effectiveConfig.is64Bit;
    const isDebug = !effectiveConfig.isRelease;
    const clangExe = installation.clangExe ?? path.join(installation.root, 'bin', 'clang', '3.3', 'clang.exe');
    const rcExe = installation.rcExe ?? 'rc.exe';
    const cvilinkExe = installation.cvilinkExe ?? path.join(installation.root, 'bin', 'cvilink.exe');
    const sdkHeaders = installation.sdkHeaderPath ?? '';
    const debugFlag = isDebug ? '-g' : '';

    // User-defined Compiler Defines from Build Options
    const userDefines = parseUserDefines(options.compilerDefines || '');
    const userDefineFlags = userDefines.map(formatDefineFlag);

    // Defines for clang
    const defines = [
      '-D_CVI_="2000"',
      is64 ? '-D_NI_x64_="1"' : '-D_NI_i386_="1"',
      '-D_NI_mswin_="1"',
      is64 ? '-D_NI_mswin64_="1"' : '-D_NI_mswin32_="1"',
      !effectiveConfig.isRelease ? '-D_CVI_DEBUG_="1"' : '',
      project.targetType === 'Dynamic Link Library' ? '-D_CVI_DLL_="1"' : '-D_CVI_EXE_="1"',
      '-D_LINK_CVIRTE_="1"',
      '-D_CVI_FDS_="1"',
      '-D_CVI_USE_FUNCS_FOR_VARS_="1"',
      '-D__DEFALIGN="8"',
      '-D_NI_VC_="220"',
      '-D_WIN32="1"',
      is64 ? '-D_WIN64="1"' : '',
      '-DWIN32="1"',
      is64 ? '-DWIN64="1"' : '',
      '-D__WIN32__="1"',
      is64 ? '-D__WIN64__="1"' : '',
      '-D_WINDOWS="1"',
      '-D__NT__="1"',
      is64 ? '-D_M_X64="1" -D_M_AMD64="1"' : '-D_M_IX86="400"',
      '-D__FLAT__="1"',
      '-D_PUSHPOP_SUPPORTED="1"',
      '-D_CVI_C99_EXTENSIONS_="1"',
      '-D_CVI_PROFILE_LEVEL_="0"',
      '-D_TARGET_FILE_VERSION_="\\"1.0.0.0\\""',
      '-D_TARGET_PRODUCT_VERSION_="\\"1.0.0.0\\""',
      `-D_CVI_CONFIGURATION_NAME_="\\"${effectiveConfig.displayLabel}\\""`,
      '-D_CVI_RTE_SHARED_="1"',
      ...userDefineFlags
    ].filter(Boolean).join(' ');

    const targetType = options.targetType || project.targetType || 'Executable';
    const isLib = targetType === 'Static Library';
    const isDll = targetType === 'Dynamic Link Library';

    const escapeNinja = (p: string): string => p.replace(/\$/g, '$$').replace(/:/g, '$:').replace(/ /g, '$ ');

    const lines: string[] = [
      '# Generated by LabWindows/CVI Tools for VS Code',
      'ninja_required_version = 1.8',
      '',
      `cvi_clang = ${clangExe}`,
      `cvi_rc = ${rcExe}`,
      `cvi_link = ${cvilinkExe}`,
      `sdk_headers = ${sdkHeaders}`,
      `arch_cpu = ${is64 ? 'x86-64' : 'i386'}`,
      `cvi_defines = ${defines}`,
      `debug_flag = ${debugFlag}`,
      `project_includes = ${(project.includePaths || []).map((inc) => `-I "${inc.replace(/\\/g, '/')}"`).join(' ')}`,
      '',
      'rule compile_c',
      '  command = "$cvi_clang" -cc1 -nostdsysteminc -fno-builtin-include-notes -emit-obj -add-plugin cvi-emit-defprots -plugin-arg-cvi-emit-defprots $out.cvidefprots -cvi-file-encoding=ansi -fcvi-decorate-path-names -target-cpu $arch_cpu $debug_flag -std=c99 $project_includes @"CC_no_dep_options.txt" @"CC_options.txt" $cvi_defines -dependency-file $out.d -MT $out -o $out $in',
      '  description = CC $in',
      '  depfile = $out.d',
      '  deps = gcc',
      ''
    ];

    if (!isLib) {
      lines.push(
        'rule compile_rc',
        '  command = "$cvi_rc" /d _CVI_ /i "$sdk_headers" /fo $out $in',
        '  description = RC $in',
        ''
      );
    }

    lines.push(
      'rule link',
      '  command = "$cvi_link" -cmd:link_options.txt -flags:0 -expiry:0',
      '  description = LINK $out',
      '',
      'rule copy_target',
      '  command = powershell -NoProfile -NonInteractive -Command "Copy-Item -Path \'$in\' -Destination \'$out\' -Force"',
      '  description = COPY $in -> $out',
      '',
      'rule action',
      '  command = cmd.exe /c $cmd',
      '  description = $desc',
      ''
    );

    // Pre-build actions
    let preBuildEdge: string | undefined;
    if (options.preBuildActions && options.preBuildActions.length > 0) {
      preBuildEdge = 'pre_build_step';
      const cmdStr = options.preBuildActions.join(' && ').replace(/"/g, '\\"');
      lines.push(`build ${preBuildEdge}: action`);
      lines.push(`  cmd = ${cmdStr}`);
      lines.push(`  desc = Pre-build action`);
      lines.push('');
    }

    // Build object files
    const objFiles: string[] = [];
    for (const f of project.files) {
      if (!f.excluded && f.type === 'CSource') {
        const objName = `${path.basename(f.absolutePath, path.extname(f.absolutePath))}.obj`;
        const objTarget = escapeNinja(path.join(outputDir, objName));
        const srcTarget = escapeNinja(f.absolutePath);
        objFiles.push(objTarget);

        if (preBuildEdge) {
          lines.push(`build ${objTarget}: compile_c ${srcTarget} || ${preBuildEdge}`);
        } else {
          lines.push(`build ${objTarget}: compile_c ${srcTarget}`);
        }
      }
    }

    if (fpInfo) {
      for (const src of fpInfo.sourceFiles) {
        const objName = `${path.basename(src, path.extname(src))}.obj`;
        const objTarget = escapeNinja(path.join(outputDir, objName));
        const srcTarget = escapeNinja(src);
        objFiles.push(objTarget);

        if (preBuildEdge) {
          lines.push(`build ${objTarget}: compile_c ${srcTarget} || ${preBuildEdge}`);
        } else {
          lines.push(`build ${objTarget}: compile_c ${srcTarget}`);
        }
      }
    }
    lines.push('');

    let linkDeps = '';
    if (isLib) {
      linkDeps = objFiles.join(' ');
    } else {
      // Compile RC
      const resTarget = escapeNinja(path.join(outputDir, 'resources.res'));
      const rcSource = escapeNinja(rcPath);
      const uirDeps: string[] = [];
      if (options.embedProjectUirs) {
        for (const f of project.files) {
          if (!f.excluded && (f.type === 'User Interface Resource' || f.absolutePath.toLowerCase().endsWith('.uir'))) {
            uirDeps.push(escapeNinja(f.absolutePath));
          }
        }
      }
      if (options.manifestEmbed !== false && !options.manifestPath) {
        uirDeps.push(escapeNinja(path.join(outputDir, 'manifest.xml')));
      }
      const uirDepString = uirDeps.length > 0 ? ` | ${uirDeps.join(' ')}` : '';
      lines.push(`build ${resTarget}: compile_rc ${rcSource}${uirDepString}`);
      lines.push('');
      linkDeps = [...objFiles, resTarget].join(' ');
    }

    // Link
    const intermedTargetEsc = escapeNinja(intermediateTarget);
    lines.push(`build ${intermedTargetEsc}: link ${linkDeps}`);
    lines.push('');

    // Copy target to final destination
    const finalTargetEsc = escapeNinja(finalTargetPath);
    lines.push(`build ${finalTargetEsc}: copy_target ${intermedTargetEsc}`);
    lines.push('');

    let finalLibEsc: string | undefined;
    if (isDll) {
      const intermediateLib = path.join(outputDir, `${path.basename(intermediateTarget, path.extname(intermediateTarget))}.lib`);
      const finalLib = path.join(path.dirname(finalTargetPath), `${path.basename(finalTargetPath, path.extname(finalTargetPath))}.lib`);
      finalLibEsc = escapeNinja(finalLib);
      lines.push(`build ${finalLibEsc}: copy_target ${escapeNinja(intermediateLib)}`);
      lines.push('');
    }

    // Post-build actions
    let topTarget = isDll && finalLibEsc ? `${finalTargetEsc} ${finalLibEsc}` : finalTargetEsc;
    if (options.postBuildActions && options.postBuildActions.length > 0) {
      const postBuildEdge = 'post_build_step';
      const cmdStr = options.postBuildActions.join(' && ').replace(/"/g, '\\"');
      lines.push(`build ${postBuildEdge}: action ${topTarget}`);
      lines.push(`  cmd = ${cmdStr}`);
      lines.push(`  desc = Post-build action`);
      lines.push('');
      topTarget = postBuildEdge;
    }

    lines.push(`default ${topTarget}`);
    lines.push('');

    fs.writeFileSync(ninjaFile, lines.join('\n'), 'utf-8');
  }

  /**
   * Discovers and resolves Function Panel (.fp) Instrument Driver dependencies.
   * Resolves precompiled .obj / .lib binaries, local .c source files, and embedded
   * secondary .fp references (e.g. toolbar.fp referencing cktoolbr.fp, inifile.fp, toolbox.fp).
   */
  public resolveFunctionPanels(options: NinjaGenerationOptions): ResolvedFunctionPanels {
    const { project, projectRef, installation, effectiveConfig } = options;
    const is64 = effectiveConfig.is64Bit;
    const archDir = is64 ? 'msvc64' : 'msvc';
    const projectDir = path.dirname(projectRef.absolutePath);

    const progFilesX86 = process.env['ProgramFiles(x86)'] ?? 'C:\\Program Files (x86)';
    const niShared = path.join(progFilesX86, 'National Instruments', 'Shared', 'CVI');

    const searchDirs: string[] = [
      projectDir,
      path.join(installation.root, 'toolslib', 'toolbox'),
      path.join(installation.root, 'toolslib', 'custctrl'),
      path.join(installation.root, 'toolslib', 'custctrl', 'custsupp'),
      path.join(installation.root, 'toolslib', 'reportgen'),
      path.join(installation.root, 'toolslib', 'printing'),
      path.join(installation.root, 'toolslib', 'datasock'),
      path.join(installation.root, 'toolslib', 'localui'),
      path.join(installation.root, 'toolslib', 'activex', 'excel'),
      path.join(installation.root, 'toolslib', 'activex', 'word'),
      path.join(installation.root, 'instr'),
      path.join(niShared, 'toolslib', 'custctrl'),
      path.join(niShared, 'toolslib', 'custctrl', 'custsupp'),
      path.join(niShared, 'instr')
    ];

    const objectsAndLibs: string[] = [];
    const sourceFiles: string[] = [];
    const includeDirs: string[] = [];
    const visitedFp = new Set<string>();
    const queue: string[] = [];

    // Enqueue all active .fp files from project
    for (const f of project.files) {
      if (!f.excluded && (f.type === 'Function Panel' || f.absolutePath.toLowerCase().endsWith('.fp'))) {
        queue.push(f.absolutePath);
      }
    }

    while (queue.length > 0) {
      const currentFp = queue.shift()!;
      const norm = path.normalize(currentFp).toLowerCase();
      if (visitedFp.has(norm)) {
        continue;
      }
      visitedFp.add(norm);

      const fpDir = path.dirname(currentFp);
      const baseName = path.basename(currentFp, path.extname(currentFp));
      includeDirs.push(fpDir);

      // Check precompiled binaries in fpDir
      const candidateObjArch = path.join(fpDir, archDir, `${baseName}.obj`);
      const candidateLibArch = path.join(fpDir, archDir, `${baseName}.lib`);
      const candidateObj = path.join(fpDir, `${baseName}.obj`);
      const candidateLib = path.join(fpDir, `${baseName}.lib`);
      const candidateC = path.join(fpDir, `${baseName}.c`);

      if (fs.existsSync(candidateObjArch)) {
        objectsAndLibs.push(candidateObjArch);
      } else if (fs.existsSync(candidateLibArch)) {
        objectsAndLibs.push(candidateLibArch);
      } else if (fs.existsSync(candidateObj)) {
        objectsAndLibs.push(candidateObj);
      } else if (fs.existsSync(candidateLib)) {
        objectsAndLibs.push(candidateLib);
      } else if (fs.existsSync(candidateC)) {
        sourceFiles.push(candidateC);
      }

      // Check if currentFp exists on disk and scan for child .fp references
      if (fs.existsSync(currentFp)) {
        try {
          const content = fs.readFileSync(currentFp).toString('latin1');
          const fpMatches = content.match(/[A-Za-z0-9_\-]+\.fp/gi);
          if (fpMatches) {
            for (const childFpName of fpMatches) {
              if (childFpName.toLowerCase() === path.basename(currentFp).toLowerCase()) {
                continue;
              }
              // Locate child .fp file
              let childPath: string | undefined;
              const localCandidates = [
                path.join(fpDir, childFpName),
                path.join(fpDir, 'custsupp', childFpName),
                ...searchDirs.map((d) => path.join(d, childFpName))
              ];
              for (const cand of localCandidates) {
                if (fs.existsSync(cand)) {
                  childPath = cand;
                  break;
                }
              }
              if (childPath && !visitedFp.has(path.normalize(childPath).toLowerCase())) {
                queue.push(childPath);
              }
            }
          }
        } catch {
          // Ignore read errors
        }
      }
    }

    const unique = (arr: string[]): string[] => {
      const seen = new Set<string>();
      const res: string[] = [];
      for (const item of arr) {
        const k = path.normalize(item).toLowerCase();
        if (!seen.has(k)) {
          seen.add(k);
          res.push(item);
        }
      }
      return res;
    };

    return {
      objectsAndLibs: unique(objectsAndLibs),
      sourceFiles: unique(sourceFiles),
      includeDirs: unique(includeDirs)
    };
  }
}

export function parseUserDefines(rawDefines: string): string[] {
  if (!rawDefines || !rawDefines.trim()) {
    return [];
  }
  const result: string[] = [];
  const tokens = rawDefines.match(/(?:[^\s"]+|"[^"]*")+/g) || [];
  for (const token of tokens) {
    let clean = token.trim();
    if (clean.startsWith('"') && clean.endsWith('"')) {
      clean = clean.slice(1, -1).trim();
    }
    if (clean.startsWith('/D') || clean.startsWith('-D') || clean.startsWith('/d') || clean.startsWith('-d')) {
      clean = clean.slice(2).trim();
    }
    if (clean.startsWith('"') && clean.endsWith('"')) {
      clean = clean.slice(1, -1).trim();
    }
    if (clean) {
      result.push(clean);
    }
  }
  return result;
}

export function formatDefineFlag(symbol: string): string {
  const eqIndex = symbol.indexOf('=');
  if (eqIndex > 0) {
    const name = symbol.slice(0, eqIndex).trim();
    let value = symbol.slice(eqIndex + 1).trim();
    if ((value.startsWith('"') && value.endsWith('"')) || (value.startsWith("'") && value.endsWith("'"))) {
      value = value.slice(1, -1);
    }
    return `-D${name}="${value}"`.replace(/\$/g, '$$$$');
  }
  return `-D${symbol}="1"`.replace(/\$/g, '$$$$');
}
