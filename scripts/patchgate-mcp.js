#!/usr/bin/env node
'use strict';
// MCP stdio 入口：在 MCP 客户端配置中注册本脚本即可让 AI 代理调用 PatchGate 自检。
const { startStdioServer } = require('../src/patchgate/mcp');
startStdioServer();
