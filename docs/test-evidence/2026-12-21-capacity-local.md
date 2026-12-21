# CAP-01 và harness CAP-02 — kiểm local ngày 21/12/2026

## Lưu ý sau review trước commit

Review đã tái hiện ba lỗi trong harness cũ: payload/thread sai vẫn PASS, checkpoint
DM vượt sequence thiếu và expected rejection làm lệch mẫu/SLO. Vì vậy các status
PASS cũ bên dưới chỉ là đầu ra lịch sử của phiên bản đó, **không dùng để xác nhận
harness hiện hành hoặc tính đúng payload**. Chi tiết bản sửa và kiểm lại được bổ
sung ở cuối file; giữ toàn bộ artifact FAIL và fault injection cũ.

## Snapshot lịch sử trước review — kết luận và phạm vi

Snapshot trước review đã bổ sung catch-up DM và gỡ lỗi import/typecheck;
review sau đó tìm thấy ba lỗi nêu trên.
Lượt `run-i9dYz2` đạt **PASS_CONTROL_ONLY**; `capacityQualified=false`.
Đây là số đo API/Socket.IO/control plane, chưa chứng minh 5 browser có RTP,
25/50 participant, staging hoặc tải kết hợp. Các báo cáo FAIL cũ vẫn giữ.

Đã áp dụng skill `performance-engineer`: đo trước, phân biệt baseline/probe,
ghi cả lỗi và giới hạn; không tăng budget hoặc tắt guard để đạt ngưỡng.

