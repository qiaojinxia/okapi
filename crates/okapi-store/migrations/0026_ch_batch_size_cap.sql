-- ClickHouse 投递批次上限 500 → 5000 行：基线里的 CHECK 把 event_count 限在 500，worker 改用更大的批
-- （okapi_store::delivery::MAX_ADMIT_BATCH）后，积压一超过 500 行，整批就会因违反约束提交失败、统计投递停住。
-- 先加新约束再删旧约束，NOT VALID + VALIDATE 不在持锁期间扫表（现有行都 <= 500，必然通过）。
ALTER TABLE billing_ch_batches
    ADD CONSTRAINT billing_ch_batches_event_count_cap CHECK (event_count >= 0 AND event_count <= 5000) NOT VALID;
ALTER TABLE billing_ch_batches DROP CONSTRAINT billing_ch_batches_event_count_check;
ALTER TABLE billing_ch_batches VALIDATE CONSTRAINT billing_ch_batches_event_count_cap;
