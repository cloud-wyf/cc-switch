//! 从自用公开仓库检查更新，支持可选 Token，复用 Tauri 的签名校验和安装流程。

use std::time::Duration;

use reqwest::header::{HeaderMap, HeaderValue, ACCEPT, ACCEPT_ENCODING, AUTHORIZATION, USER_AGENT};
use semver::Version;
use serde::{de::DeserializeOwned, Deserialize, Serialize};
use tauri::AppHandle;
use tauri_plugin_updater::{Update, UpdaterExt};
use url::Url;

pub const REPOSITORY: &str = "cloud-wyf/cc-switch";
const CHECK_TIMEOUT: Duration = Duration::from_secs(30);
const MANIFEST_NAME: &str = "latest.json";
pub(super) const RELEASES_PER_PAGE: usize = 20;
pub(super) const MAX_RELEASE_PAGES: usize = 10;
const MAX_DECOMPRESSED_JSON_BYTES: usize = 16 * 1024 * 1024;

#[derive(Clone, Deserialize)]
struct GitHubAsset {
    name: String,
    browser_download_url: String,
}

#[derive(Clone, Deserialize)]
struct GitHubRelease {
    tag_name: String,
    draft: bool,
    assets: Vec<GitHubAsset>,
}

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
pub struct AppUpdateInfo {
    current_version: String,
    available_version: String,
    #[serde(skip_serializing_if = "Option::is_none")]
    notes: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub_date: Option<String>,
}

impl From<Update> for AppUpdateInfo {
    fn from(update: Update) -> Self {
        Self {
            current_version: update.current_version,
            available_version: update.version,
            notes: update.body,
            pub_date: update
                .raw_json
                .get("pub_date")
                .and_then(|v| v.as_str())
                .map(str::to_owned),
        }
    }
}

pub fn releases_url(version: Option<&str>) -> Result<String, String> {
    let base = format!("https://github.com/{REPOSITORY}/releases");
    match version.filter(|value| !value.is_empty()) {
        Some(version) => {
            let version = parse_version(version).ok_or("发布版本号不是合法的 SemVer")?;
            Ok(format!("{base}/tag/v{version}"))
        }
        // Releases 列表包含自用预发布版本；/latest 会忽略它们。
        None => Ok(base),
    }
}

fn parse_version(tag: &str) -> Option<Version> {
    Version::parse(tag.strip_prefix('v').unwrap_or(tag)).ok()
}

fn latest_release<'a>(
    releases: &'a [GitHubRelease],
    current: &Version,
) -> Option<(Version, &'a GitHubRelease)> {
    releases
        .iter()
        .filter(|release| !release.draft)
        .filter(|release| {
            release
                .assets
                .iter()
                .any(|asset| asset.name == MANIFEST_NAME)
        })
        .filter_map(|release| parse_version(&release.tag_name).map(|version| (version, release)))
        .filter(|(version, _)| version.cmp_precedence(current).is_gt())
        .max_by(|(left, _), (right, _)| left.cmp_precedence(right))
}

fn public_asset_url(release: &GitHubRelease, asset: &GitHubAsset) -> Result<Url, String> {
    let url = Url::parse(&asset.browser_download_url)
        .map_err(|_| "GitHub 更新附件地址无效".to_owned())?;
    let prefix = format!("/{REPOSITORY}/releases/download/{}/", release.tag_name);
    if url.scheme() != "https"
        || url.host_str() != Some("github.com")
        || url.port().is_some()
        || !url.username().is_empty()
        || url.password().is_some()
        || url.query().is_some()
        || url.fragment().is_some()
        || !url.path().starts_with(&prefix)
    {
        return Err("更新附件必须属于本仓库的同一个 Release，已拒绝下载".to_owned());
    }
    Ok(url)
}

fn public_download_url(release: &GitHubRelease, download_url: &Url) -> Result<Url, String> {
    let asset = release
        .assets
        .iter()
        .find(|asset| {
            asset.name != MANIFEST_NAME && asset.browser_download_url == download_url.as_str()
        })
        .ok_or_else(|| "更新包必须属于本仓库的同一个 Release，已拒绝下载".to_owned())?;
    public_asset_url(release, asset)
}

fn should_stop_paging(batch: &[GitHubRelease], current: &Version) -> bool {
    if batch.len() < RELEASES_PER_PAGE {
        return true;
    }
    batch.iter().any(|release| {
        !release.draft
            && release
                .assets
                .iter()
                .any(|asset| asset.name == MANIFEST_NAME)
            && parse_version(&release.tag_name)
                .is_some_and(|version| !version.cmp_precedence(current).is_gt())
    })
}

