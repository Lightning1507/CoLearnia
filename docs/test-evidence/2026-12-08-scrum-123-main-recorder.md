# SCRUM-123 — recorder MAIN ứng dụng

## Bổ sung sau review PR #216

Kiểm ngày 08/12/2026, khoảng 22:26–22:35 Asia/Bangkok (+07), working tree trên `ede21b1`, chưa commit/push/deploy bản sửa. Manifest và image production bên dưới là bằng chứng trước review, không đại diện bản sửa này. Các lượt Linux dùng image integration đã ghi dưới đây, bind source hiện tại read-only.

- Hai regression mới đã fail trên code trước sửa: `captureReady` commit rồi mất ACK giữ revision cũ; một lượt snapshot BUSY làm discard bản ghi.
- Sau sửa: unit recorder 24/24; Mongo runtime/recovery 11/11; entry native Linux 5/5; Python teardown/marker 27/27; `pnpm media:smoke` đạt. Typecheck server và eslint các file TS thay đổi đạt.
- `pnpm check` trong Linux integration đạt đầy đủ format/lint/typecheck, 1.652 tests / 142 files và build contracts/server/web. Web giữ cảnh báo chunk >500 kB như nền; giới hạn Windows ở báo cáo trước vẫn áp dụng.
- Mongo recovery dùng DB/writer thật xác nhận stop retry revision 0 → 1, cùng recording/attempt/generation về FAILED revision 3, temp có `deletedAt`, reserved bytes bằng 0 và process slot được nhả. Helper/actor trong ca này là port giả.
- Entry native dùng auth/Socket.IO/registry/Mongo/GStreamer/writer thật: inject một lần BUSY ở `withRecordingSession`, lượt poll sau phục hồi, giữ cùng recording ở RECORDING và STOP về PROCESSING. Finalizer admission vẫn là port giả, chưa upload R2.
- Unit kiểm readback sai recording/attempt/generation không được nhận, export cũ bị đóng trước retry, chỉ nối nguồn sau snapshot mới hợp lệ, ba lỗi đọc liên tiếp thì cut và drain thay vì discard; terminal deny và callback muộn sau stop không làm hủy output đang drain.
- Đã sửa blank EOF của `scripts/recording_capture.py`; `git diff --check` và `git diff origin/main --check` đạt.
- Chưa chạy browser/mic/camera thật, TURN, R2, staging, rebuild image production hoặc soak 3 giờ cho bản sửa này. Không suy native fixture thành các bằng chứng đó.

Phần bên dưới giữ nguyên báo cáo trước review.

### Bổ sung writer claim trước FD

Từ 22:36 cùng ngày, cùng parent `ede21b1`, chưa commit/deploy. Hai ca Mongo mới inject (1) transaction claim thật commit rồi ném `MongoNetworkError` với label `UnknownTransactionCommitResult` và (2) `open('wx')` thất bại do file fixture đã tồn tại. Cả hai xác nhận helper chưa spawn, FAILED/cleanup hội tụ, reserved bytes về 0, slot được nhả và reservation START mới được nhận sau cleanup. Dùng DB UUID riêng, file fixture riêng; không đụng dữ liệu người dùng. Bộ runtime/recovery đạt **13/13**; ca writer thực còn sống tiếp tục trả BUSY trước khi close. Typecheck server/eslint đạt; entry native Linux **5/5** và `pnpm media:smoke` đạt sau sửa claim. Các giới hạn R2/browser/staging/image production/soak ở trên vẫn giữ.

Claim UUID chỉ nằm trong metadata private; proof chưa mở FD/FD đã đóng thuộc runtime sở hữu, cleanup không suy từ timeout. Manifest review riêng được ghi ở [snapshot nguồn sau review](2026-12-08-scrum-123-review-source-manifest.json); manifest cũ bên dưới giữ nguyên để truy vết lượt kiểm trước review.

Sau thay đổi writer claim, `pnpm check` Linux chạy lại đạt toàn bộ cổng, **1.652 tests / 142 files** và build ba package; cảnh báo chunk web như nền. Đây là source overlay trong image integration, không phải production image đã rebuild/deploy.

