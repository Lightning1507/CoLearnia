# UI ghi và xem lại — SCRUM-124

Nguồn: [RECORD-01](../product/recording.md), [recorder SCRUM-123](main-recording.md), [bàn giao M2/M3](../contracts/recording-sink.md). Nhánh `feat/SCRUM-124-recording-ui-playback`, marker `source-s2-m3-08`. Tái sử dụng RoomShell v11, socket cuộc gọi và list/content M2; không thêm pipeline, graph, recorder registry, schema DB hay migration.

## Entry và trạng thái

- `initializeMainMedia` tạo một `RecordingRuntime` cho mỗi call generation. Runtime sống qua đổi panel, resize, thu gọn và scope; abort/disconnect/revoke/leave/logout dọn timer/listener. Không gửi Stop chỉ vì UI unmount.
- `MainCallProvider` mount control/status trong RoomShell và trạng thái tóm tắt trên dock thu gọn. Participant ở MAIN/nhóm đều đọc status theo quyền phiên; quyền điều khiển lấy từ projection host hiện hành, server kiểm lại ở mỗi lệnh. Không đưa nguồn media hoặc nội dung nhóm vào model này.
- START chỉ từ click khi status mới nhất cho phép: chưa có recording hoặc READY/FAILED đã hết cleanupPending. Server vẫn sở hữu admission toàn process, disk/quota/preflight; lỗi được hiển thị và không ngắt call. Đổi host/help/nhóm không tự gửi Start/Stop hoặc đổi thiết bị.
- STARTING chưa phải đang ghi. RECORDING chỉ hiển thị từ server. Stop ACK completed có cleanupPending không được biến thành command pending; PROCESSING/READY/FAILED vẫn tách riêng. READY chỉ từ metadata M2 đã commit.
- Mất ACK hoặc lỗi dependency chưa rõ giữ cùng intent/startRequestId; không tạo Start thay thế. STATUS null hoặc latest row không chứng minh outcome của Start cũ. START chưa rõ dùng **Đối soát yêu cầu ghi trước** / poll `RESOLVE_START` bằng envelope quyền hiện hành và startRequestId gốc; không sửa revision rồi replay mutation. Pending START_UNCERTAIN chưa có recordingId, không tạo ID giả hoặc cho phép ghi mới.
- Resolver đọc theo authenticated actor/session/epoch/startRequestId bằng majority read, kiểm lại host/policy dưới cùng Workspace gate. `FOUND` trả đúng attempt; `PENDING` giữ khóa khi admission/reservation còn có thể commit; `FENCED` chỉ khi không có outcome và không còn Start đang chạy, đồng thời chặn delivery muộn cùng operation. FOUND/FENCED đều phải đọc lại STATUS hiện hành trước mở control; tìm được đoạn cũ không chứng minh đó là đoạn đang ghi mới nhất. Ghi tiếp vẫn cần click START mới, không tự tạo đoạn.
- Marker fence thuộc recorder hiện hữu, tối đa 256, không evict theo tuổi để mở lại lệnh cũ; đầy budget fail-closed SERVER_BUSY. SESSION_ENDED thu marker của đúng session/epoch sau khi context không còn được authorize. Restart/cold bootstrap không nối lại ownership/epoch cũ. Không có collection/index/migration hoặc recorder registry cạnh tranh; quyền/quota/cleanup hiện hành giữ nguyên.
- Poll STATUS một request đang chạy, mặc định 5 giây; lỗi backoff 10/20/30 giây. Projection đổi vô hiệu response đang chờ, rồi đọc lại; packet sai request/attempt hoặc revision lùi không được làm mới UI. Mỗi participant chỉ giữ metadata trạng thái recording của phiên.

## Deadline và warning

Deadline vẫn do recorder/helper server cắt ở 10.800 giây từ capture-ready. `data.serverTime` trên ACK cung cấp clock sample sau ACL; UI chuyển sang `performance.now()` với thời điểm gửi request và không kéo dài deadline của cùng attempt khi refresh. Đồng hồ OS lệch không reset hạn. Nếu server cũ chưa có sample, UI không bịa countdown.

