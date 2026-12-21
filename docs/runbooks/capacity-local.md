# CAP-01 và harness CAP-02 — local/test riêng

Đầu ra là fixture, bộ đo và harness control plane chạy lại được. **Không phải
chứng nhận 5/25/50 media client hoặc staging.** Nguồn: [capacity](../capacity.md),
[Q-01–08](../technical-plan.md#142-quality-scenarios). CAP-03–06 và kho thật còn riêng.

## Chạy local

Dùng Node/pnpm pin của repo, MongoDB rs0 local sẵn sàng. Không start/stop/reset
Mongo dùng chung từ harness; đọc [runbook local](local-development.md) nếu cần
chuẩn bị môi trường. Chạy riêng khi không có compiler/test khác tranh CPU.

```sh
# Từ root, tự build contracts/server rồi chạy main.js thật.
pnpm capacity:local --profile smoke --users 3 --seconds 9 --rate 2
# 5 tài khoản control, 10.000 tin lịch sử, payload ASCII 128 ký tự.
pnpm capacity:local --profile control --users 5 --seconds 45 --rate 5 --history 10000 --messageChars 128
# Burst login cùng IP; giữ limiter và báo mọi từ chối.
pnpm capacity:local --profile login-burst --users 25 --seconds 2 --history 1
# Chỉ thay cổng numeric loopback, không có URI hoặc remote target.
pnpm capacity:local --profile smoke --mongoPort 27017
```

Không nhận `--target`, URL, Mongo URI, credential file, `.env`, proxy hoặc remote.
Không có flag bỏ ACL, preflight, rate limit hoặc tăng pool để làm xanh.
Giới hạn: 2–25 actor, tối đa 180 giây dispatch, 1–20 arrival/giây, concurrency 1–32,
1–100.000 tin lịch sử, 1–4.000 ký tự ASCII/tin; tổng text seed ≤64 MiB.
Profile không tự đổi các số này. Lượt 20/60 phút cần profile nghiệm thu sau.
Setup có cancellation/deadline, kiểm giữa lô 500 document; tổng lượt có deadline
8 phút, request đã chạy drain theo timeout hữu hạn rồi cleanup.

## Entry và phạm vi thật

- Một child chạy `apps/server/dist/main.js`, app/media trên cổng loopback ngẫu nhiên.
  Parent chỉ gọi HTTP sau IPC bind có đúng run ID, tránh nhầm app khác khi tranh cổng.
- Child dùng whitelist env do harness tạo. Không đọc `.env`, credential staging,
  R2/TURN hoặc Node flags bên ngoài. Secret/khóa invitation test sinh trong RAM.
- DB `colearnia_capacity_<UUID>` mới trên rs0 loopback; từ chối DB có collection kể cả
  đúng prefix. Provision từ schema/index canonical, chỉ trong DB mới do lượt sở hữu.
- Setup user/session tổng hợp ngoài timing để đo steady state. Hai login thật được
  đo riêng; có probe đăng ký, tạo Workspace, link mời, accept cùng operation song song
  và đối soát một membership ACTIVE. Không suy fixture thành cold-login capacity.
- TEXT HTTP/socket, root/thread history, DM/event qua Socket.IO thật, ACK/event
  parse schema canonical. Giữ intent tổng hợp trong RAM trước khi gửi; đối chiếu text,
  sender, conversation/thread, ID/createdAt/commitSeq giữa ACK, event, history/catch-up
  và DB. Chat cuộc họp không có commitSeq thì không bịa sequence. DB đọc cả scope
  conversation (Workspace/kênh/session/kind/pair), attachment ngoài dự kiến là lỗi.
  Counter thread phải khớp reply theo intent đã ACK hoặc xác nhận có commit trong DB,
  không chỉ khớp các row DB. Timeout ACK không bị suy thành rollback; lỗi request
  vẫn giữ trong bộ đo và row đã commit vẫn phải đúng intent gốc.
  Báo cáo chỉ lưu số mismatch, không lưu payload hoặc ID người dùng.
  Delivery đo riêng với ACK, không dùng optimistic paint.
- DM có consumer protocol riêng cho harness, không import nội bộ web. Kiểm đúng
  subscription/scope, giữ checkpoint liên tục và xử lý `RESYNC_REQUIRED` bằng
  subscribe mới + GET `mode=catch-up` tới mốc `through` cố định. Fixture tạo DM
  mới nên checkpoint ban đầu là 0; không dùng cách này cho DM người dùng có sẵn.
  Trước lịch tải, một tin probe được gửi bằng API thật; hai consumer phải đọc bù
  tới đúng checkpoint của tin đó. `directCatchupProbe` báo hai mẫu riêng, không
  dùng làm số đo throughput. Không giả lượt đo đã resync nếu notice thực tế là 0.
  Chỉ tiến checkpoint khi đủ từng sequence liên tiếp, kể cả qua ranh giới trang;
  thiếu đầu/giữa/cuối hoặc through lùi là lỗi, không nhảy thẳng theo mốc subscribe.
  Trang tải bù dùng 30 tin như UI, tương thích reservation của budget history;
  không tự dùng limit tối đa 50 khi budget profile không đủ.
  Delivery qua tải bù vẫn tính từ lịch gửi gốc, không reset đồng hồ hoặc nới SLO.
  Report giữ `directRecovery` (notice, số lượt, số delivery phục hồi, thời gian/lỗi).
  Revoke trước ACK, history/ACK đến muộn và event của lease cũ không mở quyền lại.
  Mỗi đợt recovery tối đa 12 giây, 4 vòng, 64 trang/vòng, 128 event/256 KB đệm;
  subscribe chỉ retry `SERVER_BUSY` hữu hạn theo 100/250/500 ms. Vượt giới hạn là lỗi.
- TEXT có consumer protocol riêng cho timeline và thread: listener trước ACK,
  snapshot cửa sổ 30 tin khi mở đầu; `RESYNC_REQUIRED` tạo lease mới và tải hết
  catch-up từ checkpoint opaque đã hoàn tất tới H cố định. Không giải mã token,
  không nâng checkpoint từ live event; gap commitSeq hợp lệ vì root/thread dùng
  chung bộ đếm. Trang sai scope/H/order/cursor hoặc lượt bị hủy không nâng H.
  Revoke xóa checkpoint và chặn tự mở lại; packet/ACK/history của lượt cũ bị fence.
  Root/thread chia sẻ queue lệnh subscribe/unsubscribe trên cùng socket để không
  vượt giới hạn một ACK subscribe đang chờ của server. Queue giữ lệnh đã gửi tới
  ACK/timeout, không dùng abort để gửi chồng lệnh tiếp theo; ACK trễ phải trả lease.
  Mỗi đợt recovery tối đa 12 giây, 4 vòng, 64 trang/vòng, buffer 128 event/256 KB.
  Subscribe/history chỉ retry `SERVER_BUSY` tối đa 3 lần (100/250/500 ms), tương ứng
  retry history của web; report giữ số retry và tổng latency, không nới budget/SLO.
  `textRecovery` báo theo thứ tự actor × [timeline, thread]: notice, số trang/row
  catch-up, delivery phục hồi, lỗi và thời gian. Tải bù gộp theo ID, cho phép một
  live copy sau history của lease mới; live lặp lần nữa vẫn là duplicate.
  Ngoài timing, probe root/reply thật buộc từng consumer đọc catch-up có row;
  warm-up này chạy tuần tự, không giả burst 5 lượt đọc lớn đồng thời thành baseline.
  Recovery trong lịch tải vẫn cạnh tranh budget thật. `textCatchupProbe` không
  phải throughput hoặc bằng chứng notice tự nhiên. Không tự polling, không tự
  reconnect socket đã ngắt hay fallback snapshot sau CONFLICT trong adapter này;
  các ca đó bị ghi lỗi, không được suy thành UI thật không phục hồi hoặc mất DB.
  Mất event không có notice vẫn chặn PASS nếu chưa đối soát trước deadline delivery.
- Probe bỏ qua ACK phía client rồi retry cùng ID: kiểm existing, một bản ghi và
  CONFLICT khi đổi nội dung. Đây không phải fault WAN.
- Owner chưa grant vẫn bị chặn PRIVATE; outsider bị chặn kênh; người thứ ba không
  subscribe/nhận DM. Kiểm số tin đã ACK còn trong DB, duplicate và reply count.
- MAIN ticket/join, Everyone fanout, Host-only inbox/history theo nhịp poll client
  4 giây. Đây là probe API/socket, không đo UI/RTP. Resync revision trước leave;
  đọc riêng ACK status/cleanupPending rồi xác nhận ENDED trong DB.
- Chưa có bucket R2 test nên upload/download/Range/ảnh byte thật, quota kho và file
  metadata profile là BLOCKED. Không tạo READY file giả. Board/recording tắt trong
  profile control; không suy sang combined load.

## Bộ đo CAP-01

`COLEARNIA_CAPACITY_RUN_ID` chỉ nội bộ child; không thêm vào `.env` vận hành.
Chỉ bật khi NODE_ENV=test, HOST=127.0.0.1, UUID hợp lệ và có IPC. Production hoặc
không IPC không bật sampler/command monitoring. Không có public metrics endpoint.

Snapshot mỗi giây, tối đa 600 mẫu:

- App CPU theo % **một lõi**, RSS/heap/external bytes, event-loop lag/utilization.
- DB command duration histogram/lỗi; pool checkout duration/pending/checked-out.
  Không giữ command/query/reply/credential; monitoring chỉ bật ở profile test.
- Coordinator operations/pending và tổng wait/hold/completed/rejected; Engine/socket.
  Snapshot một giây có thể bỏ lỡ đỉnh ngắn; tổng wait/hold vẫn giữ.
- Worker CPU tích lũy userCpuMs/systemCpuMs, Router count, maxRssNativeUnits.
  Max RSS là high-water theo đơn vị native rusage, không phải live RSS bytes.
- Generator có CPU/RSS/event-loop riêng. Sample worker chậm có timeout và chỉ
  một native request còn chờ, không nhân vô hạn.

Server có monotonic/timeOrigin để đặt trên timeline local. ACK/delivery dùng
clock cùng controller; không trừ monotonic hai process/máy. Host NIC/disk, CPU
Mongo dùng chung và WebRTC RTT/jitter/loss/Consumer chưa được thu; ghi unavailable.
Manifest có SHA/dirty/fingerprint nguồn runtime-harness, OS/CPU/RAM/Node,
Mongoose/Mongo version, config/budget/limiter và payload. Không gán số đo working
tree chưa commit cho SHA nền.

## Lịch tải, ngưỡng và status

Open arrival schedule: không chờ request xong mới tính lượt kế. In-flight đầy
hoặc dispatch trễ ghi GENERATOR_SATURATED, không giảm offered rate âm thầm.
Latency từ lịch dispatch tới kết quả, giữ lỗi/timeout trong mẫu; có thêm latency
thành công, mã lỗi, HTTP status lỗi và throughput offered/dispatched/successful.

Control/smoke chia đều metadata/history/TEXT HTTP/TEXT socket/DM/thread/thread
history/DM history/Everyone; actor luân phiên. Setup/probes (gồm Host poll) tách
khỏi steady-state. Không đo UI, cold disk cache hoặc cold-start throughput.

Ngưỡng đã chấp nhận: metadata/history p95 ≤1s, login ≤2s, send ACK ≤500ms,
realtime delivery ≤1s; Host poll ≤5s báo riêng. Lỗi ≤1%/operation; sai quyền,
mất dữ liệu, duplicate commit, thiếu event và generator drop vẫn chặn.
429/503 trong workload bình thường tính lỗi. Chỉ login-burst phân loại
RATE_LIMITED/SERVER_BUSY là expected rejection và phải báo tỷ lệ chấp nhận thật.

SLO dùng `latencySloMs`: giữ thành công, lỗi bất ngờ/timeout và generator drop,
loại riêng expected rejection khỏi phân phối **và** số mẫu tối thiểu. Báo riêng
`latencyAllMs`, `latencySuccessfulMs`, `latencyExpectedRejectionMs`; bảng Markdown
hiện p95 SLO. Một login thành công chậm + nhiều 429 nhanh không thể thành SLO PASS.
Ít nhất 20 mẫu đủ điều kiện/operation mới xét p95; p99 dưới 1.000 mẫu chỉ tham khảo.
Steady-state ≥3s cần ≥90% snapshot giây dự kiến. Exit 0 của smoke chưa đủ mẫu
không phải chứng nhận capacity; luôn đọc status:

| Status               | Ý nghĩa                                                                                   |
| -------------------- | ----------------------------------------------------------------------------------------- |
| FAIL                 | Vi phạm ngưỡng/invariant, generator không giữ tải, thiếu bộ đo hoặc cleanup chưa xác nhận |
| INSUFFICIENT_SAMPLES | Luồng chạy được, mẫu chưa đủ chốt SLO                                                     |
| POLICY_OBSERVED      | Phân loại login burst, không suy số người được hỗ trợ                                     |
| PASS_CONTROL_ONLY    | Đủ mẫu và đạt ngưỡng control đúng fixture; capacityQualified luôn false                   |

25/50 cần CAP-03–05, nhiều máy/mạng, browser/RTP và tải kết hợp thật. Chạy 60 phút
không thay nghiệm thu recording 3 giờ.

## Artifact và cleanup

`test-results/capacity/run-*/` ignored, thư mục riêng; file mode 0600:

- `report.md`: bảng đọc nhanh.
- `report.json`: manifest/latency/errors/SLO/probe/invariant/explain/throughput/coverage.
- `server-metrics.jsonl` và `generator-metrics.jsonl`: time series numeric hữu hạn.

Không lưu cookie/token/password/token mời, raw body/nội dung tin/query/stderr.
Lỗi giữa chừng vẫn giữ số đo từng phần và phase; không ghi NOT_RUN thành PASS.

Disconnect socket, end phiên, đợi snapshot cleanup, SIGTERM đúng child. Chỉ timeout
mới kill child đó và đánh dấu chưa graceful. Chỉ drop DB khi đúng UUID/connection/
nonce/runId. Mất marker thì từ chối drop, không dọn theo prefix. SIGKILL hoặc crash
máy không bảo đảm finally: cần đối chiếu report/runId/marker và process trước khi
xử lý riêng, không xóa hàng loạt DB.

Unit/DB regression thuộc `pnpm check` và `pnpm test:database`. Timed benchmark không
tự chạy trên CI shared runner; unit không dùng ngưỡng latency để làm SLO giả.
