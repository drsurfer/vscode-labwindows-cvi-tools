import * as path from 'path';
import { IniDocument, IniSection } from './iniDocument';
import { CviBuildMode } from './types';
import { fileNameWithoutExtension, fromCviPath, quote, unquote } from '../utils/pathUtils';
import {
  readText,
  writeText,
  getProjectModeSection,
  resolveStoredPath,
  setProjectReferencedPath,
  setOutputPath,
  configSuffix,
  parseBoolean,
  parseStringList,
  reconstructValue,
  setPossiblyLongStringValue,
  writeStringList,
  writeExportFileList,
  setBoolean
} from './cviIniUtils';

export interface CviVersionInfoSettings {
  numericFileVersion: string;
  numericProductVersion: string;
  comments: string;
  companyName: string;
  fileDescription: string;
  fileVersion: string;
  internalName: string;
  legalCopyright: string;
  legalTrademarks: string;
  originalFilename: string;
  privateBuild: string;
  productName: string;
  productVersion: string;
  specialBuild: string;
}

export interface CviSigningSettings {
  enabled: boolean;
  store: string;
  certificate: string;
  timestampUrl: string;
  descriptionUrl: string;
  signDebugBuild: boolean;
}

export interface CviNativeTargetSettings {
  targetType: string;
  outputPath: string;
  applicationTitle: string;
  iconFile: string;
  runtimeSupport: string;
  runtimeBinding: string;
  generateSourceDocumentation: string;
  manifestEmbed: boolean;
  manifestPath: string;
  embedProjectUirs: boolean;
  generateMapFile: boolean;
  createConsoleApplication: boolean;
  embedTimestamp: boolean;
  usingLoadExternalModule: boolean;
  forcedModules: string[];
  useDefaultImportLibBaseName: boolean;
  importLibBaseName: string;
  whereToCopyDll: string;
  customDirectoryToCopyDll: string;
  useIviSubdirectoriesForImportLibraries: boolean;
  useVxiPnpSubdirectoriesForImportLibraries: boolean;
  dllExports: string;
  exportFiles: string[];
  addTypeLibToDll: boolean;
  includeTypeLibHelpLinks: boolean;
  tlbHelpStyle: string;
  typeLibFpFile: string;
  addNiTypeInfoToDll: boolean;
  useSingleHeaderForNiTypeInfo: boolean;
  singleHeaderNiTypeInfoFile: string;
  versionInfo: CviVersionInfoSettings;
  signing: CviSigningSettings;
}

export function hasAnyVersionInfo(info: CviVersionInfoSettings): boolean {
  if (info.numericFileVersion && info.numericFileVersion !== '1,0,0,0') {
    return true;
  }
  if (info.numericProductVersion && info.numericProductVersion !== '1,0,0,0') {
    return true;
  }
  return Boolean(
    info.comments ||
    info.companyName ||
    info.fileDescription ||
    info.fileVersion ||
    info.internalName ||
    info.legalCopyright ||
    info.legalTrademarks ||
    info.originalFilename ||
    info.privateBuild ||
    info.productName ||
    info.productVersion ||
    info.specialBuild
  );
}

export function expandCviVersionMacros(
  template: string,
  context: {
    mode: CviBuildMode | string;
    outputPath: string;
    applicationTitle: string;
    numericFileVersion: string;
    numericProductVersion: string;
    companyName: string;
    configName?: string;
    cviYear?: string;
    cviVer?: string;
  }
): string {
  if (!template || !template.includes('%')) {
    return template;
  }
  const modeStr = String(context.mode);
  const is64 = modeStr.toLowerCase().endsWith('64');
  const isRelease = modeStr.toLowerCase().startsWith('release');
  const arch = is64 ? 'x64' : 'x86';
  const relDbg = isRelease ? 'release' : 'debug';
  const filename = path.basename(fromCviPath(context.outputPath));
  const basename = fileNameWithoutExtension(filename);
  const application = context.applicationTitle.trim() || basename;
  const username = process.env.USERNAME || process.env.USER || '';
  const configname = context.configName || configSuffix(String(context.mode));
  const cviYear = context.cviYear || '2020';
  const cviVer = context.cviVer || '20.0.0';

  const fileParts = (context.numericFileVersion || '1,0,0,0').split(/[,.]/).map((p) => p.trim());
  const prodParts = (context.numericProductVersion || '1,0,0,0').split(/[,.]/).map((p) => p.trim());

  const now = new Date();
  const year = String(now.getFullYear());
  const shortYear = String(now.getFullYear() % 100).padStart(2, '0');
  const month = String(now.getMonth() + 1);
  const day = String(now.getDate());

  let result = template;
  result = result.replace(/%company/g, context.companyName || '');
  result = result.replace(/%application/g, application);
  result = result.replace(/%basename/g, basename);
  result = result.replace(/%filename/g, filename);
  result = result.replace(/%user/g, username);
  result = result.replace(/%configname/g, configname);
  result = result.replace(/%rel_dbg/g, relDbg);
  result = result.replace(/%arch/g, arch);
  result = result.replace(/%f1/g, fileParts[0] ?? '0');
  result = result.replace(/%f2/g, fileParts[1] ?? '0');
  result = result.replace(/%f3/g, fileParts[2] ?? '0');
  result = result.replace(/%f4/g, fileParts[3] ?? '0');
  result = result.replace(/%p1/g, prodParts[0] ?? '0');
  result = result.replace(/%p2/g, prodParts[1] ?? '0');
  result = result.replace(/%p3/g, prodParts[2] ?? '0');
  result = result.replace(/%p4/g, prodParts[3] ?? '0');
  result = result.replace(/%cvi_year/g, cviYear);
  result = result.replace(/%cvi_ver/g, cviVer);
  result = result.replace(/%Y/g, year);
  result = result.replace(/%y/g, shortYear);
  result = result.replace(/%m/g, month);
  result = result.replace(/%d/g, day);

  return result;
}

