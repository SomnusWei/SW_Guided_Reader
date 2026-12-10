"""Best-effort account balance lookup for the configured AI providers.

Only configured providers are queried, and only those with a bearer-authenticated
balance endpoint. Keys are read from the same credential source as chat calls,
are never returned in the JSON payload, and are never written to logs. Providers
without such an endpoint are reported as ``supported=False`` instead of being
guessed. All responses are short-lived cached because the UI refreshes status
after every answer.
"""

from __future__ import annotations

import json
import os
import threading
import time
from concurrent.futures import ThreadPoolExecutor
from typing import Callable
from urllib.error import HTTPError, URLError
from urllib.parse import urlparse
from urllib.request import HTTPRedirectHandler, ProxyHandler, Request, build_opener

from .credentials import read_provider_api_key

DEFAULT_TTL_SECONDS = 300.0
DEFAULT_TIMEOUT_SECONDS = 6.0
_MAX_RESPONSE_BYTES = 64 * 1024
_CURRENCY_SYMBOLS = {"CNY": "¥", "USD": "$"}


class BalanceLookupError(Exception):
    """Secret-safe failure code for a single balance lookup."""

    def __init__(self, code: str):
        super().__init__(code)
        self.code = code


class _NoRedirect(HTTPRedirectHandler):
    """Never follow redirects: a key must not be forwarded to a second host."""

    def redirect_request(self, req, fp, code, msg, headers, newurl):  # noqa: D102
        return None


def _number(value) -> float:
    amount = float(value)
    if amount != amount or amount in (float("inf"), float("-inf")):
        raise ValueError("non-finite balance")
    return amount


def _parse_deepseek(payload: dict) -> tuple[float, str]:
    infos = payload.get("balance_infos") or []
    if not isinstance(infos, list) or not infos:
        raise ValueError("missing balance_infos")
    info = next(
        (item for item in infos if isinstance(item, dict) and item.get("currency") == "CNY"),
        infos[0],
    )
    return _number(info["total_balance"]), str(info.get("currency") or "CNY")


def _parse_moonshot(payload: dict) -> tuple[float, str]:
    return _number(payload["data"]["available_balance"]), "CNY"


def _parse_openrouter(payload: dict) -> tuple[float, str]:
    data = payload["data"]
    return _number(data["total_credits"]) - _number(data["total_usage"]), "USD"


def _parse_siliconflow(payload: dict) -> tuple[float, str]:
    data = payload.get("data") or {}
    value = data.get("totalBalance", data.get("balance"))
    return _number(value), "CNY"


def _parse_zhipu(payload: dict) -> tuple[float, str]:
    data = payload.get("data") or {}
    value = data.get("balance", data.get("availableBalance"))
    return _number(value), "CNY"


# provider -> (fixed URL or None when derived from the configured endpoint,
#              parser, needs a bare-key retry on 401)
BALANCE_SPECS: dict[str, tuple[str | None, Callable[[dict], tuple[float, str]], bool]] = {
    "deepseek": ("https://api.deepseek.com/user/balance", _parse_deepseek, False),
    "moonshot": ("https://api.moonshot.cn/v1/users/me/balance", _parse_moonshot, False),
    "openrouter": ("https://openrouter.ai/api/v1/credits", _parse_openrouter, False),
    "siliconflow": (None, _parse_siliconflow, False),
    # 非官方公开文档接口（控制台账务接口），失败时只显示「查询失败」不影响问答。
    "zhipu": (
        "https://open.bigmodel.cn/api/biz/account/query-customer-account-report",
        _parse_zhipu,
        True,
    ),
}
BALANCE_SUPPORTED_PROVIDERS: tuple[str, ...] = tuple(BALANCE_SPECS)

_SILICONFLOW_HOSTS = frozenset({"api.siliconflow.cn", "api.siliconflow.com"})


def balance_supported(provider: str) -> bool:
    return provider in BALANCE_SPECS


def _balance_url(provider: str, status: dict) -> str | None:
    fixed = BALANCE_SPECS[provider][0]
    if fixed is not None:
        return fixed
    if provider != "siliconflow":
        return None
    host = ""
    try:
        parsed = urlparse(str(status.get("endpoint") or ""))
        if parsed.scheme == "https" and parsed.hostname in _SILICONFLOW_HOSTS:
            host = parsed.hostname or ""
    except ValueError:
        host = ""
    return f"https://{host or 'api.siliconflow.cn'}/v1/user/info"


def _format_amount(amount: float, currency: str) -> str:
    symbol = _CURRENCY_SYMBOLS.get(currency, "")
    decimals = 2 if abs(amount) >= 0.01 else 4
    if amount < 0:
        return f"-{symbol}{abs(amount):,.{decimals}f}"
    return f"{symbol}{amount:,.{decimals}f}"


def _proxy_handler(provider: str) -> ProxyHandler:
    if provider == "openrouter":
        configured = os.environ.get("GUIDED_READER_OPENROUTER_PROXY", "").strip()
        if configured:
            if "://" not in configured:
                configured = f"http://{configured}"
            return ProxyHandler({"http": configured, "https": configured})
    return ProxyHandler({})