Host được cảnh báo khi còn tối đa 5 phút. Tick chỉ cập nhật hiển thị; về tab nền/foreground chủ động đọc STATUS, đến 0 hiển thị chờ máy chủ xác nhận dừng. Không tự Start đoạn kế, không gửi Stop từ timer, không tính 3 giờ từ click hoặc lần reconnect.

## Xem lại và thu quyền

Nút **Xem bản ghi** mở component M2 trong panel thật, lọc session hiện hành. Sau khi rời/end, **Thông tin kênh → Bản ghi cuộc họp** trong Workspace tiếp tục liệt kê READY của kênh. Chỉ list READY; người dùng chọn clip, bấm Play bằng controls native để nghe/xem/tua. Khi còn PROCESSING, chủ động làm mới danh sách; không giả READY hoặc dùng file local thay R2.

URL `/workspaces/:workspaceId/channels/:channelId/recordings/:recordingId/content` giữ credentials và ACL/Range M2; không trả URL bucket. Khi close panel, đổi context, load lỗi hoặc list bị thu quyền, player pause, bỏ src và load để hủy buffer/request. Callback của player cũ không đổi trạng thái player mới. Revoke giữa stream còn phải được kiểm qua hot closer/Range thật của M2.

## Lệnh kiểm

```powershell
pnpm --filter @colearnia/contracts build
pnpm exec vitest run apps/web/src/features/live/runtime/recordingRuntime.test.ts apps/web/src/features/live/room/RecordingControls.test.ts apps/web/src/features/workspaces/RecordingPlayback.test.ts apps/web/src/features/live/MainCallProvider.test.ts apps/server/src/recording/main-recorder.test.ts packages/contracts/src/recording.test.ts
pnpm check
pnpm media:smoke
pnpm exec vitest run --config vitest.browser-audio.config.ts tests/browser/recording-ui.browser.ts
```

Browser UI runner dùng Chromium đã cài, profile/cookie test riêng, Vite port 5297 và screenshot tại docs/test-evidence. Chỉ là fixture UI/protocol không auth, recorder hay R2 thật. Có thể xem tay fixture bằng:

```powershell
pnpm --filter @colearnia/web exec vite --host 127.0.0.1 --port 5297 --strictPort
```

Mở `http://127.0.0.1:5297/test/browser/recording-controls/`. Fixture có nhãn rõ, không được dùng ảnh đó làm nghiệm thu end-to-end. Với recorder thực phải dùng Linux có GStreamer/FFprobe cùng cấu hình/preflight/index/volume/quota và R2 đã được operator/M2/M4 xác nhận theo runbook; UI không tự bật admission hoặc cấp storage.

## Nghiệm thu còn phải ghi evidence thật

1. Host A bắt đầu, member B/vào sau thấy đúng trạng thái; stop STARTING, stop đang ghi và retry/mất ACK không nhân file. Host transfer/restore/reconnect không reset deadline, host cũ không điều khiển; call vẫn tiếp tục khi recording lỗi.
2. Mic/camera/share MAIN có hình/tiếng, đổi nguồn; người ở DISCUSSION/ACTIVITY và host help không đưa media riêng vào bản ghi. Tối thiểu hai browser/tài khoản và các peer đủ để kiểm MAIN/nhóm riêng, không suy từ fixture.
3. Record → stop/end → R2 READY → danh sách → phát/tua; thu membership/PRIVATE giữa stream chặn lần đọc tiếp và dừng stream. Kiểm lỗi disk/helper/R2/unknown commit, cleanup và slot đúng identity.
4. Clock test không thay soak. Ghi thật 3 giờ, sync/resource/disk/finalize thuộc nghiệm thu MS3 M3-T15.4, cần lịch và môi trường riêng sau khi pipeline ổn định, trước công bố khả năng đạt.

Không tự gọi task Done khi thiếu gate/bằng chứng. [Evidence và giới hạn của lượt triển khai](../test-evidence/2026-12-11-scrum-124-recording-ui.md).