pub(super) fn github_headers(token: Option<&str>) -> Result<HeaderMap, String> {
    let mut headers = HeaderMap::new();
    if let Some(token) = token.map(str::trim).filter(|value| !value.is_empty()) {
        let mut authorization = HeaderValue::from_str(&format!("Bearer {token}"))
            .map_err(|_| "GitHub Token 格式无效".to_owned())?;
        authorization.set_sensitive(true);
        headers.insert(AUTHORIZATION, authorization);
    }
    headers.insert(
        USER_AGENT,
        HeaderValue::from_static(concat!("cc-switch/", env!("CARGO_PKG_VERSION"))),
    );
    headers.insert(
        ACCEPT,
        HeaderValue::from_static("application/vnd.github+json"),
    );
    headers.insert(ACCEPT_ENCODING, HeaderValue::from_static("gzip"));
    headers.insert(
        "X-GitHub-Api-Version",
        HeaderValue::from_static("2022-11-28"),
    );
    Ok(headers)
}

pub(super) fn decode_github_json<T: DeserializeOwned>(
    headers: &HeaderMap,
    body: &[u8],
) -> Result<T, String> {
    let decoded = match crate::proxy::content_encoding::get_content_encoding(headers) {
        Some(encoding) => crate::proxy::content_encoding::decompress_body_with_limit(
            &encoding,
            body,
            MAX_DECOMPRESSED_JSON_BYTES,
        )
        .map_err(|error| format!("解压响应失败: {error}"))?,
        None => None,
    };
    let json_bytes = decoded.as_deref().unwrap_or(body);
    serde_json::from_slice(json_bytes).map_err(|error| format!("解析 JSON 失败: {error}"))
}

pub(super) fn github_error(
    status: reqwest::StatusCode,
    headers: &HeaderMap,
    authenticated: bool,
) -> String {
    if matches!(status.as_u16(), 403 | 429)
        && (headers
            .get("x-ratelimit-remaining")
            .is_some_and(|value| value == "0")
            || status.as_u16() == 429)
    {
        return if authenticated {
            "GitHub Token 请求额度已用完，请稍后重试".to_owned()
        } else {
            "GitHub 匿名请求已达到限额，请稍后重试，或在设置 → 关于配置 GitHub API Token".to_owned()
        };
    }
    match status.as_u16() {
        401 => "GitHub Token 无效或已过期，请在设置 → 关于更新或清空 Token".to_owned(),
        403 => "GitHub 拒绝访问更新仓库，请检查 Token 权限或稍后重试".to_owned(),
        404 => format!("未找到更新仓库 {REPOSITORY} 的发布信息，请稍后重试"),
        _ => format!("读取更新仓库失败（HTTP {status}）"),
    }
}

pub async fn check(app: &AppHandle) -> Result<Option<Update>, String> {
    tokio::time::timeout(CHECK_TIMEOUT, check_inner(app))
        .await
        .map_err(|_| "检查更新超时，请检查网络后重试".to_owned())?
}

async fn check_inner(app: &AppHandle) -> Result<Option<Update>, String> {
    let settings = crate::settings::get_settings();
    let headers = github_headers(
        settings
            .github_update_token
            .as_ref()
            .map(|token| token.0.as_str()),
    )?;
    let authenticated = headers.contains_key(AUTHORIZATION);
    let client = crate::proxy::http_client::get();
    let current = &app.package_info().version;

    // 按 SemVer 选择版本，不依赖 GitHub 的发布时间排序或 /releases/latest。
    let mut releases = Vec::new();
    for page in 1..=MAX_RELEASE_PAGES {
        let response = client
            .get(format!(
                "https://api.github.com/repos/{REPOSITORY}/releases?per_page={RELEASES_PER_PAGE}&page={page}"
            ))
            .headers(headers.clone())
            .timeout(CHECK_TIMEOUT)
            .send()
            .await
            .map_err(|error| format!("连接更新仓库失败: {error}"))?;
        if !response.status().is_success() {
            return Err(github_error(
                response.status(),
                response.headers(),
                authenticated,
            ));
        }
        let response_headers = response.headers().clone();
        let body = response
            .bytes()
            .await
            .map_err(|error| format!("读取发布列表失败: {error}"))?;
        let batch: Vec<GitHubRelease> = decode_github_json(&response_headers, &body)
            .map_err(|error| format!("读取发布列表失败: {error}"))?;
        let stop = should_stop_paging(&batch, current);
        releases.extend(batch);
        if stop {
            break;
        }
    }

    let Some((version, release)) = latest_release(&releases, current) else {
        return Ok(None);
    };
    let manifest = release
        .assets
        .iter()
        .find(|asset| asset.name == MANIFEST_NAME)
        .expect("latest_release 已检查更新清单存在");

    // 清单和安装包均使用公开直链，Token 只用于前面的 GitHub API 请求。
    let mut builder = app
        .updater_builder()
        .headers(HeaderMap::new())
        .endpoints(vec![public_asset_url(release, manifest)?])
        .map_err(|error| format!("设置更新源失败: {error}"))?
        .version_comparator(|current, release| release.version.cmp_precedence(&current).is_gt())
        .timeout(CHECK_TIMEOUT);
    if let Some(proxy_url) =
        crate::proxy::http_client::get_current_proxy_url().and_then(|raw| Url::parse(&raw).ok())
    {
        builder = builder.proxy(proxy_url);
    }
    // MSI 更新不得自动重启系统。
    #[cfg(target_os = "windows")]
    let builder = builder.installer_arg("REBOOT=ReallySuppress");
    let updater = builder
        .build()
        .map_err(|error| format!("初始化更新器失败: {error}"))?;
    let mut update = updater
        .check()
        .await
        .map_err(|error| format!("检查更新清单失败: {error}"))?
        .ok_or("发布版本与更新清单不一致，请重新发布完整的更新包")?;
    if parse_version(&update.version).as_ref() != Some(&version) {
        return Err("发布版本与更新清单的版本号不一致，已拒绝安装".to_owned());
    }

    // 只接受本 Release 的公开附件地址，签名校验仍由 Tauri 执行。
    update.download_url = public_download_url(release, &update.download_url)?;
    update.timeout = Some(Duration::from_secs(600));
    Ok(Some(update))
}

