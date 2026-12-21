import os
import json
import logging
import ipaddress
import socket
import time
import urllib.request
import urllib.error
from socket import getaddrinfo as _resolve_host
from urllib.parse import urlencode, urlparse, urlunparse
from http.client import HTTPException, HTTPSConnection

logger = logging.getLogger(__name__)
ANTHROPIC_DEFAULT_MODEL = "claude-sonnet-4-6"
OPENAI_MAX_TOKENS = 4096
MAX_COMPLETION_RESPONSE_BYTES = 2 * 1024 * 1024
MAX_STREAM_LINE_BYTES = 64 * 1024
MAX_STREAM_TOTAL_BYTES = 2 * 1024 * 1024
MAX_STREAM_DURATION_SECONDS = 90.0

DEFAULT_ALLOWED_LLM_HOSTS = {
    "api.anthropic.com",
    "api.openai.com",
    "openrouter.ai",
    "api.openrouter.ai",
    "4router.net",
    "dashscope.aliyuncs.com",
    "api.deepseek.com",
    "generativelanguage.googleapis.com",
}


def _public_addresses(host, port):
    configured = {
        value.strip().lower().rstrip(".")
        for value in os.environ.get("LLM_ALLOWED_HOSTS", "").split(",")
        if value.strip()
    }
    if configured and not any(
        host == allowed or host.endswith("." + allowed)
        for allowed in DEFAULT_ALLOWED_LLM_HOSTS | configured
    ):
        raise ValueError("Model request endpoint host is not allowed.")
    try:
        addresses = _resolve_host(host, port, type=socket.SOCK_STREAM)
    except (socket.gaierror, UnicodeError) as error:
        raise ValueError("Model request endpoint host could not be resolved.") from error
    if not addresses:
        raise ValueError("Model request endpoint host could not be resolved.")
    for info in addresses:
        ip = ipaddress.ip_address(info[4][0])
        if not ip.is_global or ip.is_multicast or ip.is_reserved:
            raise ValueError("Model request endpoint resolved to a blocked network address.")
    return addresses


def validate_llm_endpoint(endpoint: str):
    parsed = urlparse(endpoint or "")
    if parsed.scheme != "https" or not parsed.hostname or parsed.username is not None:
        raise ValueError("Model request endpoint must be an HTTPS URL.")
    if parsed.port == 0 or any(c in parsed.netloc for c in ("%", "\\", " ")):
        raise ValueError("Invalid model request endpoint.")
    _public_addresses(parsed.hostname.rstrip("."), parsed.port or 443)


class _ProviderConnection(HTTPSConnection):
    """Dial only validated addresses while retaining the hostname for TLS and HTTP."""

    def __init__(self, *args, **kwargs):
        super().__init__(*args, **kwargs)
        self._create_connection = self._connect_public

    @staticmethod
    def _connect_public(address, timeout, source_address):
        host, port = address
        addresses = _public_addresses(host.lower().rstrip("."), port)
        for index, info in enumerate(addresses):
            try:
                return socket.create_connection((info[4][0], port), timeout, source_address)
            except OSError:
                if index == len(addresses) - 1:
                    raise


class _ProviderHandler(urllib.request.HTTPSHandler):
    def https_open(self, req):
        return self.do_open(_ProviderConnection, req, context=self._context)


def _provider_opener():
    return urllib.request.build_opener(
        urllib.request.ProxyHandler({}), _ProviderHandler(), _NoModelRedirects(),
    )


def normalize_chat_completions_endpoint(endpoint: str) -> str:
    endpoint = (endpoint or "").strip()
    parsed = urlparse(endpoint)
    if parsed.scheme not in ("http", "https") or not parsed.netloc:
        raise ValueError("Invalid model request endpoint.")

    normalized = urlunparse(parsed._replace(params="", query="", fragment=""))
    validate_llm_endpoint(normalized)
    return normalized

def normalize_anthropic_messages_endpoint(endpoint: str) -> str:
    endpoint = (endpoint or "").strip()
    parsed = urlparse(endpoint)
    if parsed.scheme not in ("http", "https") or not parsed.netloc:
        raise ValueError("Invalid Anthropic request endpoint.")

    normalized = urlunparse(parsed._replace(params="", query="", fragment=""))
    validate_llm_endpoint(normalized)
    return normalized

def is_anthropic_messages_endpoint(endpoint: str) -> bool:
    parsed = urlparse(endpoint or "")
    host = (parsed.hostname or "").lower().rstrip(".")
    path = parsed.path.rstrip("/")
    return host == "api.anthropic.com" or path.endswith("/messages")


