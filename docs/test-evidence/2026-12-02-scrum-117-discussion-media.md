# SCRUM-117 — consumer media DISCUSSION

## Build và môi trường

- Ngày kiểm: 02/12/2026, từ 13:10, gồm lượt sửa sau tự review lúc 13:50–14:10, UTC+07:00.
- Nhánh `feat/scrum-117-discussion-media`, nền `d30dd1b`; delta còn trong working tree, chưa có commit/image triển khai cho bản sửa. Người bàn giao phải bổ sung SHA sau commit và SHA/image khi nghiệm thu staging.
- Windows, Node/pnpm theo pins của repo; MongoDB 8.0.16 rs0 trong container riêng bind loopback cổng 27197. Harness tạo DB ngẫu nhiên và dọn đúng DB test; không dùng dữ liệu Workspace thật.
- Integration dùng production MAIN composition, auth/ACL MongoDB, Socket.IO và mediasoup native. Ca HTTP dùng local-direct loopback, không dùng TURN provider hoặc credential thật.
- App UI dùng backend 3193 + Vite 5193, tài khoản tổng hợp trong DB disposable. Browser in-app; chưa ghi nhận version chính xác. Mic/camera tắt, chưa cấp quyền capture.

## Delta và interface bàn giao

- `DiscussionRuntime` dùng socket/call generation hiện có. Pending/unknown retry đúng requestId/envelope; completed + cleanupPending không bị giữ ở pending. ACK không tự cấp scope; projection server là nguồn quyền.
- `DiscussionControls` được mount trong panel Người tham gia: tạo nhóm tối thiểu bằng metadata projection, vào nhóm theo canJoin, tự về MAIN, host đóng nhóm. Không mở chat/board artifact hoặc tự chuyển host. Picker xuyên scope đầy đủ có thể dùng session.eligibility hiện có; bản tối thiểu chỉ chọn người đang được projection hiển thị.
- Cùng Device/SEND/RECV/source registry nhận nguồn MAIN và GROUP từ snapshot hiện hành. Private source không xuất hiện trong snapshot thì adapter không xin Consumer; server kiểm lại quyền cho lệnh trực tiếp.
- Bootstrap subscribe media binding, hủy binding/proof/request/lịch refresh cũ và khởi động lịch mới. Transport mới lấy ICE hiện hành; callback cũ không vô hiệu thiết bị của scope mới. Metadata resync thông thường giữ binding đang hợp lệ; audience mới/terminal thu binding ngay. Initializer phục hồi Abort do đổi scope mà không thay Device/call.
- Theo lựa chọn người nhận task ngày 02/12, DISCUSSION về MAIN giữ camera đã bật bằng track hiện có, tắt mic. Track camera được disable, Producer nhóm cũ đóng; chỉ publish lại sau binding MAIN mới hợp lệ. Không xin track mới hoặc bật camera vốn tắt. Hủy/revoke/disconnect/generation khác/timeout dừng capture đang giữ; không áp sang ACTIVITY.
- Tile nhóm nhận host từ camera MAIN hoặc mic state đã được phép, dù roster nhóm không chứa host. Không đưa participant MAIN khác vào tile hoặc mở metadata endpoint riêng.
- M5 mượn `MainMediaView.stream`/`MediaSnapshotRuntime.getScreenTrack()` cho SCREEN ready, chưa paused. Consumer/track vẫn do media registry sở hữu. Quyền vẽ là contract board riêng.
- Không đổi production env/schema/index; localDirectMedia mới chỉ là option harness có guard loopback. ACTIVITY/help chưa mở trong task này.

## Lệnh và kết quả thực chạy

```powershell
pnpm check
pnpm media:smoke
$env:COLEARNIA_DB_TEST_PORT = '27197'
pnpm exec vitest run --config vitest.database.config.ts tests/integration/discussion-media-client.integration.ts tests/integration/discussion-lifecycle.integration.ts tests/integration/host-transfer.integration.ts
```

