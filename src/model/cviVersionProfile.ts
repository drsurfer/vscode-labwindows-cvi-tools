import * as path from 'path';
import { CviInstallation } from './types';

export type CviVersionId = '2015' | '2017' | '2019' | '2020' | '2026';

export interface CviVersionProfile {
  readonly id: CviVersionId;
  readonly numericVersion: number;
  readonly displayName: string;
  readonly supportsEncodingFlag: boolean;
  readonly supportsDecoratePathNames: boolean;
  readonly supportsAsciiInIdentifiers: boolean;
  readonly supportsNoBuiltinFunctions: boolean;
  readonly supportsLinkProjectFlag: boolean;
  readonly supportsEmbedSourceInfo: boolean;
  readonly supportsPrjEncodingKey: boolean;
  readonly requiresDefaultOpenMpDefine: boolean;
}

export const CVI_2015_PROFILE: CviVersionProfile = Object.freeze({
  id: '2015',
  numericVersion: 1501,
  displayName: 'LabWindows/CVI 2015 SP1',
  supportsEncodingFlag: false,
  supportsDecoratePathNames: false,
  supportsAsciiInIdentifiers: false,
  supportsNoBuiltinFunctions: false,
  supportsLinkProjectFlag: false,
  supportsEmbedSourceInfo: false,
  supportsPrjEncodingKey: false,
  requiresDefaultOpenMpDefine: true
});

export const CVI_2017_PROFILE: CviVersionProfile = Object.freeze({
  id: '2017',
  numericVersion: 1700,
  displayName: 'LabWindows/CVI 2017',
  supportsEncodingFlag: false,
  supportsDecoratePathNames: false,
  supportsAsciiInIdentifiers: false,
  supportsNoBuiltinFunctions: false,
  supportsLinkProjectFlag: false,
  supportsEmbedSourceInfo: false,
  supportsPrjEncodingKey: false,
  requiresDefaultOpenMpDefine: false
});

export const CVI_2019_PROFILE: CviVersionProfile = Object.freeze({
  id: '2019',
  numericVersion: 1900,
  displayName: 'LabWindows/CVI 2019',
  supportsEncodingFlag: false,
  supportsDecoratePathNames: false,
  supportsAsciiInIdentifiers: false,
  supportsNoBuiltinFunctions: true,
  supportsLinkProjectFlag: true,
  supportsEmbedSourceInfo: true,
  supportsPrjEncodingKey: false,
  requiresDefaultOpenMpDefine: false
});

export const CVI_2020_PROFILE: CviVersionProfile = Object.freeze({
  id: '2020',
  numericVersion: 2000,
  displayName: 'LabWindows/CVI 2020',
  supportsEncodingFlag: true,
  supportsDecoratePathNames: true,
  supportsAsciiInIdentifiers: true,
  supportsNoBuiltinFunctions: true,
  supportsLinkProjectFlag: true,
  supportsEmbedSourceInfo: true,
  supportsPrjEncodingKey: true,
  requiresDefaultOpenMpDefine: false
});

export const CVI_2026_PROFILE: CviVersionProfile = Object.freeze({
  id: '2026',
  numericVersion: 2600,
  displayName: 'LabWindows/CVI 2026',
  supportsEncodingFlag: true,
  supportsDecoratePathNames: true,
  supportsAsciiInIdentifiers: true,
  supportsNoBuiltinFunctions: true,
  supportsLinkProjectFlag: true,
  supportsEmbedSourceInfo: true,
  supportsPrjEncodingKey: true,
  requiresDefaultOpenMpDefine: false
});

export interface CviVersionResolution {
  profile: CviVersionProfile;
  recognized: boolean;
  detectedVersion?: string;
  numericVersion: number;
}

export interface CviVersionResolveInput {
  installation?: Pick<CviInstallation, 'root' | 'label' | 'version'>;
  formatVersion?: number;
  cviDir?: string;
}

const notifiedUnrecognizedVersions = new Set<string>();

/**
 * Extracts a numeric CVI version code (e.g. 1500, 1501, 1700, 1701, 1900, 2000, 2600) from an installation descriptor or path.
 */
export function extractNumericVersionFromText(text: string | undefined): number | undefined {
  if (!text) {
    return undefined;
  }

  // Explicit 4-digit internal CVI version code (e.g. "1501", "1701", "2600")
  const explicitCodeMatch = text.match(/\b(1500|1501|1700|1701|1900|2000|2600)\b/);
  if (explicitCodeMatch) {
    return parseInt(explicitCodeMatch[1], 10);
  }

  // Major.minor version string (e.g. "15.0.1", "17.0.1", "20.0.0", "19.0", "9.1")
  const semverMatch = text.match(/\b(\d{1,2})\.(\d)(?:\.(\d))?\b/);
  const semverNum = semverMatch
    ? parseInt(semverMatch[1], 10) * 100 + parseInt(semverMatch[2], 10) * 10 + (semverMatch[3] ? parseInt(semverMatch[3], 10) : 0)
    : undefined;

  // Year-based CVI naming: CVI2015 -> 1501 (SP1 standard), CVI2017 -> 1700, CVI 2017 SP1 -> 1701
  const yearMatch = text.match(/(?:cvi\s*|\b)(20(?:1[3-9]|2\d))(?:\s*sp\s*1)?\b/i);
  if (yearMatch) {
    const year = parseInt(yearMatch[1], 10);
    const spOffset = year === 2015 || /\bsp\s*1\b/i.test(yearMatch[0]) ? 1 : 0;
    const yearNum = (year - 2000) * 100 + spOffset;
    if (semverNum !== undefined && Math.floor(semverNum / 100) === Math.floor(yearNum / 100)) {
      return semverNum;
    }
    return yearNum;
  }

  return semverNum;
}

