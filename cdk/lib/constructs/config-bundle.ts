import * as crypto from 'crypto';
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import * as zlib from 'zlib';
import * as iam from 'aws-cdk-lib/aws-iam';
import * as s3Assets from 'aws-cdk-lib/aws-s3-assets';
import * as ssm from 'aws-cdk-lib/aws-ssm';
import { Construct } from 'constructs';
import { SelfhostConfig } from '../props';
import { SSM_CONFIG_PATHS } from './secrets';

const EXCLUDED_NAMES = new Set(['.DS_Store', '__pycache__']);
const FIXED_DOS_TIME = 0x0000;
const FIXED_DOS_DATE = 0x0021; // 1980-01-01

const CRC32_TABLE = (() => {
  const table = new Uint32Array(256);
  for (let i = 0; i < 256; i++) {
    let c = i;
    for (let k = 0; k < 8; k++) {
      c = (c & 1) !== 0 ? 0xedb88320 ^ (c >>> 1) : c >>> 1;
    }
    table[i] = c >>> 0;
  }
  return table;
})();

function crc32(buf: Buffer): number {
  let c = 0xffffffff;
  for (let i = 0; i < buf.length; i++) {
    c = CRC32_TABLE[(c ^ buf[i]) & 0xff] ^ (c >>> 8);
  }
  return (c ^ 0xffffffff) >>> 0;
}

interface ZipFileEntry {
  readonly relPath: string;
  readonly content: Buffer;
  readonly mode: number;
}

function collectHostFiles(rootDir: string, currentDir: string, out: ZipFileEntry[]): void {
  const entries = fs.readdirSync(currentDir, { withFileTypes: true }).sort((a, b) =>
    a.name.localeCompare(b.name),
  );
  for (const entry of entries) {
    if (EXCLUDED_NAMES.has(entry.name)) {
      continue;
    }
    const absPath = path.join(currentDir, entry.name);
    if (entry.isSymbolicLink()) {
      throw new Error(`Refusing to package symlink into host bundle: ${absPath}`);
    }
    if (entry.isDirectory()) {
      collectHostFiles(rootDir, absPath, out);
    } else if (entry.isFile()) {
      const relPath = path.relative(rootDir, absPath).split(path.sep).join('/');
      const stat = fs.statSync(absPath);
      const isExec = (stat.mode & 0o111) !== 0;
      out.push({
        relPath,
        content: fs.readFileSync(absPath),
        mode: isExec ? 0o755 : 0o644,
      });
    }
  }
}

/**
 * Builds a deterministic standard PKZIP (DEFLATE) archive of hostDir and returns
 * the exact bytes plus SHA-256 hex digest. Identical inputs always yield identical
 * bytes and digest so CDK diffs stay clean and vixygrey-agent bundle fetch verifies
 * the exact uploaded S3 object checksum.
 */
export function buildDeterministicHostZip(hostDir: string): { zipBuffer: Buffer; sha256: string } {
  const files: ZipFileEntry[] = [];
  collectHostFiles(hostDir, hostDir, files);
  files.sort((a, b) => (a.relPath < b.relPath ? -1 : a.relPath > b.relPath ? 1 : 0));

  const localParts: Buffer[] = [];
  const centralParts: Buffer[] = [];
  let localOffset = 0;

  for (const file of files) {
    const nameBuf = Buffer.from(file.relPath, 'utf8');
    const compressed = zlib.deflateRawSync(file.content, { level: 9 });
    const checksum = crc32(file.content);

    const localHeader = Buffer.alloc(30);
    localHeader.writeUInt32LE(0x04034b50, 0); // Local file header signature
    localHeader.writeUInt16LE(20, 4); // Version needed (2.0)
    localHeader.writeUInt16LE(0x0800, 6); // UTF-8 filename flag
    localHeader.writeUInt16LE(8, 8); // DEFLATE
    localHeader.writeUInt16LE(FIXED_DOS_TIME, 10);
    localHeader.writeUInt16LE(FIXED_DOS_DATE, 12);
    localHeader.writeUInt32LE(checksum, 14);
    localHeader.writeUInt32LE(compressed.length, 18);
    localHeader.writeUInt32LE(file.content.length, 22);
    localHeader.writeUInt16LE(nameBuf.length, 26);
    localHeader.writeUInt16LE(0, 28); // Extra length

    localParts.push(localHeader, nameBuf, compressed);

    const centralHeader = Buffer.alloc(46);
    centralHeader.writeUInt32LE(0x02014b50, 0); // Central directory signature
    centralHeader.writeUInt16LE(0x0314, 4); // Version made by: Unix (3) + 2.0 (20)
    centralHeader.writeUInt16LE(20, 6); // Version needed (2.0)
    centralHeader.writeUInt16LE(0x0800, 8); // UTF-8 filename flag
    centralHeader.writeUInt16LE(8, 10); // DEFLATE
    centralHeader.writeUInt16LE(FIXED_DOS_TIME, 12);
    centralHeader.writeUInt16LE(FIXED_DOS_DATE, 14);
    centralHeader.writeUInt32LE(checksum, 16);
    centralHeader.writeUInt32LE(compressed.length, 20);
    centralHeader.writeUInt32LE(file.content.length, 24);
    centralHeader.writeUInt16LE(nameBuf.length, 28);
    centralHeader.writeUInt16LE(0, 30); // Extra length
    centralHeader.writeUInt16LE(0, 32); // Comment length
    centralHeader.writeUInt16LE(0, 34); // Disk number
    centralHeader.writeUInt16LE(0, 36); // Internal attributes
    centralHeader.writeUInt32LE(((0o100000 | file.mode) << 16) >>> 0, 38); // Unix file mode
    centralHeader.writeUInt32LE(localOffset, 42);

    centralParts.push(centralHeader, nameBuf);
    localOffset += localHeader.length + nameBuf.length + compressed.length;
  }

  const centralBuf = Buffer.concat(centralParts);
  const eocd = Buffer.alloc(22);
  eocd.writeUInt32LE(0x06054b50, 0); // EOCD signature
  eocd.writeUInt16LE(0, 4);
  eocd.writeUInt16LE(0, 6);
  eocd.writeUInt16LE(files.length, 8);
  eocd.writeUInt16LE(files.length, 10);
  eocd.writeUInt32LE(centralBuf.length, 12);
  eocd.writeUInt32LE(localOffset, 16);
  eocd.writeUInt16LE(0, 20);

  const zipBuffer = Buffer.concat([...localParts, centralBuf, eocd]);
  const sha256 = crypto.createHash('sha256').update(zipBuffer).digest('hex');
  return { zipBuffer, sha256 };
}