def _provider_url(endpoint, *, catalog=False):
    """Keep full request paths and expand versioned API bases at send time."""
    parsed = urlparse(endpoint)
    path = parsed.path.rstrip("/")
    if not path:
        path = "/v1"
    if catalog:
        for suffix in ("/chat/completions", "/messages", "/models"):
            if path.endswith(suffix):
                path = path[:-len(suffix)]
                break
        path += "/models"
    else:
        if path.endswith("/models"):
            path = path[:-len("/models")]
        elif not path.endswith("/v1"):
            return endpoint
        path += "/messages" if is_anthropic_messages_endpoint(endpoint) else "/chat/completions"
    return urlunparse(parsed._replace(path=path))


def _read_bounded_response(response, *, max_bytes=MAX_COMPLETION_RESPONSE_BYTES):
    raw = response.read(max_bytes + 1)
    if len(raw) > max_bytes:
        raise ValueError("Model API response too large.")
    return raw.decode("utf-8")


def _iter_bounded_sse_lines(
    response,
    *,
    max_line_bytes=MAX_STREAM_LINE_BYTES,
    max_total_bytes=MAX_STREAM_TOTAL_BYTES,
    max_duration_seconds=MAX_STREAM_DURATION_SECONDS,
):
    deadline = time.monotonic() + max_duration_seconds
    total_bytes = 0
    while True:
        if time.monotonic() > deadline:
            raise TimeoutError("Model stream exceeded maximum duration.")
        raw_line = response.readline(max_line_bytes + 1)
        if not raw_line:
            break
        if len(raw_line) > max_line_bytes:
            raise ValueError("Model stream line too large.")
        total_bytes += len(raw_line)
        if total_bytes > max_total_bytes:
            raise ValueError("Model stream exceeded maximum size.")
        yield raw_line


class _NoModelRedirects(urllib.request.HTTPRedirectHandler):
    def redirect_request(self, req, fp, code, msg, headers, newurl):
        return None


def list_provider_models(endpoint, api_key):
    """Read a validated provider's catalog without forwarding credentials on redirects."""
    anthropic = is_anthropic_messages_endpoint(endpoint)
    url = _provider_url(endpoint, catalog=True)
    headers = {"Accept": "application/json"}
    if anthropic:
        headers.update({"x-api-key": api_key, "anthropic-version": "2023-06-01"})
    else:
        headers["Authorization"] = f"Bearer {api_key}"

    opener = _provider_opener()
    models = {}
    cursor = None
    for _ in range(10):
        page_url = url if not cursor else url + "?" + urlencode({"after_id": cursor})
        request = urllib.request.Request(page_url, headers=headers)
        try:
            with opener.open(request, timeout=6) as response:
                raw = response.read(4_194_305)
        except (HTTPException, OSError) as exc:
            raise ValueError("Model catalog unavailable") from exc
        if len(raw) > 4_194_304:
            raise ValueError("Model catalog too large")
        payload = json.loads(raw)
        rows = payload.get("data") if isinstance(payload, dict) else None
        if not isinstance(rows, list):
            raise ValueError("Invalid model catalog")
        for row in rows:
            if not isinstance(row, dict) or not isinstance(row.get("id"), str):
                continue
            model_id = row["id"].strip()
            name = row.get("display_name") or row.get("name")
            if model_id and model_id not in models:
                models[model_id] = {
                    "id": model_id,
                    "name": name.strip() if isinstance(name, str) and name.strip() else model_id,
                }
        if not anthropic or not payload.get("has_more"):
            return list(models.values())
        previous, cursor = cursor, payload.get("last_id")
        if not isinstance(cursor, str) or not cursor or cursor == previous:
            break
    raise ValueError("Incomplete model catalog")


def _content_to_text(content):
    if isinstance(content, str):
        return content
    if isinstance(content, list):
        parts = []
        for item in content:
            if isinstance(item, str):
                parts.append(item)
            elif isinstance(item, dict):
                text = item.get("text") or item.get("content")
                if isinstance(text, str):
                    parts.append(text)
        return "".join(parts)
    if isinstance(content, dict):
        text = content.get("text") or content.get("content")
        return text if isinstance(text, str) else ""
    return ""


def _openai_choice_text(choice):
    if not isinstance(choice, dict):
        return ""
    delta = choice.get("delta") or {}
    message = choice.get("message") or {}
    return (
        _content_to_text(delta.get("content"))
        or _content_to_text(delta.get("text"))
        or _content_to_text(message.get("content"))
        or _content_to_text(choice.get("text"))
    )


class LlmProvider:
    def complete(self, *, messages, system=None) -> str:
        raise NotImplementedError

    def stream(self, *, messages, system=None):
        yield self.complete(messages=messages, system=system)

class MockProvider(LlmProvider):
    model = "local-mock-llm"

    def complete(self, *, messages, system=None) -> str:
        user_input = messages[-1]["content"] if messages else ""
        return f"【Mock LLM】Received: '{user_input}'. This demo reply was generated by the iChat server."

    def stream(self, *, messages, system=None):
        text = self.complete(messages=messages, system=system)
        for i in range(0, len(text), 12):
            yield text[i:i + 12]

