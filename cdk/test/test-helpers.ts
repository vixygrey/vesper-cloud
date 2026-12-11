import * as fs from 'fs';
import * as path from 'path';
import * as cdk from 'aws-cdk-lib';

const CDK_JSON_PATH = path.resolve(__dirname, '../cdk.json');

export function createTestApp(extraContext: Record<string, unknown> = {}): cdk.App {
  const cdkJson = JSON.parse(fs.readFileSync(CDK_JSON_PATH, 'utf8')) as {
    context?: Record<string, unknown>;
  };
  return new cdk.App({
    context: {
      ...(cdkJson.context ?? {}),
      ...extraContext,
    },
  });
}
