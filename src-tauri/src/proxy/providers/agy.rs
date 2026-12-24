//! Antigravity 适配器：路由模式下把 agy 的请求原样转给路由那家。
//!
//! agy 只讲两种上游协议，代理不转格式：
//! - genai（Gemini 原生）：和直连时 agy 发出去的一样，带 `Authorization: Bearer` 和
//!   `x-goog-api-key` 两个头（直连时后一个由 `live::project::agy` 写进网关的请求头）；上游是
//!   Google 自己的 API 时只带 `x-goog-api-key`（[`key_only_in_goog_header`]）；
//! - openai（Chat Completions）：只带 `Authorization: Bearer`。
//!
//! 地址按直连的规则处理：去掉末尾的 `/v1beta` 或 `/v1`，再拼 agy 请求里的 `/v1beta/...` 或
//! `/v1/...`；没填地址用 Google 自己的 Gemini API。行里用户配的请求头由转发层另外加上
//! （[`upstream_headers`]）。
//!
//! 唯一会改请求的是推理强度变体（[`rewrite_effort_variant`]）：只对用户主动选的
//! `<模型>@effort-<档位>` 生效，去掉标记、覆盖一个生成参数，不碰对话内容，没选变体的请求一个
//! 字节都不改。用量记录用的 ID 从请求的 `labels` 里读（[`session_usage_id`]），只读不改。

use std::time::Duration;

use bytes::Bytes;
use serde_json::{json, Map, Value};

use super::{AuthInfo, AuthStrategy, ProviderAdapter};
use crate::live::project::agy::{
    gateway_url, key_only_in_goog_header, row_custom_headers, row_stream_off, row_wire_protocol,
    split_effort_marker, GOOGLE_GEMINI_API_URL, GOOG_API_KEY_HEADER, WIRE_OPENAI,
};
use crate::provider::Provider;
use crate::proxy::error::ProxyError;
use crate::proxy::hyper_client::ProxyResponse;
use crate::proxy::response_processor::{read_decoded_body, strip_entity_headers_for_rebuilt_body};

pub struct AgyAdapter;

impl AgyAdapter {
    pub fn new() -> Self {
        Self
    }
}

impl Default for AgyAdapter {
    fn default() -> Self {
        Self::new()
    }
}

fn env_text<'a>(provider: &'a Provider, key: &str) -> Option<&'a str> {
    provider
        .settings_config
        .get("env")?
        .get(key)?
        .as_str()
        .map(str::trim)
        .filter(|text| !text.is_empty())
}

/// 行里用户配的请求头。路由模式下加到上游请求上，同名的盖过适配器发的（比如用户自己填的
/// `x-goog-api-key`，直连时也是用户的为准）。
pub fn upstream_headers(provider: &Provider) -> Vec<(String, String)> {
    row_custom_headers(&provider.settings_config)
}

/// agy 请求的是推理强度变体时，改写成上游认的请求：返回改过的路径（去掉 `/agy` 前缀后的）
/// 和档位，`body` 原地改；不是变体返回 `None`，什么都不动。
///
/// - genai：模型在路径里（`/v1beta/models/<模型>:<方法>`）。去掉标记；生成请求再把
///   `generationConfig.thinkingConfig.thinkingLevel` 设成档位、删掉 agy 默认带的
///   `thinkingBudget`（实测 agy 对 gemini 默认发 4000，标了思考发 1024），两个一起发上游
///   可能报错或者照预算走。`countTokens` 和取模型信息只去标记。
/// - openai：模型在 `model` 里。去掉标记，`reasoning_effort` 设成档位。
///
/// 变体的强度压过 agy 自己的 `--effort`：锁死本来就是这个意思。路径里的 `@` 可能被编码成
/// `%40`，两种都认。
pub fn rewrite_effort_variant(path: &str, body: &mut Value) -> Option<(String, &'static str)> {
    if let Some(rest) = path.strip_prefix("/v1beta/models/") {
        let (model, method) = match rest.split_once(':') {
            Some((model, method)) => (model, Some(method)),
            None => (rest, None),
        };
        let model = model.replace("%40", "@");
        let (base, level) = split_effort_marker(&model)?;
        let rewritten = match method {
            Some(method) => format!("/v1beta/models/{base}:{method}"),
            None => format!("/v1beta/models/{base}"),
        };
        if matches!(method, Some("generateContent" | "streamGenerateContent")) {
            set_thinking_level(body, level);
        }
        return Some((rewritten, level));
    }
    if path == "/v1/chat/completions" {
        let model = body.get("model")?.as_str()?;
        let (base, level) = split_effort_marker(model)?;
        let base = base.to_string();
        let object = body.as_object_mut()?;
        object.insert("model".into(), json!(base));
        object.insert("reasoning_effort".into(), json!(level));
        return Some((path.to_string(), level));
    }
    None
}

