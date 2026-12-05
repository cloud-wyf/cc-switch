//! Shared native transport for direct forwarding and a script's next() calls.

use super::{hyper_client::ProxyResponse, script_middleware::ScriptRequest, ProxyError};
use base64::{engine::general_purpose::STANDARD, Engine};
use std::time::Duration;

pub(crate) struct UpstreamRequest {
    pub url: String,
    pub method: http::Method,
    pub headers: http::HeaderMap,
    pub body: Vec<u8>,
}

impl UpstreamRequest {
    pub fn for_script(&self) -> ScriptRequest {
        ScriptRequest {
            url: self.url.clone(),
            method: self.method.to_string(),
            headers: super::script_middleware::headers_to_pairs(&self.headers),
            body: STANDARD.encode(&self.body),
        }
    }

    pub fn from_script(request: ScriptRequest) -> Result<Self, ProxyError> {
        let mut url = url::Url::parse(&request.url)
            .map_err(|_| ProxyError::ConfigError("代理脚本返回了无效的 URL".into()))?;
        if !matches!(url.scheme(), "http" | "https") {
            return Err(ProxyError::ConfigError(
                "代理脚本仅支持 HTTP/HTTPS 请求".into(),
            ));
        }
        url.set_fragment(None);
        let method = http::Method::from_bytes(request.method.as_bytes())
            .map_err(|_| ProxyError::ConfigError("代理脚本返回了无效的 HTTP 方法".into()))?;
        let mut headers = super::script_middleware::parse_headers(request.headers)?;
        super::response_processor::strip_hop_by_hop_response_headers(&mut headers);
        headers.remove(http::header::CONTENT_LENGTH);
        // Routing to another URL must also update Host; body framing remains transport-owned.
        let uri: http::Uri = url
            .as_str()
            .parse()
            .map_err(|_| ProxyError::ConfigError("代理脚本返回了无效的 HTTP URL".into()))?;
        if let Some(authority) = uri.authority() {
            headers.insert(
                http::header::HOST,
                http::HeaderValue::from_str(authority.as_str())
                    .map_err(|_| ProxyError::ConfigError("代理脚本返回了无效的 Host".into()))?,
            );
        }
        let body = if matches!(method, http::Method::GET | http::Method::HEAD) {
            Vec::new()
        } else {
            STANDARD
                .decode(request.body)
                .map_err(|_| ProxyError::ConfigError("代理脚本返回了无效的请求体".into()))?
        };
        Ok(Self {
            url: url.into(),
            method,
            headers,
            body,
        })
    }
}

#[derive(Clone)]
pub(crate) struct UpstreamTransport {
    pub preserve_exact_header_case: bool,
    pub extensions: http::Extensions,
    pub request_is_streaming: bool,
    pub non_streaming_timeout: Duration,
    pub streaming_first_byte_timeout: Duration,
    pub deadline: Option<tokio::time::Instant>,
}

impl UpstreamTransport {
    pub fn header_timeout(&self) -> Duration {
        let configured =
            if self.request_is_streaming && !self.streaming_first_byte_timeout.is_zero() {
                self.streaming_first_byte_timeout
            } else if !self.non_streaming_timeout.is_zero() {
                self.non_streaming_timeout
            } else {
                Duration::from_secs(600)
            };
        self.deadline
            .map(|at| {
                at.saturating_duration_since(tokio::time::Instant::now())
                    .min(configured)
            })
            .unwrap_or(configured)
    }