def http_get_json(url: str, api_key: str, timeout: float, *, bare: bool = False) -> dict:
    """GET a JSON balance endpoint. Never includes the key in raised errors."""

    auth = api_key if bare else f"Bearer {api_key}"
    request = Request(
        url,
        method="GET",
        headers={
            "Authorization": auth,
            "Accept": "application/json",
            "User-Agent": "408-guided-reader/0.1",
        },
    )
    try:
        with build_opener(_proxy_handler(_provider_for_url(url)), _NoRedirect()).open(
            request, timeout=timeout
        ) as response:
            raw = response.read(_MAX_RESPONSE_BYTES)
        payload = json.loads(raw.decode("utf-8", "replace"))
    except HTTPError as error:
        raise BalanceLookupError(f"HTTP_{error.code}") from None
    except (URLError, TimeoutError, OSError) as error:
        raise BalanceLookupError("NETWORK") from None
    except (ValueError, TypeError, UnicodeDecodeError) as error:
        raise BalanceLookupError("BAD_RESPONSE") from None
    if not isinstance(payload, dict):
        raise BalanceLookupError("BAD_RESPONSE")
    return payload


def _provider_for_url(url: str) -> str:
    return "openrouter" if url.startswith("https://openrouter.ai/") else ""


class ProviderBalanceService:
    """Short-lived per-provider cache of best-effort balance lookups."""

    def __init__(
        self,
        *,
        ttl_seconds: float = DEFAULT_TTL_SECONDS,
        timeout_seconds: float = DEFAULT_TIMEOUT_SECONDS,
        clock: Callable[[], float] = time.time,
        fetcher: Callable[..., dict] | None = None,
        key_reader: Callable[[str], str | None] | None = None,
    ):
        self.ttl_seconds = ttl_seconds
        self.timeout_seconds = timeout_seconds
        self._clock = clock
        self._fetcher = fetcher or http_get_json
        self._key_reader = key_reader or read_provider_api_key
        self._cache: dict[str, dict] = {}
        self._lock = threading.Lock()

    def statuses(self, providers: list[dict], *, force: bool = False) -> dict[str, dict]:
        """Return one result per *configured* provider; unconfigured ones are skipped.

        Lookups run in a small thread pool: with several configured keys, a slow
        or offline vendor must not add its full timeout to every other lookup.
        """

        targets: list[tuple[str, dict]] = []
        seen: set[str] = set()
        for status in providers:
            if not isinstance(status, dict) or not status.get("configured"):
                continue
            provider = str(status.get("provider") or "")
            if provider and provider not in seen:
                seen.add(provider)
                targets.append((provider, status))
        if not targets:
            return {}
        results: dict[str, dict] = {}
        with ThreadPoolExecutor(max_workers=min(4, len(targets))) as pool:
            futures = {
                pool.submit(self._for_provider, provider, status, force): provider
                for provider, status in targets
            }
            for future, provider in futures.items():
                try:
                    results[provider] = future.result()
                except Exception:  # 单个厂商的意外异常不能让整个余额接口 500
                    results[provider] = self._result(
                        provider, supported=provider in BALANCE_SPECS, ok=False,
                        text="查询失败", error="INTERNAL",
                    )
        return results

    def clear(self) -> None:
        with self._lock:
            self._cache.clear()

    def _for_provider(self, provider: str, status: dict, force: bool) -> dict:
        if provider not in BALANCE_SPECS:
            return self._result(provider, supported=False, ok=False, text="不支持查询",
                                error="NO_BALANCE_ENDPOINT")
        with self._lock:
            cached = self._cache.get(provider)
        if cached and not force and self._clock() - cached["checked_at"] < self.ttl_seconds:
            return dict(cached)
        result = self._lookup(provider, status)
        with self._lock:
            self._cache[provider] = dict(result)
        return result

    def _lookup(self, provider: str, status: dict) -> dict:
        url = _balance_url(provider, status)
        if not url:
            return self._result(provider, supported=True, ok=False, text="查询失败",
                                error="NO_BALANCE_URL")
        api_key = self._key_reader(provider)
        if not api_key:
            return self._result(provider, supported=True, ok=False, text="查询失败",
                                error="KEY_UNAVAILABLE")
        _, parser, bare_retry = BALANCE_SPECS[provider]
        try:
            try:
                payload = self._fetcher(url, api_key, self.timeout_seconds)
            except BalanceLookupError as error:
                if not bare_retry or error.code != "HTTP_401":
                    raise
                payload = self._fetcher(url, api_key, self.timeout_seconds, bare=True)
            amount, currency = parser(payload)
        except BalanceLookupError as error:
            return self._result(provider, supported=True, ok=False, text="查询失败",
                                error=error.code)
        except (KeyError, TypeError, ValueError, IndexError):
            return self._result(provider, supported=True, ok=False, text="查询失败",
                                error="BAD_RESPONSE")
        return self._result(
            provider, supported=True, ok=True,
            text=_format_amount(amount, currency), amount=round(amount, 4),
            currency=currency,
        )

    def _result(self, provider: str, *, supported: bool, ok: bool, text: str,
                error: str | None = None, amount: float | None = None,
                currency: str | None = None) -> dict:
        return {
            "provider": provider,
            "supported": supported,
            "ok": ok,
            "text": text,
            "amount": amount,
            "currency": currency,
            "error": error,
            "checked_at": self._clock() if supported else None,
        }