/// 请求里客户端选的模型 id：genai 在路径里（`/v1beta/models/<id>[:<方法>]`，`%40` 还原成
/// `@`），openai 在请求体的 `model` 里。别的请求（取模型列表等）没有。
pub fn request_model_id(path: &str, body: &Value) -> Option<String> {
    if let Some(rest) = path.strip_prefix("/v1beta/models/") {
        let model = rest.split_once(':').map_or(rest, |(model, _)| model);
        return (!model.is_empty()).then(|| model.replace("%40", "@"));
    }
    if path == "/v1/chat/completions" {
        return body.get("model")?.as_str().map(str::to_string);
    }
    None
}

/// 把请求里的模型换成 `model`（聚合模型解出来的上游名）：genai 返回改写后的路径，openai
/// 改请求体的 `model`、路径不变。
pub fn replace_request_model(path: &str, body: &mut Value, model: &str) -> String {
    if let Some(rest) = path.strip_prefix("/v1beta/models/") {
        return match rest.split_once(':') {
            Some((_, method)) => format!("/v1beta/models/{model}:{method}"),
            None => format!("/v1beta/models/{model}"),
        };
    }
    if let Some(object) = body.as_object_mut() {
        object.insert("model".into(), json!(model));
    }
    path.to_string()
}

/// 路径最后一段是不是版本段（`v1`、`v4`、`v1beta` 这种 `v` 开头、数字打头的段）。
fn is_version_segment(seg: &str) -> bool {
    match seg.strip_prefix('v') {
        // `v` 后必须数字打头，其余数字或小写字母（v1、v4、v1beta）。
        Some(d) => {
            !d.is_empty()
                && d.as_bytes()[0].is_ascii_digit()
                && d.bytes()
                    .all(|b| b.is_ascii_digit() || b.is_ascii_lowercase())
        }
        None => false,
    }
}

/// base 地址末尾的版本段，如 `https://x.test/api/coding/paas/v4` 的 `v4`。
fn trailing_version_segment(path: &str) -> Option<&str> {
    let last = path.rsplit('/').next()?;
    is_version_segment(last).then_some(last)
}

/// endpoint 首段是版本段时，返回 `(版本段, 其余路径)`，如 `/v1/chat/completions` →
/// `("v1", "chat/completions")`。
fn split_version_prefix(endpoint: &str) -> Option<(&str, &str)> {
    let (seg, rest) = endpoint.trim_start_matches('/').split_once('/')?;
    is_version_segment(seg).then_some((seg, rest))
}

/// genai 生成请求对应的会话日志 ID：`agy:<会话>:<步骤>`，和
/// `services::session_usage_agy` 导入时用的一样，代理和导入才不会各记一份。
///
/// agy 在请求体的 `labels` 里带 `cascade_id`（就是会话 ID）和 `last_step_index`，这一轮回复
/// 在会话日志里的步骤号是 `last_step_index + 1`（实测 agy 1.5.20：0→1、3→4、6→7）。`labels`
/// 是 agy 发给上游的私有字段，这里只读，照常原样转发。缺字段或不是生成请求返回 `None`。
pub fn session_usage_id(path: &str, body: &Value) -> Option<String> {
    let method = path.strip_prefix("/v1beta/models/")?.rsplit_once(':')?.1;
    if !matches!(method, "generateContent" | "streamGenerateContent") {
        return None;
    }
    let labels = body.get("labels")?;
    let session = labels
        .get("cascade_id")?
        .as_str()
        .map(str::trim)
        .filter(|id| !id.is_empty() && !id.contains(':'))?;
    let last = labels.get("last_step_index")?;
    let last = last
        .as_u64()
        .or_else(|| last.as_str().and_then(|text| text.trim().parse().ok()))?;
    Some(format!("agy:{session}:{}", last.checked_add(1)?))
}