Ngày 08/12/2026, Asia/Bangkok (+07). Working tree `feat/SCRUM-123-main-recorder-runtime`, base `8f9081c31299bed6133d135d5820c1b80dc8bc2a`, chưa commit/push/deploy. [Manifest SHA-256 nguồn](2026-12-08-scrum-123-source-manifest.json) phân biệt mã mới với base; không coi HEAD cũ là SHA đã triển khai.

Nguồn task S2-M3-07 / marker `source-s2-m3-07`. [Runbook, protocol và cấu hình](../runbooks/main-recording.md). UI SCRUM-124, nghiệm thu staging/R2/browser và xác nhận bàn giao M2/M4 còn riêng; tài liệu này không tự đánh dấu Jira Done.

## Môi trường

- Host Windows/PowerShell, Node 26.13.1, pnpm 11.5.2; Docker Desktop engine 29.9.2.
- Linux Debian bookworm: Python 3.11.2, GStreamer 1.22.0, FFprobe 5.1.9 ở image integration. Nguồn âm thanh/hình là fixture hoặc zero-source, không phải mic/camera thật.
- MongoDB 8.0.16 replica rs0 trong container test riêng `colearnia-scrum123-mongo`, host port 27123. Mỗi suite dùng DB `colearnia_test_*` có UUID; chỉ fixture sở hữu DB được drop. Không seed/reset/migrate DB người dùng.
- Entry integration: 2 CPU / 2 GiB / pids 128; auth, Socket.IO, registry, Mongo, mediasoup, helper và writer thật. Finalizer admission là port giả, không R2 thật. Loopback/namespace Docker, không WAN/TURN.
- Linux `pnpm check`: 2 CPU / 4 GiB / pids 256, checkout test riêng trong container, bind source working tree; cài frozen lockfile và giữ nguyên mọi bài kiểm.

Image integration: `sha256:5a6b4fc6e1585e3356177d20cad663711cb18b690d04a539f393af0c00ff056b`.

Image RTP/helper PoC: `sha256:864e2f20abfc15016bdb7d683e436bd414d5327b69bfe3895ed72faee1fc8c95`; source helper mới được mount read-only, không suy toàn bộ ứng dụng đã có trong image PoC.

Image production build local: `colearnia-scrum123-server:local`, `sha256:8c314e77e9f4387f28584707bba6809735b2810f2296a853deefe9e02e22871f`. Không push/deploy image này. Lượt build đầu timeout tải Node ở pnpm deploy; retry cùng recipe đã đạt, không bỏ bước hoặc đổi pin.

## Lệnh và kết quả

| Kiểm                                                                                                                                                                          | Kết quả thực                                                                                   |
| ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ---------------------------------------------------------------------------------------------- |
| `pnpm install --frozen-lockfile`                                                                                                                                              | Đạt, không đổi lockfile                                                                        |
| `pnpm check` trong Linux profile                                                                                                                                              | Đạt: harness 56/56, format/lint/typecheck, 1.644 tests / 142 files, build contracts/server/web |
| `pnpm media:smoke` trên host                                                                                                                                                  | Đạt worker/Router Opus/VP8 thật; chưa chứng minh browser/TURN                                  |
| `pnpm exec vitest run --config vitest.database.config.ts apps/server/test/recording-runtime.integration.ts apps/server/test/recording-recovery.integration.ts` với port 27123 | 10/10 đạt; Mongo/writer thật, storage ports trong test M2 là giả                               |
| `main-recording.integration.ts`, opt-in `COLEARNIA_RECORDING_NATIVE_TEST=1` trong Linux profile                                                                               | 4/4 đạt qua entry thật                                                                         |
| Python `unittest discover -s /spikes -p test_recording_dynamic.py`                                                                                                            | 27/27 đạt, gồm gate deadline không chờ Node                                                    |
| `scripts/test-recording-helper.native.mjs`                                                                                                                                    | 3 ca đạt: zero-source, RTP động/hình/tiếng/seek, writer quota failure                          |
| Build `apps/server/Dockerfile` và smoke image production                                                                                                                      | Đạt, UID 1000, scratch mode 0700, native worker/helper/inspector và writer thật                |
| `recording-preflight.ts --print-indexes`, `git diff --check`                                                                                                                  | Đạt; CLI chỉ xuất manifest, không áp index vào production                                      |

