import * as fs from 'fs';
import * as path from 'path';
import { IniDocument, IniSection } from './iniDocument';
import { CviBuildMode } from './types';
import { fileNameWithoutExtension, fromCviPath, quote, unquote } from '../utils/pathUtils';
import { formatWindowsLocalDate, formatWindowsLocalDateTime, formatWindowsLocalTime } from '../utils/win32Utils';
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

/**
 * Normalizes a custom DLL import library filename to a bare `.lib` filename without directory parts.
 */
export function normalizeImportLibBaseName(rawName: string): string {
  const trimmed = rawName.trim();
  if (!trimmed) {
    return '';
  }
  const base = path.win32.basename(trimmed.replace(/\//g, '\\'));
  if (!base) {
    return '';
  }
  return base.toLowerCase().endsWith('.lib') ? base : `${base}.lib`;
}

/**
 * Resolves the effective import library filename (`.lib`) for a DLL target.
 */
export function resolveDllImportLibFilename(
  dllPath: string,
  settings?: Pick<CviNativeTargetSettings, 'useDefaultImportLibBaseName' | 'importLibBaseName'>
): string {
  if (settings && settings.useDefaultImportLibBaseName === false) {
    const custom = normalizeImportLibBaseName(settings.importLibBaseName ?? '');
    if (custom) {
      return custom;
    }
  }
  const stem = path.basename(fromCviPath(dllPath), path.extname(fromCviPath(dllPath))) || 'target';
  return `${stem}.lib`;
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

/**
 * Parsed segment of a CVI numeric version field (`value` + optional `+` Release auto-increment flag).
 */
export interface NumericVersionSegment {
  value: number;
  increment: boolean;
}

/**
 * Parses a numeric version string (`n.n.n.n` or `n,n,n,n`, optionally with `+` markers such as `1.0+.0.0+`)
 * into 4 structured segments preserving auto-increment flags.
 */
export function parseNumericVersionSegments(
  value?: string
): [NumericVersionSegment, NumericVersionSegment, NumericVersionSegment, NumericVersionSegment] {
  const raw = (value ?? '').trim();
  const tokenMatch =
    raw.match(/^(\d+\+?(?:\s*[.,]\s*\d+\+?){0,3})$/) ??
    raw.match(/(\d+\+?(?:\s*[.,]\s*\d+\+?){1,3})/);
  if (!tokenMatch) {
    return [
      { value: 1, increment: false },
      { value: 0, increment: false },
      { value: 0, increment: false },
      { value: 0, increment: false }
    ];
  }
  const parts = tokenMatch[1]
    .split(/[,.]/)
    .map((p) => p.trim())
    .filter(Boolean)
    .slice(0, 4)
    .map((part) => {
      const m = part.match(/^(\d+)(\+)?$/);
      return {
        value: m ? parseInt(m[1], 10) : 0,
        increment: Boolean(m?.[2])
      };
    });
  while (parts.length < 4) {
    parts.push({ value: 0, increment: false });
  }
  return [parts[0], parts[1], parts[2], parts[3]];
}

/**
 * Parses a numeric version string (`n.n.n.n`, `n,n,n,n`, or `1.0+.0.0+`) into a 4-part tuple
 * of plain pre-increment integer strings (stripping any `+` markers).
 */
export function parseNumericVersionParts(value?: string): [string, string, string, string] {
  return parseNumericVersionSegments(value).map((s) => String(s.value)) as [string, string, string, string];
}

/**
 * Returns `true` when any segment of a numeric version string carries a `+` auto-increment marker.
 */
export function hasVersionAutoIncrement(value?: string): boolean {
  return parseNumericVersionSegments(value).some((seg) => seg.increment);
}

/**
 * Returns `true` when either numeric file or product version carries a `+` auto-increment marker.
 */
export function hasTargetVersionAutoIncrement(info?: Partial<CviVersionInfoSettings>): boolean {
  return hasVersionAutoIncrement(info?.numericFileVersion) || hasVersionAutoIncrement(info?.numericProductVersion);
}

/**
 * Increments every `+`-marked segment by 1 while retaining its `+` suffix (e.g. `1,0+,0,0+` -> `1,1+,0,1+`).
 * Returns `undefined` when no `+` marker is present.
 */
export function incrementNumericVersionString(
  value?: string,
  separator: ',' | '.' = ','
): string | undefined {
  const segments = parseNumericVersionSegments(value);
  if (!segments.some((seg) => seg.increment)) {
    return undefined;
  }
  return segments
    .map((seg) => `${seg.increment ? seg.value + 1 : seg.value}${seg.increment ? '+' : ''}`)
    .join(separator);
}

/**
 * Formats a numeric version string into clean comma-separated `n,n,n,n` `.prj` format without `+` markers.
 */
export function formatCleanNumericVersionCommas(value?: string): string {
  return parseNumericVersionParts(value).join(',');
}

/**
 * Encodes `+` auto-increment markers from numeric File (`bits 0..3`) and Product (`bits 4..7`) versions
 * into the 8-bit integer stored in native CVI `.prj` `Increment Version Numbers`.
 */
export function encodeIncrementVersionBitmask(
  numericFileVersion?: string,
  numericProductVersion?: string
): number {
  let mask = 0;
  const fileSegs = parseNumericVersionSegments(numericFileVersion);
  const prodSegs = parseNumericVersionSegments(numericProductVersion);
  for (let i = 0; i < 4; i++) {
    if (fileSegs[i].increment) {
      mask |= 1 << i;
    }
    if (prodSegs[i].increment) {
      mask |= 1 << (4 + i);
    }
  }
  return mask & 0xff;
}

/**
 * Applies a 4-bit auto-increment mask (`bit 0..3`) onto a numeric version string, attaching `+`
 * to each marked field for in-memory model & UI display.
 */
export function applyIncrementBitmask(
  versionStr: string | undefined,
  nibbleMask: number,
  separator: ',' | '.' = ','
): string {
  const segments = parseNumericVersionSegments(versionStr);
  return segments
    .map((seg, i) => {
      const increment = seg.increment || Boolean(nibbleMask & (1 << i));
      return `${seg.value}${increment ? '+' : ''}`;
    })
    .join(separator);
}

/**
 * Normalizes a numeric version string into CVI `.prj` comma-separated `n,n,n,n` format,
 * preserving `+` auto-increment markers.
 */
export function normalizeNumericVersionCommas(value?: string): string {
  const trimmed = (value ?? '').trim();
  if (!trimmed) {
    return '1,0,0,0';
  }
  return parseNumericVersionSegments(trimmed)
    .map((seg) => `${seg.value}${seg.increment ? '+' : ''}`)
    .join(',');
}

/**
 * Formats a numeric version string with dot separators (`n.n.n.n`) for display and editing,
 * preserving `+` auto-increment markers.
 */
export function formatNumericVersionDots(value?: string): string {
  const trimmed = (value ?? '').trim();
  if (!trimmed) {
    return '1.0.0.0';
  }
  return parseNumericVersionSegments(trimmed)
    .map((seg) => `${seg.value}${seg.increment ? '+' : ''}`)
    .join('.');
}

function formatFractionalSeconds(ms: number, precisionRaw: string | undefined, stripZeros: boolean): string {
  const digits = precisionRaw ? Math.min(20, Math.max(1, parseInt(precisionRaw, 10))) : 3;
  let raw: string;
  if (digits >= 3) {
    raw = String(ms).padStart(3, '0').padEnd(digits, '0');
  } else {
    const scale = Math.pow(10, digits);
    const rounded = Math.min(scale - 1, Math.round((ms / 1000) * scale));
    raw = String(rounded).padStart(digits, '0');
  }
  return stripZeros ? raw.replace(/^0+(?=\d)/, '') : raw;
}

function formatCviDateTimeSpecifier(
  specifier: string,
  stripZeros: boolean,
  now: Date
): string {
  const strip = (val: string): string => (stripZeros ? val.replace(/^0+(?=\d)/, '') : val);
  const startOfYearUtc = Date.UTC(now.getFullYear(), 0, 1);
  const todayUtc = Date.UTC(now.getFullYear(), now.getMonth(), now.getDate());
  const dayOfYear1 = Math.floor((todayUtc - startOfYearUtc) / 86_400_000) + 1;
  const wday = now.getDay();
  const monWday = (wday + 6) % 7;

  switch (specifier) {
    case 'H':
      return strip(String(now.getHours()).padStart(2, '0'));
    case 'I':
      return strip(String(((now.getHours() + 11) % 12) + 1).padStart(2, '0'));
    case 'M':
      return strip(String(now.getMinutes()).padStart(2, '0'));
    case 'S':
      return strip(String(now.getSeconds()).padStart(2, '0'));
    case 'p':
      return (
        new Intl.DateTimeFormat(undefined, { hour: 'numeric', hour12: true })
          .formatToParts(now)
          .find((part) => part.type === 'dayPeriod')?.value ?? (now.getHours() >= 12 ? 'PM' : 'AM')
      );
    case 'b':
      return new Intl.DateTimeFormat(undefined, { month: 'short' }).format(now);
    case 'B':
      return new Intl.DateTimeFormat(undefined, { month: 'long' }).format(now);
    case 'm':
      return strip(String(now.getMonth() + 1).padStart(2, '0'));
    case 'd':
      return strip(String(now.getDate()).padStart(2, '0'));
    case 'j':
      return strip(String(dayOfYear1).padStart(3, '0'));
    case 'a':
      return new Intl.DateTimeFormat(undefined, { weekday: 'short' }).format(now);
    case 'A':
      return new Intl.DateTimeFormat(undefined, { weekday: 'long' }).format(now);
    case 'w':
      return String(wday);
    case 'U':
      return strip(String(Math.floor((dayOfYear1 - 1 + 7 - wday) / 7)).padStart(2, '0'));
    case 'W':
      return strip(String(Math.floor((dayOfYear1 - 1 + 7 - monWday) / 7)).padStart(2, '0'));
    case 'Y':
      return String(now.getFullYear());
    case 'y':
      return strip(String(now.getFullYear() % 100).padStart(2, '0'));
    case 'x':
      return formatWindowsLocalDate(now);
    case 'X':
      return formatWindowsLocalTime(now);
    case 'c':
      return formatWindowsLocalDateTime(now);
    case 'z':
      return (
        new Intl.DateTimeFormat(undefined, { timeZoneName: 'short' })
          .formatToParts(now)
          .find((part) => part.type === 'timeZoneName')?.value ?? ''
      );
    case 'Z':
      return (
        new Intl.DateTimeFormat(undefined, { timeZoneName: 'long' })
          .formatToParts(now)
          .find((part) => part.type === 'timeZoneName')?.value ?? ''
      );
    default:
      return `%${stripZeros ? '#' : ''}${specifier}`;
  }
}

/**
 * Expands LabWindows/CVI `%...` substitution macros and date/time specifiers in a single pass.
 */
export function expandCviVersionMacros(
  template: string,
  context: {
    mode: CviBuildMode | string;
    outputPath: string;
    applicationTitle: string;
    numericFileVersion: string;
    numericProductVersion: string;
    companyName?: string;
    configName?: string;
    is64Bit?: boolean;
    isRelease?: boolean;
    cviYear?: string;
    cviVer?: string;
    now?: Date;
  }
): string {
  if (!template || !template.includes('%')) {
    return template;
  }
  const modeStr = String(context.mode);
  const is64 = context.is64Bit ?? modeStr.toLowerCase().endsWith('64');
  const isRelease = context.isRelease ?? modeStr.toLowerCase().startsWith('release');
  const arch = is64 ? 'x64' : 'x86';
  const relDbg = isRelease ? 'Release' : 'Debug';
  const filename = path.basename(fromCviPath(context.outputPath));
  const basename = fileNameWithoutExtension(filename);
  const application = context.applicationTitle.trim() || basename;
  const username = process.env.USERNAME || process.env.USER || '';
  const configname = context.configName || configSuffix(String(context.mode));
  const cviYear = context.cviYear || '2020';
  const cviVer = context.cviVer || '20.0.0.0';

  const fileParts = parseNumericVersionParts(context.numericFileVersion);
  const prodParts = parseNumericVersionParts(context.numericProductVersion);
  const now = context.now ?? new Date();

  const namedMacros: Record<string, string> = {
    company: context.companyName ?? '',
    application,
    basename,
    filename,
    user: username,
    configname,
    rel_dbg: relDbg,
    arch,
    cvi_year: cviYear,
    cvi_ver: cviVer,
    f1: fileParts[0],
    f2: fileParts[1],
    f3: fileParts[2],
    f4: fileParts[3],
    p1: prodParts[0],
    p2: prodParts[1],
    p3: prodParts[2],
    p4: prodParts[3]
  };

  return template.replace(
    /%%|%(company|application|basename|filename|user|configname|rel_dbg|arch|cvi_year|cvi_ver|[fp][1-4])|%(#?)([1-9]|1\d|20)?f|%(#?)([HIMSpBbmdjaAwUWYyXxczZ])/g,
    (
      match,
      named?: string,
      fracHash?: string,
      fracPrecision?: string,
      dtHash?: string,
      dtSpec?: string
    ) => {
      if (match === '%%') {
        return '%';
      }
      if (named) {
        return namedMacros[named] ?? match;
      }
      if (dtSpec) {
        return formatCviDateTimeSpecifier(dtSpec, dtHash === '#', now);
      }
      return formatFractionalSeconds(now.getMilliseconds(), fracPrecision, fracHash === '#');
    }
  );
}

/**
 * Expands all `VS_VERSION_INFO` numeric tuples and `StringFileInfo` key-value pairs for `.rc` output.
 */
export function expandTargetVersionFields(
  info: CviVersionInfoSettings,
  context: {
    mode: CviBuildMode | string;
    outputPath: string;
    applicationTitle: string;
    companyName?: string;
    configName?: string;
    is64Bit?: boolean;
    isRelease?: boolean;
    cviYear?: string;
    cviVer?: string;
  }
): {
  fileVersionTuple: string;
  productVersionTuple: string;
  stringEntries: Array<{ key: string; value: string }>;
} {
  const numFileVer = parseNumericVersionParts(info.numericFileVersion).join(',');
  const numProdVer = parseNumericVersionParts(info.numericProductVersion).join(',');
  const macroCtx = {
    ...context,
    numericFileVersion: numFileVer,
    numericProductVersion: numProdVer
  };
  const rawPairs: Array<[string, string]> = [
    ['Comments', info.comments],
    ['CompanyName', info.companyName],
    ['FileDescription', info.fileDescription],
    ['FileVersion', info.fileVersion],
    ['InternalName', info.internalName],
    ['LegalCopyright', info.legalCopyright],
    ['LegalTrademarks', info.legalTrademarks],
    ['OriginalFilename', info.originalFilename],
    ['PrivateBuild', info.privateBuild],
    ['ProductName', info.productName],
    ['ProductVersion', info.productVersion],
    ['SpecialBuild', info.specialBuild]
  ];
  const stringEntries = rawPairs
    .map(([key, value]) => ({
      key,
      value: expandCviVersionMacros(value ?? '', macroCtx)
    }))
    .filter((entry) => entry.value.length > 0);

  return {
    fileVersionTuple: numFileVer,
    productVersionTuple: numProdVer,
    stringEntries
  };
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
  const rawIncMask = parseInt(unquote(config.get('Increment Version Numbers')) ?? '', 10);
  const incrementMask = !Number.isNaN(rawIncMask) ? Math.max(0, Math.min(255, rawIncMask)) : 0;
  const rawNumFileVer = unquote(config.get('Numeric File Version')) ?? '1,0,0,0';
  const rawNumProdVer = unquote(config.get('Numeric Prod Version')) ?? '1,0,0,0';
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
      numericFileVersion: applyIncrementBitmask(rawNumFileVer, incrementMask & 0x0f, ','),
      numericProductVersion: applyIncrementBitmask(rawNumProdVer, (incrementMask >> 4) & 0x0f, ','),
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
export function writeNativeTargetSettings(
  projectPath: string,
  mode: CviBuildMode | string,
  settings: CviNativeTargetSettings,
  macroOverrides?: { cviVer?: string; companyName?: string }
): void {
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
  const normalizedImportLib = normalizeImportLibBaseName(settings.importLibBaseName);
  if (normalizedImportLib || config.has('Import Lib Base Name')) {
    config.set('Import Lib Base Name', quote(normalizedImportLib));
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
  const projectHeader = document.getSection('Project Header');
  const prjVerRaw = unquote(projectHeader?.get('Version')) ?? '2000';
  const prjVerNum = parseInt(prjVerRaw, 10) || 2000;
  const cviYear = String(2000 + Math.floor(prjVerNum / 100));
  const fallbackCviVer = prjVerRaw === '2000'
    ? '20.0.0.0'
    : `${Math.floor(prjVerNum / 100)}.${Math.floor((prjVerNum % 100) / 10)}.${prjVerNum % 10}.0`;
  const cviVer = macroOverrides?.cviVer || fallbackCviVer;

  const incrementMask = encodeIncrementVersionBitmask(
    settings.versionInfo.numericFileVersion,
    settings.versionInfo.numericProductVersion
  );
  const cleanFileVer = formatCleanNumericVersionCommas(settings.versionInfo.numericFileVersion);
  const cleanProdVer = formatCleanNumericVersionCommas(settings.versionInfo.numericProductVersion);

  const is64Bit = parseBoolean(config.get('Is 64-Bit'), String(mode).toLowerCase().endsWith('64'));
  const isRelease = parseBoolean(config.get('Is Release'), String(mode).toLowerCase().startsWith('release'));
  const macroContext = {
    mode,
    outputPath: settings.outputPath || resolveStoredPath(createExecutable, `Executable File_${configSuffix(mode)}`),
    applicationTitle: settings.applicationTitle,
    numericFileVersion: cleanFileVer,
    numericProductVersion: cleanProdVer,
    companyName: macroOverrides?.companyName ?? '',
    configName: unquote(config.get('Config Name')) ?? configSuffix(mode),
    is64Bit,
    isRelease,
    cviYear,
    cviVer
  };

  if (
    config.has('Numeric File Version') ||
    incrementMask > 0 ||
    config.has('Increment Version Numbers') ||
    hasAnyVersionInfo(settings.versionInfo)
  ) {
    config.set('Numeric File Version', quote(cleanFileVer));
    config.set('Numeric Prod Version', quote(cleanProdVer));
    config.set('Increment Version Numbers', String(incrementMask));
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

/**
 * Increments `+`-marked fields in `Numeric File Version` and `Numeric Prod Version` for the
 * given Release configuration in `.prj` after a successful build.
 */
export function incrementReleaseTargetVersionFields(
  projectPath: string,
  mode: CviBuildMode | string
): { updated: boolean; changes: string[] } {
  const document = IniDocument.parse(readText(projectPath));
  const config = getProjectModeSection(document, mode);
  const changes: string[] = [];

  const rawIncMask = parseInt(unquote(config.get('Increment Version Numbers')) ?? '', 10);
  const storedMask = !Number.isNaN(rawIncMask) ? Math.max(0, Math.min(255, rawIncMask)) : 0;

  const rawFileBefore = unquote(config.get('Numeric File Version')) ?? '1,0,0,0';
  const rawProdBefore = unquote(config.get('Numeric Prod Version')) ?? '1,0,0,0';
  const fileWithFlags = applyIncrementBitmask(rawFileBefore, storedMask & 0x0f, ',');
  const prodWithFlags = applyIncrementBitmask(rawProdBefore, (storedMask >> 4) & 0x0f, ',');
  const effectiveMask = encodeIncrementVersionBitmask(fileWithFlags, prodWithFlags);

  const fileBumped = incrementNumericVersionString(fileWithFlags, ',');
  if (fileBumped) {
    config.set('Numeric File Version', quote(formatCleanNumericVersionCommas(fileBumped)));
    changes.push(`Numeric File Version: ${formatNumericVersionDots(fileWithFlags)} -> ${formatNumericVersionDots(fileBumped)}`);
  }

  const prodBumped = incrementNumericVersionString(prodWithFlags, ',');
  if (prodBumped) {
    config.set('Numeric Prod Version', quote(formatCleanNumericVersionCommas(prodBumped)));
    changes.push(`Numeric Product Version: ${formatNumericVersionDots(prodWithFlags)} -> ${formatNumericVersionDots(prodBumped)}`);
  }

  if (changes.length === 0) {
    return { updated: false, changes: [] };
  }

  config.set('Increment Version Numbers', String(effectiveMask));
  writeText(projectPath, document.toString());
  return { updated: true, changes };
}

export interface DllImportLibSyncResult {
  hasImportLib: boolean;
  copiedPaths: string[];
  removedPaths: string[];
}

/**
 * Resolves intermediate, target-adjacent, and `msvc`/`msvc64` import library paths for a DLL target.
 */
export function resolveDllImportLibPaths(
  projectDir: string,
  outputDir: string,
  finalTargetPath: string,
  is64Bit: boolean,
  targetSettings?: CviNativeTargetSettings
): { implibName: string; intermediateLib: string; destinationPaths: string[] } {
  const implibName = resolveDllImportLibFilename(finalTargetPath, targetSettings);
  const intermediateLib = path.join(outputDir, implibName);
  const rootLib = path.join(path.dirname(finalTargetPath), implibName);
  const msvcLib = path.join(projectDir, is64Bit ? 'msvc64' : 'msvc', implibName);
  const destinationPaths: string[] = [];
  const seen = new Set<string>();
  for (const candidate of [rootLib, msvcLib]) {
    const key = path.normalize(candidate).toLowerCase();
    if (!seen.has(key)) {
      seen.add(key);
      destinationPaths.push(candidate);
    }
  }
  return { implibName, intermediateLib, destinationPaths };
}

/**
 * Synchronizes a linked DLL's import library to the final target directory and `msvc`/`msvc64`,
 * or removes stale copies when the DLL has no exported symbols (degenerate resource-only/no-export DLL).
 */
export function syncDllImportLibrary(options: {
  projectDir: string;
  outputDir: string;
  finalTargetPath: string;
  is64Bit: boolean;
  didBuildTarget: boolean;
  targetSettings?: CviNativeTargetSettings;
}): DllImportLibSyncResult {
  const { intermediateLib, destinationPaths } = resolveDllImportLibPaths(
    options.projectDir,
    options.outputDir,
    options.finalTargetPath,
    options.is64Bit,
    options.targetSettings
  );

  if (!fs.existsSync(intermediateLib)) {
    const removedPaths: string[] = [];
    for (const dest of destinationPaths) {
      if (fs.existsSync(dest)) {
        try {
          fs.rmSync(dest, { force: true });
          removedPaths.push(dest);
        } catch { /* ignored */ }
      }
    }
    return { hasImportLib: false, copiedPaths: [], removedPaths };
  }

  const copiedPaths: string[] = [];
  const srcStat = fs.statSync(intermediateLib);
  for (const dest of destinationPaths) {
    let shouldCopy = options.didBuildTarget || !fs.existsSync(dest);
    if (!shouldCopy) {
      try {
        const destStat = fs.statSync(dest);
        if (destStat.size !== srcStat.size || srcStat.mtimeMs > destStat.mtimeMs) {
          shouldCopy = true;
        }
      } catch {
        shouldCopy = true;
      }
    }
    if (shouldCopy) {
      fs.mkdirSync(path.dirname(dest), { recursive: true });
      fs.copyFileSync(intermediateLib, dest);
      copiedPaths.push(dest);
    }
  }
  return { hasImportLib: true, copiedPaths, removedPaths: [] };
}