class OpenAICompatibleProvider(LlmProvider):
    def __init__(self, *, endpoint, api_key, model):
        self.endpoint = _provider_url(normalize_chat_completions_endpoint(endpoint))
        self.api_key = api_key
        self.model = model

    def complete(self, *, messages, system=None) -> str:
        api_messages = []
        if system:
            api_messages.append({"role": "system", "content": system})
        api_messages.extend(messages)

        payload = {
            "model": self.model,
            "messages": api_messages,
            "temperature": 0.7,
        }
        if not self.model.lower().startswith(("o1", "o3", "o4", "gpt-5")):
            payload["max_tokens"] = OPENAI_MAX_TOKENS
        return self._request(payload)

    def stream(self, *, messages, system=None):
        api_messages = []
        if system:
            api_messages.append({"role": "system", "content": system})
        api_messages.extend(messages)

        base_payload = {
            "model": self.model,
            "messages": api_messages,
            "temperature": 0.7,
        }
        if not self.model.lower().startswith(("o1", "o3", "o4", "gpt-5")):
            base_payload["max_tokens"] = OPENAI_MAX_TOKENS
        stream_payload = {**base_payload, "stream": True}
        yielded = False
        try:
            for data in self._stream_request(stream_payload):
                choices = data.get("choices") or []
                if not choices:
                    continue
                content = _openai_choice_text(choices[0])
                if content:
                    yielded = True
                    yield content
        except Exception:
            if yielded:
                raise
            fallback = self._request(base_payload)
            if fallback:
                yield fallback
            return
        if not yielded:
            fallback = self._request(base_payload)
            if fallback:
                yield fallback

    def _request(self, payload):
        headers = {
            "Content-Type": "application/json",
            "Authorization": f"Bearer {self.api_key}",
        }
        req = urllib.request.Request(
            self.endpoint,
            data=json.dumps(payload).encode("utf-8"),
            headers=headers,
            method="POST"
        )

        try:
            with _provider_opener().open(req, timeout=30) as response:
                res_body = _read_bounded_response(response)
                data = json.loads(res_body)
                choices = data.get("choices") or []
                if choices:
                    content = _openai_choice_text(choices[0])
                    if content:
                        return content
                content = _content_to_text(data.get("content"))
                if content:
                    return content
                raise KeyError("choices[0].message.content")
        except urllib.error.HTTPError as e:
            e.close()
            logger.error("OpenAI-compatible API HTTP Error %s", e.code)
            raise RuntimeError(f"Model API returned error {e.code}.") from None
        except urllib.error.URLError as e:
            logger.error("OpenAI-compatible API connection failed: %s", type(e.reason).__name__)
            raise RuntimeError(f"Failed to connect to model API endpoint: {self.endpoint}") from None
        except (KeyError, IndexError, TypeError) as e:
            logger.error("Unexpected OpenAI-compatible response shape: %s", type(e).__name__)
            raise RuntimeError("Model API returned an unsupported response format") from None
        except Exception as e:
            logger.error("Unexpected error calling model API: %s", type(e).__name__)
            raise RuntimeError("Internal error calling model API") from None

    def _stream_request(self, payload):
        headers = {
            "Content-Type": "application/json",
            "Authorization": f"Bearer {self.api_key}",
            "Accept": "text/event-stream",
        }
        req = urllib.request.Request(
            self.endpoint,
            data=json.dumps(payload).encode("utf-8"),
            headers=headers,
            method="POST"
        )

        try:
            with _provider_opener().open(req, timeout=60) as response:
                for raw_line in _iter_bounded_sse_lines(response):
                    line = raw_line.decode("utf-8", errors="replace").strip()
                    if not line or line.startswith(":"):
                        continue
                    if not line.startswith("data:"):
                        continue
                    data_text = line[5:].strip()
                    if data_text == "[DONE]":
                        break
                    try:
                        yield json.loads(data_text)
                    except json.JSONDecodeError:
                        logger.warning("Skipping malformed model stream chunk")
        except urllib.error.HTTPError as e:
            e.close()
            logger.error("OpenAI-compatible stream HTTP Error %s", e.code)
            raise RuntimeError(f"Model API returned error {e.code}.") from None
        except urllib.error.URLError as e:
            logger.error("OpenAI-compatible stream connection failed: %s", type(e.reason).__name__)
            raise RuntimeError(f"Failed to connect to model API endpoint: {self.endpoint}") from None

