{ lib, ... }:
{
  # Non-secret site parameters (defaulting strictly to RFC 2606 / placeholder values in this public repo).
  # Production overrides are supplied locally/via private deployment input without committing real domains.
  options.vesperine.site = {
    domain = lib.mkOption {
      type = lib.types.str;
      default = "example.com";
      description = "Apex domain served by vesperine (placeholder in public Git; override at deploy time).";
    };

    bucketPrefix = lib.mkOption {
      type = lib.types.str;
      default = "vc-000000";
      description = "Non-identifying S3 bucket prefix matching cdk/config.json.";
    };

    awsRegion = lib.mkOption {
      type = lib.types.str;
      default = "us-west-2";
      description = "Primary AWS region hosting vesperine and server S3 buckets.";
    };

    sesRegion = lib.mkOption {
      type = lib.types.str;
      default = "us-west-2";
      description = "Amazon SES region for outbound SMTP submission.";
    };

    alertEmail = lib.mkOption {
      type = lib.types.str;
      default = "admin@example.com";
      description = "ACME registration contact email (placeholder in public Git).";
    };
  };
}
