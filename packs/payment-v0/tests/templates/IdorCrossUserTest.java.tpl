package com.example.payment;

import org.junit.jupiter.api.Test;
import static org.junit.jupiter.api.Assertions.*;

/**
 * payment-v0 红→绿模板：IDOR 跨用户访问。
 * RED  ：旧代码用请求里的 id 直接查询/更新，用户 A 能拿到用户 B 的数据（200 + B 的数据）。
 * GREEN：修复后过滤条件来自认证上下文（userId/tenantId），返回 403/404 且不泄露数据。
 * 注意：把 <UserA>/<UserB> 替换为真实测试夹具；不要 mock 掉越权路径。
 */
class IdorCrossUserTest {

    @Test
    void userA_cannot_read_userB_resource_by_request_id() {
        // Arrange: 以用户 A 身份登录，构造用户 B 的资源 id（来自请求参数）
        // Act    : 调用查询/更新接口（id = userB 的资源 id）
        // Assert : RED 时这里会拿到 B 的数据；GREEN 时应为 403/404 或空
        fail("TODO: 用真实 Controller/Service 替换；旧代码应失败（红），修复后通过（绿）");
    }
}
