#!/bin/sh
set -eu
exec "${ALAS_PYTHON:-python3}" "$(dirname "$0")/launcher.py" "$@"
