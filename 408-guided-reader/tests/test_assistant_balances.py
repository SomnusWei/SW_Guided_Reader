"""问 AI 输入框的模型余额：只查已配置 key 的厂商，密钥不出服务端。"""

from __future__ import annotations

import json
import threading
from urllib.request import Request, urlopen

import pytest

from reader_service.agent_runtime.balance import (
    BALANCE_SPECS,
    BalanceLookupError,
    ProviderBalanceService,
    balance_supported,
)
from reader_service.server import ReaderServer, handler_factory


PAYLOADS = {
    "https://api.deepseek.com/user/balance": {
        "is_available": True,
        "balance_infos": [
            {"currency": "USD", "total_balance": "1.85"},
            {"currency": "CNY", "total_balance": "112.95"},
        ],
    },
    "https://api.moonshot.cn/v1/users/me/balance": {
        "code": 0,
        "data": {"available_balance": 49.58894, "cash_balance": 3.0},
    },
    "https://openrouter.ai/api/v1/credits": {
        "data": {"total_credits": 100.5, "total_usage": 25.75},
    },
    "https://api.siliconflow.cn/v1/user/info": {
        "code": 20000,
        "data": {"balance": "0.88", "totalBalance": "88.88"},
    },
    "https://open.bigmodel.cn/api/biz/account/query-customer-account-report": {
        "code": 200,
        "data": {"balance": "19.94012911", "rechargeAmount": "20"},
    },
}


def _service(payloads=None, **kwargs):
    data = dict(PAYLOADS if payloads is None else payloads)

    def fetcher(url, api_key, timeout, *, bare=False):
        assert api_key == "sk-secret", "余额查询必须使用已保存的 API Key"
        if url not in data:
            raise BalanceLookupError("HTTP_404")
        return data[url]

    return ProviderBalanceService(
        key_reader=lambda _provider: "sk-secret",
        fetcher=fetcher,
        clock=lambda: 1000.0,
        **kwargs,
    )


def _status(provider, *, configured=True, endpoint=None):
    return {"provider": provider, "configured": configured, "endpoint": endpoint}


def test_registry_covers_documented_endpoints_only():
    assert set(BALANCE_SPECS) == {
        "deepseek", "moonshot", "openrouter", "siliconflow", "zhipu",
    }
    assert balance_supported("deepseek") is True
    assert balance_supported("qwen") is False
    assert balance_supported("custom") is False


@pytest.mark.parametrize(
    ("provider", "expected_text"),
    [
        ("deepseek", "¥112.95"),
        ("moonshot", "¥49.59"),
        ("openrouter", "$74.75"),
        ("siliconflow", "¥88.88"),
        ("zhipu", "¥19.94"),
    ],
)
def test_each_supported_provider_parses_its_balance(provider, expected_text):
    result = _service().statuses([_status(provider)])[provider]
    assert result["ok"] is True
    assert result["supported"] is True
    assert result["text"] == expected_text
    assert "sk-secret" not in json.dumps(result, ensure_ascii=False)


def test_only_configured_providers_are_returned():
    service = _service()
    results = service.statuses([
        _status("deepseek", configured=True),
        _status("qwen", configured=False),
        _status("moonshot", configured=True),
    ])
    assert set(results) == {"deepseek", "moonshot"}


def test_unsupported_vendor_is_reported_without_a_network_call():
    calls = []

    def fetcher(url, key, timeout, *, bare=False):
        calls.append(url)
        return {}

    service = ProviderBalanceService(
        key_reader=lambda _provider: "sk-secret", fetcher=fetcher, clock=lambda: 1000.0,
    )
    result = service.statuses([_status("qwen")])["qwen"]
    assert result == {
        "provider": "qwen", "supported": False, "ok": False,
        "text": "不支持查询", "amount": None, "currency": None,
        "error": "NO_BALANCE_ENDPOINT", "checked_at": None,
    }
    assert calls == []