    pub async fn send(&self, request: UpstreamRequest) -> Result<ProxyResponse, ProxyError> {
        let UpstreamRequest {
            url,
            method,
            headers,
            body: body_bytes,
        } = request;
        let target_for_log = crate::redact_url_origin_for_log(&url);
        let url = url.as_str();
        let target_for_log = target_for_log.as_str();
        let method = &method;
        let extensions = &self.extensions;
        let request_is_streaming = self.request_is_streaming;
        let preserve_exact_header_case = self.preserve_exact_header_case;
        let deadline = self.deadline;
        // 确定超时
        let timeout = if self.non_streaming_timeout.is_zero() {
            std::time::Duration::from_secs(600) // 默认 600 秒
        } else {
            self.non_streaming_timeout
        };
        let started = tokio::time::Instant::now();
        if deadline.is_some_and(|at| at <= started) {
            return Err(ProxyError::Timeout(
                "Copilot Auto request deadline elapsed".into(),
            ));
        }
        // 两条传输路径都使用首包超时等待响应头，并受 Copilot Auto 总截止时间约束。
        let effective_deadline = if request_is_streaming {
            let configured = if self.streaming_first_byte_timeout.is_zero() {
                timeout
            } else {
                self.streaming_first_byte_timeout
            };
            let header_deadline = started + configured;
            Some(
                deadline
                    .map(|at| at.min(header_deadline))
                    .unwrap_or(header_deadline),
            )
        } else {
            deadline
        };

        let send_timeout = effective_deadline
            .map(|at| at.saturating_duration_since(started))
            .unwrap_or(timeout);

        // 获取全局代理 URL（上游是本机地址时直连，不送进代理）
        let (upstream_proxy_url, client) = crate::proxy::http_client::upstream_for_url(url);

        // SOCKS5 代理不支持 CONNECT 隧道，需要用 reqwest
        let is_socks_proxy = upstream_proxy_url
            .as_deref()
            .map(|u| u.starts_with("socks5"))
            .unwrap_or(false);

        // 发送请求
        Ok(if is_socks_proxy || !preserve_exact_header_case {
            // OpenAI / Copilot / Codex 类后端不依赖原始 header 大小写；走 reqwest
            // 连接池，避免 raw TCP/TLS path 每次请求都重新握手。SOCKS5 也只能走 reqwest。
            log::debug!(
                "[Forwarder] Using pooled reqwest client (preserve_exact_header_case={preserve_exact_header_case}, socks_proxy={is_socks_proxy})"
            );
            let body = bytes::Bytes::from(body_bytes);
            // 最多发送两次。未配置显式代理时客户端按「跟随系统代理」构建，而系统代理只在
            // 构建时解析一次：系统代理在运行期退出或换端口后，全局客户端还往旧端口连、
            // 立刻被拒。连接被拒就换一个按当前系统代理状态新建的候选客户端再试一次，重试
            // 成功才替换全局客户端；重试也被拒说明与系统代理无关，别的上游的连接池不受影响。
            let mut client = client;
            // 重试用的是候选客户端时，记下它新建时看到的全局代际，成功后据此判断能否替换全局客户端
            let mut candidate_generation = None;
            let response = loop {
                let mut request = client.request(method.clone(), url);
                if request_is_streaming {
                    // reqwest 的 timeout 是整请求超时；流式请求交给 response_processor
                    // 的首包/静默期超时控制，避免长流被总时长误杀。
                    // Only bound waiting for response headers here. Once headers arrive the
                    // stream owns its first-chunk and idle windows; a short total reqwest
                    // timeout would truncate otherwise healthy long completions.
                    request = request.timeout(std::time::Duration::from_secs(24 * 60 * 60));
                } else if deadline.is_some() || !self.non_streaming_timeout.is_zero() {
                    // 有总截止时间时只拿剩余时间，重试不会重新获得完整的 send_timeout
                    let total = deadline.map_or(send_timeout, |at| {
                        at.saturating_duration_since(tokio::time::Instant::now())
                    });
                    request = request.timeout(total);
                }
                for (key, value) in &headers {
                    request = request.header(key, value);
                }
                let header_deadline = if request_is_streaming {
                    Some(effective_deadline.expect("streaming requests have a header deadline"))
                } else {
                    None
                };
                let send = request.body(body.clone()).send();
                match send_awaiting_headers(send, header_deadline).await {
                    Ok(response) => break Ok(response),
                    Err(SendError::FirstByteTimeout) => {
                        break Err(ProxyError::Timeout(format!(
                            "流式响应首包超时: {}s（上游未返回响应头）",
                            send_timeout.as_secs()
                        )));
                    }
                    Err(SendError::Transport(error)) => {
                        // 截止时间已过就不再重试，保留原始连接错误
                        let deadline_passed =
                            effective_deadline.is_some_and(|at| at <= tokio::time::Instant::now());
                        let candidate = if candidate_generation.is_none()
                            && !deadline_passed
                            && is_stale_system_proxy_refusal(&error, url)
                        {
                            crate::proxy::http_client::system_proxy_candidate()
                        } else {
                            None
                        };
                        match candidate {
                            Some((fresh, seen_generation)) => {
                                client = fresh;
                                candidate_generation = Some(seen_generation);
                            }
                            None => break Err(super::forwarder::map_reqwest_send_error(error)),
                        }
                    }
                }
            };
            let response = response?;
            if let Some(seen_generation) = candidate_generation {
                crate::proxy::http_client::adopt_system_proxy_candidate(client, seen_generation);
            }
            ProxyResponse::Reqwest(response)
        } else {
            // HTTP 代理或直连：走 hyper raw write（保持 header 大小写）
            // 如果有 HTTP 代理，hyper_client 会用 CONNECT 隧道穿过代理
            let uri: http::Uri = url.parse().map_err(|e| {
                ProxyError::ForwardFailed(format!("Invalid upstream URL ({target_for_log}): {e}"))
            })?;
            let send = crate::proxy::hyper_client::send_request(
                uri,
                target_for_log,
                method.clone(),
                headers,
                extensions.clone(),
                body_bytes,
                send_timeout,
                upstream_proxy_url.as_deref(),
            );
            if let Some(deadline) = effective_deadline {
                tokio::time::timeout_at(deadline, send)
                    .await
                    .map_err(|_| {
                        ProxyError::Timeout("Upstream response header deadline elapsed".into())
                    })??
            } else {
                send.await?
            }
        })
    }
}

