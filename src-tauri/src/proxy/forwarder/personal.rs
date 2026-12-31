//! 自用代理脚本与详细日志的接入边界。

use super::super::event_log::AttemptLog;
use super::super::upstream_transport::{UpstreamRequest, UpstreamTransport};
use super::*;

impl RequestForwarder {
    pub(super) async fn forward(
        &self,
        attempt: &Attempt<'_>,
        body: Value,
        original_body: Option<&ForwardBody>,
        codex_upstream_format_out: &mut Option<CodexUpstreamFormat>,
    ) -> Result<(ProxyResponse, Option<String>, Option<String>), ProxyError> {
        let request_model = body
            .get("model")
            .and_then(Value::as_str)
            .map(str::to_string)
            .or_else(|| {
                super::super::handler_context::extract_gemini_model_from_path(attempt.endpoint)
            });
        let log = attempt
            .extensions
            .get::<super::super::event_log::RequestTrace>()
            .map(|trace| {
                trace.start_attempt(
                    attempt.app_type.as_str(),
                    attempt.provider,
                    &self.session_id,
                    request_model.as_deref(),
                    &body,
                )
            });
        let mut extensions = attempt.extensions.clone();
        if let Some(log) = &log {
            extensions.insert(log.clone());
        }
        let attempt = Attempt {
            extensions: &extensions,
            ..*attempt
        };
        let result = self
            .forward_inner(&attempt, body, original_body, codex_upstream_format_out)
            .await;
        if let (Some(log), Err(error)) = (&log, &result) {
            log.failed(error);
        }
        result
    }
}

pub(super) async fn send(
    provider: &Provider,
    app_type: &AppType,
    transport: UpstreamTransport,
    request: UpstreamRequest,
) -> Result<(ProxyResponse, Option<String>), ProxyError> {
    let attempt_log = transport.extensions.get::<AttemptLog>().cloned();
    let log = attempt_log.as_ref();
    let mut outbound_model = None;
    let response = if let Some(source) = provider.active_proxy_script() {
        // 脚本输入只在脚本真正执行时记录；普通转发的 fwd_body 已经是同一份内容。
        if let Some(attempt) = log {
            attempt.script_input(&request);
            attempt.script_started();
        }
        let timeout = transport.header_timeout();
        let request = request.for_script();
        let script_model = Arc::new(std::sync::Mutex::new(None::<String>));
        let observed_model = script_model.clone();
        let attempt_log = log.cloned();
        // next() uses the same transport, including the configured HTTP/SOCKS proxy.
        let next: super::super::script_middleware::Transport = Arc::new(move |request| {
            let transport = transport.clone();
            let observed_model = observed_model.clone();
            let attempt_log = attempt_log.clone();
            Box::pin(async move {
                let request =
                    super::super::upstream_transport::UpstreamRequest::from_script(request)?;
                if let Ok(body) = serde_json::from_slice::<Value>(&request.body) {
                    if let Some(model) = body
                        .get("model")
                        .and_then(Value::as_str)
                        .filter(|model| !model.is_empty())
                    {
                        *observed_model
                            .lock()
                            .map_err(|_| ProxyError::Internal("代理脚本模型记录锁异常".into()))? =
                            Some(model.to_string());
                    }
                }
                super::super::event_log::send(&transport, request, attempt_log.as_ref()).await
            })
        });
        let response = super::super::script_middleware::execute(
            source, request,
            serde_json::json!({"providerId":provider.id, "providerName":provider.name, "appType":app_type.as_str()}),
            next, timeout,
        ).await?;
        if let Some(model) = script_model
            .lock()
            .map_err(|_| ProxyError::Internal("代理脚本模型记录锁异常".into()))?
            .take()
        {
            outbound_model = Some(model);
        }
        response
    } else {
        super::super::event_log::send(&transport, request, log).await?
    };

    Ok((response, outbound_model))
}

impl RequestForwarder {
    #[allow(clippy::too_many_arguments)]
    pub(super) async fn send_upstream(
        &self,
        provider: &Provider,
        app_type: &AppType,
        url: &str,
        method: &http::Method,
        headers: http::HeaderMap,
        extensions: &Extensions,
        body: Vec<u8>,
        request_is_streaming: bool,
        preserve_exact_header_case: bool,
        deadline: Option<tokio::time::Instant>,
        provider_proxy_url: Option<&str>,
    ) -> Result<(ProxyResponse, Option<String>), ProxyError> {
        let transport = UpstreamTransport {
            preserve_exact_header_case,
            extensions: extensions.clone(),
            request_is_streaming,
            non_streaming_timeout: self.non_streaming_timeout,
            streaming_first_byte_timeout: self.streaming_first_byte_timeout,
            deadline,
            provider_proxy_url: provider_proxy_url.map(str::to_string),
            compression_session_id: self
                .session_client_provided
                .then(|| self.session_id.clone()),
        };
        let request = UpstreamRequest {
            url: url.to_string(),
            method: method.clone(),
            headers,
            body,
        };
        send(provider, app_type, transport, request).await
    }
}