def test_results_are_cached_until_forced():
    calls = []
    data = dict(PAYLOADS)

    def fetcher(url, key, timeout, *, bare=False):
        calls.append(url)
        return data[url]

    service = ProviderBalanceService(
        key_reader=lambda _provider: "sk-secret", fetcher=fetcher, clock=lambda: 1000.0,
    )
    first = service.statuses([_status("deepseek")])["deepseek"]
    again = service.statuses([_status("deepseek")])["deepseek"]
    assert first["text"] == again["text"] == "¥112.95"
    assert len(calls) == 1
    service.statuses([_status("deepseek")], force=True)
    assert len(calls) == 2


def test_http_error_is_secret_safe_and_cached():
    def fetcher(url, key, timeout, *, bare=False):
        raise BalanceLookupError("HTTP_401")

    service = ProviderBalanceService(
        key_reader=lambda _provider: "sk-secret", fetcher=fetcher, clock=lambda: 1000.0,
    )
    result = service.statuses([_status("deepseek")])["deepseek"]
    assert result["ok"] is False
    assert result["error"] == "HTTP_401"
    assert result["text"] == "查询失败"
    assert "sk-secret" not in json.dumps(result, ensure_ascii=False)


def test_zhipu_retries_with_bare_key_on_401():
    attempts = []

    def fetcher(url, key, timeout, *, bare=False):
        attempts.append(bare)
        if not bare:
            raise BalanceLookupError("HTTP_401")
        return PAYLOADS[url]

    service = ProviderBalanceService(
        key_reader=lambda _provider: "sk-secret", fetcher=fetcher, clock=lambda: 1000.0,
    )
    result = service.statuses([_status("zhipu")])["zhipu"]
    assert attempts == [False, True]
    assert result["ok"] is True


def test_siliconflow_uses_the_configured_endpoint_host():
    seen = []

    def fetcher(url, key, timeout, *, bare=False):
        seen.append(url)
        return {"data": {"totalBalance": "3.50"}}

    service = ProviderBalanceService(
        key_reader=lambda _provider: "sk-secret", fetcher=fetcher, clock=lambda: 1000.0,
    )
    service.statuses([_status(
        "siliconflow",
        endpoint="https://api.siliconflow.com/compatible-mode/v1/chat/completions",
    )])
    assert seen == ["https://api.siliconflow.com/v1/user/info"]


class _FakeAssistant:
    def status(self):
        return {"providers": [
            {"provider": "deepseek", "configured": True},
            {"provider": "qwen", "configured": False},
        ]}


class _FakeBalances:
    def __init__(self):
        self.calls = []

    def statuses(self, providers, *, force=False):
        self.calls.append((tuple(p["provider"] for p in providers), force))
        return {"deepseek": {"provider": "deepseek", "supported": True, "ok": True, "text": "¥12.34"}}


def test_balances_route_is_authorized_and_forwards_only_configured(service):
    balances = _FakeBalances()
    server = ReaderServer(("127.0.0.1", 0), handler_factory(
        service, "test-token", assistant=_FakeAssistant(), balance_service=balances,
    ))
    thread = threading.Thread(target=server.serve_forever, daemon=True)
    thread.start()
    try:
        base = f"http://127.0.0.1:{server.server_port}"
        request = Request(
            f"{base}/api/assistant/balances?refresh=1",
            headers={"X-Reader-Token": "test-token"},
        )
        with urlopen(request) as response:
            assert response.status == 200
            payload = json.load(response)
        assert payload["balances"]["deepseek"]["text"] == "¥12.34"
        assert balances.calls == [(("deepseek",), True)]

        from urllib.error import HTTPError
        with pytest.raises(HTTPError) as error:
            urlopen(Request(f"{base}/api/assistant/balances"))
        assert error.value.code == 401
    finally:
        server.shutdown()
        server.server_close()
        thread.join(timeout=2)