#[cfg(test)]
#[path = "upstream_transport_tests.rs"]
mod tests;

/// pooled reqwest 路径一次发送没拿到响应头
enum SendError {
    /// 流式请求在首包截止时间内没等到响应头
    FirstByteTimeout,
    /// 传输失败。保留 reqwest 原始错误，调用方据此判断要不要换客户端重试
    Transport(reqwest::Error),
}

/// 发送请求，只等响应头；响应体交给 response_processor 的首包/静默期超时控制
async fn send_awaiting_headers(
    send: impl std::future::Future<Output = Result<reqwest::Response, reqwest::Error>>,
    header_deadline: Option<tokio::time::Instant>,
) -> Result<reqwest::Response, SendError> {
    let response = match header_deadline {
        Some(deadline) => tokio::time::timeout_at(deadline, send)
            .await
            .map_err(|_| SendError::FirstByteTimeout)?,
        None => send.await,
    };
    response.map_err(SendError::Transport)
}

/// 连接失败是否值得换一个按当前系统代理状态新建的客户端重试
///
/// 系统代理在运行期退出或换端口后，按旧状态构建的客户端往旧端口建连接，会立刻被拒。
/// 其余连不上的原因（超时、DNS、TLS、被防火墙拦截）换个客户端也一样，重试只会把
/// failover 前的等待拖长。本机上游走的是直连客户端，与系统代理无关。
pub(crate) fn is_stale_system_proxy_refusal(error: &reqwest::Error, url: &str) -> bool {
    use crate::proxy::error::{classify_reqwest_error, NetworkErrorKind};

    classify_reqwest_error(error) == NetworkErrorKind::Refused
        && !crate::proxy::http_client::is_loopback_url(url)
}
