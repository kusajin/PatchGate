package com.example.payment;

import org.junit.jupiter.api.Test;
import static org.junit.jupiter.api.Assertions.*;

/**
 * payment-v0 红→绿模板：请求值拼接 SQL（MyBatis ${} / JDBC 字符串拼接）。
 * RED  ：注入 payload（如 ' or '1'='1）改变查询语义或返回越权数据。
 * GREEN：参数绑定（#{} / PreparedStatement）后 payload 只作为普通值，不命中/不泄露。
 */
class SqlInjectionTest {

    @Test
    void injection_payload_is_inert_after_parameterization() {
        String payload = "' or '1'='1";
        // Arrange: 通过真实查询入口传入 payload
        // Act    : 查询
        // Assert : 旧代码返回异常/越权数据（红）；参数化后结果为空/精确匹配（绿）
        fail("TODO: 用真实 Mapper/Service 查询入口替换；旧代码应失败（红），修复后通过（绿）");
    }
}