- `pnpm check` sau sửa: exit 0; 109 files / 1387 unit tests đạt; harness, format, lint, typecheck, build đạt. Build web còn cảnh báo chunk >500 kB, không đổi giới hạn để bỏ cảnh báo.
- `pnpm media:smoke`: exit 0; native worker/Router Opus/VP8 khởi động được.
- Ba suite integration trên: 6/6 đạt. Bao gồm lifecycle DISCUSSION hiện có và host-transfer hiện có, không chỉ test mới.
- Check lần đầu phát hiện triple-slash reference không hợp lệ trong integration test; đã chuyển khai báo Vite client types vào tsconfig integration và chạy typecheck/lint lại. Một lần test mới tạo hai RECV cho cùng participant bị CONFLICT đúng contract; đã sửa fixture dùng chung RECV, không đổi server admission.
- Tự review tìm được resync sau create làm stop camera MAIN và tile bỏ sót camera host ngoài membership nhóm; hai regression từng thất bại trước sửa. Các ca này được giữ trong `mainMedia.test.ts` và `CameraTiles.test.ts` sau sửa. Bổ sung regression bootstrap bị Abort, thứ tự native close/scope event, camera off/cancel/revoke/generation/timeout/ended và close đúng transport cũ.

## Ma trận bằng chứng

| Ca                                                                                              | Kết quả                                                                                     | Giới hạn                                                                    |
| ----------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------- | --------------------------------------------------------------------------- |
| MAIN → DISCUSSION → MAIN reissue proof, HTTP bootstrap/ICE dùng binding mới                     | Đạt integration endpoint thật                                                               | Device.load và transport.updateIceServers là spy; không chứng minh RTP/TURN |
| Proof cũ sau đổi scope                                                                          | Bootstrap trả 403                                                                           | Không ghi token/cookie vào báo cáo                                          |
| Refresh qua đổi binding/hết hạn, HTTP cũ trả muộn, lịch mới vẫn chạy                            | Đạt unit fake clock                                                                         | Provider HTTP trong unit là stub                                            |
| Abort bootstrap trước khi refresh manager bắt đầu                                               | Đạt unit                                                                                    | Request signal abort, late reply không load Device                          |
| Resync ACK tạo nhóm giữ mic/camera/picker MAIN, audience mới thu ngay                           | Đạt composition với SessionProjectionRuntime và DeviceMedia thật                            | Native/HTTP là port stub                                                    |
| Đổi binding trong bootstrap load hoặc ICE ban đầu                                               | Đạt composition, tiếp tục cùng Device/call                                                  | Không thay browser                                                          |
| Host camera hoặc mic-only ngoài roster DISCUSSION                                               | Đạt render/state regression; không thêm host cũ/ACTIVITY/source private                     | SSR chưa chứng minh video phát frame thật                                   |
| Camera đang bật DISCUSSION về MAIN, native close trước/sau scope event                          | Đạt composition và DeviceMedia; không capture lại, mic tắt                                  | Publish/close là port stub; cần browser/media thật                          |
| Camera vốn tắt, hủy giữ camera, revoke, generation khác, timeout, track ended                   | Đạt unit; không tự phục hồi capture                                                         | Không thay revoke/network browser thật                                      |
| Hai member cùng nhóm thấy nguồn MIC riêng; MAIN ngoài nhóm không thấy, xin trực tiếp bị từ chối | Đạt native/signaling integration                                                            | Producer/Consumer thật, chưa có DTLS/RTP hoặc nghe bằng loa                 |
| DISCUSSION nhận MIC host MAIN                                                                   | Đạt snapshot/native Consumer integration                                                    | Chưa nghiệm thu camera/screen/audio bài giảng qua browser                   |
| DISCUSSION screen.acquire                                                                       | Server FORBIDDEN                                                                            | Không chỉ dựa nút bị ẩn                                                     |
| Promote member DISCUSSION thành host                                                            | Đạt: về MAIN, scope transport cũ đóng, nguồn MIC nhóm bị thu; MAIN transport hợp lệ giữ lại | Không tự bật thiết bị; browser cần kiểm riêng                               |
| Callback producer transport cũ, late Consumer/snapshot và đổi audience                          | Đạt unit, gồm regression hiện có                                                            | Không thay kiểm mạng thật                                                   |
| App local đăng nhập host, vào MAIN, panel Người tham gia và form nhóm mount                     | Đạt browser UI                                                                              | Chỉ một profile, thiết bị tắt; chưa thực hiện tạo/vào nhóm hai browser      |

## Chưa nghiệm thu

