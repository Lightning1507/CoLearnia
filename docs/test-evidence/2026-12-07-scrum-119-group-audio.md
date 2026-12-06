# SCRUM-119 — audio nhóm, volume và announcement

## Build và môi trường

Ngày 07/12/2026, Asia/Bangkok (UTC+07). Nhánh `feat/SCRUM-119-group-audio-announcement`, base main `02efb80` + working tree chưa commit; chưa có image deploy hoặc SHA mới để nghiệm thu staging. Windows, Node 26.13.1, pnpm 11.5.2, Chrome 158.0.8127.108.

Browser harness chạy hai tiến trình Chromium headless, ba tài khoản trong ba context độc lập cùng Workspace test; backend/auth/socket và mediasoup native thật, Mongo 8.0 replica set test riêng tại loopback 27119. Native media đi loopback UDP 40188. Không dùng tài khoản/dữ liệu production hoặc kho người dùng. DB riêng do harness tạo và dọn; cookie/ticket chỉ truyền nội bộ, không ghi log/evidence.

## Kết quả

| Kiểm tra                                                                        | Kết quả                                                                                                                                                                                           |
| ------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Audio + live runtime + MainCallProvider + RoomAudioControls                     | 22 file, 286/286 test đạt                                                                                                                                                                         |
| `host-controls`, `discussion-media-client`, `activity-media-client` integration | 3 file, 4/4 ca đạt với Mongo/native thật                                                                                                                                                          |
| `pnpm media:smoke`                                                              | Worker/Router Opus/VP8 đạt                                                                                                                                                                        |
| `pnpm test:browser:audio`                                                       | 1 hành trình tổng hợp đạt, hai Chromium/ba tài khoản, đo PCM sau decode; chạy lại sau sửa token help và cleanup browser vẫn đạt                                                                   |
| Typecheck web và `tests/browser/tsconfig.json`                                  | Đạt                                                                                                                                                                                               |
| `pnpm check`                                                                    | Chưa đạt: harness/format/lint/typecheck đạt; 1555 test đạt, 1 test media-installer lỗi ERR_MODULE_NOT_FOUND node-fetch trong fixture Windows tạm. Test/gate giữ nguyên, không skip hoặc giảm kiểm |

`pnpm build` riêng đạt cho contracts/server/web; Vite còn cảnh báo chunk >500kB. Sau cùng đã dừng container Mongo test do task tạo và xác nhận không còn profile Chromium test tạm.

Không chạy browser và integration native đồng thời: fixture dùng chung UDP 40188. Lượt chạy trùng gặp address-in-use; chạy tuần tự lại đạt. Fixture FFT đặt smoothing bằng 0 để đo biên độ ổn định; giữ ngưỡng giảm tiếng >9dB, không chỉ assert giá trị GainNode.

## Hành trình browser đã kiểm

1. Ba người join MAIN bằng auth/socket/ticket thật; host phát tone 431Hz. B/C vào cùng DISCUSSION, C phát 1139Hz. B nhận cả tiếng giảng và tiếng nhóm qua Consumer/native RTP và graph production.
2. Chủ động suspend AudioContext rồi click nút Bật tiếng nối cùng owner/graph: context về running, PCM cả hai nguồn trở lại, không nhân output. Đây là kiểm recovery sau suspension; không khẳng định đã ép native autoplay policy của mọi browser từ chối.
3. Chọn discussion volume 0.5; start announcement qua command runtime. Tone nhóm giảm >9dB; bật lại local host volume vẫn nhận tiếng host. Local mute/volume C chỉnh trong announcement được giữ sau stop, không bị factor ghi đè.
4. C tắt rồi tạo MIC Producer mới: B vẫn dùng volume 0.35 và có đúng hai output. Tone C trở lại qua Producer mới.
5. Start ACTIVITY phân B/C hai nhóm riêng: B không còn nghe MAIN hoặc C. C bật mic nhóm kia vẫn không xuất hiện trong PCM B. Host vào help B với mic đang bật: capture giữ được qua token/ACK/projection và chỉ B nhận tiếng host.
6. Đẩy clock server qua deadline rồi sweep: B về GUIDANCE/MAIN, mic host pause; tiếng help cũ không phát ra MAIN, factor announcement không còn.

