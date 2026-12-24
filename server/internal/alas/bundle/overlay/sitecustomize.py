"""Opt in only for the interpreter launched by the local deployment helper."""
import os

if os.environ.get("SCRCPYGATE_ALAS_CONFIG"):
    from scrcpygate_runtime import install

    install(os.environ["SCRCPYGATE_ALAS_CONFIG"])