class AnthropicMessagesProvider(LlmProvider):
    def __init__(self, api_key, endpoint="https://api.anthropic.com/v1/messages", model=ANTHROPIC_DEFAULT_MODEL):
        self.api_key = api_key
        self.url = _provider_url(normalize_anthropic_messages_endpoint(endpoint))
        self.model = model

    def complete(self, *, messages, system=None) -> str:
        headers = {
            "Content-Type": "application/json",
            "x-api-key": self.api_key,
            "anthropic-version": "2023-06-01",
        }
        
        # Build payload according to Anthropic Messages API specification
        payload = {
            "model": self.model,
            "max_tokens": 1024,
            "messages": messages,
        }
        if system:
            payload["system"] = system

        req = urllib.request.Request(
            self.url,
            data=json.dumps(payload).encode("utf-8"),
            headers=headers,
            method="POST"
        )
        
        try:
            # Set a 20-second timeout to prevent blocking thread pool indefinitely
            with _provider_opener().open(req, timeout=20) as response:
                res_body = _read_bounded_response(response)
                data = json.loads(res_body)
                content = _content_to_text(data.get("content"))
                if content:
                    return content
                raise KeyError("content[0].text")
        except urllib.error.HTTPError as e:
            e.close()
            logger.error("Anthropic API HTTP Error %s", e.code)
            raise RuntimeError(f"Anthropic API returned error {e.code}.") from None
        except urllib.error.URLError as e:
            logger.error("Anthropic connection failed: %s", type(e.reason).__name__)
            raise RuntimeError(f"Failed to connect to Anthropic API endpoint: {self.url}") from None
        except Exception as e:
            logger.error("Unexpected error calling Anthropic API: %s", type(e).__name__)
            raise RuntimeError("Internal error calling LLM API") from None

    def stream(self, *, messages, system=None):
        headers = {
            "Content-Type": "application/json",
            "x-api-key": self.api_key,
            "anthropic-version": "2023-06-01",
            "Accept": "text/event-stream",
        }
        payload = {
            "model": self.model,
            "max_tokens": 1024,
            "messages": messages,
            "stream": True,
        }
        if system:
            payload["system"] = system

        req = urllib.request.Request(
            self.url,
            data=json.dumps(payload).encode("utf-8"),
            headers=headers,
            method="POST"
        )

        yielded = False
        try:
            with _provider_opener().open(req, timeout=60) as response:
                for raw_line in _iter_bounded_sse_lines(response):
                    line = raw_line.decode("utf-8", errors="replace").strip()
                    if not line or line.startswith(":") or not line.startswith("data:"):
                        continue
                    data_text = line[5:].strip()
                    try:
                        data = json.loads(data_text)
                    except json.JSONDecodeError:
                        continue
                    if data.get("type") == "content_block_delta":
                        delta = data.get("delta") or {}
                        text = delta.get("text")
                        if text:
                            yielded = True
                            yield text
                    elif data.get("type") == "message_stop":
                        break
            if not yielded:
                fallback = self.complete(messages=messages, system=system)
                if fallback:
                    yield fallback
        except urllib.error.HTTPError as e:
            e.close()
            logger.error("Anthropic stream HTTP Error %s", e.code)
            if yielded:
                raise RuntimeError(f"Anthropic API returned error {e.code}.") from None
            fallback = self.complete(messages=messages, system=system)
            if fallback:
                yield fallback
        except urllib.error.URLError as e:
            logger.error("Anthropic stream connection failed: %s", type(e.reason).__name__)
            if yielded:
                raise RuntimeError(f"Failed to connect to Anthropic API endpoint: {self.url}") from None
            fallback = self.complete(messages=messages, system=system)
            if fallback:
                yield fallback

def get_environment_provider_config():
    """Return the fallback provider and constructor arguments without contacting it."""
    anthropic_key = os.environ.get("ANTHROPIC_API_KEY")
    if anthropic_key:
        return AnthropicMessagesProvider, {
            "api_key": anthropic_key,
            "model": ANTHROPIC_DEFAULT_MODEL,
        }

    openai_key = os.environ.get("OPENAI_API_KEY")
    if openai_key:
        return OpenAICompatibleProvider, {
            "api_key": openai_key,
            "endpoint": os.environ.get("OPENAI_API_BASE", "https://api.openai.com/v1/chat/completions"),
            "model": os.environ.get("OPENAI_MODEL", "gpt-5.4"),
        }

    return MockProvider, {}


def get_llm_provider(model_config=None):
    model_config = model_config or {}
    configured_api_key = model_config.get("api_key")
    configured_endpoint = model_config.get("endpoint")
    configured_model = model_config.get("model")
    if configured_api_key and configured_endpoint and configured_model:
        if is_anthropic_messages_endpoint(configured_endpoint):
            return AnthropicMessagesProvider(
                api_key=configured_api_key,
                endpoint=configured_endpoint,
                model=configured_model,
            )
        return OpenAICompatibleProvider(
            endpoint=configured_endpoint,
            api_key=configured_api_key,
            model=configured_model,
        )

    provider, config = get_environment_provider_config()
    return provider(**config)