function profileForNumericVersion(version: number | undefined): CviVersionProfile | undefined {
  if (version === 1500 || version === 1501) {
    return CVI_2015_PROFILE;
  }
  if (version === 1700 || version === 1701) {
    return CVI_2017_PROFILE;
  }
  if (version === 1900) {
    return CVI_2019_PROFILE;
  }
  if (version === 2000) {
    return CVI_2020_PROFILE;
  }
  if (version === 2600) {
    return CVI_2026_PROFILE;
  }
  return undefined;
}

/**
 * Resolves the CVI version profile (2015, 2017, 2019, 2020, or 2026, including 2015/2017 SP1 1501/1701),
 * falling back to CVI 2020 when an unrecognized version is encountered.
 */
export function resolveCviVersionProfile(input?: CviVersionResolveInput): CviVersionResolution {
  let detectedNumeric: number | undefined;
  let detectedVersion: string | undefined;

  if (input?.installation) {
    const instText = [input.installation.version, input.installation.label, input.installation.root]
      .filter(Boolean)
      .join(' ');
    const instNum = extractNumericVersionFromText(instText);
    if (instNum !== undefined) {
      detectedNumeric = instNum;
      detectedVersion = input.installation.version ?? input.installation.label ?? String(instNum);
    }
  }

  // Preserve SP1 code from .cws/.prj (e.g. 1501 or 1701) when folder only carries base year (e.g. CVI2015/CVI2017)
  if (
    detectedNumeric !== undefined &&
    input?.formatVersion !== undefined &&
    Number.isFinite(input.formatVersion) &&
    profileForNumericVersion(input.formatVersion) &&
    Math.floor(input.formatVersion / 100) === Math.floor(detectedNumeric / 100) &&
    input.formatVersion > detectedNumeric
  ) {
    detectedNumeric = input.formatVersion;
    detectedVersion = String(input.formatVersion);
  }

  if (detectedNumeric === undefined && input?.formatVersion !== undefined && Number.isFinite(input.formatVersion)) {
    const fmtProfile = profileForNumericVersion(input.formatVersion);
    if (fmtProfile) {
      detectedNumeric = input.formatVersion;
      detectedVersion = String(input.formatVersion);
    } else if (input?.cviDir) {
      // Legacy workspace/project headers (e.g. Version = 1200 written by older tools) can still
      // point CVI Dir explicitly to a supported CVI installation such as CVI2020/CVI2019/CVI2017/CVI2015.
      const dirNum = extractNumericVersionFromText(input.cviDir);
      if (profileForNumericVersion(dirNum)) {
        detectedNumeric = dirNum;
        detectedVersion = String(dirNum);
      } else {
        detectedNumeric = input.formatVersion;
        detectedVersion = String(input.formatVersion);
      }
    } else {
      detectedNumeric = input.formatVersion;
      detectedVersion = String(input.formatVersion);
    }
  }

  if (detectedNumeric === undefined && input?.cviDir) {
    const dirNum = extractNumericVersionFromText(input.cviDir);
    if (dirNum !== undefined) {
      detectedNumeric = dirNum;
      detectedVersion = String(dirNum);
    }
  }

  if (detectedNumeric === undefined) {
    return {
      profile: CVI_2020_PROFILE,
      recognized: true,
      numericVersion: CVI_2020_PROFILE.numericVersion
    };
  }

  const matchedProfile = profileForNumericVersion(detectedNumeric);
  if (matchedProfile) {
    return {
      profile: matchedProfile,
      recognized: true,
      detectedVersion,
      numericVersion: detectedNumeric
    };
  }

  return {
    profile: CVI_2020_PROFILE,
    recognized: false,
    detectedVersion: detectedVersion ?? String(detectedNumeric),
    numericVersion: detectedNumeric
  };
}

/**
 * Warns the user once per (targetPath, detectedVersion) when an unrecognized CVI version
 * is loaded or built, and records that CVI 2020 settings are used as fallback.
 */
export function notifyUnrecognizedCviVersionOnce(
  targetPath: string,
  resolution: CviVersionResolution,
  output?: { appendLine(value: string): void },
  showWarning?: (message: string) => unknown
): boolean {
  if (resolution.recognized) {
    return false;
  }

  const versionLabel = resolution.detectedVersion ?? String(resolution.numericVersion);
  const key = `${path.normalize(targetPath).toLowerCase()}::${versionLabel}`;
  if (notifiedUnrecognizedVersions.has(key)) {
    return false;
  }
  notifiedUnrecognizedVersions.add(key);

  const fileName = path.basename(targetPath);
  const message = `Unrecognized LabWindows/CVI version (${versionLabel}) in ${fileName}. Falling back to LabWindows/CVI 2020 profile.`;
  output?.appendLine(`[CVI] WARNING: ${message}`);
  void showWarning?.(message);
  return true;
}

/**
 * Clears cached version-warning keys (primarily for unit testing).
 */
export function resetUnrecognizedCviVersionNotifications(): void {
  notifiedUnrecognizedVersions.clear();
}
