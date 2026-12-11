use anyhow::{Context, Result};
use aws_sdk_cloudwatch::Client as CloudWatchClient;
use aws_sdk_cloudwatch::types::{MetricDatum, StandardUnit};

pub const DEFAULT_NAMESPACE: &str = "VixygreyServer";

pub fn parse_unit(unit: &str) -> Result<StandardUnit> {
    match unit.to_ascii_lowercase().as_str() {
        "none" => Ok(StandardUnit::None),
        "count" => Ok(StandardUnit::Count),
        "percent" => Ok(StandardUnit::Percent),
        "bytes" => Ok(StandardUnit::Bytes),
        "seconds" => Ok(StandardUnit::Seconds),
        other => anyhow::bail!("unsupported CloudWatch metric unit '{other}'"),
    }
}

pub async fn put_metric(namespace: &str, name: &str, value: f64, unit: &str) -> Result<()> {
    let parsed_unit = parse_unit(unit)?;
    let sdk_config = aws_config::load_from_env().await;
    let cw = CloudWatchClient::new(&sdk_config);

    let datum = MetricDatum::builder()
        .metric_name(name)
        .value(value)
        .unit(parsed_unit)
        .build();

    cw.put_metric_data()
        .namespace(namespace)
        .metric_data(datum)
        .send()
        .await
        .with_context(|| format!("publishing CloudWatch metric '{namespace}/{name}'"))?;

    Ok(())
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn parses_supported_units() {
        assert_eq!(parse_unit("Count").expect("count"), StandardUnit::Count);
        assert_eq!(
            parse_unit("percent").expect("percent"),
            StandardUnit::Percent
        );
        assert_eq!(parse_unit("None").expect("none"), StandardUnit::None);
        assert!(parse_unit("invalid").is_err());
    }
}
