import * as path from 'path';
import { CviInstallation } from './types';

export type CviVersionId = '2017' | '2019' | '2020';

export interface CviVersionProfile {
  readonly id: CviVersionId;
  readonly numericVersion: number;
  readonly displayName: string;
  readonly supportsEncodingFlag: boolean;
  readonly supportsDecoratePathNames: boolean;
  readonly supportsAsciiInIdentifiers: boolean;
  readonly supportsNoBuiltinFunctions: boolean;
  readonly supportsLinkProjectFlag: boolean;
  readonly supportsPrjEncodingKey: boolean;
}

export const CVI_2017_PROFILE: CviVersionProfile = Object.freeze({
  id: '2017',
  numericVersion: 1700,
  displayName: 'LabWindows/CVI 2017',
  supportsEncodingFlag: false,
  supportsDecoratePathNames: false,
  supportsAsciiInIdentifiers: false,
  supportsNoBuiltinFunctions: false,
  supportsLinkProjectFlag: false,
  supportsPrjEncodingKey: false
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
  supportsPrjEncodingKey: false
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
  supportsPrjEncodingKey: true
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
 * Extracts a numeric CVI version code (e.g. 1700, 1900, 2000) from an installation descriptor or path.
 */
export function extractNumericVersionFromText(text: string | undefined): number | undefined {
  if (!text) {
    return undefined;
  }

  // Year-based CVI naming: CVI2017 -> 1700, CVI 2020 -> 2000, etc.
  const yearMatch = text.match(/(?:cvi\s*|\b)(20(?:1[3-9]|2\d))\b/i);
  if (yearMatch) {
    const year = parseInt(yearMatch[1], 10);
    return (year - 2000) * 100;
  }

  // Major.minor version string (e.g. "17.0", "20.0.0", "19.0", "9.1")
  const semverMatch = text.match(/\b(\d{1,2})\.(\d)(?:\.(\d))?\b/);
  if (semverMatch) {
    const major = parseInt(semverMatch[1], 10);
    const minor = parseInt(semverMatch[2], 10);
    const patch = semverMatch[3] ? parseInt(semverMatch[3], 10) : 0;
    return major * 100 + minor * 10 + patch;
  }

  return undefined;
}

/**
 * Resolves the CVI version profile (2017 or 2020), falling back to CVI 2020 when
 * an unrecognized version is encountered.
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

  if (detectedNumeric === undefined && input?.formatVersion !== undefined && Number.isFinite(input.formatVersion)) {
    detectedNumeric = input.formatVersion;
    detectedVersion = String(input.formatVersion);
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

  if (detectedNumeric === 1700) {
    return {
      profile: CVI_2017_PROFILE,
      recognized: true,
      detectedVersion,
      numericVersion: 1700
    };
  }

  if (detectedNumeric === 1900) {
    return {
      profile: CVI_2019_PROFILE,
      recognized: true,
      detectedVersion,
      numericVersion: 1900
    };
  }

  if (detectedNumeric === 2000) {
    return {
      profile: CVI_2020_PROFILE,
      recognized: true,
      detectedVersion,
      numericVersion: 2000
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