Nguồn: [capacity](../capacity.md), [contract DIRECT](../contracts/README.md#hội-thoại-direct-scrum-112),
[runbook](../runbooks/capacity-local.md). Chưa commit/push/PR/deploy; không truy cập staging.

## Snapshot và môi trường

- Nhánh `feature/capacity-local-harness`; nền `e3b6a723517022b77017e6783d868994919c9d5d`, working tree dirty.
- Fingerprint SHA-256 runtime/harness/contracts tại lượt đo:
  `761e85cfc4274b31f3f642d384528027b792289ab6dc99bab23e7808c31d24c0`.
  Không gán các thay đổi chưa commit cho SHA nền.
- Apple M5, macOS arm64, 10 logical CPU, RAM 16 GiB; Node 26.15.1, pnpm 11.5.2,
  Mongoose 9.13.6, MongoDB Docker 8.0.16/rs0.
- Một app child và một mediasoup worker local; generator và Mongo chia sẻ máy.
  Không Nginx/TLS/TURN/R2; không browser/RTP.
- App bind loopback/cổng ngẫu nhiên; DB UUID mới với nonce/runId sở hữu.
  Không đọc env hoặc dữ liệu staging, không reset/seed/migrate DB người dùng.

## Phần được bổ sung

- Client DM test độc lập nội bộ web, dùng schema canonical: fence subscription/scope,
  checkpoint liên tục, subscribe mới và catch-up tới through cố định.
- Có retry/timeout/buffer/page hữu hạn, cancellation và cleanup ACK/history đến muộn;
  revoke trước ACK không mở lại quyền. Delivery từ tải bù giữ thời điểm gửi gốc.
- Probe tạo một tin DM bằng API trước lịch tải; cả hai consumer phải đọc bù đúng
  checkpoint. 2/2 probe thật đạt, khoảng 9.49–12.28 ms.
- Lượt này không có RESYNC_REQUIRED tự nhiên: không tuyên bố đã tái hiện và chữa
  lỗi tự ngắt socket hoặc mọi nhánh resync trên browser. Các race/resync/revoke/
  trang lỗi được kiểm bằng unit có port tổng hợp, không gọi đó là browser/DB thật.
- Báo cáo giữ failed probe, lỗi recovery, generator drops và kết quả đối soát đã
  có khi leave thất bại. Cleanup server chỉ xác nhận sạch khi child thoát 0 đúng
  lúc close, không coi crash/kill là graceful.

## Kiểm tự động

- `pnpm check`: **PASS**, gồm harness guard56, format, lint, typecheck toàn repo,
  **1938 tests passed / 2 skipped**, build contracts/server/web.
  Cảnh báo canvas JSDOM và bundle web >500kB hiện hành vẫn được giữ; không
  thêm dependency/ignore hoặc nâng ngưỡng để che chúng.
- `git diff --check`: PASS.

- Regression gần thay đổi: **31/31 passed**, gồm catch-up nhiều trang, checkpoint,
  event/lease cũ, revoke trước ACK, history/ACK đến muộn, cancel/disconnect, retry
  hữu hạn, cursor/scope sai, dedupe và page size tương thích UI.
- `pnpm test:database`: **507 passed, 30 skipped** (52 files passed, 7 skipped).
  Fixture guard kiểm DB có sẵn, nonce bị đổi, cancellation và cleanup idempotent.
- `pnpm media:smoke`: PASS native worker/Router Opus/VP8.
  Không thay kiểm browser/isolation/TURN.
- Các ca skip không được coi là đã kiểm. Lượt kiểm sandbox đầu bị `listen EPERM`;
  sau đó chạy lại với quyền bind loopback, không sửa test/ignore để làm xanh.

## Lượt đo có probe catch-up

Lệnh thực:

```sh
pnpm capacity:local --profile control --users 5 --seconds 45 --rate 5 --history 10000 --messageChars 128
```

5 actor control + outsider tổng hợp; 10.000 root messages; ASCII 128 ký tự/tin.
5 arrival/giây cho 9 thao tác chính luân phiên; probe/setup và RPC recovery bổ sung
không tính vào throughput primary. Session warm được tạo ngoài timing; không suy
sang cold-login capacity.

- 225 requested, 225 dispatched, 0 drop/abort; ~45 giây, ~5 thao tác chính/s.
- 0 lỗi workload; 0 confirmedMissing/duplicateCommitted/unconfirmedCommitted,
  0 replyCountMismatch/duplicateEvents/missingDeliveryEvents/forbiddenEvents,
  0 protocol/recovery/replay/negative failures.
  Đối soát durable message áp cho TEXT/DM/thread; không gọi đây là kiểm toàn bộ
  tính bền của mọi loại dữ liệu.
- MAIN end: ACK completed, cleanupPending=false, DB ENDED confirmed.
- Cuối lượt: socket/Router/coordinator pending/operations đều 0 ở snapshot cuối.
  App child thoát sạch và DB UUID được drop đúng ownership; không suy snapshot
  này thành kiểm 20 vòng leave/join hoặc leak soak.
- Telemetry: 53 server samples, 45 steady samples; đáp ứng gate >=90%.
  Expected floor từ 44999.63 ms là 44; report giữ elapsed thực, không làm tròn
  con số này thành số mẫu thiếu.
- History explain: returned20, docsExamined20, keysExamined20, execution2 ms.
- Host inbox poll: 1 mẫu ~4.112s; login 2 mẫu ~34.88–54.31ms.
  Chưa đủ 20 mẫu để chốt p95 cho các probe này; không gộp thành SLO PASS thống kê.
- p99 mỗi operation còn ít mẫu (<1000), chỉ tham khảo.

| Operation       | Mẫu |  OK | Lỗi | p95 all ms | Ngưỡng ms | SLO  |
| --------------- | --: | --: | --: | ---------: | --------: | ---- |
| metadata        |  25 |  25 |   0 |      24.88 |      1000 | PASS |
| history         |  25 |  25 |   0 |      25.55 |      1000 | PASS |
| textHttp        |  25 |  25 |   0 |      53.51 |       500 | PASS |
| textDelivery    | 200 | 200 |   0 |      83.72 |      1000 | PASS |
| textSocket      |  25 |  25 |   0 |      35.61 |       500 | PASS |
| direct          |  25 |  25 |   0 |      37.07 |       500 | PASS |
| directDelivery  |  25 |  25 |   0 |      47.15 |      1000 | PASS |
| thread          |  25 |  25 |   0 |      87.72 |       500 | PASS |
| threadDelivery  | 100 | 100 |   0 |     132.29 |      1000 | PASS |
| threadHistory   |  25 |  25 |   0 |      22.64 |      1000 | PASS |
| dmHistory       |  25 |  25 |   0 |      22.36 |      1000 | PASS |
| meetingEveryone |  25 |  25 |   0 |      92.89 |       500 | PASS |
| meetingDelivery | 100 | 100 |   0 |     118.64 |      1000 | PASS |

Sampling toàn lượt (gồm bootstrap/probe; 1 giây/mẫu, không đại diện đỉnh tức thời):
app CPU tối đa ~101.13% một lõi, RSS ~227.55 MiB; max của event-loop p95 ~21.79ms
(resolution20ms); DB checked-out tối đa4/pending1, coordinator pending1;
generator CPU tối đa ~24.32% một lõi. Không suy thành 100% CPU host hoặc headroom
EC2. CPU Mongo/NIC/disk/RTP và live RSS worker chưa thu được.

Artifact local ignored, file mode0600:
[report.md](../../test-results/capacity/run-i9dYz2/report.md),
[report.json](../../test-results/capacity/run-i9dYz2/report.json),
[server metrics](../../test-results/capacity/run-i9dYz2/server-metrics.jsonl),
[generator metrics](../../test-results/capacity/run-i9dYz2/generator-metrics.jsonl).
Link artifact chỉ dùng ở checkout còn giữ file; bảng trên giữ tóm tắt khi chia sẻ.

## Các FAIL giữ nguyên và giới hạn còn lại

- `run-01BGCC`: socket/ACK/delivery timeout, generator drop và leave FORBIDDEN.
  Chưa chốt nguyên nhân; lượt pass mới không chứng minh lỗi đã được chữa tận gốc.
- `run-IQASIz`: ACK đủ nhưng thiếu 9/25 DM event, harness lúc đó chưa tải bù.
  Không suy thành mất dữ liệu DB; không dùng lượt này làm capacity pass.
- `run-d5Tdbl`: control-only pass trước khi thêm probe, nhưng không có resync/catch-up
  dữ liệu thật; không dùng riêng lượt này để xác nhận nhánh tải bù.
- `run-OmLF4W`: probe bắt SERVER_BUSY vì harness yêu cầu 50 tin/trang, reservation
  ~4.19 MiB vượt budget history4 MiB. Đã đổi sang 30 như UI, thêm regression và
  chạy lại endpoint thật. Không tăng budget server; FAIL cũ vẫn giữ.
- `run-NEvKDm`: burst25 login một IP, 3 OK +15 RATE_LIMITED/429
  +7 DEPENDENCY_UNAVAILABLE/503, status FAIL. Không chạy lại hoặc phân loại lại
  để làm xanh trong lượt này; còn cần điều tra/phân biệt overload/dependency.
- Upload/download/Range/ảnh byte thật và quota kho **BLOCKED** do thiếu bucket R2
  local/test riêng. Không tạo READY file hoặc chứng nhận kho giả.
- CAP-03–06, browser/RTP, forced TURN/hai mạng, 25/50, tải kết hợp, reconnect/fault
  và soak chưa chạy. Không kiểm sức tải staging/production.

Lệnh và mô tả workload ở [runbook](../runbooks/capacity-local.md). Bước sau là review
harness và giải quyết các finding còn mở trước gate tải cao; chỉ commit/push hoặc
chạy staging khi có chỉ thị tương ứng.

## Bản sửa sau review — ba finding đã xử lý, control hiện chưa đạt

### Thay đổi và regression

1. `message-integrity.ts` chụp intent trước transport, giữ payload tổng hợp trong RAM.
   Đối chiếu sender/text/Workspace/conversation/kênh/root/session/kind/pair phù hợp
   từng wire/DB; ACK, event, history/catch-up và DB phải khớp ID/createdAt/commitSeq.
   Meeting chat không có commitSeq thì không bịa sequence. Unexpected image/attachment
   trên wire bị từ chối; row DB phải có attachmentIds rỗng và không có image.
   DB đọc cả conversation scope, không chỉ project clientMessageId. Thread count so
   với root trong intent đã ACK hoặc có commit được xác nhận, không lấy row sai làm
   kỳ vọng. Timeout ACK không bị suy thành rollback; request error vẫn trong bộ đo.
   Intent thiếu, bị mutation đổi object, ACK sai client ID và payload DB/history
   riêng lẻ đều có regression. Report chỉ lưu số mismatch, không payload/credential.
2. DM catch-up yêu cầu từng sequence liên tiếp, kể cả qua ranh giới trang; không
   nhảy checkpoint theo through. Thiếu đầu/giữa/cuối hoặc mốc through lùi bị chặn.
   Test gap đầu/trong trang/qua trang/thiếu through xác nhận blocked, không live.
3. SLO và tối thiểu 20 mẫu dùng `latencySloMs`, giữ ok/error/timeout/drop. Expected
   rejection có count/distribution riêng và không làm tăng cỡ mẫu SLO. All/successful
   distribution vẫn giữ; Markdown dùng p95 SLO. Regression 19 expected429 nhanh +
   1 success6000ms trả INSUFFICIENT_SAMPLES; 20 eligible chậm trả FAIL. Error/timeout/
   generator drop không bị loại để làm xanh. Burst vẫn không chứng nhận capacity.

Lệnh kiểm trên bản sửa cuối:

```sh
pnpm check
pnpm exec vitest run apps/server/scripts/capacity/harness.test.ts apps/server/scripts/capacity/direct-consumer.test.ts apps/server/scripts/capacity/message-integrity.test.ts apps/server/src/lib/capacity-telemetry.test.ts
```

- `pnpm check` PASS: 180 test files, **1960 tests passed / 2 skipped**; guards56,
  format/lint/typecheck/build đều đạt. Log local:
  `/tmp/colearnia-capacity-three-fixes-final-check.log`.
- Regression tập trung cuối: **53/53 passed**.
- `git diff --check` và ESLint harness cuối PASS.
- Không đổi schema/provider/media runtime trong lượt sửa ba finding này; kết quả
  DB suite/native smoke ở snapshot lịch sử bên trên không được gọi là lượt chạy mới.
- Kiểm API/socket/DB thật qua control và negative run bên dưới. Không staging.

### Control thật — giữ cả hai FAIL, không dùng PASS cũ thay thế

Cả hai lượt dùng 5 actor, 45s, 5 arrivals/s, history10000, payload128 và budget/ACL
không thay đổi. Không có compiler/test chạy song song timed workload.

- `run-qq2r2d`: FAIL, actor1 bị `io server disconnect` khoảng 11.304s từ đầu setup;
  ACK_TIMEOUT lúc leave, 159 missing delivery, 100 generator drops. Payload/DB
  mismatch0, confirmedMissing0/duplicateCommitted0. Một DM consumer bị disconnect;
  consumer kia có một RESYNC_REQUIRED và phục hồi một delivery. Lượt này trước
  bổ sung regression commit chưa rõ và snapshot copy cuối; không là số đo nguồn cuối.
- `run-EeDJ0I`: **FAIL trên bản sửa cuối**, fingerprint
  `7ffe8d11e4fb50b6208a21952fa96e3709dc757493dea7059e1522340eb6396e`.
  225/225 scheduled, 0 drop/abort; elapsed48.802s gồm drain. ACK mọi loại25/25 OK,
  TEXT delivery120/200 OK, **80 DELIVERY_TIMEOUT**. Không socket disconnect, không
  DM recovery/protocol/ACL/replay failures. Payload mismatch0, DB mismatch0,
  confirmedMissing0/duplicateCommitted0/unconfirmedCommitted0/replyCountMismatch=false.
  MAIN end completed/cleanupPending=false, DB ENDED confirmed.
  Telemetry complete (49 steady, expected floor48); socket/Router/pending cuối0.
- Cả hai: server và DB UUID cleanup=true. Không quy thiếu live event thành mất
  dữ liệu DB hoặc chốt nguyên nhân server. Harness TEXT hiện chỉ nghe event, chưa
  thực hiện TEXT catch-up khi conversation.invalidated/RESYNC_REQUIRED; đây là
  giới hạn consumer cần đối soát trước khi gán lỗi delivery cho sản phẩm. Không
  có evidence notice TEXT của hai lượt trên để khẳng định đây là nguyên nhân.
- Không retry thêm chỉ để lấy màu xanh. **Chưa đủ chốt CAP-02 positive control đạt
  hoặc sức tải/runtime ổn định.** Ba lỗi correctness của review đã có regression;
  còn phải điều tra disconnect/TEXT delivery và kiểm nhánh invalidation của consumer.

Artifact local: `test-results/capacity/run-qq2r2d/` và `run-EeDJ0I/`.
Log: `/tmp/colearnia-capacity-three-fixes-control.log` và
`/tmp/colearnia-capacity-three-fixes-final-control.log`.

### Negative validation thật — harness phát hiện đủ năm fault

Ngoài unit, chạy app entry/socket/Mongo thật trong DB UUID mới; một script review
local ignored chỉ sửa transport của payload tổng hợp. Không sửa source server,
không credential/data người dùng. Script giữ sidecar FAULT-INJECTION, tách tên
artifact khỏi run-*; không phải capacity baseline.

- `review-fixed-fault-run-XkQuBR`: 5 actor, 12s, 3 arrivals/s, history10000.
- Cố tình đổi text của đúng một TEXT HTTP, TEXT socket, DM và Everyone; bỏ root
  của đúng một reply thread. Sidecar đếm mỗi loại1.
- Cả năm ACK path ghi MESSAGE_RECEIPT_MISMATCH, report **FAIL**.
  messagePayloadMismatches33 (có nhiều observer/history đọc cùng fault),
  databasePayloadMismatches5, replyCountMismatch=true. confirmedMissing0,
  duplicateCommitted0; không gán số mismatch33 thành33 message bị hỏng.
- Có17 delivery timeout do consumer từ chối fault; không lấy timing của fault
  run làm performance baseline. Server/DB cleanup=true, MAIN end confirmed.
- Assertion đọc lại artifact xác nhận FAIL do payload/DB/thread invariants, không
  chỉ do thiếu mẫu. Negative validation PASS nghĩa là **harness từ chối dữ liệu sai**,
  không đổi report FAIL thành kết quả chịu tải PASS.

Artifact: `test-results/capacity/review-fixed-fault-run-XkQuBR/`;
script: `test-results/capacity/review-fixed-payload-fault.mjs`;
log: `/tmp/colearnia-capacity-three-fixes-fault.log` (đều local ignored).

R2 thật, browser/RTP/TURN, 25/50 và tải kết hợp/soak vẫn chưa kiểm. Chưa commit,
push, PR hay truy cập staging trong lượt này. Bước trước commit: review lại thay đổi
và xử lý/đối soát điểm mở delivery nêu trên; không công bố CAP-02 PASS từ số liệu cũ.

## Tiếp tục điều tra TEXT invalidation/catch-up

Phạm vi vẫn chỉ local/test UUID riêng, chưa commit/push và không đụng staging.
Giữ nguyên admission, ACL, limiter, pool và ngưỡng đã chốt.

### Chẩn đoán trước bản sửa TEXT

- Lượt đọc thụ động `run-wKIvLy` dùng cùng 5 actor / 45 giây / 5 arrival/s /
  10.000 history / 128 ký tự. Không sửa packet hay dữ liệu. Sidecar
  `TEXT-NOTICES.json` chỉ chứa actor index, thời gian và enum reason, không giữ
  subscriptionId/token/body. **PASS_CONTROL_ONLY**, TEXT 200/200, thread 100/100,
  DM 25/25, Everyone 100/100; không notice TEXT hay socket disconnect.
  Cleanup server/DB true. Lượt này không tái hiện lỗi 80 delivery thiếu trước đó,
  nên không đủ bằng chứng quy toàn bộ lỗi cũ cho invalidation.
- Đối chiếu contract TEXT, web consumer và server: server có thể đóng lease với
  `RESYNC_REQUIRED` nếu fanout chồng lên lease đang giao tin hoặc lượt không còn
  hợp lệ. Harness trước đó không có listener cho notice này và không tải bù.
  Đây là thiếu sót xác nhận được của harness; chưa chứng minh nguyên nhân từng
  event thiếu trong `run-EeDJ0I` vì lượt cũ chưa ghi notice.

### Thay đổi harness TEXT

- Consumer độc lập dùng contract canonical cho timeline/thread, không import web.
  Snapshot đầu 30 tin, sau đó subscribe mới với L opaque đã hoàn tất và tải đủ
  catch-up tới H cố định. Kiểm scope, subscription, mode/H, thứ tự tăng và cursor;
  không yêu cầu commitSeq liên tiếp vì root/thread dùng chung counter.
- Không tiến checkpoint từ event. Buffer trước ACK/đang đọc được giới hạn; revoke
  trước ACK thắng, history/ACK trễ không mở lại quyền; deadline không được để
  consumer kẹt syncing mà không ghi lỗi. Lệnh subscribe/unsubscribe cùng socket
  đi qua queue giữ ACK hữu hạn, tránh gửi chồng hai subscribe.
- `textRecovery` và invariant `textRecoveryFailures` hiện trong cả report thường
  lẫn report lỗi từng phần. Số retry SERVER_BUSY được giữ lại; history retry hữu
  hạn 100/250/500 ms như web, không đổi budget hoặc reset delivery clock.
  Tải bù không thêm mẫu trùng; history của lease mới cho phép đúng một live copy
  tiếp theo, live lặp lần nữa vẫn bị phát hiện.
- Probe root/reply tổng hợp thật ngoài timing buộc các consumer tải bù có row;
  đối soát cả ACK/history/DB và reply counter bằng intent gốc.
- Lượt đầu với probe mới `run-TgYJWr` **FAIL ở SETUP**, chưa chạy timed workload:
  5 catch-up probe chạy đồng thời vấp SERVER_BUSY của budget history; không có
  disconnect, cleanup server/DB true. Sửa warm-up chạy tuần tự. Recovery xảy ra
  trong timed workload vẫn cạnh tranh budget thật, không serialize toàn bộ actor.

### Kiểm tra mã

- Regression gần thay đổi: **71 passed / 5 files**, gồm snapshot/catch-up thật qua
  HTTP adapter giả lập transport, fixed L/H, gap TEXT hợp lệ, phân trang sai,
  revoke/ACK/history trễ, cancellation/deadline, retry/buffer bound, queue lệnh
  và chống đếm trùng qua lease. Đây là unit, không phải bằng chứng DB/browser.
- `pnpm check` đạt tại bản trước regression deadline cuối: **1.977 passed,
  2 skipped / 181 files**, guards 56 pass; format/lint/types/build đạt. Log
  `/tmp/colearnia-capacity-text-recovery-check.log`. Sau bổ sung deadline guard,
  cả 71 regression, server typecheck và eslint harness đạt lại.
- Cảnh báo JSDOM canvas và bundle web >500 kB có sẵn vẫn giữ. Không giảm test,
  ignore hoặc thay cổng kiểm để làm xanh.

Kết quả timed run và fault-recovery ở phần tiếp theo; không dùng chẩn đoán PASS
cũ để thay kiểm working tree mới.

### CAP-02 sau sửa TEXT — `run-dAppgZ`

- Cùng profile 5 actor / 45 giây / 5 arrival/s / 10.000 history / 128 ký tự.
  Fingerprint runtime/harness working tree:
  `defc23352edf4c0ac0f01b7e5519d7eb527d4c11bcb04b86b92a81bb263e4898`.
- **PASS_CONTROL_ONLY**, `capacityQualified=false`; 225/225 arrival, 0 dropped,
  0 aborted, elapsed dispatch/drain 45.001 giây. Từng operation chính 25/25 OK.
- TEXT 200/200 delivery, thread 100/100, DM 25/25, Everyone 100/100. p95 lần lượt
  **67,95 / 97,55 / 40,52 / 63,53 ms**; ngưỡng delivery vẫn 1.000 ms.
  p95 TEXT HTTP ACK 39,74 ms, socket ACK 32,54 ms, thread ACK 41,29 ms.
- 10/10 probe TEXT catch-up thực đạt; mỗi consumer root/thread đọc một row mới
  bằng HTTP catch-up từ checkpoint ban đầu. DM probe 2/2 đạt. Các probe này ngoài
  timing và không đủ để suy throughput hoặc p95 riêng của recovery.
- 0 notice resync/revoke tự nhiên, 0 recovery error/retry, 0 disconnect. Vì không
  có notice tự nhiên, chưa dùng lượt này để khẳng định đã tìm được nguyên nhân
  lịch sử 80 event thiếu; cần xem thêm ca fault có gắn nhãn ở dưới.
- ACK/event/history/DB đúng intent; 0 payload mismatch, confirmed missing,
  duplicate commit/event, forbidden event, protocol error hay reply count lệch.
  MAIN end completed và DB ENDED xác nhận. 45/45 steady telemetry sample.
- Cuối lượt socket/Engine/router/coordinator operations/keys/pending đều 0;
  cleanup server và DB đều true. Không compiler/test khác chạy cùng timed run.
- Artifact ignored: `test-results/capacity/run-dAppgZ/{report.json,report.md,
server-metrics.jsonl,generator-metrics.jsonl}`. Log
  `/tmp/colearnia-capacity-text-recovery-final-control.log`.

### Fault recovery riêng — `review-text-recovery-run-tU1egJ`

- Script review ignored bỏ đúng **một packet live TEXT** của người nhận (khác
  sender), thay bằng một notice `RESYNC_REQUIRED` cùng subscriptionId server đã
  cấp. Chỉ dữ liệu tổng hợp local; không sửa server, DB hay bypass quyền.
  Cookie tổng hợp chỉ dùng đối chiếu trong RAM, không ghi vào sidecar/report.
- Đây là **fault ở client được chủ động tạo**, không phải bằng chứng server tự
  phát notice đó. Script/sidecar `FAULT-INJECTION.json` ghi rõ khác baseline.
  Lượt ngắn 12 giây / 3 arrival/s không đủ mẫu: report giữ đúng
  **INSUFFICIENT_SAMPLES**, không nâng thành PASS capacity.
- Actor index 1, timeline: 1 resync notice, 1 delivery được phục hồi, 0 lỗi/retry;
  lượt subscribe + catch-up mất tối đa 28,52 ms. Delivery vẫn đo từ lịch gửi gốc,
  không reset đồng hồ lúc tải bù. 32/32 TEXT delivery, không duplicate/missing;
  thread 16/16, DM 4/4, Everyone 16/16.
- Toàn bộ invariant bằng 0/false, MAIN ENDED xác nhận, cleanup server/DB true.
  Assertion kiểm cả số packet/notice bị giả lập, đúng một recovery, status thiếu
  mẫu, invariant/cleanup và fingerprint trùng `run-dAppgZ` đều đạt.
- Log `/tmp/colearnia-capacity-text-recovery-fault.log`; artifact ignored
  `test-results/capacity/review-text-recovery-run-tU1egJ/`.

### Kết luận giới hạn sau điều tra

Đã xử lý thiếu nhánh invalidation/catch-up của harness TEXT và kiểm recovery
thực qua app/API/socket/Mongo trên local riêng. Lượt control mới nhận đủ delivery
và đạt ngưỡng của profile. **Chưa xác nhận nguyên nhân từng event thiếu trong
lượt lịch sử `run-EeDJ0I`**: không tái hiện trong lượt đọc notice thụ động và lượt
control mới; không đổi FAIL cũ thành PASS hoặc quy thành mất dữ liệu server.
Report mới giữ notice/recovery/error để đối soát nếu còn tái hiện.

R2 byte thật, browser/RTP/TURN, nhiều mạng, 25/50 người, tải kết hợp và soak vẫn
chưa được chứng minh bởi CAP-01/02. Không chạy lại login-burst vì thay đổi này
không sửa đường login; kết quả 503 lịch sử vẫn là điểm mở riêng.
Chưa commit/push/PR, không SSH/deploy hoặc sửa staging.

Cổng cuối trên source đã chạy control/fault: `pnpm check` **PASS**,
**1.978 passed, 2 skipped / 181 files**, guards **56 passed**;
format/lint/typecheck/build đạt. Log
`/tmp/colearnia-capacity-text-recovery-final-check.log`.
Không chạy lại toàn bộ DB suite hoặc native media smoke trong lượt sửa consumer
TEXT này; các lượt control/fault nói trên có app/API/socket/Mongo thật riêng.

## Kiểm bổ sung khi chuẩn bị commit/PR

- Đã đối soát `origin/main` tại `8f81e5a` (SEC-01–04/#240 đã merge): tree nền
  giống `e3b6a72` đã đo, chỉ khác lịch sử squash. Việc căn lại base không đổi nội
  dung runtime/harness hoặc gán lại SHA mới cho artifact working tree cũ.
- DB regression fixture chạy lại: `pnpm exec vitest run --config
vitest.database.config.ts apps/server/test/capacity-fixture.integration.ts`:
  **3 passed / 1 file**, MongoDB rs0 loopback, chỉ DB UUID được test sở hữu.
  Kiểm bảo toàn DB đã tồn tại, nonce cleanup và cancellation. Log
  `/tmp/colearnia-capacity-precommit-db.log`.
- `pnpm media:smoke` chạy lại **PASS** native worker/Router Opus/VP8. Lần gọi đầu
  bị sandbox chặn pipe IPC của tsx; chạy lại với quyền local phù hợp thành công,
  không đổi code/config hoặc bỏ kiểm. Log `/tmp/colearnia-capacity-precommit-media.log`.
  Đây vẫn không là browser/RTP/TURN hoặc group isolation evidence.
- Các kiểm bổ sung không chạy đồng thời với timed benchmark; chưa chạy tải hoặc
  deploy staging. Kết quả CI/merge được ghi ở PR, không sửa snapshot FAIL lịch sử.
