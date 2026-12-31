@echo off
REM 一键运行 PatchGate 多模型交叉验证（Windows CMD）
REM 用法：scripts\cross.cmd [--spec <file>] [--strict] [--json] ...
node "%~dp0cross.js" %*
exit /b %ERRORLEVEL%