/// genai 的 `thinkingLevel` 支持 LOW / MEDIUM / HIGH / XHIGH；`max` 不发布，手写的压到 HIGH。
fn set_thinking_level(body: &mut Value, level: &str) {
    let level = match level {
        "low" => "LOW",
        "medium" => "MEDIUM",
        "xhigh" => "XHIGH",
        _ => "HIGH",
    };
    let Some(object) = body.as_object_mut() else {
        return;
    };
    let config = object
        .entry("generationConfig")
        .or_insert_with(|| json!({}));
    if !config.is_object() {
        *config = json!({});
    }
    let thinking = config
        .as_object_mut()
        .expect("generationConfig is an object")
        .entry("thinkingConfig")
        .or_insert_with(|| json!({}));
    if !thinking.is_object() {
        *thinking = json!({});
    }
    let thinking = thinking
        .as_object_mut()
        .expect("thinkingConfig is an object");
    thinking.remove("thinkingBudget");
    thinking.insert("thinkingLevel".into(), json!(level));
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum AgyStreamOffProtocol {
    Genai,
    OpenAi,
}

/// 当供应商或当前模型启用了非流式请求（`gateway.streamOff` / `modelOptions[model].streamOff`）
/// 且原请求为流式生成请求时，改写发往上游的 endpoint 与 body：
/// - genai：`:streamGenerateContent` → `:generateContent`，并移除 query 中的 `alt` 参数；
/// - openai：将顶层 `"stream": true` 改为 `false`，并移除顶层 `stream_options`。
///
/// 未启用或原请求本就非流时返回 `None`，请求不动。
pub fn rewrite_stream_off_request(
    provider: &Provider,
    endpoint: &str,
    body: &mut Value,
) -> Option<(AgyStreamOffProtocol, String)> {
    let (path, query) = match endpoint.split_once('?') {
        Some((path, query)) => (path, Some(query)),
        None => (endpoint, None),
    };
    let model = request_model_id(path, body);
    if !row_stream_off(&provider.settings_config, model.as_deref()) {
        return None;
    }

    if path.starts_with("/v1beta/") {
        let head = path.strip_suffix(":streamGenerateContent")?;
        let mut rewritten = format!("{head}:generateContent");
        if let Some(query) = query {
            let kept: Vec<&str> = query
                .split('&')
                .filter(|pair| {
                    !pair.is_empty() && pair.split_once('=').map_or(*pair, |(key, _)| key) != "alt"
                })
                .collect();
            if !kept.is_empty() {
                rewritten.push('?');
                rewritten.push_str(&kept.join("&"));
            }
        }
        return Some((AgyStreamOffProtocol::Genai, rewritten));
    }

    if path == "/v1/chat/completions" {
        if body.get("stream").and_then(Value::as_bool) != Some(true) {
            return None;
        }
        let object = body.as_object_mut()?;
        object.insert("stream".into(), json!(false));
        object.remove("stream_options");
        return Some((AgyStreamOffProtocol::OpenAi, endpoint.to_string()));
    }

    None
}

/// 将上游返回的 2xx 非流整包响应合成为对应协议的 SSE 事件流，使客户端照常按流读取。
/// 非 2xx、上游仍返回 `text/event-stream`、或响应体不是预期的整包 JSON 时原样透传。
pub async fn wrap_whole_response_as_sse(
    protocol: AgyStreamOffProtocol,
    response: ProxyResponse,
    body_timeout: Duration,
) -> Result<ProxyResponse, ProxyError> {
    if !response.status().is_success() || response.is_sse() {
        return Ok(response);
    }

    let (mut headers, status, body_bytes) =
        read_decoded_body(response, "Antigravity", body_timeout).await?;

    let Some(sse_bytes) = whole_body_to_sse(protocol, &body_bytes) else {
        return Ok(ProxyResponse::buffered(status, headers, body_bytes));
    };

    strip_entity_headers_for_rebuilt_body(&mut headers);
    headers.insert(
        http::header::CONTENT_TYPE,
        http::HeaderValue::from_static("text/event-stream; charset=utf-8"),
    );
    Ok(ProxyResponse::buffered(
        status,
        headers,
        Bytes::from(sse_bytes),
    ))
}

/// 将非流整包 JSON 转换为 SSE 字节流；已是 SSE 或非预期 JSON 结构时返回 `None`。
pub fn whole_body_to_sse(protocol: AgyStreamOffProtocol, body: &[u8]) -> Option<Vec<u8>> {
    let trimmed = trim_ascii_start(body);
    if trimmed.is_empty() || starts_like_sse(trimmed) {
        return None;
    }
    match protocol {
        AgyStreamOffProtocol::Genai => genai_whole_to_sse(trimmed),
        AgyStreamOffProtocol::OpenAi => openai_chat_whole_to_sse(trimmed),
    }
}

fn trim_ascii_start(mut bytes: &[u8]) -> &[u8] {
    while let Some((first, rest)) = bytes.split_first() {
        if matches!(first, b' ' | b'\t' | b'\r' | b'\n') {
            bytes = rest;
        } else {
            break;
        }
    }
    bytes
}

fn starts_like_sse(trimmed: &[u8]) -> bool {
    trimmed.starts_with(b"data:") || trimmed.starts_with(b"event:") || trimmed.starts_with(b":")
}

fn genai_whole_to_sse(trimmed: &[u8]) -> Option<Vec<u8>> {
    let parsed: Value = serde_json::from_slice(trimmed).ok()?;
    let parts: Vec<&Value> = match &parsed {
        Value::Object(_) => vec![&parsed],
        Value::Array(items) if !items.is_empty() && items.iter().all(Value::is_object) => {
            items.iter().collect()
        }
        _ => return None,
    };

    let mut out = Vec::new();
    for part in parts {
        let line = serde_json::to_string(part).ok()?;
        out.extend_from_slice(b"data: ");
        out.extend_from_slice(line.as_bytes());
        out.extend_from_slice(b"\n\n");
    }
    Some(out)
}

fn openai_chat_whole_to_sse(trimmed: &[u8]) -> Option<Vec<u8>> {
    let mut root = match serde_json::from_slice::<Value>(trimmed).ok()? {
        Value::Object(map) => map,
        _ => return None,
    };
    let choices = match root.remove("choices")? {
        Value::Array(items) if !items.is_empty() => items,
        _ => return None,
    };

    let usage = root.remove("usage").filter(|v| !v.is_null());
    let mut base = Map::new();
    for key in [
        "id",
        "created",
        "model",
        "system_fingerprint",
        "service_tier",
    ] {
        if let Some(value) = root.remove(key) {
            base.insert(key.into(), value);
        }
    }
    base.insert("object".into(), json!("chat.completion.chunk"));

    let mut delta_choices = Vec::with_capacity(choices.len());
    let mut end_choices = Vec::with_capacity(choices.len());

    for (pos, choice) in choices.into_iter().enumerate() {
        let mut choice = match choice {
            Value::Object(map) => map,
            _ => return None,
        };
        let index = choice.remove("index").unwrap_or_else(|| json!(pos));
        let mut finish_reason = choice.remove("finish_reason").unwrap_or(Value::Null);
        let logprobs = choice.remove("logprobs").filter(|v| !v.is_null());
        let mut delta = match choice.remove("message") {
            Some(Value::Object(msg)) => msg,
            _ => Map::new(),
        };

        if let Some(Value::Array(calls)) = delta.remove("tool_calls") {
            let total = calls.len();
            let mut kept = Vec::new();
            for call in calls {
                let Value::Object(call_obj) = call else {
                    continue;
                };
                let valid_name = call_obj
                    .get("function")
                    .and_then(|f| f.get("name"))
                    .and_then(Value::as_str)
                    .is_some_and(|name| !name.is_empty());
                if valid_name {
                    kept.push(call_obj);
                }
            }
            if kept.is_empty() {
                if finish_reason.as_str() == Some("tool_calls") {
                    finish_reason = json!("stop");
                }
            } else {
                let reindex = kept.len() < total;
                for (n, call) in kept.iter_mut().enumerate() {
                    if reindex || !call.contains_key("index") {
                        call.insert("index".into(), json!(n));
                    }
                }
                delta.insert(
                    "tool_calls".into(),
                    Value::Array(kept.into_iter().map(Value::Object).collect()),
                );
            }
        }

        let mut delta_choice = Map::new();
        delta_choice.insert("index".into(), index.clone());
        delta_choice.insert("delta".into(), Value::Object(delta));
        delta_choice.insert("finish_reason".into(), Value::Null);
        if let Some(lp) = logprobs {
            delta_choice.insert("logprobs".into(), lp);
        }
        delta_choices.push(Value::Object(delta_choice));

        let mut end_choice = Map::new();
        end_choice.insert("index".into(), index);
        end_choice.insert("delta".into(), json!({}));
        end_choice.insert("finish_reason".into(), finish_reason);
        end_choices.push(Value::Object(end_choice));
    }

    let mut first = base.clone();
    first.insert("choices".into(), Value::Array(delta_choices));

    let mut second = base;
    second.insert("choices".into(), Value::Array(end_choices));
    if let Some(usage) = usage {
        second.insert("usage".into(), usage);
    }

    let mut out = Vec::new();
    for event in [Value::Object(first), Value::Object(second)] {
        let line = serde_json::to_string(&event).ok()?;
        out.extend_from_slice(b"data: ");
        out.extend_from_slice(line.as_bytes());
        out.extend_from_slice(b"\n\n");
    }
    out.extend_from_slice(b"data: [DONE]\n\n");
    Some(out)
}

impl ProviderAdapter for AgyAdapter {
    fn name(&self) -> &'static str {
        "Antigravity"
    }

    fn extract_base_url(&self, provider: &Provider) -> Result<String, ProxyError> {
        Ok(gateway_url(
            env_text(provider, "GOOGLE_GEMINI_BASE_URL").unwrap_or(GOOGLE_GEMINI_API_URL),
        ))
    }

    fn extract_auth(&self, provider: &Provider) -> Option<AuthInfo> {
        let key = env_text(provider, "GEMINI_API_KEY")?.to_string();
        let protocol = row_wire_protocol(&provider.settings_config);
        let strategy = if protocol == WIRE_OPENAI {
            AuthStrategy::Bearer
        } else if key_only_in_goog_header(protocol, &self.extract_base_url(provider).ok()?) {
            AuthStrategy::Google
        } else {
            AuthStrategy::GoogleWithBearer
        };
        Some(AuthInfo::new(key, strategy))
    }

    fn build_url(&self, base_url: &str, endpoint: &str) -> String {
        let base = base_url.trim_end_matches('/');
        let endpoint = endpoint.trim_start_matches('/');
        // base 已带版本段（如智谱 coding 的 /v4）时复用它的版本，丢掉 endpoint 首段的
        // 版本段：固定拼 `/v1/chat/completions` 会产出 `/v4/v1/chat/completions`
        // 这类双版本路径，上游 404。`gateway_url` 只去重 `/v1beta`/`/v1`，其他版本段
        // 全靠这里兜底。
        if trailing_version_segment(base).is_some() {
            if let Some((_, rest)) = split_version_prefix(endpoint) {
                return format!("{base}/{rest}");
            }
        }
        format!("{base}/{endpoint}")
    }

    fn get_auth_headers(
        &self,
        auth: &AuthInfo,
    ) -> Result<Vec<(http::HeaderName, http::HeaderValue)>, ProxyError> {
        use super::adapter::auth_header_value as hv;
        let mut headers = Vec::new();
        if auth.strategy != AuthStrategy::Google {
            headers.push((
                http::header::AUTHORIZATION,
                hv(&format!("Bearer {}", auth.api_key))?,
            ));
        }
        if matches!(
            auth.strategy,
            AuthStrategy::Google | AuthStrategy::GoogleWithBearer
        ) {
            headers.push((
                http::HeaderName::from_static(GOOG_API_KEY_HEADER),
                hv(&auth.api_key)?,
            ));
        }
        Ok(headers)
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::json;

    #[test]
    fn the_requested_model_is_read_and_replaced_where_each_protocol_carries_it() {
        let mut body = json!({"contents": []});
        let path = "/v1beta/models/ccs-rc--gemini-3.5-flash%40high:streamGenerateContent";
        assert_eq!(
            request_model_id(path, &body).as_deref(),
            Some("ccs-rc--gemini-3.5-flash@high")
        );
        assert_eq!(
            replace_request_model(path, &mut body, "gemini-3.5-flash@high"),
            "/v1beta/models/gemini-3.5-flash@high:streamGenerateContent"
        );
        assert_eq!(body, json!({"contents": []}), "genai bodies are untouched");
        assert_eq!(request_model_id("/v1beta/models", &body), None);

        let mut body = json!({"model": "ccs-ds--deepseek-flash", "messages": []});
        let path = "/v1/chat/completions";
        assert_eq!(
            request_model_id(path, &body).as_deref(),
            Some("ccs-ds--deepseek-flash")
        );
        assert_eq!(
            replace_request_model(path, &mut body, "deepseek-flash"),
            path
        );
        assert_eq!(body["model"], "deepseek-flash");
    }

    fn row(settings: serde_json::Value) -> Provider {
        Provider::with_id("relay".into(), "Relay".into(), settings, None)
    }

    fn header_names(provider: &Provider) -> Vec<String> {
        let adapter = AgyAdapter::new();
        let auth = adapter.extract_auth(provider).unwrap();
        adapter
            .get_auth_headers(&auth)
            .unwrap()
            .into_iter()
            .map(|(name, _)| name.to_string())
            .collect()
    }

    #[test]
    fn urls_follow_the_direct_gateway_rules() {
        let adapter = AgyAdapter::new();
        let relay = row(json!({"env": {"GEMINI_API_KEY": "k",
            "GOOGLE_GEMINI_BASE_URL": "https://relay.test/v1beta/"}}));
        let base = adapter.extract_base_url(&relay).unwrap();
        assert_eq!(
            adapter.build_url(&base, "/v1beta/models/m:streamGenerateContent?alt=sse"),
            "https://relay.test/v1beta/models/m:streamGenerateContent?alt=sse"
        );
        let deepseek = row(json!({"env": {"GEMINI_API_KEY": "k",
            "GOOGLE_GEMINI_BASE_URL": "https://api.deepseek.com/v1"},
            "gateway": {"wireProtocol": "openai"}}));
        let base = adapter.extract_base_url(&deepseek).unwrap();
        assert_eq!(
            adapter.build_url(&base, "/v1/chat/completions"),
            "https://api.deepseek.com/v1/chat/completions"
        );
        let google = row(json!({"env": {"GEMINI_API_KEY": "k"}}));
        assert_eq!(
            adapter.extract_base_url(&google).unwrap(),
            GOOGLE_GEMINI_API_URL
        );
    }

    #[test]
    fn build_url_reuses_the_base_version_segment() {
        let adapter = AgyAdapter::new();
        // bigmodel coding 端点只有 /v4：请求地址带 /v4 时复用它，拼成 /v4/chat/completions
        // 而不是 /v4/v1/chat/completions（后者 404）。
        assert_eq!(
            adapter.build_url(
                "https://open.bigmodel.cn/api/coding/paas/v4",
                "/v1/chat/completions"
            ),
            "https://open.bigmodel.cn/api/coding/paas/v4/chat/completions"
        );
        // genai 版本段同理去重。
        assert_eq!(
            adapter.build_url(
                "https://relay.test/v1beta",
                "/v1beta/models/m:streamGenerateContent?alt=sse"
            ),
            "https://relay.test/v1beta/models/m:streamGenerateContent?alt=sse"
        );
        // base 没带版本段时维持原有行为。
        assert_eq!(
            adapter.build_url("https://api.deepseek.com", "/v1/chat/completions"),
            "https://api.deepseek.com/v1/chat/completions"
        );
        // endpoint 首段不是版本段时整段保留。
        assert_eq!(
            adapter.build_url(
                "https://open.bigmodel.cn/api/coding/paas/v4",
                "/chat/completions"
            ),
            "https://open.bigmodel.cn/api/coding/paas/v4/chat/completions"
        );
    }

    #[test]
    fn key_headers_follow_the_protocol_and_the_upstream() {
        let names = |url: &str, protocol: &str| {
            header_names(&row(json!({
                "env": {"GEMINI_API_KEY": "k", "GOOGLE_GEMINI_BASE_URL": url},
                "gateway": {"wireProtocol": protocol},
            })))
        };
        assert_eq!(
            names("https://relay.test/v1beta", "genai"),
            ["authorization", "x-goog-api-key"]
        );
        // Google 自己的 API 收到 Bearer 就按 OAuth 校验，带着正确的 x-goog-api-key 也 401（#10365）。
        for url in ["", "https://generativelanguage.googleapis.com/v1beta"] {
            assert_eq!(names(url, "genai"), ["x-goog-api-key"], "{url}");
        }
        for url in ["", "https://relay.test/v1"] {
            assert_eq!(names(url, "openai"), ["authorization"], "{url}");
        }
        assert!(AgyAdapter::new()
            .extract_auth(&row(json!({"env": {"GEMINI_API_KEY": " "}})))
            .is_none());
    }

    #[test]
    fn genai_variants_drop_the_marker_and_lock_the_thinking_level() {
        let mut body = json!({"contents": [{"parts": [{"text": "hi"}]}],
            "generationConfig": {"temperature": 1,
                "thinkingConfig": {"thinkingBudget": 4000, "includeThoughts": true}}});
        let original_contents = body["contents"].clone();
        let (path, level) = rewrite_effort_variant(
            "/v1beta/models/gemini-4-argon%40effort-high:streamGenerateContent",
            &mut body,
        )
        .unwrap();
        assert_eq!(path, "/v1beta/models/gemini-4-argon:streamGenerateContent");
        assert_eq!(level, "high");
        assert_eq!(
            body["generationConfig"],
            json!({"temperature": 1,
                "thinkingConfig": {"includeThoughts": true, "thinkingLevel": "HIGH"}})
        );
        assert_eq!(body["contents"], original_contents, "对话内容不动");

        // 没有 generationConfig 时补上；xhigh 发 XHIGH，未发布的 max 压到 HIGH；countTokens 只去标记。
        let mut bare = json!({});
        rewrite_effort_variant("/v1beta/models/m@low:generateContent", &mut bare).unwrap();
        assert_eq!(
            bare,
            json!({"generationConfig": {"thinkingConfig": {"thinkingLevel": "LOW"}}})
        );
        let mut xhigh = json!({});
        let (path, level) = rewrite_effort_variant(
            "/v1beta/models/gemini-4-neon@effort-xhigh:streamGenerateContent",
            &mut xhigh,
        )
        .unwrap();
        assert_eq!(path, "/v1beta/models/gemini-4-neon:streamGenerateContent");
        assert_eq!(level, "xhigh");
        assert_eq!(
            xhigh,
            json!({"generationConfig": {"thinkingConfig": {"thinkingLevel": "XHIGH"}}})
        );
        let mut max = json!({});
        rewrite_effort_variant("/v1beta/models/m@effort-max:generateContent", &mut max).unwrap();
        assert_eq!(
            max,
            json!({"generationConfig": {"thinkingConfig": {"thinkingLevel": "HIGH"}}})
        );
        let mut count = json!({"contents": []});
        let (path, _) =
            rewrite_effort_variant("/v1beta/models/m@low:countTokens", &mut count).unwrap();
        assert_eq!(path, "/v1beta/models/m:countTokens");
        assert_eq!(count, json!({"contents": []}));
    }

    #[test]
    fn openai_variants_set_reasoning_effort() {
        let mut body = json!({"model": "deepseek-v4@effort-max", "reasoning_effort": "low",
            "messages": [{"role": "user", "content": "hi"}]});
        let (path, level) = rewrite_effort_variant("/v1/chat/completions", &mut body).unwrap();
        assert_eq!((path.as_str(), level), ("/v1/chat/completions", "max"));
        assert_eq!(body["model"], "deepseek-v4");
        assert_eq!(body["reasoning_effort"], "max");
    }

    #[test]
    fn requests_without_a_variant_are_left_alone() {
        for (path, body) in [
            (
                "/v1beta/models/gemini-4-argon:streamGenerateContent",
                json!({"a": 1}),
            ),
            (
                "/v1beta/models/claude-sonnet-4@20250514:generateContent",
                json!({"a": 1}),
            ),
            ("/v1beta/models", Value::Null),
            (
                "/v1/chat/completions",
                json!({"model": "deepseek-v4", "reasoning_effort": "high"}),
            ),
            ("/v1/models", Value::Null),
        ] {
            let mut copy = body.clone();
            assert!(rewrite_effort_variant(path, &mut copy).is_none(), "{path}");
            assert_eq!(copy, body);
        }
    }

    #[test]
    fn genai_generations_carry_the_session_log_usage_id() {
        let body = json!({"contents": [], "labels": {
            "cascade_id": "5e302f18-142f-491b-9631-874f351b0405",
            "last_step_index": "3", "client": "antigravity-cli"}});
        let path = "/v1beta/models/gemini-3.5-flash:streamGenerateContent";
        assert_eq!(
            session_usage_id(path, &body).as_deref(),
            Some("agy:5e302f18-142f-491b-9631-874f351b0405:4")
        );
        assert_eq!(
            session_usage_id(
                "/v1beta/models/m:generateContent",
                &json!({"labels": {"cascade_id": "c", "last_step_index": 0}})
            )
            .as_deref(),
            Some("agy:c:1")
        );
        // countTokens 不是一轮回复；缺字段、步骤号不是数字都不拼。
        assert!(session_usage_id("/v1beta/models/m:countTokens", &body).is_none());
        for labels in [
            json!({"last_step_index": "3"}),
            json!({"cascade_id": " ", "last_step_index": "3"}),
            json!({"cascade_id": "c", "last_step_index": "x"}),
            json!({"cascade_id": "c"}),
        ] {
            assert!(session_usage_id(path, &json!({"labels": labels})).is_none());
        }
        assert!(session_usage_id(path, &json!({})).is_none());
        assert!(session_usage_id("/v1/chat/completions", &body).is_none());
    }

    #[test]
    fn user_headers_are_trimmed_and_blank_ones_dropped() {
        let relay = row(json!({"env": {"GEMINI_API_KEY": "k"},
            "gateway": {"customHeaders": {" X-Team ": " 1 ", "x-empty": " ", "": "v"}}}));
        assert_eq!(
            upstream_headers(&relay),
            [("X-Team".to_string(), "1".to_string())]
        );
    }

    #[test]
    fn stream_off_rewrites_genai_and_openai_streaming_requests_by_provider_and_model() {
        let provider_on = row(json!({
            "env": {"GEMINI_API_KEY": "k"},
            "gateway": {
                "streamOff": true,
                "modelOptions": {
                    "gemini-stream": {"streamOff": false},
                    "deepseek-stream": {"streamOff": false},
                }
            }
        }));

        let mut body = json!({"contents": []});
        let (proto, endpoint) = rewrite_stream_off_request(
            &provider_on,
            "/v1beta/models/gemini-whole:streamGenerateContent?alt=sse&key=abc",
            &mut body,
        )
        .unwrap();
        assert_eq!(proto, AgyStreamOffProtocol::Genai);
        assert_eq!(
            endpoint,
            "/v1beta/models/gemini-whole:generateContent?key=abc"
        );

        // 单个模型覆盖为流式时不改写
        assert!(rewrite_stream_off_request(
            &provider_on,
            "/v1beta/models/gemini-stream:streamGenerateContent?alt=sse",
            &mut body,
        )
        .is_none());

        // 非流请求本身不动
        assert!(rewrite_stream_off_request(
            &provider_on,
            "/v1beta/models/gemini-whole:generateContent",
            &mut body,
        )
        .is_none());

        // OpenAI 协议：stream -> false 且移除 stream_options
        let mut chat_body = json!({
            "model": "deepseek-whole",
            "stream": true,
            "stream_options": {"include_usage": true},
            "messages": [{"role": "user", "content": "hi"}],
        });
        let (proto, endpoint) =
            rewrite_stream_off_request(&provider_on, "/v1/chat/completions", &mut chat_body)
                .unwrap();
        assert_eq!(proto, AgyStreamOffProtocol::OpenAi);
        assert_eq!(endpoint, "/v1/chat/completions");
        assert_eq!(chat_body["stream"], false);
        assert!(chat_body.get("stream_options").is_none());

        // 供应商默认流式、单模型覆盖非流
        let model_only = row(json!({
            "env": {"GEMINI_API_KEY": "k"},
            "gateway": {
                "modelOptions": {"gemini-whole": {"streamOff": true}}
            }
        }));
        let (proto, endpoint) = rewrite_stream_off_request(
            &model_only,
            "/v1beta/models/gemini-whole:streamGenerateContent?alt=sse",
            &mut body,
        )
        .unwrap();
        assert_eq!(proto, AgyStreamOffProtocol::Genai);
        assert_eq!(endpoint, "/v1beta/models/gemini-whole:generateContent");
        assert!(rewrite_stream_off_request(
            &model_only,
            "/v1beta/models/gemini-other:streamGenerateContent?alt=sse",
            &mut body,
        )
        .is_none());
    }

    #[test]
    fn whole_body_to_sse_handles_genai_object_array_and_openai_chat() {
        let pretty_genai =
            b"{\n  \"candidates\": [{\"content\": {\"parts\": [{\"text\": \"hi\"}]}}]\n}";
        let sse = whole_body_to_sse(AgyStreamOffProtocol::Genai, pretty_genai).unwrap();
        let text = String::from_utf8(sse).unwrap();
        assert_eq!(
            text,
            "data: {\"candidates\":[{\"content\":{\"parts\":[{\"text\":\"hi\"}]}}]}\n\n"
        );

        let array_genai =
            br#"[{"candidates":[{"index":0}]},{"usageMetadata":{"totalTokenCount":3}}]"#;
        let sse = whole_body_to_sse(AgyStreamOffProtocol::Genai, array_genai).unwrap();
        let text = String::from_utf8(sse).unwrap();
        assert_eq!(
            text,
            "data: {\"candidates\":[{\"index\":0}]}\n\ndata: {\"usageMetadata\":{\"totalTokenCount\":3}}\n\n"
        );

        // 已经是 SSE 文本时不二次包装
        assert!(whole_body_to_sse(AgyStreamOffProtocol::Genai, b"data: {}\n\n").is_none());

        let chat = json!({
            "id": "chatcmpl-1",
            "object": "chat.completion",
            "created": 1234,
            "model": "deepseek-v4",
            "choices": [{
                "index": 0,
                "message": {
                    "role": "assistant",
                    "reasoning_content": "step",
                    "content": "ok",
                    "tool_calls": [
                        {"id": "bad", "type": "function", "function": {"name": "", "arguments": "{}"}},
                        {"id": "call_1", "type": "function", "function": {"name": "read", "arguments": "{\"p\":\"a\"}"}}
                    ]
                },
                "finish_reason": "tool_calls"
            }],
            "usage": {"prompt_tokens": 10, "completion_tokens": 5, "total_tokens": 15}
        });
        let sse = whole_body_to_sse(
            AgyStreamOffProtocol::OpenAi,
            &serde_json::to_vec(&chat).unwrap(),
        )
        .unwrap();
        let text = String::from_utf8(sse).unwrap();
        let frames: Vec<&str> = text.split("\n\n").filter(|s| !s.is_empty()).collect();
        assert_eq!(frames.len(), 3);
        let first: Value = serde_json::from_str(frames[0].strip_prefix("data: ").unwrap()).unwrap();
        let second: Value =
            serde_json::from_str(frames[1].strip_prefix("data: ").unwrap()).unwrap();
        assert_eq!(frames[2], "data: [DONE]");

        assert_eq!(first["object"], "chat.completion.chunk");
        assert_eq!(first["choices"][0]["delta"]["content"], "ok");
        assert_eq!(first["choices"][0]["delta"]["reasoning_content"], "step");
        assert_eq!(
            first["choices"][0]["delta"]["tool_calls"]
                .as_array()
                .unwrap()
                .len(),
            1
        );
        assert_eq!(first["choices"][0]["delta"]["tool_calls"][0]["index"], 0);
        assert_eq!(
            first["choices"][0]["delta"]["tool_calls"][0]["id"],
            "call_1"
        );
        assert!(first["choices"][0]["finish_reason"].is_null());

        assert_eq!(second["choices"][0]["finish_reason"], "tool_calls");
        assert_eq!(second["usage"]["total_tokens"], 15);
    }

    #[tokio::test]
    async fn wrap_whole_response_as_sse_sets_headers_and_passes_through_existing_sse_or_errors() {
        let mut headers = http::HeaderMap::new();
        headers.insert(
            http::header::CONTENT_TYPE,
            http::HeaderValue::from_static("application/json"),
        );
        headers.insert(
            http::header::CONTENT_LENGTH,
            http::HeaderValue::from_static("20"),
        );
        let response = ProxyResponse::buffered(
            http::StatusCode::OK,
            headers,
            Bytes::from_static(br#"{"candidates":[]}"#),
        );
        let wrapped = wrap_whole_response_as_sse(
            AgyStreamOffProtocol::Genai,
            response,
            Duration::from_secs(5),
        )
        .await
        .unwrap();
        assert!(wrapped.is_sse());
        assert!(wrapped
            .headers()
            .get(http::header::CONTENT_LENGTH)
            .is_none());
        let body = wrapped.bytes_with_limit(1024).await.unwrap();
        assert_eq!(&body[..], b"data: {\"candidates\":[]}\n\n");

        // 4xx 原样透传
        let mut err_headers = http::HeaderMap::new();
        err_headers.insert(
            http::header::CONTENT_TYPE,
            http::HeaderValue::from_static("application/json"),
        );
        let err_resp = ProxyResponse::buffered(
            http::StatusCode::BAD_REQUEST,
            err_headers,
            Bytes::from_static(br#"{"error":"bad"}"#),
        );
        let kept = wrap_whole_response_as_sse(
            AgyStreamOffProtocol::Genai,
            err_resp,
            Duration::from_secs(5),
        )
        .await
        .unwrap();
        assert!(!kept.is_sse());
        assert_eq!(kept.status(), http::StatusCode::BAD_REQUEST);
    }
}
