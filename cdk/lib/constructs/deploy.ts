import * as cdk from 'aws-cdk-lib';
import * as iam from 'aws-cdk-lib/aws-iam';
import * as s3 from 'aws-cdk-lib/aws-s3';
import * as ssm from 'aws-cdk-lib/aws-ssm';
import { Construct } from 'constructs';
import {
  HOST_NAME,
  PROJECT_NAME,
  SelfhostConfig,
  SSM_DEPLOY_PREFIX,
  SSM_DEPLOY_SYSTEM_PATH_PARAM,
} from '../props';
import { NixCacheConstruct } from './nix-cache';

export const SELFHOST_SWITCH_DOCUMENT_NAME = 'Selfhost-Switch';
export const SELFHOST_TARGET_TAG_KEY = 'selfhost';
export const SELFHOST_TARGET_TAG_VALUE = 'server';

export interface DeployConstructProps {
  readonly config: SelfhostConfig;
  readonly nixCache: NixCacheConstruct;
}

/**
 * Pull-based NixOS deployment and manual AMI import pipeline (ADR-0020, SDS §2.12):
 * - GitHub OIDC provider (created or imported)
 * - Branch-locked CI deploy role (`refs/heads/main`) for cache push + Selfhost-Switch
 * - `Selfhost-Switch` SSM command document with switch/rollback, kernel-diff 05:30 UTC reboot,
 *   and loopback ntfy notifications
 * - Dedicated manual-dispatch AMI build OIDC role (`ami.yml` on `main`), staging S3 bucket,
 *   and AWS `vmimport` service role for EC2 snapshot import
 */
export class DeployConstruct extends Construct {
  public readonly oidcProvider: iam.IOpenIdConnectProvider;
  public readonly ciDeployRole: iam.Role;
  public readonly switchDocument: ssm.CfnDocument;
  public readonly amiImportBucket: s3.Bucket;
  public readonly vmImportRole: iam.Role;
  public readonly amiBuildRole: iam.Role;

