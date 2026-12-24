"""Tests for the CORS configuration built from the environment.

M1: never combine wildcard origins with allow_credentials, and require an
explicit allowlist in production.
"""

import pytest

# Import main up front: its module-level load_dotenv(override=True) bakes the
# .env values in, after which each test monkeypatches the env and the CORS
# builder is called fresh (it reads the environment at call time).
from main import _build_cors_config


def _config_with(monkeypatch, allowed_origins="", env="development"):
    monkeypatch.setenv("ALLOWED_ORIGINS", allowed_origins)
    monkeypatch.setenv("ENV", env)
    return _build_cors_config()


def test_dev_default_uses_wildcard_without_credentials(monkeypatch):
    config = _config_with(monkeypatch)
    assert config["allow_origins"] == ["*"]
    assert config["allow_credentials"] is False


def test_allowlist_enables_credentials(monkeypatch):
    config = _config_with(
        monkeypatch,
        allowed_origins="http://localhost:5173, https://app.example.com",
        env="production",
    )
    assert config["allow_origins"] == ["http://localhost:5173", "https://app.example.com"]
    assert config["allow_credentials"] is True


def test_empty_allowlist_falls_back_to_wildcard_without_credentials(monkeypatch):
    config = _config_with(monkeypatch, allowed_origins="  ,  ")
    assert config["allow_origins"] == ["*"]
    assert config["allow_credentials"] is False


def test_production_without_allowlist_fails_startup(monkeypatch):
    with pytest.raises(RuntimeError, match="ALLOWED_ORIGINS"):
        _config_with(monkeypatch, env="production")


def test_production_with_wildcard_is_allowed_but_reports_warning(monkeypatch, capsys):
    config = _config_with(monkeypatch, allowed_origins="*", env="production")
    assert config["allow_origins"] == ["*"]
    assert config["allow_credentials"] is False
    assert "WARNING" in capsys.readouterr().out