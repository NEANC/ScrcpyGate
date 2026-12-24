@echo off
if not defined ALAS_PYTHON set "ALAS_PYTHON=python"
"%ALAS_PYTHON%" "%~dp0launcher.py" %*
exit /b %ERRORLEVEL%
