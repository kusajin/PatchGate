package com.example.payment;

import org.junit.jupiter.api.Test;
import java.util.concurrent.*;
import java.util.concurrent.atomic.AtomicInteger;
import static org.junit.jupiter.api.Assertions.*;

/**
 * payment-v0 红→绿模板：余额/额度竞态（select-then-update → 超扣）。
 * RED  ：并发 N 次扣款（余额只够 1 次），旧代码出现超扣/负余额。
 * GREEN：原子 update ... where balance >= ?，只成功 1 次，其余失败，余额正确。
 * 并发测试建议：CountDownLatch 同时放行、固定线程池、断言成功次数与最终余额。
 */
class BalanceRaceTest {

    @Test
    void concurrent_deduct_never_overdraws() throws Exception {
        int threads = 16;
        int balance = 100;
        int amount = 100;
        ExecutorService pool = Executors.newFixedThreadPool(threads);
        CountDownLatch start = new CountDownLatch(1);
        CountDownLatch done = new CountDownLatch(threads);
        AtomicInteger success = new AtomicInteger();
        // Arrange: 初始化账户余额 balance
        // Act    : threads 个线程同时扣款 amount
        // Assert : success == 1，余额 == 0，绝不出现负余额
        fail("TODO: 接入真实扣款 Service；旧代码应出现超扣（红），修复后通过（绿）");
    }
}