Tín hiệu đầu vào là oscillator tổng hợp thay getUserMedia trong fixture test. Mọi Consumer, routing, permission, socket command, native RTP/Opus và audio output được kiểm là runtime production. Đo FFT PCM ở đầu ra graph; nhánh đo kết thúc ở sink im lặng để không phát ra loa máy chạy test. Sink im lặng **không** thay isolation: tập nguồn vẫn do server/Consumer và scope lọc.

Browser entry này là fixture tích hợp runtime, không phải nghiệm thu click toàn bộ lobby/RoomShell ứng dụng. Component thực đã mount trong MainCallProvider/RoomShell và có test entry/component riêng.

## Hồi quy và giới hạn

Unit kiểm mute trước lúc nối Producer mới; preference user/Workspace và quota/storage failure; thay Producer; không duck host/screen; timeout/replay không kéo dài ID; callback call cũ; projection cũ theo generation/audience/revision/sequence; host/help/disconnect/ACTIVITY bỏ factor; pending/unknown retry nguyên requestId và completed cleanupPending không giữ khóa.

Browser phát hiện reentrancy thật: `holdMicrophone()` công bố starting đồng bộ, subscriber media gọi lại updateContext trước khi adapter đăng ký token nên capture bị dừng. Đã đăng ký token trước khi gọi hold, giữ capture disabled đến ACK/projection hợp lệ; regression reentrant subscriber và hành trình browser help đều đạt. Không thay ACL/deadline hoặc cho resume bằng quyền cũ.

Chưa kiểm: mic/loa người thật, trình duyệt khác Chrome, native autoplay denial do policy thực, hai mạng/TURN, mạng đứt/đổi host qua browser, screen audio thật, tải nền và gate năm người. Các ca timer/host/disconnect/screen đang có unit/integration tương ứng không thay các ca browser/thiết bị này. Chưa deploy, chưa review/merge; không đánh dấu SCRUM-119 hoặc gate SCRUM-132 Done.

## Chạy lại và bàn giao

### Review PR #205 — Consumer ready

Trên nền `3e14f4c` + delta working tree: xác nhận lỗi P2 nối audio trước ready ACK và bổ sung gate `local.binding.ready && !local.binding.paused`. Regression mới đã đỏ trước sửa ở cả MAIN/GROUP, xanh sau sửa: chưa nối khi ACK pending, nối một lần khi ACK hợp lệ, không nối khi ACK sai Consumer, detach khi pause, callback ready cũ không ghi đè snapshot pause mới và resume không nhân output. Dùng request ID snapshot riêng trong ca hồi quy để mô phỏng đúng các lượt resync khác nhau.

Sau sửa: 22 file audio/live/component đạt 290/290; web typecheck, ESLint gần thay đổi và native media smoke đạt. `pnpm test:browser:audio` chạy lại đạt với hai Chromium/ba tài khoản và PCM qua native media; không thay giới hạn mic/loa thật/TURN đã ghi ở trên. Integration DISCUSSION/ACTIVITY đạt 3/3; `pnpm build` đạt (còn cảnh báo chunk). `pnpm check` qua harness/format/lint/typecheck, 1559 test đạt và một test media-installer còn lỗi thiếu node-fetch trong fixture Windows như trước. Không sửa/skip gate hoặc test TEXT WriteConflict của CI trong delta này. Container Mongo test riêng đã dừng. Chưa commit/push delta này.

```powershell
$env:COLEARNIA_DB_TEST_PORT = '<cổng Mongo replica set test riêng>'
pnpm test:browser:audio
pnpm exec vitest run --config vitest.database.config.ts tests/integration/host-controls.integration.ts tests/integration/discussion-media-client.integration.ts tests/integration/activity-media-client.integration.ts
pnpm media:smoke
pnpm check
```

[Interface/cleanup/preference](../contracts/group-audio-client.md). M4 review routing/announcement và token hold; bên nhận RoomShell dùng `RoomAudioControls` đã mount, cùng owner/graph. SCRUM-121 tiếp tục UI tổ chức ACTIVITY/countdown; không tạo controller mới hoặc coi slider là cấp quyền nghe. Khi commit/deploy, bổ sung SHA/image chính xác và chạy nghiệm thu thiết bị/TURN/năm người trên build tích hợp.
