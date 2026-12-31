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
    pub compression_session_id: Option<String>,
    pub provider_proxy_url: Option<String>,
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
        let target_for_log = crate::redact_url_origin_for_log(&request.url);
        let compress = request.method == http::Method::POST
            && super::forwarder::request_compression::accepts_zstd_request(&request.url);
        self.send_maybe_compressed(
            compress,
            &request.url,
            &target_for_log,
            &request.method,
            request.headers,
            &self.extensions,
            request.body,
            self.request_is_streaming,
            self.preserve_exact_header_case,
            self.deadline,
            self.provider_proxy_url.as_deref(),
        )
        .await
    }
}

#[cfg(test)]
#[path = "upstream_transport_tests.rs"]
mod tests;
