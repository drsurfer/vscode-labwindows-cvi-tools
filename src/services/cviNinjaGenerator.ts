import * as cp from 'child_process';
import * as fs from 'fs';
import * as path from 'path';
import { CviBuildMode, CviInstallation, CviProject, CviWorkspaceProjectRef } from '../model/types';
import { CviBuildOptions, CviParser } from '../model/cviParser';
import {
  CviNativeTargetSettings,
  expandTargetVersionFields,
  parseNumericVersionParts,
  resolveDllImportLibFilename
} from '../model/cviTargetSettings';
import { CviVersionProfile, resolveCviVersionProfile } from '../model/cviVersionProfile';
import { hasFullDevelopmentSystemLicense } from '../utils/cviInstallationDiscovery';
import { ensureProjectBuildDirectory } from '../utils/pathUtils';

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
  buildOptions?: CviBuildOptions;
  targetSettings?: CviNativeTargetSettings;
  hasFdsLicense?: boolean;
  isUtf8?: boolean;
}

export interface ResolvedFunctionPanels {
  objectsAndLibs: string[];
  sourceFiles: string[];
  includeDirs: string[];
}

interface DllExportPlan {
  usePrelink: boolean;
  cviprelinkExe: string;
  includeFileExports: boolean;
  ignoreCompilerExports: boolean;
  exportHeaders: Array<{ headerPath: string; hdefsPath: string }>;
  defsPath?: string;
  outRcPath: string;
  prelinkOptionsPath: string;
  sourceObjectPaths: string[];
}

export class CviNinjaGenerator {
  constructor(private readonly parser: CviParser) {}

  /**
   * Writes UTF-8 content to `filePath` only if the file does not exist or its contents changed,
   * preserving original timestamps so Ninja does not perform spurious incremental rebuilds.
   */
  private writeFileIfChanged(filePath: string, content: string): boolean {
    try {
      if (fs.existsSync(filePath)) {
        const existing = fs.readFileSync(filePath, 'utf-8');
        if (existing === content) {
          return false;
        }
      }
    } catch {
      // Fallback to write on read failure
    }
    fs.writeFileSync(filePath, content, 'utf-8');
    return true;
  }

  /**
   * Generates all required discrete build files in outputDir.
   */
  generate(options: NinjaGenerationOptions): { ninjaFile: string; intermediateTarget: string } {
    const { outputDir, project } = options;
    ensureProjectBuildDirectory(outputDir, options.projectRef.absolutePath);

    const targetSettings = this.getEffectiveTargetSettings(options);
    const targetType = options.targetType || targetSettings?.targetType || project.targetType || 'Executable';
    const isLib = targetType === 'Static Library';

    // 0. Resolve Function Panel (Instrument Driver) dependencies
    const fpInfo = this.resolveFunctionPanels(options);

    // 1 & 2. Manifest and Resources (not applicable for Static Libraries)
    let rcPath = '';
    let rcInputs: { icon?: string; manifestFile?: string; userRc?: string } | undefined;
    if (!isLib) {
      const versionProfile = resolveCviVersionProfile({
        installation: options.installation,
        formatVersion: project.formatVersion,
        cviDir: project.cviDir
      }).profile;
      const manifestPlan = this.resolveManifestPlan(options, targetType, versionProfile);
      const manifestPath = path.join(outputDir, 'manifest.xml');
      if (manifestPlan.embed && !manifestPlan.customManifestPath) {
        this.generateManifest(
          manifestPath,
          options.installation,
          options.effectiveConfig.is64Bit,
          manifestPlan.useSxsManifest,
          manifestPlan.isDpiUnaware,
          versionProfile
        );
      }

      rcPath = path.join(outputDir, 'resources.in.rc');
      rcInputs = this.generateRcFile(rcPath, options, manifestPlan, versionProfile);
    }

    // 3. Generate CC_options.txt & CC_no_dep_options.txt
    const ccOptionsPath = path.join(outputDir, 'CC_options.txt');
    const ccNoDepPath = path.join(outputDir, 'CC_no_dep_options.txt');
    this.generateCompilerOptions(ccOptionsPath, ccNoDepPath, options, fpInfo);

    // 4. Resolve DLL exports / prelink plan and generate link_options.txt
    const intermediateTarget = path.join(outputDir, path.basename(options.finalTargetPath));
    const dllExportPlan = this.resolveDllExportPlan(
      options,
      targetType,
      targetSettings,
      intermediateTarget,
      rcPath,
      fpInfo
    );
    if (dllExportPlan?.usePrelink) {
      this.generatePrelinkOptions(dllExportPlan, rcPath, options, targetSettings);
    }

    const linkOptionsPath = path.join(outputDir, 'link_options.txt');
    this.generateLinkOptions(linkOptionsPath, intermediateTarget, rcPath, options, fpInfo, dllExportPlan);

    // 5. Generate build.ninja
    const ninjaFile = path.join(outputDir, 'build.ninja');
    this.generateNinjaFile(ninjaFile, intermediateTarget, rcPath, options, fpInfo, {
      ccOptionsPath,
      ccNoDepPath,
      linkOptionsPath,
      rcInputs,
      dllExportPlan
    });

    return { ninjaFile, intermediateTarget };
  }

  /**
   * Resolves whether a manifest should be embedded, which resource ID (`1` vs `2`) applies,
   * and whether user custom manifest vs environment default manifest (SxS / CVI 2020 DPI) is used.
   */
  private resolveManifestPlan(
    options: NinjaGenerationOptions,
    targetType: string,
    versionProfile: CviVersionProfile
  ): {
    embed: boolean;
    customManifestPath?: string;
    useSxsManifest: boolean;
    isDpiUnaware: boolean;
    resourceId: 1 | 2;
  } {
    const isDll = targetType === 'Dynamic Link Library';
    const targetSettings = this.getEffectiveTargetSettings(options);
    const bindingLower = (targetSettings?.runtimeBinding ?? '').toLowerCase();
    const isSxsEntireApp = bindingLower.includes('application') || bindingLower.includes('entire');
    const isSxsBinding = isSxsEntireApp || bindingLower.includes('side-by-side') || bindingLower.includes('sxs');
    const resourceId: 1 | 2 = (isDll || (isSxsBinding && !isSxsEntireApp)) ? 2 : 1;

    const customCandidate = options.manifestEmbed === true && options.manifestPath?.trim()
      ? options.manifestPath.trim()
      : undefined;
    if (customCandidate && fs.existsSync(customCandidate)) {
      return {
        embed: true,
        customManifestPath: customCandidate,
        useSxsManifest: false,
        isDpiUnaware: false,
        resourceId
      };
    }

    const isCvi2020OrNewer = versionProfile.numericVersion >= 2000;
    const embedDefault = isSxsBinding || isCvi2020OrNewer || options.manifestEmbed === true;
    return {
      embed: embedDefault,
      useSxsManifest: isSxsBinding,
      isDpiUnaware: isCvi2020OrNewer || !isSxsBinding,
      resourceId
    };
  }

