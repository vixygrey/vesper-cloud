import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import {
  ConfigValidationError,
  loadConfig,
  resolveConfigPath,
  validateConfig,
} from '../lib/props';

const EXAMPLE_CONFIG_PATH = path.resolve(__dirname, '../config.example.json');

function loadExampleRaw(): Record<string, unknown> {
  return JSON.parse(fs.readFileSync(EXAMPLE_CONFIG_PATH, 'utf8')) as Record<string, unknown>;
}

describe('SelfhostConfig loading and validation', () => {
  test('loads and validates config.example.json cleanly', () => {
    const cfg = loadConfig('config.example.json');
    expect(cfg.accountId).toBe('123456789012');
    expect(cfg.domainName).toBe('example.com');
    expect(cfg.bucketPrefix).toBe('vg-000000');
    expect(cfg.awsRegion).toBe('us-west-2');
    expect(cfg.replicaRegion).toBe('us-east-2');
    expect(cfg.serviceHostnames).toContainEqual({ name: 'mail', exposure: 'public' });
    expect(cfg.serviceHostnames).toContainEqual({ name: 'ntfy', exposure: 'public' });
    expect(cfg.serviceHostnames).toContainEqual({ name: 'git', exposure: 'vpn' });
    expect(cfg.serviceHostnames).toContainEqual({ name: 'atuin', exposure: 'vpn' });
    expect(cfg.dmarcPolicy).toBe('none');
    expect(cfg.enableMailDnsRecords).toBe(true);
    expect(cfg.amiId).toBe('ami-0123456789abcdef0');
    expect(cfg.githubRepo).toBe('vixygrey/vixygrey-server-setup');
    expect(cfg.existingGithubOidcProviderArn).toBeUndefined();
    expect(cfg.createEnteS3IamUser).toBe(false);
    expect(cfg.createStalwartIamUsers).toBe(false);
    expect(cfg.createPhoneDriveIamUser).toBe(false);
    expect(cfg.ssoInstanceArn).toBeUndefined();
  });
  test('supports alternate staging config path via configFile argument', () => {
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'vixygrey-cdk-test-'));
    try {
      const staging = {
        ...loadExampleRaw(),
        domainName: 'staging.example.com',
        bucketPrefix: 'vg-stage1',
        ssoInstanceArn: 'arn:aws:sso:::instance/ssoins-1234567890abcdef',
        dmarcPolicy: 'quarantine',
        enableMailDnsRecords: true,
      };
      const stagingPath = path.join(tmpDir, 'config.staging.json');
      fs.writeFileSync(stagingPath, JSON.stringify(staging));

      const cfg = loadConfig('config.staging.json', tmpDir);
      expect(cfg.domainName).toBe('staging.example.com');
      expect(cfg.bucketPrefix).toBe('vg-stage1');
      expect(cfg.ssoInstanceArn).toBe('arn:aws:sso:::instance/ssoins-1234567890abcdef');
      expect(cfg.dmarcPolicy).toBe('quarantine');
      expect(cfg.enableMailDnsRecords).toBe(true);
    } finally {
      fs.rmSync(tmpDir, { recursive: true, force: true });
    }
  });

  test('applies safe defaults when optional fields are omitted', () => {
    const raw = loadExampleRaw();
    delete raw.monthlyCostBudgetUsd;
    delete raw.monthlyBedrockBudgetUsd;
    delete raw.createEnteS3IamUser;
    delete raw.createStalwartIamUsers;
    delete raw.dmarcPolicy;
    delete raw.enableMailDnsRecords;
    delete raw.githubRepo;

    const cfg = validateConfig(raw);
    expect(cfg.monthlyCostBudgetUsd).toBe(50);
    expect(cfg.monthlyBedrockBudgetUsd).toBe(50);
    expect(cfg.createEnteS3IamUser).toBe(false);
    expect(cfg.createStalwartIamUsers).toBe(false);
    expect(cfg.createPhoneDriveIamUser).toBe(false);
    expect(cfg.dmarcPolicy).toBe('none');
    expect(cfg.githubRepo).toBe('vixygrey/vixygrey-server-setup');
  });
  test('rejects missing or malformed config files', () => {
    expect(() => loadConfig('nonexistent-config.json')).toThrow(ConfigValidationError);

    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'vixygrey-cdk-badjson-'));
    try {
      const badPath = path.join(tmpDir, 'bad.json');
      fs.writeFileSync(badPath, '{ not valid json');
      expect(() => loadConfig(badPath)).toThrow(ConfigValidationError);
    } finally {
      fs.rmSync(tmpDir, { recursive: true, force: true });
    }
  });

  test('resolves relative paths against cdk root and preserves absolute paths', () => {
    expect(resolveConfigPath('config.staging.json', '/tmp/cdk')).toBe(
      '/tmp/cdk/config.staging.json',
    );
    expect(resolveConfigPath('/etc/custom.json', '/tmp/cdk')).toBe('/etc/custom.json');
    expect(resolveConfigPath(undefined, '/tmp/cdk')).toBe('/tmp/cdk/config.json');
  });

  test('rejects dotted or domain-containing bucketPrefix', () => {
    const withDot = { ...loadExampleRaw(), bucketPrefix: 'vg.000000' };
    expect(() => validateConfig(withDot)).toThrow(/must not contain dots/);

    const withDomain = { ...loadExampleRaw(), bucketPrefix: 'example-cloud' };
    expect(() => validateConfig(withDomain)).toThrow(/must not contain the domain name/);

    const tooShort = { ...loadExampleRaw(), bucketPrefix: 'vg1' };
    expect(() => validateConfig(tooShort)).toThrow(ConfigValidationError);
  });

  test('rejects replicaRegion equal to awsRegion', () => {
    const sameRegion = { ...loadExampleRaw(), replicaRegion: 'us-west-2' };
    expect(() => validateConfig(sameRegion)).toThrow(/must differ from "awsRegion"/);
  });

  test('rejects invalid accountId, domainName, alertEmail, or regions', () => {
    expect(() => validateConfig({ ...loadExampleRaw(), accountId: '12345' })).toThrow(
      ConfigValidationError,
    );
    expect(() => validateConfig({ ...loadExampleRaw(), domainName: 'https://example.com' })).toThrow(
      ConfigValidationError,
    );
    expect(() => validateConfig({ ...loadExampleRaw(), alertEmail: 'not-an-email' })).toThrow(
      ConfigValidationError,
    );
    expect(() => validateConfig({ ...loadExampleRaw(), awsRegion: 'us_west_2' })).toThrow(
      ConfigValidationError,
    );
  });

  test('rejects duplicate, invalid, retired, or mis-tagged serviceHostnames', () => {
    expect(() =>
      validateConfig({
        ...loadExampleRaw(),
        serviceHostnames: [
          { name: 'mail', exposure: 'public' },
          { name: 'mail', exposure: 'public' },
          { name: 'ntfy', exposure: 'public' },
          { name: 'git', exposure: 'vpn' },
          { name: 'rss', exposure: 'vpn' },
          { name: 'photos-api', exposure: 'vpn' },
          { name: 'atuin', exposure: 'vpn' },
        ],
      }),
    ).toThrow(/duplicate/);

    expect(() =>
      validateConfig({
        ...loadExampleRaw(),
        serviceHostnames: [
          { name: 'mail', exposure: 'public' },
          { name: 'ntfy', exposure: 'public' },
          { name: 'git', exposure: 'public' },
          { name: 'rss', exposure: 'vpn' },
          { name: 'photos-api', exposure: 'vpn' },
          { name: 'atuin', exposure: 'vpn' },
        ],
      }),
    ).toThrow(/must include "git" tagged as "vpn"/);

    expect(() =>
      validateConfig({
        ...loadExampleRaw(),
        serviceHostnames: [
          { name: 'mail', exposure: 'public' },
          { name: 'ntfy', exposure: 'public' },
          { name: 'git', exposure: 'vpn' },
          { name: 'rss', exposure: 'vpn' },
          { name: 'photos-api', exposure: 'vpn' },
          { name: 'atuin', exposure: 'vpn' },
          { name: 'files', exposure: 'vpn' },
        ],
      }),
    ).toThrow(/retired hostname "files"/);

    expect(() =>
      validateConfig({
        ...loadExampleRaw(),
        serviceHostnames: [{ name: 'bad.label', exposure: 'public' }],
      }),
    ).toThrow(/invalid DNS label/);
  });

  test('rejects invalid VPN peer addresses, server IP 10.8.0.1, duplicates, or wrong SSM prefix', () => {
    expect(() =>
      validateConfig({
        ...loadExampleRaw(),
        vpnPeers: [
          {
            name: 'server-collision',
            address: '10.8.0.1/32',
            publicKeySsmPath: '/vixygrey-server/secrets/wireguard/peer_x',
          },
        ],
      }),
    ).toThrow(/10\.8\.0\.1 is reserved/);

    expect(() =>
      validateConfig({
        ...loadExampleRaw(),
        vpnPeers: [
          {
            name: 'phone',
            address: '10.8.0.2/32',
            publicKeySsmPath: '/wrong-prefix/peer_phone',
          },
        ],
      }),
    ).toThrow(/must start with "\/vixygrey-server\/secrets\/wireguard\/"/);

    expect(() =>
      validateConfig({
        ...loadExampleRaw(),
        vpnPeers: [
          {
            name: 'phone',
            address: '10.8.0.2/32',
            publicKeySsmPath: '/vixygrey-server/secrets/wireguard/peer_phone',
          },
          {
            name: 'desktop',
            address: '10.8.0.2/32',
            publicKeySsmPath: '/vixygrey-server/secrets/wireguard/peer_desktop',
          },
        ],
      }),
    ).toThrow(/Duplicate vpnPeer address/);
  });

  test('rejects non-positive budgets, invalid DMARC policy, and invalid ssoInstanceArn', () => {
    expect(() => validateConfig({ ...loadExampleRaw(), monthlyCostBudgetUsd: 0 })).toThrow(
      ConfigValidationError,
    );
    expect(() => validateConfig({ ...loadExampleRaw(), monthlyBedrockBudgetUsd: -10 })).toThrow(
      ConfigValidationError,
    );
    expect(() => validateConfig({ ...loadExampleRaw(), dmarcPolicy: 'allow' })).toThrow(
      ConfigValidationError,
    );
    expect(() => validateConfig({ ...loadExampleRaw(), ssoInstanceArn: 'arn:aws:iam::123:root' })).toThrow(
      ConfigValidationError,
    );
    expect(() => validateConfig({ ...loadExampleRaw(), amiId: 'not-an-ami' })).toThrow(
      ConfigValidationError,
    );
    expect(() => validateConfig({ ...loadExampleRaw(), githubRepo: 'invalid-repo-format' })).toThrow(
      ConfigValidationError,
    );
    expect(() =>
      validateConfig({
        ...loadExampleRaw(),
        existingGithubOidcProviderArn: 'arn:aws:iam::123456789012:oidc-provider/wrong.example.com',
      }),
    ).toThrow(ConfigValidationError);
  });
});