#[cfg(test)]
mod tests {
    use super::*;

    fn release(tag: &str) -> GitHubRelease {
        GitHubRelease {
            tag_name: tag.to_owned(),
            draft: false,
            assets: vec![
                GitHubAsset {
                    name: MANIFEST_NAME.to_owned(),
                    browser_download_url: format!(
                        "https://github.com/{REPOSITORY}/releases/download/{tag}/latest.json"
                    ),
                },
                GitHubAsset {
                    name: "setup.exe".to_owned(),
                    browser_download_url: format!(
                        "https://github.com/{REPOSITORY}/releases/download/{tag}/setup.exe"
                    ),
                },
            ],
        }
    }

    #[test]
    fn self_revisions_follow_semver_including_numeric_prerelease_order() {
        let releases = vec![
            release("v3.20.2-2"),
            release("v3.20.1"),
            release("v3.20.2-10"),
        ];
        let current = Version::parse("3.20.1").unwrap();
        assert_eq!(
            latest_release(&releases, &current).unwrap().0.to_string(),
            "3.20.2-10"
        );
    }

    #[test]
    fn upstream_stable_follows_self_revisions() {
        let releases = vec![release("v3.20.2-10"), release("v3.20.2")];
        let current = Version::parse("3.20.2-10").unwrap();
        assert_eq!(
            latest_release(&releases, &current).unwrap().0.to_string(),
            "3.20.2"
        );
    }

    #[test]
    fn drafts_incomplete_releases_invalid_tags_and_build_metadata_are_not_updates() {
        let mut draft = release("v3.21.0");
        draft.draft = true;
        let mut incomplete = release("v3.20.3");
        incomplete.assets.clear();
        let releases = vec![
            draft,
            incomplete,
            release("v3.20.1.1"),
            release("v3.20.1+2"),
            release("v3.20.0"),
        ];
        assert!(latest_release(&releases, &Version::parse("3.20.1").unwrap()).is_none());
    }

    #[test]
    fn public_downloads_use_release_links_without_the_asset_api() {
        let release = release("v3.20.2-1");
        let download = Url::parse(&release.assets[1].browser_download_url).unwrap();
        assert_eq!(public_download_url(&release, &download).unwrap(), download);
        assert_eq!(
            public_asset_url(&release, &release.assets[0])
                .unwrap()
                .as_str(),
            "https://github.com/cloud-wyf/cc-switch/releases/download/v3.20.2-1/latest.json"
        );
    }

    #[test]
    fn refuses_malformed_or_foreign_public_asset_addresses() {
        for url in [
            "http://github.com/cloud-wyf/cc-switch/releases/download/v3.20.2-1/latest.json",
            "https://other.example/cloud-wyf/cc-switch/releases/download/v3.20.2-1/latest.json",
            "https://user@github.com/cloud-wyf/cc-switch/releases/download/v3.20.2-1/latest.json",
            "https://github.com/cloud-wyf/cc-switch/releases/download/v3.20.2-2/latest.json",
            "https://github.com/cloud-wyf/cc-switch/releases/download/v3.20.2-1/latest.json?token=example",
        ] {
            let mut release = release("v3.20.2-1");
            release.assets[0].browser_download_url = url.to_owned();
            assert!(public_asset_url(&release, &release.assets[0]).is_err());
        }
    }

