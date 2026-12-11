mod bundle;
mod facts;
mod metric;
mod notify;
mod render;
mod secret;
mod template;

use std::path::PathBuf;

use anyhow::Result;
use clap::{Parser, Subcommand, ValueEnum};

#[derive(Debug, Parser)]
#[command(
    name = "vixygrey-agent",
    version,
    about = "Static ARM64 Rust host agent for vixygrey-server (ADR-0018, FR-HOST-001)"
)]
struct Cli {
    #[command(subcommand)]
    command: Commands,
}

#[derive(Debug, Subcommand)]
enum Commands {
    /// Fetch and SHA-256 verify the host config bundle from S3
    Bundle {
        #[command(subcommand)]
        action: BundleAction,
    },
    /// Fetch SSM parameters and strictly render host configs and 0600 secrets
    Secrets {
        #[command(subcommand)]
        action: SecretsAction,
    },
    /// Resolve EC2 IMDSv2 and Linux host networking/storage facts
    Host {
        #[command(subcommand)]
        action: HostAction,
    },
    /// Publish CloudWatch custom metrics under VixygreyServer namespace
    Metric {
        #[command(subcommand)]
        action: MetricAction,
    },
    /// Send a structured alert to ntfy loopback /alerts
    Notify {
        #[arg(long, default_value = notify::DEFAULT_NTFY_URL)]
        url: String,
        #[arg(long, default_value = notify::DEFAULT_TOKEN_FILE)]
        token_file: PathBuf,
        #[arg(long, default_value = "default")]
        priority: String,
        #[arg(long)]
        title: String,
        #[arg(long)]
        message: String,
    },
}

#[derive(Debug, Subcommand)]
enum BundleAction {
    /// Read SSM bundle URI + SHA-256, download from S3, verify checksum, and extract atomically
    Fetch {
        #[arg(long, default_value = bundle::DEFAULT_SSM_URI_PARAM)]
        ssm_uri_param: String,
        #[arg(long, default_value = bundle::DEFAULT_SSM_SHA_PARAM)]
        ssm_sha_param: String,
        #[arg(long, default_value = bundle::DEFAULT_TARGET_DIR)]
        target_dir: PathBuf,
    },
}

#[derive(Debug, Subcommand)]
enum SecretsAction {
    /// Paginated recursive decrypted GetParametersByPath and strict allowlisted template render
    Render {
        #[arg(long, default_value = bundle::DEFAULT_TARGET_DIR)]
        bundle_dir: PathBuf,
        #[arg(long, default_value = "/")]
        sys_root: PathBuf,
        #[arg(long, default_value = render::DEFAULT_SSM_PREFIX)]
        ssm_prefix: String,
    },
}

#[derive(Debug, Clone, Copy, ValueEnum)]
enum OutputFormat {
    Json,
    Env,
}

#[derive(Debug, Subcommand)]
enum HostAction {
    /// Print resolved PRIVATE_IP, UPLINK_IFACE, /srv device path, and HOSTED_ZONE_ID
    Facts {
        #[arg(long, value_enum, default_value = "json")]
        format: OutputFormat,
        #[arg(long, default_value = "/etc/vixygrey-server/host.env")]
        host_env: PathBuf,
    },
}

#[derive(Debug, Subcommand)]
enum MetricAction {
    /// Put a single custom CloudWatch metric datum
    Put {
        #[arg(long, default_value = metric::DEFAULT_NAMESPACE)]
        namespace: String,
        #[arg(long)]
        name: String,
        #[arg(long)]
        value: f64,
        #[arg(long, default_value = "Count")]
        unit: String,
    },
}

#[tokio::main]
async fn main() -> Result<()> {
    let cli = Cli::parse();

    match cli.command {
        Commands::Bundle {
            action:
                BundleAction::Fetch {
                    ssm_uri_param,
                    ssm_sha_param,
                    target_dir,
                },
        } => bundle::fetch_bundle(&ssm_uri_param, &ssm_sha_param, &target_dir).await,

        Commands::Secrets {
            action:
                SecretsAction::Render {
                    bundle_dir,
                    sys_root,
                    ssm_prefix,
                },
        } => render::run_secrets_render(&bundle_dir, &sys_root, &ssm_prefix).await,

        Commands::Host {
            action: HostAction::Facts { format, host_env },
        } => {
            let facts = facts::discover_host_facts(Some(&host_env)).await?;
            match format {
                OutputFormat::Json => println!("{}", serde_json::to_string_pretty(&facts)?),
                OutputFormat::Env => print!("{}", facts::format_facts_env(&facts)),
            }
            Ok(())
        }

        Commands::Metric {
            action:
                MetricAction::Put {
                    namespace,
                    name,
                    value,
                    unit,
                },
        } => metric::put_metric(&namespace, &name, value, &unit).await,

        Commands::Notify {
            url,
            token_file,
            priority,
            title,
            message,
        } => notify::send_notification(&url, &token_file, &priority, &title, &message).await,
    }
}
