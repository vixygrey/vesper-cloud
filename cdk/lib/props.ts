import * as fs from 'fs';
import * as path from 'path';

export const PROJECT_NAME = 'vixygrey-server';
export const HOST_NAME = 'yozakura';
export const SSM_PREFIX = `/${PROJECT_NAME}`;
export const SSM_SECRETS_PREFIX = `${SSM_PREFIX}/secrets`;
export const SSM_DEPLOY_PREFIX = `${SSM_PREFIX}/deploy`;
export const SSM_DEPLOY_SYSTEM_PATH_PARAM = `${SSM_DEPLOY_PREFIX}/system-path`;
export const CLOUDWATCH_NAMESPACE = 'VixygreyServer';
export const DEFAULT_GITHUB_REPO = 'vixygrey/vixygrey-server-setup';
export type DmarcPolicy = 'none' | 'quarantine' | 'reject';
export type HostnameExposure = 'public' | 'vpn';

export interface ServiceHostnameConfig {
  readonly name: string;
  readonly exposure: HostnameExposure;
}

export interface VpnPeerConfig {
  readonly name: string;
  readonly address: string;
  readonly publicKeySsmPath: string;
}

export interface SelfhostConfig {
  readonly accountId: string;
  readonly domainName: string;
  readonly bucketPrefix: string;
  readonly awsRegion: string;
  readonly sesRegion: string;
  readonly replicaRegion: string;
  readonly alertEmail: string;
  readonly serviceHostnames: readonly ServiceHostnameConfig[];
  readonly bedrockRegions: readonly string[];
  readonly monthlyCostBudgetUsd: number;
  readonly monthlyBedrockBudgetUsd: number;
  readonly vpnPeers: readonly VpnPeerConfig[];
  readonly createEnteS3IamUser: boolean;
  readonly createStalwartIamUsers: boolean;
  readonly createPhoneDriveIamUser: boolean;
  readonly dmarcPolicy: DmarcPolicy;
  readonly enableMailDnsRecords: boolean;
  readonly amiId: string;
  readonly githubRepo: string;
  readonly existingGithubOidcProviderArn?: string;
  readonly ssoInstanceArn?: string;
}

export class ConfigValidationError extends Error {
  constructor(message: string) {
    super(`Invalid vixygrey-server config: ${message}`);
    this.name = 'ConfigValidationError';
  }
}