`pnpm check` trên Windows chưa đạt bài **không sửa trong task** `media-installer.test.ts`: fixture temp không resolve được node-fetch. Đã lặp riêng sau frozen install, vẫn lỗi. Cùng bài và toàn bộ cổng check đạt trên Linux. Không xóa/skip/sửa bài để làm xanh. Web build còn cảnh báo chunk >500 kB như nền.

## Hành vi đã kiểm

Các unit/contract trong cổng check kiểm quyền input không nhận actor/scope/artifact locator từ client; STOP/CANCEL cần đúng attempt; pending START không bịa recordingId. Runtime kiểm Stop STARTING, native create/ACK đến muộn, source bị thu scope, end trong lúc snapshot cũ thất bại, không nhân transport qua snapshot, Cancel trong EOS drain, helper fault và slot còn giữ khi temp chưa dọn.

Mongo bổ sung kiểm mốc cut không bị thay bằng giờ writer close, cold recovery chỉ sau đúng session/epoch ENDED, retry cleanup FAILED qua finalizer M2 không gọi storage/publish, commit reservation thành công nhưng mất ACK, và unique slot xuyên session tới khi deletedAt được xác nhận. Uncertain Start giữ operation/slot và chỉ giải quyết reservation cũ, không tự mở capture từ ACK muộn.

Bốn ca entry thật:

1. Member START bị từ chối; host START retry giữ cùng identity/một recording. Helper ghi MP4 vào writer thật rồi handoff PROCESSING/STAGED, không tự READY. FFprobe xác nhận H264/AAC/1280×720.
2. Starter chuyển host rồi chủ động rời; old-host STOP bị từ chối, attempt tiếp tục, current host CANCEL hội tụ FAILED và dọn temp.
3. SESSION_END có thể trả pending theo contract; replay cùng intent đạt completed ENDED sau cut. `inputStoppedAt` không sau ACK completed; EOS/writer vẫn handoff PROCESSING sau ENDED.
4. Native producer DISCUSSION không gây cấp PlainTransport recorder; producer MAIN có cấp đúng một transport. Đây là kiểm native resource/ACL, không phải bằng chứng nghe private RTP bằng nhiều browser.

## Byte thực và image

Lượt native streaming cuối:

| Ca                                       |                    Byte |           Duration | Input-cut ACK |
| ---------------------------------------- | ----------------------: | -----------------: | ------------: |
| Zero-source                              |                  13.546 |            2,200 s |      1,038 ms |
| RTP đổi share đỏ → xanh, có mic tổng hợp |                 105.488 |            4,667 s |      0,461 ms |
| Writer reservation chỉ 512 byte          | 32 byte dở, valid=false | Không công bố clip | Helper bị thu |

Native script giải mã toàn MP4, seek kiểm pixel share trước/sau thay nguồn và đo RMS audio >0,001. Output nằm trong temp của container và được dọn. Những số đo ngắn này không là SLA stop, sync dài hoặc capacity sản phẩm.

Smoke **image production** không mount dist/helper host: import controller đã đóng gói, chạy native worker/Router, preflight plugin/FFprobe, ghi zero-source qua writer rồi inspect. Kết quả UID=1000, mode=700, 9.491 byte valid, MP4/H264/AAC 1280×720, duration 1.267 ms. Helper trong image có SHA-256 `e579d04bbeba57ae19f6fe1b263cfe2bc634ace31dae16fb26b461b491836149`, khớp nguồn trong manifest.

## Chưa kiểm và điều kiện nghiệm thu

Chưa có staging SHA/image deploy, private R2 thực/read-back/Range, nhiều browser với mic/camera/share thật, TURN/WAN, host help/restore có RTP thật, regression năm người có nghe/xem, combined load/pool/gate hoặc soak 3 giờ. Gate monotonic được kiểm bằng clock probe, không suy ra đã ghi đủ 3 giờ.

Feature mặc định tắt. Operator/M2/M4 cần review và áp index/config/volume/quota, cấp môi trường test R2 riêng qua cơ chế an toàn, chạy và ghi các bằng chứng còn thiếu rồi xác nhận consumer SCRUM-124. Không dùng credential production trong môi trường agent và không đính token/cookie/resume ticket. Chỉ Done sau review/checks/merge/bàn giao/nghiệm thu đúng workflow.
