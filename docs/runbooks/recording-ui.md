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

Nút **Xem bản ghi** mở danh sách M2 trong panel thật, lọc session hiện hành. Sidebar Workspace có nhóm **Bản ghi**, một kênh **Bản ghi · [tên phòng]** cho mỗi phòng LIVE còn quyền đọc. Bấm kênh đó hoặc **Mở kênh bản ghi** mở `/workspaces/:workspaceId/channels/:channelId/recordings` trong khung Workspace, giữ sidebar và điều hướng app. Kênh lưu trữ dùng cùng định danh/quyền và metadata của phòng LIVE gốc; không có quyền độc lập, phòng gọi, collection hoặc job cạnh tranh. Có thể mở kênh khi chưa có video và xem trạng thái rỗng. Danh sách đọc lại mỗi 10 giây khi đang mở và tab hiển thị; video tự xuất hiện sau khi M2 xác nhận READY. Rời/end không làm mất kênh bản ghi khi còn quyền truy cập.

**Mở xem** dẫn tới `/workspaces/:workspaceId/channels/:channelId/recordings/:recordingId` ngay trong tab hiện tại với player lớn, giữ khung Workspace/sidebar; panel nhỏ không mount video. Hai route đi qua AuthBoundary → WorkspaceOpen → ChannelWorkspace và chỉ mount khi phòng LIVE gốc nằm trong danh sách được cấp quyền. List/content vẫn kiểm quyền ở server; biết URL không cấp quyền và video chỉ phát qua content/Range được bảo vệ. Trang xem không phụ thuộc việc video có nằm trong trang đầu của danh sách. Người dùng bấm Play bằng controls native để nghe/xem/tua; không autoplay và không mở tab mới khi mở video hoặc finalize.

Chỉ báo ghi trong header/dock dùng cùng `RecordingRuntime`: host hiện hành có **Dừng ghi** tại RECORDING hoặc **Hủy ghi** tại STARTING. Pending/sending/unknown không gửi mutation mới; unknown có nút đối soát cùng intent. STOPPING/PROCESSING chỉ báo trạng thái. Không thay controller, quyền hoặc đồng hồ của server. Nút kiểm tra trạng thái trong dialog chỉ hiện khi chưa đồng bộ/lỗi/unknown; không gửi STOP khi unmount. Giao diện dùng Tailwind trong TSX, không thêm CSS riêng và không sửa bố cục MainCallProvider/RoomShell.

URL `/workspaces/:workspaceId/channels/:channelId/recordings/:recordingId/content` giữ credentials và ACL/Range M2; không trả URL bucket. Khi close panel, đổi context, load lỗi hoặc list bị thu quyền, player pause, bỏ src và load để hủy buffer/request. Callback của player cũ không đổi trạng thái player mới. Revoke giữa stream còn phải được kiểm qua hot closer/Range thật của M2.

Thông báo **Đã lưu bản ghi** ở header/dock tự ẩn sau 3 giây theo đúng recordingId/attemptId/generation; poll cùng bản ghi không làm hiện lại. Chỉ ẩn thông báo READY đã đồng bộ, không xóa video và không ẩn lỗi/unknown hoặc recording mới.

## Lệnh kiểm

Playback trả lượt tra cứu metadata sau khi kiểm quyền/đọc DB, trước khi stream byte. Luồng byte vẫn giữ slot download registry dùng chung và quota Workspace tới khi hoàn tất/abort. Vì vậy stream chậm không giữ toàn bộ lượt tra cứu danh sách; không tăng quota hoặc bỏ kiểm quyền. Regression: `apps/server/src/recording/recording-playback.test.ts` kiểm metadata khi stream giữ slot, từ chối stream vượt quota, từ chối mất quyền và giải phóng admission sau lỗi.

Đợt request metadata ngắn được xếp FIFO với tối đa `2 × processLimit` request chờ; thời gian chờ tối đa `min(1000 ms, queryMs)`. Số request thực thi vẫn bằng giới hạn cũ. Hủy kết nối/đến hạn gỡ request khỏi hàng chờ; khi được lượt vẫn kiểm deadline/readiness/ACL. Hàng chờ đầy hoặc hết thời gian vẫn trả SERVER_BUSY. Không suy capacity nhiều người từ smoke đợt request này.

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