  /**
   * Generates the environment default `manifest.xml` inside `.build` combining NI side-by-side
   * assembly dependencies (for Side-by-side bindings) and the DPI-unaware block from the CVI bin folder.
   */
  private generateManifest(
    manifestPath: string,
    installation: CviInstallation,
    is64: boolean,
    useSxsManifest: boolean,
    isDpiUnaware: boolean,
    versionProfile: CviVersionProfile
  ): void {
    const binDir = installation?.root ? path.join(installation.root, 'bin') : undefined;
    const dpiManifestFile = binDir ? path.join(binDir, 'dpi-unaware.manifest') : undefined;
    const defaultDpiBlock =
      '  <asmv3:application xmlns:asmv3="urn:schemas-microsoft-com:asm.v3">\n' +
      '    <asmv3:windowsSettings xmlns="http://schemas.microsoft.com/SMI/2005/WindowsSettings">\n' +
      '      <dpiAware>False</dpiAware>\n' +
      '    </asmv3:windowsSettings>\n' +
      '  </asmv3:application>\n';

    if (!useSxsManifest) {
      let xml =
        '<assembly xmlns="urn:schemas-microsoft-com:asm.v1" manifestVersion="1.0" xmlns:asmv3="urn:schemas-microsoft-com:asm.v3" >\n' +
        '  <asmv3:application>\n' +
        '    <asmv3:windowsSettings xmlns="http://schemas.microsoft.com/SMI/2005/WindowsSettings">\n' +
        '      <dpiAware>False</dpiAware>\n' +
        '    </asmv3:windowsSettings>\n' +
        '  </asmv3:application>\n' +
        '</assembly>\n';
      if (dpiManifestFile && fs.existsSync(dpiManifestFile)) {
        try {
          xml = fs.readFileSync(dpiManifestFile, 'utf-8');
        } catch { /* fallback to built-in DPI manifest */ }
      }
      this.writeFileIfChanged(manifestPath, xml);
      return;
    }

    const depFile = binDir ? path.join(binDir, is64 ? 'x64-dependency.manifest' : 'x86-dependency.manifest') : undefined;
    let dependencyInner = '';
    if (depFile && fs.existsSync(depFile)) {
      try {
        const raw = fs.readFileSync(depFile, 'utf-8');
        const matches = raw.match(/<dependency>[\s\S]*?<\/dependency>/gi);
        if (matches?.length) {
          dependencyInner = matches.map((block) => `  ${block.trim().replace(/\r?\n/g, '\n  ')}`).join('\n') + '\n';
        }
      } catch { /* fallback to synthesized dependency XML */ }
    }

    if (!dependencyInner) {
      const arch = is64 ? 'amd64' : 'x86';
      const majorVer = `${Math.floor(versionProfile.numericVersion / 100)}.0.0.49152`;
      const assemblies = is64
        ? ['ni.cvi.rte', 'ni.cvi.activex', 'ni.cvi.internet', 'ni.cvi.instrsup', 'ni.cvi.dotnet', 'ni.cvi.analysis', 'ni.cvi.netv', 'ni.cvi.cnetstreams', 'ni.cvi.tdms', 'ni.cvi.omp']
        : ['ni.cvi.rte', 'ni.cvi.activex', 'ni.cvi.internet', 'ni.cvi.datasocket', 'ni.cvi.instrsup', 'ni.cvi.dotnet', 'ni.cvi.analysis', 'ni.cvi.netv', 'ni.cvi.cnetstreams', 'ni.cvi.tdms', 'ni.cvi.omp', 'ni.cvi.ogl'];
      dependencyInner = assemblies
        .map((name) => `  <dependency>\n    <dependentAssembly>\n      <assemblyIdentity type="win32" name="${name}" version="${majorVer}" processorArchitecture="${arch}" publicKeyToken="0f735295e7682ad5" />\n    </dependentAssembly>\n  </dependency>`)
        .join('\n') + '\n';
    }

    const xml =
      '<?xml version="1.0" encoding="UTF-8" standalone="yes"?>\n' +
      '<assembly xmlns="urn:schemas-microsoft-com:asm.v1" manifestVersion="1.0">\n' +
      dependencyInner +
      (isDpiUnaware ? defaultDpiBlock : '') +
      '</assembly>\n';
    this.writeFileIfChanged(manifestPath, xml);
  }

