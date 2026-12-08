# Playbook 音频升级与本地撤权

Playbook 可以保存可选的 `audio_escalation`。未提供该块时，原有 `audio_passthrough` 和分段上限按旧规则解析。设置了块时，模式默认为 `off`，T2 默认为 `present`，分段上限默认 8 秒并受已有上限约束。比例默认 15%，第 8 个会话当日查询起核算，每会话默认最多 8 次、每 UTC 日最多 32 次，默认冷却为 0 毫秒。存盘规格单独计算 `snapshotHash`。

在支持 `node:sqlite` 的 Node 中，将显式绝对路径创建的 `AudioRouteLedger` 交给 `PlaybookEngine`。通过 `routeAudio(playbookId, { session_id, root_source_id, t1, loadWav, speechFeatures })` 运行本地判定。调用方提供 T1 结果和同步本地 WAV 加载函数。获准后返回路由事件编号和摘要，可用同一引擎的 `readAudio(root, digest)` 读取缓存。普通查询不会自动向服务发送 WAV。

`present` 验证 PCM16、正时长和 RMS 门槛，不读取 ASR。默认阈值为 −35 dBFS。`nonspeech` 默认使用 −25 dBFS，并要求调用方已有的非语音能量比例 ≥0.60、VAD 比例 ≤0.15、ASR 字符数 ≤8。缺失这些预计算特征时拒绝升级。每个 Playbook 的比例分母按会话与 UTC 日计数，会话次数和冷却跨 UTC 日累计，每日次数跨会话累计。

`cleanupTaintedPlaybooks` 在同一 SQLite 事务中删除缓存 BLOB、清空路由行的摘要和分区字段、记录来源撤权及规则墓碑。SQLite 使用 `secure_delete`，会话与日累计预算继续生效。撤权仅清理路由器持有的缓存，原始素材仍由其原有生命周期管理。通过 `playbookEngine` 注入同一实例的采集工具也会拒绝已撤权来源的音频证据。历史规格保持原哈希，读取或回滚时屏蔽已经撤回的规则。