    #[test]
    fn refuses_assets_outside_the_selected_release() {
        let release = release("v3.20.2-1");
        for url in [
            "https://github.com/farion1231/cc-switch/releases/download/v3.20.2-1/setup.exe",
            "https://example.com/setup.exe",
            "https://api.github.com/repos/cloud-wyf/cc-switch/releases/assets/99",
        ] {
            assert!(public_download_url(&release, &Url::parse(url).unwrap()).is_err());
        }
    }

    #[test]
    fn release_links_include_prereleases_and_validate_versions() {
        assert_eq!(
            releases_url(None).unwrap(),
            format!("https://github.com/{REPOSITORY}/releases")
        );
        assert_eq!(
            releases_url(Some("3.20.2-1")).unwrap(),
            format!("https://github.com/{REPOSITORY}/releases/tag/v3.20.2-1")
        );
        assert!(releases_url(Some("../../other-repo")).is_err());
    }

    #[test]
    fn authentication_headers_are_sensitive_and_malformed_tokens_are_redacted() {
        let headers = github_headers(Some("  test-token  ")).unwrap();
        assert!(headers[AUTHORIZATION].is_sensitive());
        let error = github_headers(Some("private-token\ninvalid")).unwrap_err();
        assert!(!error.contains("private-token"));
        assert_eq!(headers[AUTHORIZATION], "Bearer test-token");
        for token in [None, Some(""), Some("  ")] {
            assert!(!github_headers(token).unwrap().contains_key(AUTHORIZATION));
        }
    }

    #[test]
    fn rate_limit_errors_distinguish_anonymous_and_user_token_requests() {
        let mut headers = HeaderMap::new();
        headers.insert("x-ratelimit-remaining", HeaderValue::from_static("0"));
        let anonymous = github_error(reqwest::StatusCode::FORBIDDEN, &headers, false);
        assert!(anonymous.contains("匿名"));
        assert!(anonymous.contains("设置 → 关于"));
        let authenticated = github_error(reqwest::StatusCode::FORBIDDEN, &headers, true);
        assert!(authenticated.contains("Token 请求额度"));
        assert!(!authenticated.contains("匿名"));
        assert!(
            github_error(reqwest::StatusCode::UNAUTHORIZED, &HeaderMap::new(), true)
                .contains("更新或清空 Token")
        );
    }

    #[test]
    fn stops_paging_once_current_or_older_complete_release_appears() {
        let current = Version::parse("4.0.57-1").unwrap();
        assert!(should_stop_paging(&[release("v4.0.58-1")], &current));

        let newer_full_page: Vec<_> = (1..=RELEASES_PER_PAGE)
            .map(|i| release(&format!("v4.0.{}-1", 57 + i)))
            .collect();
        assert!(!should_stop_paging(&newer_full_page, &current));

        let mut with_draft_old = newer_full_page.clone();
        let mut draft_old = release("v4.0.55-1");
        draft_old.draft = true;
        with_draft_old[RELEASES_PER_PAGE - 1] = draft_old;
        assert!(!should_stop_paging(&with_draft_old, &current));

        let mut with_current = newer_full_page;
        with_current[RELEASES_PER_PAGE - 1] = release("v4.0.57-1");
        assert!(should_stop_paging(&with_current, &current));
    }

    #[test]
    fn decodes_plain_and_gzip_github_json_responses() {
        use flate2::{write::GzEncoder, Compression};
        use std::io::Write;

        let request_headers = github_headers(None).unwrap();
        assert_eq!(request_headers[ACCEPT_ENCODING], "gzip");
        assert!(request_headers.contains_key(USER_AGENT));

        let raw = br#"[{"tag_name":"v4.0.57-1","draft":false,"assets":[]}]"#;
        let plain: Vec<GitHubRelease> = decode_github_json(&HeaderMap::new(), raw).unwrap();
        assert_eq!(plain.len(), 1);
        assert_eq!(plain[0].tag_name, "v4.0.57-1");

        let mut encoder = GzEncoder::new(Vec::new(), Compression::default());
        encoder.write_all(raw).unwrap();
        let compressed = encoder.finish().unwrap();

        let mut resp_headers = HeaderMap::new();
        resp_headers.insert("content-encoding", HeaderValue::from_static("gzip"));
        let decoded: Vec<GitHubRelease> = decode_github_json(&resp_headers, &compressed).unwrap();
        assert_eq!(decoded.len(), 1);
        assert_eq!(decoded[0].tag_name, "v4.0.57-1");
    }
}