  constructor(scope: Construct, id: string, props: DeployConstructProps) {
    super(scope, id);

    const { config, nixCache } = props;

    this.oidcProvider = config.existingGithubOidcProviderArn
      ? iam.OpenIdConnectProvider.fromOpenIdConnectProviderArn(
          this,
          'GithubOidcProvider',
          config.existingGithubOidcProviderArn,
        )
      : new iam.OpenIdConnectProvider(this, 'GithubOidcProvider', {
          url: 'https://token.actions.githubusercontent.com',
          clientIds: ['sts.amazonaws.com'],
        });

    const mainBranchSub = `repo:${config.githubRepo}:ref:refs/heads/main`;

    // 1. Branch-locked GitHub Actions CI pull-deploy role
    this.ciDeployRole = new iam.Role(this, 'GithubNixDeployRole', {
      roleName: 'VixygreyServer-GithubNixDeploy-Role',
      description:
        'Branch-locked GitHub OIDC role for pushing signed NixOS closures to S3 and triggering Selfhost-Switch',
      maxSessionDuration: cdk.Duration.hours(1),
      assumedBy: new iam.FederatedPrincipal(
        this.oidcProvider.openIdConnectProviderArn,
        {
          StringEquals: {
            'token.actions.githubusercontent.com:aud': 'sts.amazonaws.com',
            'token.actions.githubusercontent.com:sub': mainBranchSub,
          },
        },
        'sts:AssumeRoleWithWebIdentity',
      ),
    });

    nixCache.grantCacheReadWrite(this.ciDeployRole);

    this.ciDeployRole.addToPolicy(
      new iam.PolicyStatement({
        sid: 'WriteDeploySystemPathParam',
        effect: iam.Effect.ALLOW,
        actions: ['ssm:PutParameter', 'ssm:GetParameter'],
        resources: [
          `arn:aws:ssm:${config.awsRegion}:${config.accountId}:parameter${SSM_DEPLOY_PREFIX}/*`,
        ],
      }),
    );

    this.ciDeployRole.addToPolicy(
      new iam.PolicyStatement({
        sid: 'SendSelfhostSwitchDocument',
        effect: iam.Effect.ALLOW,
        actions: ['ssm:SendCommand'],
        resources: [
          `arn:aws:ssm:${config.awsRegion}:${config.accountId}:document/${SELFHOST_SWITCH_DOCUMENT_NAME}`,
        ],
      }),
    );

    this.ciDeployRole.addToPolicy(
      new iam.PolicyStatement({
        sid: 'SendSelfhostSwitchTaggedInstance',
        effect: iam.Effect.ALLOW,
        actions: ['ssm:SendCommand'],
        resources: [`arn:aws:ec2:${config.awsRegion}:${config.accountId}:instance/*`],
        conditions: {
          StringEquals: {
            [`ssm:resourceTag/${SELFHOST_TARGET_TAG_KEY}`]: SELFHOST_TARGET_TAG_VALUE,
          },
        },
      }),
    );

    this.ciDeployRole.addToPolicy(
      new iam.PolicyStatement({
        sid: 'ReadSelfhostSwitchInvocationStatus',
        effect: iam.Effect.ALLOW,
        actions: ['ssm:GetCommandInvocation', 'ssm:ListCommandInvocations', 'ssm:ListCommands'],
        resources: ['*'],
      }),
    );

    // 2. Selfhost-Switch SSM command document (switch + rollback + kernel-diff 05:30 UTC reboot)
    const switchScript = buildSelfhostSwitchScript(
      config.bucketPrefix,
      config.awsRegion,
      SSM_DEPLOY_SYSTEM_PATH_PARAM,
    );

    this.switchDocument = new ssm.CfnDocument(this, 'SelfhostSwitchDocument', {
      name: SELFHOST_SWITCH_DOCUMENT_NAME,
      documentType: 'Command',
      documentFormat: 'YAML',
      content: {
        schemaVersion: '2.2',
        description: `Pull-based NixOS closure realisation, switch-to-configuration, and generation rollback for ${HOST_NAME}`,
        parameters: {
          Action: {
            type: 'String',
            default: 'switch',
            allowedValues: ['switch', 'rollback'],
            description: 'Operation to perform: switch (latest SSM path) or rollback (generation N-1)',
          },
          SystemPath: {
            type: 'String',
            default: '',
            description: `Optional explicit NixOS store path; defaults to SSM ${SSM_DEPLOY_SYSTEM_PATH_PARAM}`,
          },
        },
        mainSteps: [
          {
            action: 'aws:runShellScript',
            name: 'SelfhostSwitch',
            inputs: {
              timeoutSeconds: '900',
              runCommand: [
                'set -Eeuo pipefail',
                'ACTION="{{ Action }}"',
                'OVERRIDE_PATH="{{ SystemPath }}"',
                ...switchScript.split('\n'),
              ],
            },
          },
        ],
      },
      tags: [
        { key: 'Project', value: PROJECT_NAME },
        { key: 'Host', value: HOST_NAME },
      ],
    });

    // 3. Ephemeral S3 staging bucket for manual NixOS AMI import (7-day auto-expiry)
    this.amiImportBucket = new s3.Bucket(this, 'AmiImportStagingBucket', {
      bucketName: `${config.bucketPrefix}-ami-import`,
      blockPublicAccess: s3.BlockPublicAccess.BLOCK_ALL,
      encryption: s3.BucketEncryption.S3_MANAGED,
      enforceSSL: true,
      versioned: false,
      removalPolicy: cdk.RemovalPolicy.DESTROY,
      autoDeleteObjects: false,
      lifecycleRules: [
        {
          id: 'expire-ami-staging-images',
          enabled: true,
          expiration: cdk.Duration.days(7),
        },
        {
          id: 'abort-incomplete-multipart',
          enabled: true,
          abortIncompleteMultipartUploadAfter: cdk.Duration.days(1),
        },
      ],
    });

    // 4. AWS EC2 VM Import service role (required by ec2:ImportSnapshot)
    this.vmImportRole = new iam.Role(this, 'VmImportServiceRole', {
      roleName: 'vmimport',
      description: 'AWS EC2 VM Import/Export service role for importing flake-built NixOS ARM64 AMIs',
      assumedBy: new iam.ServicePrincipal('vmie.amazonaws.com', {
        conditions: {
          StringEquals: {
            'sts:ExternalId': 'vmimport',
          },
        },
      }),
    });

    this.vmImportRole.addToPolicy(
      new iam.PolicyStatement({
        sid: 'VmImportReadStagingBucket',
        effect: iam.Effect.ALLOW,
        actions: ['s3:GetBucketLocation', 's3:GetObject', 's3:ListBucket'],
        resources: [this.amiImportBucket.bucketArn, `${this.amiImportBucket.bucketArn}/*`],
      }),
    );

    this.vmImportRole.addToPolicy(
      new iam.PolicyStatement({
        sid: 'VmImportSnapshotActions',
        effect: iam.Effect.ALLOW,
        actions: [
          'ec2:ModifySnapshotAttribute',
          'ec2:CopySnapshot',
          'ec2:RegisterImage',
          'ec2:Describe*',
        ],
        resources: ['*'],
      }),
    );

    // 5. Manual-dispatch GitHub OIDC role strictly locked to ami.yml on main
    this.amiBuildRole = new iam.Role(this, 'GithubAmiBuildRole', {
      roleName: 'VixygreyServer-GithubAmiBuild-Role',
      description:
        'GitHub OIDC role restricted to manual ami.yml workflow runs on main for importing private NixOS ARM64 AMIs',
      maxSessionDuration: cdk.Duration.hours(2),
      assumedBy: new iam.FederatedPrincipal(
        this.oidcProvider.openIdConnectProviderArn,
        {
          StringEquals: {
            'token.actions.githubusercontent.com:aud': 'sts.amazonaws.com',
            'token.actions.githubusercontent.com:sub': mainBranchSub,
            'token.actions.githubusercontent.com:job_workflow_ref': `${config.githubRepo}/.github/workflows/ami.yml@refs/heads/main`,
          },
        },
        'sts:AssumeRoleWithWebIdentity',
      ),
    });

    this.amiBuildRole.addToPolicy(
      new iam.PolicyStatement({
        sid: 'AmiBuildStagingBucketRw',
        effect: iam.Effect.ALLOW,
        actions: [
          's3:PutObject',
          's3:GetObject',
          's3:DeleteObject',
          's3:AbortMultipartUpload',
          's3:ListBucket',
          's3:GetBucketLocation',
        ],
        resources: [this.amiImportBucket.bucketArn, `${this.amiImportBucket.bucketArn}/*`],
      }),
    );

    this.amiBuildRole.addToPolicy(
      new iam.PolicyStatement({
        sid: 'AmiBuildImportAndRegister',
        effect: iam.Effect.ALLOW,
        actions: [
          'ec2:ImportSnapshot',
          'ec2:DescribeImportSnapshotTasks',
          'ec2:DescribeSnapshots',
          'ec2:RegisterImage',
          'ec2:DescribeImages',
          'ec2:CreateTags',
        ],
        resources: ['*'],
      }),
    );
  }
}