const ACCOUNT_ID_RE = /^\d{12}$/;
const AWS_REGION_RE = /^[a-z]{2}-[a-z]+-\d+$/;
const DOMAIN_NAME_RE =
  /^[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?(?:\.[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?)+$/;
const BUCKET_PREFIX_RE = /^[a-z0-9][a-z0-9-]{2,28}[a-z0-9]$/;
const HOST_LABEL_RE = /^[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?$/;
const EMAIL_RE = /^[^\s@]+@[^\s@]+\.[^\s@]+$/;
const PEER_NAME_RE = /^[a-z0-9][a-z0-9-]{0,31}$/;
const VPN_PEER_CIDR_RE = /^10\.8\.0\.(\d{1,3})\/32$/;
const SSM_WG_PREFIX = `${SSM_SECRETS_PREFIX}/wireguard/`;
const SSO_INSTANCE_ARN_RE = /^arn:aws:sso:::instance\/ssoins-[a-zA-Z0-9]+$/;
const AMI_ID_RE = /^ami-[a-f0-9]{8,17}$/;
const GITHUB_REPO_RE = /^[A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+$/;
const GITHUB_OIDC_ARN_RE =
  /^arn:aws:iam::\d{12}:oidc-provider\/token\.actions\.githubusercontent\.com$/;
const VALID_DMARC_POLICIES: Record<DmarcPolicy, true> = {
  none: true,
  quarantine: true,
  reject: true,
};

function requireString(obj: Record<string, unknown>, field: string): string {
  const value = obj[field];
  if (typeof value !== 'string' || value.trim().length === 0) {
    throw new ConfigValidationError(`"${field}" must be a non-empty string`);
  }
  return value.trim();
}

function optionalBoolean(
  obj: Record<string, unknown>,
  field: string,
  defaultValue: boolean,
): boolean {
  const value = obj[field];
  if (value === undefined) {
    return defaultValue;
  }
  if (typeof value !== 'boolean') {
    throw new ConfigValidationError(`"${field}" must be a boolean`);
  }
  return value;
}

function requirePositiveNumber(
  obj: Record<string, unknown>,
  field: string,
  defaultValue?: number,
): number {
  const value = obj[field];
  if (value === undefined && defaultValue !== undefined) {
    return defaultValue;
  }
  if (typeof value !== 'number' || !Number.isFinite(value) || value <= 0) {
    throw new ConfigValidationError(`"${field}" must be a positive finite number`);
  }
  return value;
}

function validateBucketPrefix(bucketPrefix: string, domainName: string): void {
  if (bucketPrefix.includes('.')) {
    throw new ConfigValidationError(
      '"bucketPrefix" must not contain dots (dots break virtual-hosted-style S3 TLS)',
    );
  }
  if (!BUCKET_PREFIX_RE.test(bucketPrefix)) {
    throw new ConfigValidationError(
      '"bucketPrefix" must be 4-30 lowercase alphanumeric characters or hyphens, starting and ending with an alphanumeric character',
    );
  }
  const domainHyphenated = domainName.replace(/\./g, '-');
  const apexLabel = domainName.split('.')[0];
  if (
    bucketPrefix.includes(domainHyphenated) ||
    (apexLabel.length >= 4 && bucketPrefix.includes(apexLabel))
  ) {
    throw new ConfigValidationError(
      '"bucketPrefix" must be non-identifying and must not contain the domain name',
    );
  }
}

const RETIRED_HOSTNAMES = new Set(['files', 'photos', 'albums', 'links']);

function validateServiceHostnames(raw: unknown): readonly ServiceHostnameConfig[] {
  if (!Array.isArray(raw) || raw.length === 0) {
    throw new ConfigValidationError(
      '"serviceHostnames" must be a non-empty array of { name, exposure } objects',
    );
  }
  const seen = new Map<string, HostnameExposure>();
  const result: ServiceHostnameConfig[] = [];
  for (const entry of raw) {
    if (typeof entry !== 'object' || entry === null || Array.isArray(entry)) {
      throw new ConfigValidationError(
        `"serviceHostnames" entries must be { name, exposure } objects: ${JSON.stringify(entry)}`,
      );
    }
    const rec = entry as Record<string, unknown>;
    const name = rec.name;
    const exposure = rec.exposure;
    if (typeof name !== 'string' || !HOST_LABEL_RE.test(name)) {
      throw new ConfigValidationError(
        `"serviceHostnames" contains invalid DNS label: ${JSON.stringify(name)}`,
      );
    }
    if (RETIRED_HOSTNAMES.has(name)) {
      throw new ConfigValidationError(
        `"serviceHostnames" contains retired hostname "${name}" (removed by ADR-0019/ADR-0021)`,
      );
    }
    if (exposure !== 'public' && exposure !== 'vpn') {
      throw new ConfigValidationError(
        `"serviceHostnames" entry "${name}" must set exposure to "public" or "vpn"`,
      );
    }
    if (seen.has(name)) {
      throw new ConfigValidationError(`"serviceHostnames" contains duplicate entry "${name}"`);
    }
    seen.set(name, exposure);
    result.push({ name, exposure });
  }
  for (const requiredPublic of ['mail', 'ntfy']) {
    if (seen.get(requiredPublic) !== 'public') {
      throw new ConfigValidationError(
        `"serviceHostnames" must include "${requiredPublic}" tagged as "public"`,
      );
    }
  }
  for (const requiredVpn of ['git', 'rss', 'photos-api', 'atuin']) {
    if (seen.get(requiredVpn) !== 'vpn') {
      throw new ConfigValidationError(
        `"serviceHostnames" must include "${requiredVpn}" tagged as "vpn"`,
      );
    }
  }
  return result;
}

function validateBedrockRegions(raw: unknown): readonly string[] {
  if (!Array.isArray(raw) || raw.length === 0) {
    throw new ConfigValidationError('"bedrockRegions" must be a non-empty array of AWS regions');
  }
  const seen = new Set<string>();
  const result: string[] = [];
  for (const entry of raw) {
    if (typeof entry !== 'string' || !AWS_REGION_RE.test(entry)) {
      throw new ConfigValidationError(
        `"bedrockRegions" contains invalid AWS region: ${JSON.stringify(entry)}`,
      );
    }
    if (seen.has(entry)) {
      throw new ConfigValidationError(`"bedrockRegions" contains duplicate region "${entry}"`);
    }
    seen.add(entry);
    result.push(entry);
  }
  return result;
}

function validateVpnPeers(raw: unknown): readonly VpnPeerConfig[] {
  if (!Array.isArray(raw) || raw.length === 0) {
    throw new ConfigValidationError('"vpnPeers" must be a non-empty array');
  }
  const names = new Set<string>();
  const addresses = new Set<string>();
  const peers: VpnPeerConfig[] = [];

  for (const entry of raw) {
    if (typeof entry !== 'object' || entry === null || Array.isArray(entry)) {
      throw new ConfigValidationError('Every item in "vpnPeers" must be an object');
    }
    const peerObj = entry as Record<string, unknown>;
    const name = requireString(peerObj, 'name');
    if (!PEER_NAME_RE.test(name)) {
      throw new ConfigValidationError(
        `Invalid vpnPeer name "${name}": must match ${PEER_NAME_RE.source}`,
      );
    }
    if (names.has(name)) {
      throw new ConfigValidationError(`Duplicate vpnPeer name "${name}"`);
    }
    names.add(name);

    const address = requireString(peerObj, 'address');
    const match = VPN_PEER_CIDR_RE.exec(address);
    const octet = match ? Number(match[1]) : -1;
    if (!match || octet < 2 || octet > 254) {
      throw new ConfigValidationError(
        `Invalid vpnPeer address "${address}": must be a /32 inside 10.8.0.2..10.8.0.254 (10.8.0.1 is reserved for the server)`,
      );
    }
    if (addresses.has(address)) {
      throw new ConfigValidationError(`Duplicate vpnPeer address "${address}"`);
    }
    addresses.add(address);

    const publicKeySsmPath = requireString(peerObj, 'publicKeySsmPath');
    if (!publicKeySsmPath.startsWith(SSM_WG_PREFIX) || publicKeySsmPath.length <= SSM_WG_PREFIX.length) {
      throw new ConfigValidationError(
        `Invalid vpnPeer publicKeySsmPath "${publicKeySsmPath}": must start with "${SSM_WG_PREFIX}"`,
      );
    }

    peers.push({ name, address, publicKeySsmPath });
  }

  return peers;
}

export function validateConfig(raw: unknown): SelfhostConfig {
  if (typeof raw !== 'object' || raw === null || Array.isArray(raw)) {
    throw new ConfigValidationError('Configuration root must be a JSON object');
  }
  const obj = raw as Record<string, unknown>;

  const accountId = requireString(obj, 'accountId');
  if (!ACCOUNT_ID_RE.test(accountId)) {
    throw new ConfigValidationError(`"accountId" must be a 12-digit AWS account ID`);
  }

  const domainName = requireString(obj, 'domainName').toLowerCase();
  if (!DOMAIN_NAME_RE.test(domainName)) {
    throw new ConfigValidationError(`"domainName" must be a valid apex DNS domain`);
  }

  const bucketPrefix = requireString(obj, 'bucketPrefix');
  validateBucketPrefix(bucketPrefix, domainName);

  const awsRegion = requireString(obj, 'awsRegion');
  if (!AWS_REGION_RE.test(awsRegion)) {
    throw new ConfigValidationError(`"awsRegion" must be a valid AWS region`);
  }

  const sesRegion = requireString(obj, 'sesRegion');
  if (!AWS_REGION_RE.test(sesRegion)) {
    throw new ConfigValidationError(`"sesRegion" must be a valid AWS region`);
  }

  const replicaRegion = requireString(obj, 'replicaRegion');
  if (!AWS_REGION_RE.test(replicaRegion)) {
    throw new ConfigValidationError(`"replicaRegion" must be a valid AWS region`);
  }
  if (replicaRegion === awsRegion) {
    throw new ConfigValidationError(
      `"replicaRegion" (${replicaRegion}) must differ from "awsRegion" (${awsRegion}) for cross-region photo durability`,
    );
  }

  const alertEmail = requireString(obj, 'alertEmail');
  if (!EMAIL_RE.test(alertEmail)) {
    throw new ConfigValidationError(`"alertEmail" must be a valid email address`);
  }

  const serviceHostnames = validateServiceHostnames(obj.serviceHostnames);
  const bedrockRegions = validateBedrockRegions(obj.bedrockRegions);
  const monthlyCostBudgetUsd = requirePositiveNumber(obj, 'monthlyCostBudgetUsd', 50);
  const monthlyBedrockBudgetUsd = requirePositiveNumber(obj, 'monthlyBedrockBudgetUsd', 50);
  const vpnPeers = validateVpnPeers(obj.vpnPeers);

  const createEnteS3IamUser = optionalBoolean(obj, 'createEnteS3IamUser', false);
  const createStalwartIamUsers = optionalBoolean(obj, 'createStalwartIamUsers', false);
  const createPhoneDriveIamUser = optionalBoolean(obj, 'createPhoneDriveIamUser', false);
  const enableMailDnsRecords = optionalBoolean(obj, 'enableMailDnsRecords', true);
  const dmarcRaw = obj.dmarcPolicy === undefined ? 'none' : obj.dmarcPolicy;
  if (
    typeof dmarcRaw !== 'string' ||
    !Object.prototype.hasOwnProperty.call(VALID_DMARC_POLICIES, dmarcRaw)
  ) {
    throw new ConfigValidationError('"dmarcPolicy" must be one of "none", "quarantine", or "reject"');
  }
  const dmarcPolicy = dmarcRaw as DmarcPolicy;
  const amiId = requireString(obj, 'amiId');
  if (!AMI_ID_RE.test(amiId)) {
    throw new ConfigValidationError('"amiId" must match ami-<8..17 hex chars>');
  }

  const githubRepo =
    obj.githubRepo === undefined ? DEFAULT_GITHUB_REPO : requireString(obj, 'githubRepo');
  if (!GITHUB_REPO_RE.test(githubRepo)) {
    throw new ConfigValidationError('"githubRepo" must match owner/repo');
  }

  let existingGithubOidcProviderArn: string | undefined;
  if (obj.existingGithubOidcProviderArn !== undefined) {
    if (
      typeof obj.existingGithubOidcProviderArn !== 'string' ||
      !GITHUB_OIDC_ARN_RE.test(obj.existingGithubOidcProviderArn)
    ) {
      throw new ConfigValidationError(
        '"existingGithubOidcProviderArn" must match arn:aws:iam::<12-digit-account>:oidc-provider/token.actions.githubusercontent.com',
      );
    }
    existingGithubOidcProviderArn = obj.existingGithubOidcProviderArn;
  }

  let ssoInstanceArn: string | undefined;
  if (obj.ssoInstanceArn !== undefined) {
    if (typeof obj.ssoInstanceArn !== 'string' || !SSO_INSTANCE_ARN_RE.test(obj.ssoInstanceArn)) {
      throw new ConfigValidationError(
        '"ssoInstanceArn" must match arn:aws:sso:::instance/ssoins-<id>',
      );
    }
    ssoInstanceArn = obj.ssoInstanceArn;
  }

  return {
    accountId,
    domainName,
    bucketPrefix,
    awsRegion,
    sesRegion,
    replicaRegion,
    alertEmail,
    serviceHostnames,
    bedrockRegions,
    monthlyCostBudgetUsd,
    monthlyBedrockBudgetUsd,
    vpnPeers,
    createEnteS3IamUser,
    createStalwartIamUsers,
    createPhoneDriveIamUser,
    dmarcPolicy,
    enableMailDnsRecords,
    amiId,
    githubRepo,
    existingGithubOidcProviderArn,
    ssoInstanceArn,
  };
}

export function resolveConfigPath(configFile?: string, baseDir?: string): string {
  const rootDir = baseDir ?? path.resolve(__dirname, '..');
  const candidate = configFile && configFile.trim().length > 0 ? configFile.trim() : 'config.json';
  return path.isAbsolute(candidate) ? candidate : path.resolve(rootDir, candidate);
}

export function loadConfig(configFile?: string, baseDir?: string): SelfhostConfig {
  const resolved = resolveConfigPath(configFile, baseDir);
  if (!fs.existsSync(resolved)) {
    throw new ConfigValidationError(
      `Config file not found at "${resolved}". Copy cdk/config.example.json to cdk/config.json or pass -c configFile=<path>.`,
    );
  }
  let parsed: unknown;
  try {
    parsed = JSON.parse(fs.readFileSync(resolved, 'utf8'));
  } catch (err) {
    const detail = err instanceof Error ? err.message : String(err);
    throw new ConfigValidationError(`Failed to parse JSON in "${resolved}": ${detail}`);
  }
  return validateConfig(parsed);
}
