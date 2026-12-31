package com.example.payment;

import org.junit.jupiter.api.Test;
import static org.junit.jupiter.api.Assertions.*;

/**
 * payment-v0 红→绿模板：支付回调（验签 / 金额重算 / 重放）。
 * RED  ：伪造签名、篡改金额、重放同一 txid 任一被接受，或入账金额使用回调入参。
 * GREEN：全部拒绝；金额以 DB 订单为准；同一 txid 幂等只入账一次。
 */
class CallbackTamperReplayTest {

    @Test
    void callback_rejects_bad_signature_tampered_amount_and_replay() {
        // 1) 伪造签名：signature 不匹配 → 拒绝
        // 2) 篡改金额：回调 amount 与 DB 订单金额不一致 → 拒绝或按 DB 金额入账（按业务约定）
        // 3) 重放：同一 txid 第二次回调 → 幂等，不重复入账
        fail("TODO: 用真实回调入口/验签器替换；旧代码应失败（红），修复后通过（绿）");
    }
}