Chưa có bằng chứng hai browser trao đổi audio/video thật trong DISCUSSION, kế thừa SCREEN + SCREEN_AUDIO + camera host, outsider không nhận RTP, hoặc chuyển scope khi đang capture. Chưa kiểm năm người, reconnect mạng thật, TURN expiry/provider, revoke membership thật qua UI và board consumer M5. Không coi native smoke, mock hay sáu integration test là những ca này đã đạt; chưa chuyển ticket Done hoặc báo gate đạt.

## Bước nghiệm thu browser

1. Chạy đúng cặp web/server cùng SHA, ghi môi trường/browser/thiết bị/mạng và cấu hình media theo runbook. Dùng host H, member A/B cùng nhóm và C ở MAIN, tách profile/tài khoản.
2. H bật mic/camera/share có âm thanh. A tạo nhóm với A/B, mỗi người chủ động Vào nhóm. A/B nhận bài giảng MAIN và chủ động bật mic/camera để trao đổi; C không thấy/nghe nguồn riêng. DISCUSSION không share được, kể cả lệnh trực tiếp đã kiểm server.
3. A/B tắt/bật mic, đổi nguồn, về MAIN, host đóng nhóm; xác nhận quyền cũ bị thu trước nguồn mới. Mic tắt khi về MAIN; camera đã bật tiếp tục theo MAIN bằng cùng capture, camera đang tắt không tự bật. Giữ đối chiếu policy/audience/generation nhưng không đính credential.
4. Promote A đang DISCUSSION thành host, đổi host trong lúc có bài giảng, mất mạng/reconnect và revoke access. A về MAIN, callback cũ không hồi nguồn nhóm hoặc đóng nhầm call mới. Người ngoài không nhận nguồn riêng ở mọi thời điểm.
5. Kiểm SCREEN readiness cho M5, nguồn bị pause/đổi/dừng không giữ track cũ. Kiểm lại năm người và không tạo thêm graph/transport/listener khi mở/đóng panel.

Nguồn: [DISCUSSION contract](../contracts/discussion-lifecycle.md), [groups/media policy](../product/groups-media-policy.md), [local runbook](../runbooks/local-development.md). Không đưa secret/token/resume ticket/cookie hoặc nội dung nhóm riêng vào log/evidence.

## Sửa sau review PR 183 — 03/12/2026

Nền `e8e5fe6`, delta còn trong working tree. Review tìm được khe giữa ACK tạo transport và snapshot ownTransports: cache theo direction có thể trả handle của audience cũ vì registry chưa giữ handle để đóng. Không coi đây là bằng chứng vượt ACL server.

Đã gắn binding cho transport/pending, thu entry/abort ngay khi authority đổi; callback cũ đối chiếu đúng entry và handle. Consumer kiểm lại transport sau khi chờ snapshot; Abort do đổi binding không thành lỗi media của lượt mới. Giữ reuse khi chỉ metadata/policyRevision đổi và giữ báo lỗi transport hiện hành khi close callback re-enter.

Composition test `mainMediaTransports.test.ts` chạy qua initializeMainMedia với native/HTTP/signaling ports stub, không chép riêng ensureTransport ra để thử:

- SEND và RECV: create ACK trước ownTransports, xác nhận trackOwnTransport chưa được gọi; đổi MAIN sang GROUP đóng handle ngay và lần tiếp theo tạo handle mới.
- Policy-only giữ cùng handle; null authority đóng handle và không cấp request mới.
- ACK cũ đến khi SEND mới còn pending: request cũ đã abort, không tạo native handle, finally không xóa pending mới; hai caller mới dùng chung đúng request.
- Connect/failure callback của handle cũ không resync/báo lỗi/đóng handle mới. Transport hiện hành lỗi vẫn được báo khi close callback đồng bộ xóa entry.
- Consumer cũ hoàn tất sau khi đổi audience bị đóng/bỏ, không giữ key làm nguồn MIC bài giảng MAIN còn được phép bị kẹt ở scope mới.

`pnpm check` ngày 03/12 đạt, exit 0: 110 files / 1394 tests, gồm 12 ca trong mainMedia và mainMediaTransports; harness/format/lint/typecheck/build qua. Media smoke đạt. Build web vẫn cảnh báo chunk >500 kB như trước, không đổi cổng/giới hạn. Những test này không thay browser/RTP/TURN hoặc các ca chưa nghiệm thu ở trên.
