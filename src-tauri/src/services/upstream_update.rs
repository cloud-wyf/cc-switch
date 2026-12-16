use std::time::Duration;

use reqwest::header::AUTHORIZATION;
use semver::Version;
use serde::{Deserialize, Serialize};
use tauri::{AppHandle, Emitter};

use crate::sync_utils::MutexExt;

const REPOSITORY: &str = "farion1231/cc-switch";
const TIMEOUT: Duration = Duration::from_secs(30);
pub const EVENT: &str = "upstream-update-checked";
static STATUS: std::sync::Mutex<Option<UpstreamStatus>> = std::sync::Mutex::new(None);
static CHECKING: tokio::sync::Mutex<()> = tokio::sync::Mutex::const_new(());

#[derive(Deserialize)]
struct Baseline {
    version: String,
}

#[derive(Clone, Deserialize, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct UpstreamRelease {
    pub version: String,
    pub notes: String,
    pub published_at: Option<String>,
}

#[derive(Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct UpstreamStatus {
    pub current_version: String,
    pub releases: Vec<UpstreamRelease>,
    pub checked: bool,
    pub error: Option<String>,
}

#[derive(Clone, Deserialize)]
struct Release {
    tag_name: String,
    draft: bool,
    prerelease: bool,
    body: Option<String>,
    published_at: Option<String>,
}

pub fn status() -> UpstreamStatus {
    STATUS.lock_recover().clone().unwrap_or_else(|| {
        let baseline: Baseline = serde_json::from_str(include_str!("../../upstream-version.json"))
            .expect("invalid upstream-version.json");
        UpstreamStatus {
            current_version: baseline.version,
            releases: Vec::new(),
            checked: false,
            error: None,
        }
    })
}

fn pending_releases(releases: Vec<Release>, current: &Version) -> Vec<UpstreamRelease> {
    let mut pending: Vec<_> = releases
        .into_iter()
        .filter(|release| !release.draft && !release.prerelease)
        .filter_map(|release| {
            let version = Version::parse(release.tag_name.trim_start_matches('v')).ok()?;
            if !version.pre.is_empty() || !version.cmp_precedence(current).is_gt() {
                return None;
            }
            Some((version, release))
        })
        .collect();
    pending.sort_by(|(left, _), (right, _)| right.cmp_precedence(left));
    pending
        .into_iter()
        .map(|(version, release)| UpstreamRelease {
            version: version.to_string(),
            notes: release.body.unwrap_or_default(),
            published_at: release.published_at,
        })
        .collect()
}

fn should_stop_paging(batch: &[Release], current: &Version) -> bool {
    if batch.len() < super::app_updater::RELEASES_PER_PAGE {
        return true;
    }
    batch.iter().any(|release| {
        !release.draft
            && !release.prerelease
            && Version::parse(release.tag_name.trim_start_matches('v'))
                .ok()
                .is_some_and(|version| {
                    version.pre.is_empty() && !version.cmp_precedence(current).is_gt()
                })
    })
}

async fn check(current: &str) -> Result<Vec<UpstreamRelease>, String> {
    let current = Version::parse(current).map_err(|error| format!("上游基线版本无效: {error}"))?;
    let settings = crate::settings::get_settings();
    let headers = super::app_updater::github_headers(
        settings
            .github_update_token
            .as_ref()
            .map(|token| token.0.as_str()),
    )?;
    let authenticated = headers.contains_key(AUTHORIZATION);
    let client = crate::proxy::http_client::get();
    let mut releases = Vec::new();
    for page in 1..=super::app_updater::MAX_RELEASE_PAGES {
        let response = client
            .get(format!(
                "https://api.github.com/repos/{REPOSITORY}/releases?per_page={}&page={page}",
                super::app_updater::RELEASES_PER_PAGE
            ))
            .headers(headers.clone())
            .timeout(TIMEOUT)
            .send()
            .await
            .map_err(|error| format!("连接上游仓库失败: {error}"))?;
        if !response.status().is_success() {
            if response.status() == reqwest::StatusCode::NOT_FOUND {
                return Err(format!("未找到上游仓库 {REPOSITORY} 的发布信息"));
            }
            return Err(format!(
                "上游仓库 {REPOSITORY}: {}",
                super::app_updater::github_error(
                    response.status(),
                    response.headers(),
                    authenticated,
                )
            ));
        }
        let response_headers = response.headers().clone();
        let body = response
            .bytes()
            .await
            .map_err(|error| format!("读取上游发布列表失败: {error}"))?;
        let batch: Vec<Release> = super::app_updater::decode_github_json(&response_headers, &body)
            .map_err(|error| format!("读取上游发布列表失败: {error}"))?;
        let stop = should_stop_paging(&batch, &current);
        releases.extend(batch);
        if stop {
            break;
        }
    }
    Ok(pending_releases(releases, &current))
}

