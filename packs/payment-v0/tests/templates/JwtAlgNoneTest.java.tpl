package com.example.payment;

import org.junit.jupiter.api.Test;
import static org.junit.jupiter.api.Assertions.*;

/**
 * payment-v0 红→绿模板：JWT alg 未校验（alg=none / RS256→HS256 降级）。
 * RED  ：alg=none 或降级令牌能通过鉴权。
 * GREEN：显式校验 alg 白名单（如只允许 RS256），伪造令牌被拒绝（401）。
 */
class JwtAlgNoneTest {

    @Test
    void alg_none_token_is_rejected() {
        // Arrange: 构造 alg=none 的 JWT（或把 RS256 令牌头改为 HS256 并用公钥当 HMAC secret）
        // Act    : 调用鉴权入口
        // Assert : 旧代码通过（红）；修复后 401/拒绝（绿）
        fail("TODO: 用真实 JWT 解析/鉴权入口替换；旧代码应失败（红），修复后通过（绿）");
    }
}