/**
 * Parses per-configuration target settings (and shared project header / forced module sections)
 * from a native CVI `.prj` file, reconstructing multi-line `Line0001` Version Info fields.
 */
export function parseNativeTargetSettings(projectPath: string, mode: CviBuildMode | string): CviNativeTargetSettings {
  const document = IniDocument.parse(readText(projectPath));
  const header = document.getSection('Project Header');
  if (!header) {
    throw new Error('Invalid CVI project: missing [Project Header].');
  }
  const config = getProjectModeSection(document, mode);
  const createExecutable = document.getSection('Create Executable') ?? new IniSection('Create Executable', []);
  const modules = document.getSection('Modules Forced Into Executable');
  const signing = document.getSection('Signing Info') ?? new IniSection('Signing Info', []);
  const versionValue = (key: string): string => reconstructValue(config, `${key} Ex`) ?? reconstructValue(config, key) ?? '';
  const outputKey = `Executable File_${configSuffix(mode)}`;
  const manifestInfoSec = document.getSection('Manifest Info');
  const manifestEmbedRaw = config.get('Manifest Embed') ?? manifestInfoSec?.get('Embed');
  return {
    targetType: unquote(header.get('Target Type')) ?? 'Executable',
    outputPath: resolveStoredPath(createExecutable, outputKey),
    applicationTitle: unquote(config.get('Application Title')) ?? '',
    iconFile: resolveStoredPath(config, 'Icon File') || resolveStoredPath(createExecutable, 'Icon File') || '',
    runtimeSupport: unquote(config.get('Runtime Support')) ?? 'Full Runtime Support',
    runtimeBinding: unquote(config.get('Runtime Binding')) ?? 'Shared',
    generateSourceDocumentation: unquote(config.get('Generate Source Documentation')) ?? 'None',
    manifestEmbed: parseBoolean(manifestEmbedRaw, false),
    manifestPath: resolveStoredPath(config, 'Manifest Path') || (manifestInfoSec ? resolveStoredPath(manifestInfoSec, 'Path') : '') || '',
    embedProjectUirs: parseBoolean(config.get('Embed Project .UIRs')) || parseBoolean(createExecutable.get('Embed Project .UIRs')),
    generateMapFile: parseBoolean(config.get('Generate Map File')),
    createConsoleApplication: parseBoolean(config.get('Create Console Application')),
    embedTimestamp: parseBoolean(config.get('Embed Timestamp'), true),
    usingLoadExternalModule: parseBoolean(config.get('Using LoadExternalModule')),
    forcedModules: parseStringList(modules, /^Module \d{4}$/i),
    useDefaultImportLibBaseName: parseBoolean(config.get('Use Dflt Import Lib Base Name'), true),
    importLibBaseName: unquote(config.get('Import Lib Base Name')) ?? '',
    whereToCopyDll: unquote(config.get('Where to Copy DLL')) ?? 'Do not copy',
    customDirectoryToCopyDll: resolveStoredPath(config, 'Custom Directory to Copy DLL'),
    useIviSubdirectoriesForImportLibraries: parseBoolean(config.get('Use IVI Subdirectories for Import Libraries')),
    useVxiPnpSubdirectoriesForImportLibraries: parseBoolean(config.get('Use VXIPNP Subdirectories for Import Libraries')),
    dllExports: unquote(config.get('DLL Exports')) ?? 'Include File Symbols',
    exportFiles: parseStringList(config, /^Export File\d+$/i),
    addTypeLibToDll: parseBoolean(config.get('Add Type Lib To DLL')),
    includeTypeLibHelpLinks: parseBoolean(config.get('Include Type Lib Help Links')),
    tlbHelpStyle: unquote(config.get('TLB Help Style')) ?? 'HLP',
    typeLibFpFile: resolveStoredPath(config, 'Type Lib FP File'),
    addNiTypeInfoToDll: parseBoolean(config.get('Add NI Type Info To DLL')),
    useSingleHeaderForNiTypeInfo: parseBoolean(config.get('Use Single Header for NI Type Info')),
    singleHeaderNiTypeInfoFile: resolveStoredPath(config, 'Single Header NI Type Info File'),
    versionInfo: {
      numericFileVersion: unquote(config.get('Numeric File Version')) ?? '1,0,0,0',
      numericProductVersion: unquote(config.get('Numeric Prod Version')) ?? '1,0,0,0',
      comments: versionValue('Comments'),
      companyName: versionValue('Company Name'),
      fileDescription: versionValue('File Description'),
      fileVersion: versionValue('File Version'),
      internalName: versionValue('Internal Name'),
      legalCopyright: versionValue('Legal Copyright'),
      legalTrademarks: versionValue('Legal Trademarks'),
      originalFilename: versionValue('Original Filename'),
      privateBuild: versionValue('Private Build'),
      productName: versionValue('Product Name'),
      productVersion: versionValue('Product Version'),
      specialBuild: versionValue('Special Build')
    },
    signing: {
      enabled: parseBoolean(config.get('Sign')),
      store: unquote(config.get('Sign Store')) ?? '',
      certificate: unquote(config.get('Sign Certificate')) ?? '',
      timestampUrl: unquote(config.get('Sign Timestamp URL')) ?? '',
      descriptionUrl: unquote(config.get('Sign URL')) ?? '',
      signDebugBuild: parseBoolean(signing.get('Sign Debug Build'))
    }
  };
}