pub async fn check_and_publish(app: &AppHandle) -> UpstreamStatus {
    let Ok(_guard) = CHECKING.try_lock() else {
        return status();
    };
    let mut next = status();
    let result = tokio::time::timeout(TIMEOUT, check(&next.current_version))
        .await
        .unwrap_or_else(|_| Err("检查上游更新超时，请检查网络后重试".to_owned()));
    match result {
        Ok(releases) => {
            next.releases = releases;
            next.checked = true;
            next.error = None;
        }
        Err(error) => {
            log::warn!("{error}");
            next.error = Some(error);
        }
    }
    *STATUS.lock_recover() = Some(next.clone());
    let _ = app.emit(EVENT, &next);
    next
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn includes_every_new_stable_release_sorted_by_version() {
        let releases: Vec<Release> = serde_json::from_value(serde_json::json!([
            {"tag_name":"v4.0.50","draft":false,"prerelease":false,"body":"fifty","published_at":null},
            {"tag_name":"v4.0.48","draft":false,"prerelease":false,"body":"baseline","published_at":null},
            {"tag_name":"v4.0.49","draft":false,"prerelease":false,"body":"forty-nine","published_at":null},
            {"tag_name":"v4.0.51","draft":true,"prerelease":false,"body":"draft","published_at":null},
            {"tag_name":"v4.0.52","draft":false,"prerelease":true,"body":"preview","published_at":null},
            {"tag_name":"v4.0.53-beta.1","draft":false,"prerelease":false,"body":"preview","published_at":null},
            {"tag_name":"nightly","draft":false,"prerelease":false,"body":null,"published_at":null}
        ])).unwrap();
        let result = pending_releases(releases, &Version::parse("4.0.48").unwrap());
        assert_eq!(
            result
                .iter()
                .map(|release| release.version.as_str())
                .collect::<Vec<_>>(),
            ["4.0.50", "4.0.49"]
        );
        assert_eq!(result[1].notes, "forty-nine");
    }

    #[test]
    fn stops_paging_once_baseline_or_older_stable_release_appears() {
        let current = Version::parse("4.0.56").unwrap();
        let make = |tag: &str, draft: bool, prerelease: bool| Release {
            tag_name: tag.to_owned(),
            draft,
            prerelease,
            body: None,
            published_at: None,
        };
        assert!(should_stop_paging(
            &[make("v4.0.57", false, false)],
            &current
        ));

        let page_size = super::super::app_updater::RELEASES_PER_PAGE;
        let newer_page: Vec<_> = (1..=page_size)
            .map(|i| make(&format!("v4.0.{}", 56 + i), false, false))
            .collect();
        assert!(!should_stop_paging(&newer_page, &current));

        let mut with_prerelease_old = vec![make("v4.0.57", false, false); page_size];
        with_prerelease_old[page_size - 1] = make("v4.0.55", false, true);
        assert!(!should_stop_paging(&with_prerelease_old, &current));

        let mut with_baseline = vec![make("v4.0.57", false, false); page_size];
        with_baseline[page_size - 1] = make("v4.0.56", false, false);
        assert!(should_stop_paging(&with_baseline, &current));
    }
}
