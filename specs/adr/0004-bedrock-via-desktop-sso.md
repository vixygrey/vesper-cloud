# ADR-0004: Bedrock is called from the desktop using IAM Identity Center credentials

- **Status:** Accepted
- **Date:** 2026-12-10
- **Decision ID:** D4
- **Related:** OVERVIEW §14

## Context

The AI coding tools run on the desktop. The original brief granted Bedrock permissions to the EC2 instance role, which never calls Bedrock, and gave the desktop no AWS identity.

## Decision

- The desktop signs in with **IAM Identity Center** (`aws sso login`) to a `BedrockInvoke` permission set that allows `bedrock:InvokeModel`, `InvokeModelWithResponseStream` and the `Converse*` actions if the tool uses them.
- Resources are the inference-profile ARNs **and** the foundation-model ARNs in each destination region.
- The instance role has **no Bedrock permissions**.
- A separate AWS Budget filters on Bedrock spend.

## Alternatives considered

| Option | For | Against |
|---|---|---|
| OpenAI/Bedrock-compatible gateway on the server, VPN-only | Any device can use it without AWS sign-in | 150–300 MB on a 4 GB host; another service to patch |
| Run the coding tool on the server over SSH | Uses the instance role directly | The agent runs beside every server secret; weakest isolation |

## Consequences

- Credentials on the desktop are short-lived and tied to MFA.
- The server stays smaller and has no AI-related permissions.
- One-time setup: the Anthropic first-use form and model access per region. Confirm model IDs with `aws bedrock list-inference-profiles` before building.