export interface ConfigBundleConstructProps {
  readonly config: SelfhostConfig;
  readonly hostedZoneId: string;
  readonly srvVolumeId?: string;
  readonly hostDirPath?: string;
}

export class ConfigBundleConstruct extends Construct {
  public readonly asset: s3Assets.Asset;
  public readonly bundleSha256: string;
  public readonly bundleZipPath: string;
  public readonly bundleUriParameter: ssm.StringParameter;
  public readonly bundleSha256Parameter: ssm.StringParameter;
  public readonly hostEnvParameter: ssm.StringParameter;

  constructor(scope: Construct, id: string, props: ConfigBundleConstructProps) {
    super(scope, id);

    const hostDir = props.hostDirPath ?? path.resolve(__dirname, '../../../host');
    const { zipBuffer, sha256 } = buildDeterministicHostZip(hostDir);
    this.bundleSha256 = sha256;

    const stagedZipPath = path.join(os.tmpdir(), `vixygrey-host-bundle-${sha256}.zip`);
    if (!fs.existsSync(stagedZipPath) || fs.statSync(stagedZipPath).size !== zipBuffer.length) {
      const tmpWritePath = `${stagedZipPath}.${process.pid}.${crypto.randomBytes(4).toString('hex')}`;
      fs.writeFileSync(tmpWritePath, zipBuffer, { mode: 0o644 });
      fs.renameSync(tmpWritePath, stagedZipPath);
    }
    this.bundleZipPath = stagedZipPath;

    this.asset = new s3Assets.Asset(this, 'HostBundleAsset', {
      path: stagedZipPath,
      assetHash: sha256,
    });

    // Constant UserData and vixygrey-agent bundle fetch read these SSM parameters at boot
    // and on SSM Run Command config deploys, so editing host/ never replaces the EC2 instance.
    this.bundleUriParameter = new ssm.StringParameter(this, 'BundleS3UriParameter', {
      parameterName: SSM_CONFIG_PATHS.bundleS3Uri,
      stringValue: `s3://${this.asset.s3BucketName}/${this.asset.s3ObjectKey}`,
      description: 'Current S3 asset URI of the vixygrey-server host/ config bundle',
    });

    this.bundleSha256Parameter = new ssm.StringParameter(this, 'BundleSha256Parameter', {
      parameterName: SSM_CONFIG_PATHS.bundleSha256,
      stringValue: sha256,
      description: 'Pinned SHA-256 hex digest of the current vixygrey-server host/ zip bundle',
    });

    const hostEnvLines = [
      `DOMAIN_NAME=${props.config.domainName}`,
      `BUCKET_PREFIX=${props.config.bucketPrefix}`,
      `AWS_REGION=${props.config.awsRegion}`,
      `SES_REGION=${props.config.sesRegion}`,
      `REPLICA_REGION=${props.config.replicaRegion}`,
      `HOSTED_ZONE_ID=${props.hostedZoneId}`,
      `SERVICE_HOSTNAMES=${props.config.serviceHostnames.join(',')}`,
    ];
    if (props.srvVolumeId) {
      hostEnvLines.push(`SRV_VOLUME_ID=${props.srvVolumeId}`);
    }

    this.hostEnvParameter = new ssm.StringParameter(this, 'HostEnvParameter', {
      parameterName: SSM_CONFIG_PATHS.hostEnv,
      stringValue: `${hostEnvLines.join('\n')}\n`,
      description: 'Non-secret host environment metadata rendered by vixygrey-agent',
    });
  }

  public grantRead(grantee: iam.IGrantable): void {
    this.asset.grantRead(grantee);
  }
}