export function buildSelfhostSwitchScript(
  bucketPrefix: string,
  awsRegion: string,
  systemPathParam: string,
): string {
  return [
    `CACHE_URI="s3://${bucketPrefix}-nix-cache?region=${awsRegion}"`,
    `SSM_PARAM="${systemPathParam}"`,
    `AWS_REGION="${awsRegion}"`,
    'NTFY_URL="http://127.0.0.1:2586/alerts"',
    'SWITCH_STATUS="failed"',
    'SWITCH_DETAIL="unexpected error"',
    'notify_ntfy() {',
    '  local title="$1" body="$2" prio="$3" tags="$4"',
    '  local token=""',
    '  if [[ -r /run/secrets/ntfy-server-token ]]; then',
    '    token="$(tr -d "\\r\\n" < /run/secrets/ntfy-server-token)"',
    '  fi',
    '  local auth_args=()',
    '  if [[ -n "$token" ]]; then',
    '    auth_args=(-H "Authorization: Bearer ${token}")',
    '  fi',
    '  curl -fsS --max-time 10 "${auth_args[@]}" \\',
    '    -H "Title: ${title}" -H "Priority: ${prio}" -H "Tags: ${tags}" \\',
    '    -d "${body}" "${NTFY_URL}" >/dev/null 2>&1 || true',
    '}',
    'on_exit() {',
    '  local rc=$?',
    '  if [[ "$rc" -eq 0 && "$SWITCH_STATUS" == "ok" ]]; then',
    `    notify_ntfy "${HOST_NAME}: Selfhost-Switch succeeded" "\${SWITCH_DETAIL}" "default" "cherry_blossom"`,
    '  else',
    `    notify_ntfy "${HOST_NAME}: Selfhost-Switch failed (exit \${rc})" "\${SWITCH_DETAIL}" "high" "bat"`,
    '  fi',
    '}',
    'trap on_exit EXIT',
    'if [[ "$ACTION" == "rollback" ]]; then',
    '  SWITCH_DETAIL="rolling back NixOS system profile to generation N-1"',
    '  nix-env -p /nix/var/nix/profiles/system --rollback',
    '  /nix/var/nix/profiles/system/bin/switch-to-configuration switch',
    '  TARGET_PATH="$(readlink -f /nix/var/nix/profiles/system)"',
    'else',
    '  if [[ -n "$OVERRIDE_PATH" ]]; then',
    '    TARGET_PATH="$OVERRIDE_PATH"',
    '  else',
    '    TARGET_PATH="$(aws ssm get-parameter --region "${AWS_REGION}" --name "${SSM_PARAM}" --query Parameter.Value --output text)"',
    '  fi',
    '  if ! [[ "$TARGET_PATH" =~ ^/nix/store/[0-9a-z]{32}-nixos-system- ]]; then',
    '    SWITCH_DETAIL="refusing invalid NixOS system store path: ${TARGET_PATH}"',
    '    echo "ERROR: ${SWITCH_DETAIL}" >&2',
    '    exit 1',
    '  fi',
    '  SWITCH_DETAIL="realising ${TARGET_PATH} from ${CACHE_URI}"',
    '  nix-store --realise "${TARGET_PATH}" --option extra-substituters "${CACHE_URI}"',
    '  SWITCH_DETAIL="activating ${TARGET_PATH}"',
    '  nix-env -p /nix/var/nix/profiles/system --set "${TARGET_PATH}"',
    '  "${TARGET_PATH}/bin/switch-to-configuration" switch',
    'fi',
    'BOOTED_KERNEL="$(readlink -f /run/booted-system/kernel 2>/dev/null || true)"',
    'CURRENT_KERNEL="$(readlink -f /run/current-system/kernel 2>/dev/null || true)"',
    'REBOOT_NOTE="no kernel reboot required"',
    'if [[ -n "$BOOTED_KERNEL" && -n "$CURRENT_KERNEL" && "$BOOTED_KERNEL" != "$CURRENT_KERNEL" ]]; then',
    '  systemctl stop yozakura-kernel-reboot.timer 2>/dev/null || true',
    '  systemctl reset-failed yozakura-kernel-reboot.timer yozakura-kernel-reboot.service 2>/dev/null || true',
    '  systemd-run --unit=yozakura-kernel-reboot --on-calendar="05:30:00 UTC" \\',
    '    --description="Scheduled post-backup kernel reboot" -- systemctl reboot',
    '  REBOOT_NOTE="kernel changed; reboot scheduled for 05:30 UTC (respects backup shutdown inhibitors)"',
    'fi',
    'SWITCH_STATUS="ok"',
    'SWITCH_DETAIL="action=${ACTION} path=${TARGET_PATH} (${REBOOT_NOTE})"',
    'echo "Selfhost-Switch complete: ${SWITCH_DETAIL}"',
  ].join('\n');
}