  /**
   * Generates `resources.in.rc` containing icon, manifest (`1 24` or `2 24`), embedded `.uir`
   * resources, `STRINGTABLE` application title (`65535`), and macro-expanded `VS_VERSION_INFO`.
   */
  private generateRcFile(
    rcPath: string,
    options: NinjaGenerationOptions,
    manifestPlan?: {
      embed: boolean;
      customManifestPath?: string;
      useSxsManifest: boolean;
      isDpiUnaware: boolean;
      resourceId: 1 | 2;
    },
    resolvedVersionProfile?: CviVersionProfile
  ): { icon?: string; manifestFile?: string; userRc?: string } {
    const { project, projectRef, installation, effectiveConfig, customRcPath, embedProjectUirs, outputDir } = options;
    const projectDir = path.dirname(projectRef.absolutePath);
    const lines: string[] = [];

    lines.push('#pragma code_page(65001)');
    const sdkHeader = installation.sdkHeaderPath
      ? path.join(installation.sdkHeaderPath, 'winver.h')
      : 'winver.h';
    lines.push(`#include "${sdkHeader}"`);
    lines.push('');

    const targetSettings = this.getEffectiveTargetSettings(options);
    const targetType = options.targetType || targetSettings?.targetType || project.targetType || 'Executable';
    const isLib = targetType === 'Static Library';
    const isDll = targetType === 'Dynamic Link Library';
    const isExe = !isLib && !isDll;
    const escapeRcString = (value: string): string => value.replace(/\\/g, '\\\\').replace(/"/g, '\\"');

    // Application Icon (only for Executable by default, or if explicitly provided)
    let resolvedIcon: string | undefined;
    if (isExe) {
      let icon = options.iconFile && fs.existsSync(options.iconFile) ? options.iconFile : undefined;
      if (!icon) {
        const defaultIcon = path.join(installation.root, 'bin', 'default.ico');
        if (fs.existsSync(defaultIcon)) {
          icon = defaultIcon;
        }
      }
      if (icon) {
        resolvedIcon = icon;
        lines.push(`2 ICON "${icon.replace(/\\/g, '\\\\')}"`);
      }
    } else if (options.iconFile && fs.existsSync(options.iconFile)) {
      resolvedIcon = options.iconFile;
      lines.push(`2 ICON "${options.iconFile.replace(/\\/g, '\\\\')}"`);
    }

    // Windows Application / DLL Manifest
    let resolvedManifest: string | undefined;
    const effectiveManifestPlan = manifestPlan ?? {
      embed: options.manifestEmbed !== false,
      customManifestPath: options.manifestPath,
      useSxsManifest: false,
      isDpiUnaware: true,
      resourceId: (isDll ? 2 : 1) as 1 | 2
    };
    if (effectiveManifestPlan.embed) {
      const manifestFile = effectiveManifestPlan.customManifestPath && fs.existsSync(effectiveManifestPlan.customManifestPath)
        ? effectiveManifestPlan.customManifestPath
        : path.join(outputDir, 'manifest.xml');
      if (fs.existsSync(manifestFile)) {
        resolvedManifest = manifestFile;
        lines.push(`${effectiveManifestPlan.resourceId} 24 "${manifestFile.replace(/\\/g, '\\\\')}"`);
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

    // Stringtable 65535 = Application Title
    const appTitle = targetSettings?.applicationTitle?.trim() || projectRef.name;
    lines.push('STRINGTABLE DISCARDABLE');
    lines.push('BEGIN');
    lines.push(`  65535  "${escapeRcString(appTitle)}"`);
    lines.push('END');
    lines.push('');

    // Version Info
    const isDebug = !effectiveConfig.isRelease;
    const verProfile = resolvedVersionProfile ?? resolveCviVersionProfile({
      installation,
      formatVersion: project.formatVersion,
      cviDir: project.cviDir
    }).profile;
    const cviNum = verProfile.numericVersion || 2000;
    const cviYear = String(2000 + Math.floor(cviNum / 100));
    const fallbackCviVer = cviNum === 2000
      ? '20.0.0.0'
      : `${Math.floor(cviNum / 100)}.${Math.floor((cviNum % 100) / 10)}.${cviNum % 10}.0`;
    const cviVer = installation?.cviFileVersion || fallbackCviVer;
    const companyName = installation?.companyName ?? '';
    const configName = effectiveConfig.customName
      || (effectiveConfig.is64Bit ? (effectiveConfig.isRelease ? 'Release64' : 'Debug64') : (effectiveConfig.isRelease ? 'Release' : 'Debug'));
    const expandedVersion = targetSettings?.versionInfo
      ? expandTargetVersionFields(targetSettings.versionInfo, {
          mode: effectiveConfig.mode,
          outputPath: options.finalTargetPath,
          applicationTitle: targetSettings.applicationTitle ?? '',
          companyName,
          configName,
          is64Bit: effectiveConfig.is64Bit,
          isRelease: effectiveConfig.isRelease,
          cviYear,
          cviVer
        })
      : undefined;

    lines.push('VS_VERSION_INFO VERSIONINFO');
    lines.push(` FILEVERSION ${expandedVersion?.fileVersionTuple ?? '1,0,0,0'}`);
    lines.push(` PRODUCTVERSION ${expandedVersion?.productVersionTuple ?? '1,0,0,0'}`);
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
    if (expandedVersion) {
      for (const entry of expandedVersion.stringEntries) {
        lines.push(`            VALUE "${entry.key}", "${escapeRcString(entry.value)}\\0"`);
      }
    }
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

    let resolvedUserRc: string | undefined;
    if (userRc && fs.existsSync(userRc)) {
      resolvedUserRc = userRc;
      lines.push('// User-defined Custom Resource File');
      lines.push(`#include "${userRc}"`);
      lines.push('');
    }

    this.writeFileIfChanged(rcPath, lines.join('\n'));
    return { icon: resolvedIcon, manifestFile: resolvedManifest, userRc: resolvedUserRc };
  }

  private getEffectiveBuildOptions(options: NinjaGenerationOptions): CviBuildOptions {
    if (options.buildOptions) {
      return options.buildOptions;
    }
    if (options.projectRef?.absolutePath && fs.existsSync(options.projectRef.absolutePath)) {
      try {
        return this.parser.getNativeBuildOptions(options.projectRef.absolutePath, undefined, options.effectiveConfig.customName ?? options.effectiveConfig.mode);
      } catch {
        // Fallback to default
      }
    }
    const is64 = options.effectiveConfig.is64Bit;
    const isRelease = options.effectiveConfig.isRelease;
    return {
      callingConvention: 'cdecl',
      stackReserve: is64 ? 1048576 : 250000,
      stackCommit: 4096,
      imageBaseAddress: '0x00400000',
      optimizationLevel: isRelease ? 'Optimize for speed (level 2)' : 'No optimizations',
      profiling: 'Disabled',
      debuggingLevel: isRelease ? 'None' : 'Standard',
      detectUninitializedLocalsRuntime: !isRelease,
      compilerDefines: options.compilerDefines ?? '',
      selectedWarningLevel: 'Common',
      showWarningFlagsInBuildOutput: false,
      enableC99: true,
      enableOpenMP: false,
      compileWithPrecompiledInclude: false,
      precompiledIncludeFile: '',
      disabledWarningIds: [],
      errorWarningIds: [],
      requirePrototypes: true,
      requireReturnValues: true,
      uninitializedLocalsCompile: 'Aggressive',
      enableUnreferencedIdentifiersWarning: true,
      enablePointerMismatchWarning: true,
      enableUnreachableCodeWarning: true,
      enableAssignmentInConditionalWarning: true,
      concurrentCompiles: 4
    };
  }

  private getEffectiveTargetSettings(options: NinjaGenerationOptions): CviNativeTargetSettings | undefined {
    if (options.targetSettings) {
      return options.targetSettings;
    }
    if (options.projectRef?.absolutePath && fs.existsSync(options.projectRef.absolutePath)) {
      try {
        const configScope = options.effectiveConfig.customName ?? options.effectiveConfig.mode;
        return this.parser.getNativeTargetSettings(options.projectRef.absolutePath, configScope);
      } catch {
        // Fallback to undefined
      }
    }
    return undefined;
  }

  public generatePredefinedMacros(options: NinjaGenerationOptions): string[] {
    const { installation, effectiveConfig, project } = options;
    const is64 = effectiveConfig.is64Bit;
    const isRelease = effectiveConfig.isRelease;
    const buildOptions = this.getEffectiveBuildOptions(options);
    const targetSettings = this.getEffectiveTargetSettings(options);
    const versionProfile = resolveCviVersionProfile({
      installation,
      formatVersion: project.formatVersion,
      cviDir: project.cviDir
    }).profile;

    const targetType = options.targetType || targetSettings?.targetType || project.targetType || 'Executable';

    const cviVersion = resolveCviVersionMacro(installation, project.formatVersion);

    const flags: string[] = [
      `-D_CVI_="${cviVersion}"`,
      is64 ? '-D_NI_x64_="1"' : '-D_NI_i386_="1"',
      '-D_NI_mswin_="1"',
      is64 ? '-D_NI_mswin64_="1"' : '-D_NI_mswin32_="1"',
      isRelease ? '-DNDEBUG="1"' : '-D_CVI_DEBUG_="1"',
      targetType === 'Dynamic Link Library'
        ? '-D_CVI_DLL_="1"'
        : targetType === 'Static Library'
        ? '-D_CVI_LIB_="1"'
        : '-D_CVI_EXE_="1"'
    ];

    // Console Application switch (Executables only)
    if (targetType === 'Executable' && (targetSettings?.createConsoleApplication ?? false)) {
      flags.push('-D_CONSOLE="1"');
    }

    // Run-time support
    const runtimeSupport = (targetSettings?.runtimeSupport ?? '').toLowerCase();
    if (runtimeSupport.includes('instrument driver')) {
      flags.push('-D_LINK_INSTRSUP_="1"');
    } else if (runtimeSupport.includes('real-time') || runtimeSupport.includes('labview') || runtimeSupport.includes('lvrt')) {
      flags.push('-D_LINK_CVI_LVRT_="1"');
    } else {
      flags.push('-D_LINK_CVIRTE_="1"');
    }

    // Full Development System license check
    const isFds = options.hasFdsLicense ?? hasFullDevelopmentSystemLicense();
    if (isFds) {
      flags.push('-D_CVI_FDS_="1"');
    } else {
      flags.push('-D_CVI_BASE_="1"');
    }

    // Common Windows runtime & compiler compatibility macros
    flags.push(
      '-D_CVI_USE_FUNCS_FOR_VARS_="1"',
      '-D__DEFALIGN="8"',
      '-D_NI_VC_="220"',
      '-D_WIN32="1"'
    );
    if (is64) {
      flags.push('-D_WIN64="1"');
    }
    flags.push('-DWIN32="1"');
    if (is64) {
      flags.push('-DWIN64="1"');
    }
    flags.push('-D__WIN32__="1"');
    if (is64) {
      flags.push('-D__WIN64__="1"');
    }
    flags.push(
      '-D_WINDOWS="1"',
      '-D__NT__="1"'
    );

    if (is64) {
      flags.push('-D_M_X64="1"', '-D_M_AMD64="1"');
    } else {
      flags.push('-D_M_IX86="400"');
    }

    flags.push(
      '-D__FLAT__="1"',
      '-D_PUSHPOP_SUPPORTED="1"',
      `-D_CVI_C99_EXTENSIONS_="${buildOptions.enableC99 ? '1' : '0'}"`
    );

    // Profiling level (Release is always 0)
    let profileLevel = '0';
    if (!isRelease) {
      const prof = (buildOptions.profiling ?? '').toLowerCase();
      if (prof.includes('other') || prof.includes('calls') || prof.includes('level 2')) {
        profileLevel = '2';
      } else if (prof.includes('func') || prof.includes('level 1')) {
        profileLevel = '1';
      }
    }
    flags.push(`-D_CVI_PROFILE_LEVEL_="${profileLevel}"`);

    // Target Version Info
    const fileVer = cleanNumericVersion(
      targetSettings?.versionInfo?.numericFileVersion || targetSettings?.versionInfo?.fileVersion
    );
    const prodVer = cleanNumericVersion(
      targetSettings?.versionInfo?.numericProductVersion || targetSettings?.versionInfo?.productVersion
    );
    flags.push(`-D_TARGET_FILE_VERSION_="\\"${fileVer}\\""`);
    flags.push(`-D_TARGET_PRODUCT_VERSION_="\\"${prodVer}\\""`);

    if (versionProfile.requiresDefaultOpenMpDefine || buildOptions.enableOpenMP) {
      flags.push('-D_OPENMP="200505"');
    }

    // Configuration Name (e.g. "Debug", "Debug64", "Release", "Release64", or customName)
    let configName: string;
    if (effectiveConfig.customName) {
      configName = effectiveConfig.customName;
    } else {
      configName = is64 ? (isRelease ? 'Release64' : 'Debug64') : (isRelease ? 'Release' : 'Debug');
    }
    flags.push(`-D_CVI_CONFIGURATION_NAME_="\\"${configName}\\""`);

    // Runtime binding
    const runtimeBinding = (targetSettings?.runtimeBinding ?? '').toLowerCase();
    if (runtimeBinding.includes('application') || runtimeBinding.includes('entire')) {
      flags.push('-D_CVI_RTE_SXS_FOR_ENTIRE_APP_="1"');
    } else if (runtimeBinding.includes('side-by-side') || runtimeBinding.includes('sxs')) {
      if (targetType === 'Dynamic Link Library') {
        flags.push('-D_CVI_RTE_SXS_FOR_DLL_ONLY_="1"');
      } else {
        flags.push('-D_CVI_RTE_SXS_FOR_EXE_ONLY_="1"');
      }
    } else {
      flags.push('-D_CVI_RTE_SHARED_="1"');
    }

    // UTF-8 Character Set (supported in CVI 2020+ only)
    if (versionProfile.supportsEncodingFlag && options.isUtf8) {
      flags.push('-DCVI_UTF8="1"');
    }

    // User-defined Compiler Defines from Build Options
    const userDefines = parseUserDefines(options.compilerDefines || buildOptions.compilerDefines || '');
    const userDefineFlags = userDefines.map(formatDefineFlag);
    flags.push(...userDefineFlags);

    return flags;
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
    const versionProfile = resolveCviVersionProfile({
      installation,
      formatVersion: project.formatVersion,
      cviDir: project.cviDir
    }).profile;

    // CC_no_dep_options.txt: -force-include-file mappings
    const noDepTokens: string[] = [];
    for (const f of project.files) {
      const ext = path.extname(f.absolutePath).toLowerCase();
      const isHeaderOrSource = f.type === 'CSource' || f.type === 'Include' ||
        ['.h', '.hh', '.hpp', '.inc', '.c', '.inl'].includes(ext);
      if (isHeaderOrSource) {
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
    this.writeFileIfChanged(ccNoDepPath, noDepTokens.join(' ') + '\n');

    // CC_options.txt
    const includeDirs = this.getStandardIncludeDirectories(installation, is64, projectDir);

    // Add all project directories/subdirectories where project files reside
    const projectSubdirs = new Set<string>();
    projectSubdirs.add(projectDir);
    for (const f of project.files) {
      if (!f.excluded) {
        projectSubdirs.add(path.dirname(f.absolutePath));
      }
    }
    for (const dir of projectSubdirs) {
      if (!includeDirs.some((d) => path.normalize(d).toLowerCase() === path.normalize(dir).toLowerCase())) {
        includeDirs.push(dir);
      }
    }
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
    const isRelease = effectiveConfig.isRelease;
    const buildOptions = this.getEffectiveBuildOptions(options);
    const clangExe = installation.clangExe ?? path.join(installation.root, 'bin', 'clang', '3.3', 'clang.exe');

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
      ...(supportsCc1Flag(clangExe, '-fascii-in-identifiers', versionProfile.supportsAsciiInIdentifiers) ? ['-fascii-in-identifiers'] : []),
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
      '-fdiagnostics-show-option'
    ];

    // Debugging level & runtime checks (Debug mode only)
    if (!isRelease) {
      if (buildOptions.debuggingLevel === 'Extended') {
        opts.push('-cvi-debugging=extended');
      } else if (buildOptions.debuggingLevel === 'None' || buildOptions.debuggingLevel === 'No run-time checking') {
        opts.push('-cvi-debugging=nortc');
      } else {
        opts.push('-cvi-debugging=standard');
      }
      if (buildOptions.detectUninitializedLocalsRuntime && buildOptions.debuggingLevel !== 'None' && buildOptions.debuggingLevel !== 'No run-time checking') {
        opts.push('-Wuninitialized-runtime');
      }
      if (buildOptions.profiling === 'Function Profiling') {
        opts.push('-profiling=func');
      }
    }

    if (supportsCc1Flag(clangExe, '-cvi-no-builtin-functions', versionProfile.supportsNoBuiltinFunctions)) {
      opts.push('-cvi-no-builtin-functions');
    }

    // Optimization level
    if (isRelease) {
      switch (buildOptions.optimizationLevel) {
        case 'Optimize for speed (level 1)':
          opts.push('-O1');
          break;
        case 'Optimize for speed (level 2)':
          opts.push('-O2');
          break;
        case 'Optimize for size':
          opts.push('-Os');
          break;
        case 'No optimizations':
          opts.push('-O0');
          break;
        default:
          opts.push('-O2');
          break;
      }
    } else {
      opts.push('-O0');
    }

    // OpenMP support
    if (buildOptions.enableOpenMP) {
      opts.push('-cvi-omp');
    }

    // Precompiled include file
    if (buildOptions.compileWithPrecompiledInclude && buildOptions.precompiledIncludeFile) {
      const pFile = buildOptions.precompiledIncludeFile;
      if (fs.existsSync(pFile)) {
        opts.push(`-include "${pFile}"`);
      }
    }

    if (!is64) {
      opts.push('-Wpointer-sign', '-Wunreachable-code', '-Wparentheses', '-Wunused-variable');
    }

    for (const inc of includeDirs) {
      if (fs.existsSync(inc)) {
        opts.push(`-I "${inc}"`);
      }
    }

    this.writeFileIfChanged(ccOptionsPath, dedupeCompilerOptions(opts).join(' ') + '\n');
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
      path.join(progData, 'National Instruments', label, 'bin'),
      path.join(niShared, 'Bin')
    ];

    return dirs;
  }

  private resolveSourceObjectPaths(
    project: CviProject,
    outputDir: string,
    fpInfo?: ResolvedFunctionPanels
  ): string[] {
    const objPaths: string[] = [];
    for (const f of project.files) {
      if (!f.excluded && f.type === 'CSource') {
        const objName = `${path.basename(f.absolutePath, path.extname(f.absolutePath))}.obj`;
        objPaths.push(path.join(outputDir, objName));
      }
    }
    if (fpInfo) {
      for (const src of fpInfo.sourceFiles) {
        const objName = `${path.basename(src, path.extname(src))}.obj`;
        objPaths.push(path.join(outputDir, objName));
      }
    }
    return objPaths;
  }

  private resolveDllExportPlan(
    options: NinjaGenerationOptions,
    targetType: string,
    targetSettings: CviNativeTargetSettings | undefined,
    intermediateTarget: string,
    _rcPath: string,
    fpInfo?: ResolvedFunctionPanels
  ): DllExportPlan | undefined {
    if (targetType !== 'Dynamic Link Library') {
      return undefined;
    }
    const { project, projectRef, installation, outputDir } = options;
    const cviprelinkExe = installation.cviprelinkExe ?? path.join(installation.root, 'bin', 'cviprelink.exe');
    const usePrelink = Boolean(installation.cviprelinkExe) || fs.existsSync(cviprelinkExe);
    const dllExportsMode = (targetSettings?.dllExports ?? 'Include File Symbols').trim();
    const includeFileExports = dllExportsMode !== 'Symbols marked as export' && dllExportsMode !== 'None';
    const ignoreCompilerExports = dllExportsMode === 'Include File Symbols';

    const exportHeaders: Array<{ headerPath: string; hdefsPath: string }> = [];
    if (usePrelink && includeFileExports) {
      const projectDir = path.dirname(projectRef.absolutePath);
      const seenHeaders = new Set<string>();
      const usedHdefsNames = new Set<string>();
      for (const rawFile of targetSettings?.exportFiles ?? []) {
        const trimmed = rawFile.trim();
        if (!trimmed) {
          continue;
        }
        let resolvedHeader = path.isAbsolute(trimmed)
          ? path.normalize(trimmed)
          : path.resolve(projectDir, trimmed);
        if (!fs.existsSync(resolvedHeader)) {
          const targetBase = path.basename(trimmed).toLowerCase();
          const matched = project.files.find(
            (f) => !f.excluded && path.basename(f.absolutePath).toLowerCase() === targetBase
          );
          if (matched) {
            resolvedHeader = path.normalize(matched.absolutePath);
          }
        }
        const headerKey = resolvedHeader.toLowerCase();
        if (seenHeaders.has(headerKey)) {
          continue;
        }
        seenHeaders.add(headerKey);
        const baseName = `${path.basename(resolvedHeader)}.hdefs`;
        let hdefsName = baseName;
        let suffix = 1;
        while (usedHdefsNames.has(hdefsName.toLowerCase())) {
          hdefsName = `${suffix}_${baseName}`;
          suffix++;
        }
        usedHdefsNames.add(hdefsName.toLowerCase());
        exportHeaders.push({
          headerPath: resolvedHeader,
          hdefsPath: path.join(outputDir, hdefsName)
        });
      }
    }

    const defsPath = usePrelink && exportHeaders.length > 0
      ? path.join(outputDir, `${path.basename(intermediateTarget)}.defs`)
      : undefined;

    return {
      usePrelink,
      cviprelinkExe,
      includeFileExports,
      ignoreCompilerExports,
      exportHeaders,
      defsPath,
      outRcPath: path.join(outputDir, 'resources.out.rc'),
      prelinkOptionsPath: path.join(outputDir, 'prelink_options.txt'),
      sourceObjectPaths: this.resolveSourceObjectPaths(project, outputDir, fpInfo)
    };
  }

  private generatePrelinkOptions(
    plan: DllExportPlan,
    rcPath: string,
    options: NinjaGenerationOptions,
    targetSettings?: CviNativeTargetSettings
  ): void {
    const quoteArg = (value: string): string => (/\s/.test(value) ? `"${value}"` : value);
    const lines: string[] = [
      `-inrc ${quoteArg(rcPath)}`,
      `-outrc ${quoteArg(plan.outRcPath)}`
    ];
    for (const entry of plan.exportHeaders) {
      lines.push(`-inhdef ${quoteArg(entry.hdefsPath)}`);
    }
    if (plan.defsPath) {
      lines.push(`-outdef ${quoteArg(plan.defsPath)}`);
    }
    for (const objPath of plan.sourceObjectPaths) {
      lines.push(`-indefprot ${quoteArg(`${objPath}.cvidefprots`)}`);
    }
    lines.push(`-dllName ${quoteArg(path.basename(options.finalTargetPath))}`);
    if (!options.effectiveConfig.isRelease || targetSettings?.addNiTypeInfoToDll) {
      lines.push('-addNITypeInfo');
    }
    this.writeFileIfChanged(plan.prelinkOptionsPath, lines.join('\n') + '\n');
  }

  private generateLinkOptions(
    linkOptionsPath: string,
    intermediateTarget: string,
    rcPath: string,
    options: NinjaGenerationOptions,
    fpInfo?: ResolvedFunctionPanels,
    dllExportPlan?: DllExportPlan
  ): void {
    const { project, projectRef, installation, effectiveConfig, outputDir } = options;
    const is64 = effectiveConfig.is64Bit;
    const isRelease = effectiveConfig.isRelease;
    const targetSettings = this.getEffectiveTargetSettings(options);
    const targetType = options.targetType || targetSettings?.targetType || project.targetType || 'Executable';
    const isLib = targetType === 'Static Library';
    const isDll = targetType === 'Dynamic Link Library';

    // Static Library link options
    if (isLib) {
      const lines: string[] = ['-nologo', `-out:${intermediateTarget}`, `-arch:${is64 ? 'x64' : 'x86'}`];
      for (const objPath of this.resolveSourceObjectPaths(project, outputDir, fpInfo)) {
        lines.push(`-in:${objPath}`);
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
      this.writeFileIfChanged(linkOptionsPath, lines.join('\n') + '\n');
      return;
    }

    const lines: string[] = ['-nologo', `-out:${intermediateTarget}`, `-arch:${is64 ? 'x64' : 'x86'}`];
    if (targetSettings?.embedTimestamp !== false) {
      lines.push('-timestamp');
    }
    const buildOptions = this.getEffectiveBuildOptions(options);
    const versionProfile = resolveCviVersionProfile({
      installation,
      formatVersion: project.formatVersion,
      cviDir: project.cviDir
    }).profile;
    const isDebugging = !isRelease;

    if (isDll) {
      if (dllExportPlan?.usePrelink && dllExportPlan.defsPath) {
        lines.push(`-def:${dllExportPlan.defsPath}`);
      }
      const implibName = resolveDllImportLibFilename(intermediateTarget, targetSettings);
      const intermediateLib = path.join(outputDir, implibName);
      lines.push(`-implib:${intermediateLib}`);
      const ignoreExports = dllExportPlan
        ? dllExportPlan.ignoreCompilerExports
        : (targetSettings?.dllExports ?? 'Include File Symbols').trim() === 'Include File Symbols';
      if (ignoreExports) {
        lines.push('-ignoreexports');
      }
      if (isDebugging && versionProfile.supportsEmbedSourceInfo) {
        lines.push('-embedSourceInfo');
        for (const objPath of this.resolveSourceObjectPaths(project, outputDir, fpInfo)) {
          lines.push(`-indefprot:${objPath}.cvidefprots`);
        }
      }
    }

    if (isDebugging) {
      let debugFlag = '-debug:2';
      if (buildOptions.debuggingLevel === 'Extended') {
        debugFlag = '-debug:3';
      } else if (buildOptions.debuggingLevel === 'None' || buildOptions.debuggingLevel === 'No run-time checking') {
        debugFlag = '-debug:1';
      }
      lines.push(debugFlag);
      if (targetSettings?.usingLoadExternalModule) {
        lines.push('-loadextmod');
      }
      if (versionProfile.supportsLinkProjectFlag) {
        lines.push(`-project:${projectRef.absolutePath}`);
      }
    } else if (targetSettings?.usingLoadExternalModule) {
      lines.push('-loadextmod');
    }

    const resFile = path.join(outputDir, 'resources.res');
    lines.push(`-res:${resFile}`);

    // Entry point based on target type
    if (isDll) {
      if (isDebugging) {
        lines.push(is64 ? '-entry:CVIDllMainStartupCodeForDebugging' : '-entry:_CVIDllMainStartupCodeForDebugging@12');
      } else {
        lines.push(is64 ? '-entry:CVIDllMainStartupCode' : '-entry:_CVIDllMainStartupCode@12');
      }
      lines.push(`-base:${buildOptions.imageBaseAddress || '0x10000000'}`);
    } else {
      if (isDebugging) {
        lines.push(is64 ? '-entry:CVIWinMainStartupCodeForDebugging' : '-entry:_CVIWinMainStartupCodeForDebugging@0');
      } else {
        lines.push(is64 ? '-entry:CVIWinMainStartupCode' : '-entry:_CVIWinMainStartupCode@0');
      }
      lines.push(`-base:${buildOptions.imageBaseAddress || '0x400000'}`);
    }
    lines.push(`-linked:${path.join(outputDir, 'linkersummary.txt')}`);
    lines.push(`-dlldeps:${path.join(outputDir, 'dlldependencies.txt')}`);
    lines.push(`-licensing:${path.join(outputDir, 'linkerlicensing.txt')}`);
    lines.push(`-browsedeps:${path.join(outputDir, 'moduledependencies.txt')}`);
    if (!isDll && targetType === 'Executable' && Boolean(targetSettings?.createConsoleApplication)) {
      lines.push('-console');
    }
    lines.push(`-stackreserve:${buildOptions.stackReserve || (is64 ? '1048576' : '250000')}`);
    lines.push(`-stackcommit:${buildOptions.stackCommit || '4096'}`);

    // Input objects
    for (const objPath of this.resolveSourceObjectPaths(project, outputDir, fpInfo)) {
      lines.push(`-in:${objPath}`);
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
    const stdLibs = this.getStandardLibraries(installation, is64, targetSettings?.runtimeSupport);
    for (const lib of stdLibs) {
      if (fs.existsSync(lib)) {
        lines.push(`-more:${lib}`);
      }
    }

    this.writeFileIfChanged(linkOptionsPath, lines.join('\n') + '\n');
  }

  /**
   * Returns standard NI CVI runtime libraries and Windows SDK import libraries,
   * substituting `instrsup_start.lib` / `instrsup.lib` when Instrument Driver Support Only is selected.
   */
  private getStandardLibraries(installation: CviInstallation, is64: boolean, runtimeSupport?: string): string[] {
    const root = installation.root;
    const progFilesX86 = process.env['ProgramFiles(x86)'] ?? 'C:\\Program Files (x86)';
    const progData = process.env.ProgramData ?? 'C:\\ProgramData';
    const label = installation.label || 'CVI2020';
    const niShared = path.join(progFilesX86, 'National Instruments', 'Shared', 'CVI', 'Bin');
    const archDir = is64 ? 'msvc64' : 'msvc';
    const msvcDir = path.join(root, 'bin', archDir);
    const progDataMsvc = path.join(progData, 'National Instruments', label, 'bin', archDir);
    const niSharedMsvc = path.join(niShared, archDir);
    const sdkLib = is64 ? installation.windowsSdkLibPath64 : installation.windowsSdkLibPath32;
    const isInstrumentDriverOnly = (runtimeSupport ?? '').toLowerCase().includes('instrument driver');

    const libs: string[] = [
      path.join(msvcDir, isInstrumentDriverOnly ? 'instrsup_start.lib' : 'cvistart.lib'),
      path.join(msvcDir, isInstrumentDriverOnly ? 'instrsup.lib' : 'cvi.lib'),
      path.join(msvcDir, 'advanlys.lib'),
      path.join(progDataMsvc, 'advanlys.lib'),
      path.join(msvcDir, 'analysis.lib'),
      path.join(progDataMsvc, 'analysis.lib'),
      ...(sdkLib ? [path.join(sdkLib, 'advapi32.lib'), path.join(sdkLib, 'bufferoverflowu.lib')] : []),
      path.join(msvcDir, 'cviauto.lib'),
      path.join(msvcDir, 'cvidotnet.lib'),
      path.join(msvcDir, 'cvinetstreams.lib'),
      path.join(msvcDir, 'cvinetv.lib'),
      path.join(msvcDir, 'cvintwrk.lib'),
      path.join(msvcDir, 'cvitdms.lib'),
      ...(sdkLib ? [path.join(sdkLib, 'gdi32.lib'), path.join(sdkLib, 'kernel32.lib')] : []),
      path.join(msvcDir, 'gpib.lib'),
      path.join(progDataMsvc, 'gpib.lib'),
      path.join(niSharedMsvc, 'NIDAQmx.lib'),
      path.join(niSharedMsvc, 'nisyscfg.lib'),
      path.join(niSharedMsvc, 'ivi.lib'),
      path.join(msvcDir, 'nivxi.lib'),
      path.join(progDataMsvc, 'nivxi.lib'),
      path.join(msvcDir, 'omp.lib'),
      path.join(root, 'toolslib', 'toolbox', archDir, 'toolbox.obj'),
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
    fpInfo?: ResolvedFunctionPanels,
    generatedFiles?: {
      ccOptionsPath: string;
      ccNoDepPath: string;
      linkOptionsPath: string;
      rcInputs?: { icon?: string; manifestFile?: string; userRc?: string };
      dllExportPlan?: DllExportPlan;
    }
  ): void {
    const { installation, effectiveConfig, project, outputDir, finalTargetPath } = options;
    const is64 = effectiveConfig.is64Bit;
    const isDebug = !effectiveConfig.isRelease;
    const clangExe = installation.clangExe ?? path.join(installation.root, 'bin', 'clang', '3.3', 'clang.exe');
    const rcExe = installation.rcExe ?? 'rc.exe';
    const cvilinkExe = installation.cvilinkExe ?? path.join(installation.root, 'bin', 'cvilink.exe');
    const sdkHeaders = installation.sdkHeaderPath ?? '';
    const debugFlag = isDebug ? '-g' : '';

    const versionProfile = resolveCviVersionProfile({
      installation,
      formatVersion: project.formatVersion,
      cviDir: project.cviDir
    }).profile;
    const compileVersionFlags = [
      supportsCc1Flag(clangExe, '-cvi-file-encoding', versionProfile.supportsEncodingFlag) ? '-cvi-file-encoding=ansi' : undefined,
      supportsCc1Flag(clangExe, '-fcvi-decorate-path-names', versionProfile.supportsDecoratePathNames) ? '-fcvi-decorate-path-names' : undefined
    ].filter((flag): flag is string => Boolean(flag));
    const compileFlagsSegment = compileVersionFlags.length > 0 ? `${compileVersionFlags.join(' ')} ` : '';

    // Predefined & User-defined compiler defines
    const predefinedFlags = this.generatePredefinedMacros(options);
    const defines = predefinedFlags.join(' ');
    const projectIncludes = dedupeCompilerOptions(
      (project.includePaths || []).map((inc) => `-I "${inc.replace(/\\/g, '/')}"`)
    ).join(' ');

    const targetSettings = this.getEffectiveTargetSettings(options);
    const targetType = options.targetType || targetSettings?.targetType || project.targetType || 'Executable';
    const isLib = targetType === 'Static Library';
    const dllExportPlan = generatedFiles?.dllExportPlan;
    const usePrelink = Boolean(dllExportPlan?.usePrelink);

    const escapeNinja = (p: string): string => p.replace(/\$/g, '$$').replace(/:/g, '$:').replace(/ /g, '$ ');
    const rcWorkingDir = generatedFiles?.rcInputs?.userRc
      ? path.dirname(generatedFiles.rcInputs.userRc)
      : outputDir;
    const collectExistingEscaped = (candidates: Array<string | undefined>): string[] => {
      const seen = new Set<string>();
      const out: string[] = [];
      for (const p of candidates) {
        if (!p || !fs.existsSync(p)) {
          continue;
        }
        const key = path.normalize(p).toLowerCase();
        if (!seen.has(key)) {
          seen.add(key);
          out.push(escapeNinja(p));
        }
      }
      return out;
    };

    const lines: string[] = [
      '# Generated by LabWindows/CVI Tools for VS Code',
      `# Profile: ${versionProfile.displayName}`,
      'ninja_required_version = 1.8',
      '',
      `cvi_clang = ${clangExe}`,
      `cvi_rc = ${rcExe}`,
      `cvi_link = ${cvilinkExe}`,
      ...(usePrelink && dllExportPlan ? [`cvi_prelink = ${dllExportPlan.cviprelinkExe}`] : []),
      `sdk_headers = ${sdkHeaders}`,
      `rc_working_dir = ${escapeNinja(rcWorkingDir)}`,
      `arch_cpu = ${is64 ? 'x86-64' : 'i386'}`,
      `cvi_defines = ${defines}`,
      `debug_flag = ${debugFlag}`,
      `project_includes = ${projectIncludes}`,
      '',
      'rule compile_c',
      `  command = "$cvi_clang" -cc1 -nostdsysteminc -fno-builtin-include-notes -emit-obj -add-plugin cvi-emit-defprots -plugin-arg-cvi-emit-defprots $out.cvidefprots ${compileFlagsSegment}-target-cpu $arch_cpu $debug_flag -std=c99 $project_includes @"CC_no_dep_options.txt" @"CC_options.txt" $cvi_defines -dependency-file $out.d -MT $out -o $out $in`,
      '  description = CC $in',
      '  depfile = $out.d',
      '  deps = gcc',
      ''
    ];

    if (!isLib) {
      if (usePrelink && dllExportPlan) {
        if (dllExportPlan.exportHeaders.length > 0) {
          lines.push(
            'rule emit_hdefs',
            `  command = "$cvi_clang" -cc1 -nostdsysteminc -fno-builtin-include-notes -cvi-emit-exports ${compileFlagsSegment}-target-cpu $arch_cpu -std=c99 $project_includes @"CC_no_dep_options.txt" @"CC_options.txt" $cvi_defines -dependency-file $out.d -MT $out -o $out $in`,
            '  description = HDEF $in',
            '  depfile = $out.d',
            '  deps = gcc',
            ''
          );
        }
        lines.push(
          'rule prelink',
          '  command = "$cvi_prelink" -cmd prelink_options.txt',
          '  description = PRELINK $out',
          ''
        );
      }
      lines.push(
        'rule compile_rc',
        '  command = cmd.exe /d /c "pushd "$rc_working_dir" && "$cvi_rc" /d _CVI_ /i "$sdk_headers" /fo $out $in && popd"',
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
      '  command = cmd.exe /d /c copy /y /b $in $out > nul',
      '  description = COPY $in -> $out',
      ''
    );

    const ccImplicitDeps = generatedFiles
      ? collectExistingEscaped([generatedFiles.ccOptionsPath, generatedFiles.ccNoDepPath])
      : [];
    const ccImplicitString = ccImplicitDeps.length > 0 ? ` | ${ccImplicitDeps.join(' ')}` : '';

    // Build object files
    const objFiles: string[] = [];
    for (const f of project.files) {
      if (!f.excluded && f.type === 'CSource') {
        const objName = `${path.basename(f.absolutePath, path.extname(f.absolutePath))}.obj`;
        const objTarget = escapeNinja(path.join(outputDir, objName));
        const srcTarget = escapeNinja(f.absolutePath);
        objFiles.push(objTarget);
        lines.push(`build ${objTarget}: compile_c ${srcTarget}${ccImplicitString}`);
      }
    }

    if (fpInfo) {
      for (const src of fpInfo.sourceFiles) {
        const objName = `${path.basename(src, path.extname(src))}.obj`;
        const objTarget = escapeNinja(path.join(outputDir, objName));
        const srcTarget = escapeNinja(src);
        objFiles.push(objTarget);
        lines.push(`build ${objTarget}: compile_c ${srcTarget}${ccImplicitString}`);
      }
    }
    lines.push('');

    let linkDeps = '';
    if (isLib) {
      linkDeps = objFiles.join(' ');
    } else {
      let effectiveRcPath = rcPath;
      if (usePrelink && dllExportPlan) {
        const hdefTargets: string[] = [];
        for (const entry of dllExportPlan.exportHeaders) {
          const hdefEsc = escapeNinja(entry.hdefsPath);
          const headerEsc = escapeNinja(entry.headerPath);
          hdefTargets.push(hdefEsc);
          lines.push(`build ${hdefEsc}: emit_hdefs ${headerEsc}${ccImplicitString}`);
        }
        const prelinkOuts = [
          escapeNinja(dllExportPlan.outRcPath),
          ...(dllExportPlan.defsPath ? [escapeNinja(dllExportPlan.defsPath)] : [])
        ];
        const prelinkIns = [escapeNinja(rcPath), ...hdefTargets];
        const prelinkImplicit = [...objFiles, escapeNinja(dllExportPlan.prelinkOptionsPath)];
        lines.push(`build ${prelinkOuts.join(' ')}: prelink ${prelinkIns.join(' ')} | ${prelinkImplicit.join(' ')}`);
        lines.push('');
        effectiveRcPath = dllExportPlan.outRcPath;
      }

      // Compile RC
      const resTarget = escapeNinja(path.join(outputDir, 'resources.res'));
      const rcSource = escapeNinja(effectiveRcPath);
      const rcCandidates: Array<string | undefined> = [];
      if (options.embedProjectUirs) {
        for (const f of project.files) {
          if (!f.excluded && (f.type === 'User Interface Resource' || f.absolutePath.toLowerCase().endsWith('.uir'))) {
            rcCandidates.push(f.absolutePath);
          }
        }
      }
      if (generatedFiles?.rcInputs?.manifestFile) {
        rcCandidates.push(generatedFiles.rcInputs.manifestFile);
      } else {
        const defaultManifest = path.join(outputDir, 'manifest.xml');
        if (fs.existsSync(defaultManifest)) {
          rcCandidates.push(defaultManifest);
        }
      }
      rcCandidates.push(generatedFiles?.rcInputs?.icon, generatedFiles?.rcInputs?.userRc);
      const uirDeps = collectExistingEscaped(rcCandidates);
      const uirDepString = uirDeps.length > 0 ? ` | ${uirDeps.join(' ')}` : '';
      lines.push(`build ${resTarget}: compile_rc ${rcSource}${uirDepString}`);
      lines.push('');
      linkDeps = [...objFiles, resTarget].join(' ');
    }

    // Link (also track existing .lib/.obj inputs, link_options.txt, and generated .defs as implicit dependencies)
    const linkImplicitCandidates: Array<string | undefined> = [
      generatedFiles?.linkOptionsPath,
      ...project.files
        .filter((f) => !f.excluded && (f.type === 'Library' || f.type === 'Object'))
        .map((f) => f.absolutePath),
      ...(fpInfo?.objectsAndLibs ?? [])
    ];
    const linkImplicitDeps = collectExistingEscaped(linkImplicitCandidates);
    if (usePrelink && dllExportPlan?.defsPath) {
      linkImplicitDeps.push(escapeNinja(dllExportPlan.defsPath));
    }
    const linkImplicitString = linkImplicitDeps.length > 0 ? ` | ${linkImplicitDeps.join(' ')}` : '';
    const intermedTargetEsc = escapeNinja(intermediateTarget);
    lines.push(`build ${intermedTargetEsc}: link ${linkDeps}${linkImplicitString}`);
    lines.push('');

    // Copy target to final destination (DLL import libraries are synced post-link so 0-export DLLs never fail Ninja)
    const finalTargetEsc = escapeNinja(finalTargetPath);
    lines.push(`build ${finalTargetEsc}: copy_target ${intermedTargetEsc}`);
    lines.push('');

    lines.push(`default ${finalTargetEsc}`);
    lines.push('');

    this.writeFileIfChanged(ninjaFile, lines.join('\n'));
  }

  /**
   * Builds an exact direct `clang.exe -cc1` invocation for compiling a single `.c` file
   * with all project `/D` defines, predefined configuration macros, and include paths
   * (used when compiling an ad-hoc `.c` file not listed in `.prj` `CSource` targets).
   */
  public buildSingleFileClangCommand(
    filePath: string,
    objOutPath: string,
    options: NinjaGenerationOptions
  ): { clangExe: string; args: string[] } {
    const { installation, effectiveConfig, project, outputDir } = options;
    const is64 = effectiveConfig.is64Bit;
    const isDebug = !effectiveConfig.isRelease;
    const clangExe = installation.clangExe ?? path.join(installation.root, 'bin', 'clang', '3.3', 'clang.exe');
    const versionProfile = resolveCviVersionProfile({
      installation,
      formatVersion: project.formatVersion,
      cviDir: project.cviDir
    }).profile;

    const compileVersionFlags = [
      supportsCc1Flag(clangExe, '-cvi-file-encoding', versionProfile.supportsEncodingFlag) ? '-cvi-file-encoding=ansi' : undefined,
      supportsCc1Flag(clangExe, '-fcvi-decorate-path-names', versionProfile.supportsDecoratePathNames) ? '-fcvi-decorate-path-names' : undefined
    ].filter((flag): flag is string => Boolean(flag));

    const predefinedFlags = this.generatePredefinedMacros(options).map((f) => f.replace(/\$\$/g, '$'));
    const projectIncludes = dedupeCompilerOptions(
      (project.includePaths || []).map((inc) => `-I "${inc.replace(/\\/g, '/')}"`)
    );
    const singleFileRspPath = path.join(outputDir, 'CC_single_file_defines.txt');
    this.writeFileIfChanged(singleFileRspPath, [...projectIncludes, ...predefinedFlags].join(' ') + '\n');

    return {
      clangExe,
      args: [
        '-cc1',
        '-nostdsysteminc',
        '-fno-builtin-include-notes',
        '-emit-obj',
        ...compileVersionFlags,
        '-target-cpu',
        is64 ? 'x86-64' : 'i386',
        ...(isDebug ? ['-g'] : []),
        '-std=c99',
        '@CC_no_dep_options.txt',
        '@CC_options.txt',
        `@CC_single_file_defines.txt`,
        '-o',
        objOutPath,
        filePath
      ]
    };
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

/**
 * Deduplicates compiler options and include switches while preserving first-seen order.
 */
export function dedupeCompilerOptions(options: string[]): string[] {
  const seen = new Set<string>();
  const result: string[] = [];
  for (const token of options) {
    const trimmed = token.trim();
    if (!trimmed) {
      continue;
    }
    const key = /^-I\b/i.test(trimmed) ? trimmed.toLowerCase().replace(/\\/g, '/') : trimmed;
    if (seen.has(key)) {
      continue;
    }
    seen.add(key);
    result.push(trimmed);
  }
  return result;
}

const clangCc1FlagCache = new Map<string, Set<string>>();

/**
 * Queries `clang.exe -cc1 --help` (cached by binary path + mtime) so version-sensitive
 * switches are emitted only when actually accepted by the active compiler executable.
 */
export function probeClangCc1Flags(clangExe: string | undefined): Set<string> | undefined {
  if (!clangExe || !fs.existsSync(clangExe)) {
    return undefined;
  }
  let mtimeMs = 0;
  try {
    mtimeMs = fs.statSync(clangExe).mtimeMs;
  } catch {
    return undefined;
  }
  const cacheKey = `${path.normalize(clangExe).toLowerCase()}::${mtimeMs}`;
  const cached = clangCc1FlagCache.get(cacheKey);
  if (cached) {
    return cached;
  }
  try {
    const res = cp.spawnSync(clangExe, ['-cc1', '--help'], {
      encoding: 'utf8',
      windowsHide: true,
      timeout: 4000,
      maxBuffer: 2 * 1024 * 1024
    });
    const helpOutput = `${res.stdout ?? ''}\n${res.stderr ?? ''}`;
    if (!helpOutput.trim() || res.error) {
      return undefined;
    }
    const flags = new Set<string>();
    const matches = helpOutput.match(/(?:^|\s)(-[A-Za-z0-9_-]+)/gm) ?? [];
    for (const token of matches) {
      flags.add(token.trim());
    }
    if (flags.size === 0) {
      return undefined;
    }
    clangCc1FlagCache.set(cacheKey, flags);
    return flags;
  } catch {
    return undefined;
  }
}

function supportsCc1Flag(clangExe: string | undefined, flagToken: string, profileDefault: boolean): boolean {
  if (!profileDefault) {
    return false;
  }
  const supportedFlags = probeClangCc1Flags(clangExe);
  return supportedFlags ? supportedFlags.has(flagToken) : true;
}

/**
 * Resolves the numeric version string for the _CVI_ predefined macro based on the CVI installation.
 * For year-based versions (CVI 2015 SP1 - 2020+), maps 2015 -> "1501" (SP1 standard), 2017 -> "1700", 2019 -> "1900", 2020 -> "2000".
 * Preserves SP1 codes (1501 / 1701) from installation metadata or project formatVersion.
 */
export function resolveCviVersionMacro(installation?: CviInstallation, formatVersion?: number): string {
  const recognizedFormat =
    formatVersion === 1500 ||
    formatVersion === 1501 ||
    formatVersion === 1700 ||
    formatVersion === 1701 ||
    formatVersion === 1900 ||
    formatVersion === 2000 ||
    formatVersion === 2600;
  if (!installation) {
    if (recognizedFormat) {
      return String(formatVersion);
    }
    return '2000';
  }
  const rootStr = `${installation.version ?? ''} ${installation.label ?? ''} ${installation.root ?? ''}`;

  let instNumeric: number | undefined;
  const verMatch = rootStr.match(/\b(\d+)\.(\d+)(?:\.(\d+))?\b/);
  if (verMatch) {
    let major = parseInt(verMatch[1], 10);
    const minor = parseInt(verMatch[2], 10);
    const tiny = verMatch[3] ? parseInt(verMatch[3], 10) : 0;
    if (major >= 2000) {
      major -= 2000;
    }
    instNumeric = major * 100 + minor * 10 + tiny;
  }

  // Match 4-digit year e.g. "CVI2020", "CVI2015" (SP1 default 1501), "CVI 2017 SP1"
  const yearMatch = rootStr.match(/(?:cvi\s*|version\s*)?(20\d\d)(?:\s*sp\s*1)?\b/i);
  if (yearMatch) {
    const year = parseInt(yearMatch[1], 10);
    const spOffset = year === 2015 || /\bsp\s*1\b/i.test(yearMatch[0]) ? 1 : 0;
    const yearNumeric = (year - 2000) * 100 + spOffset;
    if (instNumeric === undefined || Math.floor(instNumeric / 100) !== Math.floor(yearNumeric / 100)) {
      instNumeric = yearNumeric;
    }
  }

  if (instNumeric !== undefined) {
    if (
      recognizedFormat &&
      formatVersion !== undefined &&
      Math.floor(formatVersion / 100) === Math.floor(instNumeric / 100) &&
      formatVersion > instNumeric
    ) {
      return String(formatVersion);
    }
    return String(instNumeric);
  }

  if (recognizedFormat) {
    return String(formatVersion);
  }

  return '2000';
}

/**
 * Normalizes Version Info string to a 4-segment numeric version (e.g. "1.0.0.0"), stripping any trailing "+" or letters.
 */
export function cleanNumericVersion(versionStr?: string): string {
  return parseNumericVersionParts(versionStr).join('.');
}