/**
 * Writes per-configuration target settings back to the `.prj` section matching `mode`, using
 * strict configuration lookup and multi-line wrapping for long Version Info values.
 */
export function writeNativeTargetSettings(projectPath: string, mode: CviBuildMode | string, settings: CviNativeTargetSettings): void {
  const document = IniDocument.parse(readText(projectPath));
  const header = document.getSection('Project Header');
  if (!header) {
    throw new Error('Invalid CVI project: missing [Project Header].');
  }
  const config = getProjectModeSection(document, mode, false);
  const createExecutable = document.ensureSection('Create Executable');
  const signing = document.ensureSection('Signing Info');
  setOutputPath(createExecutable, mode, projectPath, settings.outputPath);
  config.set('Application Title', quote(settings.applicationTitle));
  setProjectReferencedPath(config, 'Icon File', projectPath, settings.iconFile);
  config.set('Runtime Support', quote(settings.runtimeSupport));
  config.set('Runtime Binding', quote(settings.runtimeBinding));
  config.set('Generate Source Documentation', quote(settings.generateSourceDocumentation));
  setBoolean(config, 'Manifest Embed', settings.manifestEmbed);
  setProjectReferencedPath(config, 'Manifest Path', projectPath, settings.manifestPath);
  setBoolean(config, 'Embed Project .UIRs', settings.embedProjectUirs);
  setBoolean(config, 'Generate Map File', settings.generateMapFile);
  setBoolean(config, 'Create Console Application', settings.createConsoleApplication);
  setBoolean(config, 'Embed Timestamp', settings.embedTimestamp);
  setBoolean(config, 'Using LoadExternalModule', settings.usingLoadExternalModule);
  const modules = document.ensureSection('Modules Forced Into Executable', 'ActiveX Server Options');
  writeStringList(modules, 'Module', settings.forcedModules, true);
  if (settings.forcedModules.filter((value) => value.trim()).length === 0) {
    document.removeSection('Modules Forced Into Executable');
  }
  setBoolean(config, 'Use Dflt Import Lib Base Name', settings.useDefaultImportLibBaseName);
  if (settings.importLibBaseName.trim() || config.has('Import Lib Base Name')) {
    config.set('Import Lib Base Name', quote(settings.importLibBaseName));
  }
  config.set('Where to Copy DLL', quote(settings.whereToCopyDll));
  setProjectReferencedPath(config, 'Custom Directory to Copy DLL', projectPath, settings.customDirectoryToCopyDll);
  setBoolean(config, 'Use IVI Subdirectories for Import Libraries', settings.useIviSubdirectoriesForImportLibraries);
  setBoolean(config, 'Use VXIPNP Subdirectories for Import Libraries', settings.useVxiPnpSubdirectoriesForImportLibraries);
  config.set('DLL Exports', quote(settings.dllExports));
  writeExportFileList(config, settings.exportFiles);
  setBoolean(config, 'Add Type Lib To DLL', settings.addTypeLibToDll);
  setBoolean(config, 'Include Type Lib Help Links', settings.includeTypeLibHelpLinks);
  config.set('TLB Help Style', quote(settings.tlbHelpStyle));
  setProjectReferencedPath(config, 'Type Lib FP File', projectPath, settings.typeLibFpFile);
  if (settings.addNiTypeInfoToDll || config.has('Add NI Type Info To DLL')) {
    setBoolean(config, 'Add NI Type Info To DLL', settings.addNiTypeInfoToDll);
  }
  if (settings.useSingleHeaderForNiTypeInfo || config.has('Use Single Header for NI Type Info')) {
    setBoolean(config, 'Use Single Header for NI Type Info', settings.useSingleHeaderForNiTypeInfo);
  }
  setProjectReferencedPath(config, 'Single Header NI Type Info File', projectPath, settings.singleHeaderNiTypeInfoFile);
  const versionPairs: Array<[string, string]> = [
    ['Comments', settings.versionInfo.comments],
    ['Company Name', settings.versionInfo.companyName],
    ['File Description', settings.versionInfo.fileDescription],
    ['File Version', settings.versionInfo.fileVersion],
    ['Internal Name', settings.versionInfo.internalName],
    ['Legal Copyright', settings.versionInfo.legalCopyright],
    ['Legal Trademarks', settings.versionInfo.legalTrademarks],
    ['Original Filename', settings.versionInfo.originalFilename],
    ['Private Build', settings.versionInfo.privateBuild],
    ['Product Name', settings.versionInfo.productName],
    ['Product Version', settings.versionInfo.productVersion],
    ['Special Build', settings.versionInfo.specialBuild]
  ];
  const resolvedCompany = (settings.versionInfo.companyName && !settings.versionInfo.companyName.includes('%company'))
    ? settings.versionInfo.companyName
    : (unquote(config.get('Company Name')) && !unquote(config.get('Company Name'))!.includes('%company'))
      ? unquote(config.get('Company Name'))!
      : '';

  const projectHeader = document.getSection('Project Header');
  const prjVer = unquote(projectHeader?.get('Version')) ?? '2000';
  const cviYear = prjVer === '2000' ? '2020' : '2020';
  const cviVer = prjVer === '2000' ? '20.0.0' : `${Math.floor(parseInt(prjVer, 10) / 100)}.${Math.floor((parseInt(prjVer, 10) % 100) / 10)}.${parseInt(prjVer, 10) % 10}`;

  const macroContext = {
    mode,
    outputPath: settings.outputPath || resolveStoredPath(createExecutable, `Executable File_${configSuffix(mode)}`),
    applicationTitle: settings.applicationTitle,
    numericFileVersion: settings.versionInfo.numericFileVersion,
    numericProductVersion: settings.versionInfo.numericProductVersion,
    companyName: resolvedCompany,
    configName: configSuffix(mode),
    cviYear,
    cviVer
  };

  if (config.has('Numeric File Version') || hasAnyVersionInfo(settings.versionInfo)) {
    config.set('Numeric File Version', quote(settings.versionInfo.numericFileVersion));
    config.set('Numeric Prod Version', quote(settings.versionInfo.numericProductVersion));
    versionPairs.forEach(([key, value]) => {
      const existingEx = reconstructValue(config, `${key} Ex`);
      if (value.includes('%')) {
        setPossiblyLongStringValue(config, `${key} Ex`, value);
        if (existingEx === value && (config.has(key) || reconstructValue(config, key) !== undefined)) {
          // Unchanged template macro: preserve existing evaluated string
        } else {
          setPossiblyLongStringValue(config, key, expandCviVersionMacros(value, macroContext));
        }
      } else {
        setPossiblyLongStringValue(config, key, value);
        if (config.has(`${key} Ex`) || reconstructValue(config, `${key} Ex`) !== undefined) {
          setPossiblyLongStringValue(config, `${key} Ex`, value);
        }
      }
    });
  }
  setBoolean(config, 'Sign', settings.signing.enabled);
  config.set('Sign Store', quote(settings.signing.store));
  config.set('Sign Certificate', quote(settings.signing.certificate));
  config.set('Sign Timestamp URL', quote(settings.signing.timestampUrl));
  config.set('Sign URL', quote(settings.signing.descriptionUrl));
  setBoolean(signing, 'Sign Debug Build', settings.signing.signDebugBuild);
  writeText(projectPath, document.toString());
}
