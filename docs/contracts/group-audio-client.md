# Audio nhóm và announcement — SCRUM-119

Consumer mở rộng `AudioGraph` thuộc `CallControllerOwner`, được mount qua `MainCallProvider` → `RoomShell.volumeControls` → `RoomAudioControls`. Không có controller, graph hoặc endpoint âm lượng thứ hai. Lệnh announcement dùng gate/retry `DiscussionRuntime` và schema [host controls](host-controls.md).

## Nguồn và đầu ra

`MediaSnapshotRuntime.updateAudioProjection()` nhận projection đã được runtime chấp nhận. Nguồn/Consumer phải khớp session, epoch, generation, audience, scope và policy hiện hành. Graph chỉ mượn track; Consumer/registry vẫn sở hữu và đóng track theo quyền server.

| Nguồn được phép                       | Bus duy nhất |
| ------------------------------------- | ------------ |
| MIC MAIN của host hướng dẫn           | priority     |
| MIC MAIN khác hoặc MIC nhóm hiện hành | discussion   |
| SCREEN_AUDIO được phép                | screen       |

DISCUSSION nhận MIC host MAIN và nguồn nhóm mình; ACTIVITY không nhận MAIN hoặc nhóm khác mặc định. Host help chỉ nhận/phát trong scope đã được cấp. MIC local chỉ có nhánh meter, không nối loa. Mute/volume không cấp quyền hoặc thay isolation server. Khi descriptor PAUSED/nguồn bị thu hoặc context đổi, nhánh nghe được tháo; Producer thay dùng cùng lựa chọn participant và không nhân output. Media element primer vẫn muted, chỉ WebAudio phát tiếng.

Gain nghe là `0.7 × master × speaker × bus × announcementFactor` với limiter/headroom hiện hữu. Mỗi nguồn có một gain trước limiter. Thao tác volume ramp 40ms; nguồn mới đặt gain đã lưu trước khi connect để không lọt tiếng khi mute. Đây là giá trị triển khai, không phải contract mở quyền.

## Preference và UI

Audio output chỉ nối khi binding Consumer hiện hành đã `ready: true` và `paused: false`, ngoài điều kiện Producer `PUBLISHING`. `receiveMainSource` giữ track ngoài graph trong khi chờ ready ACK hợp lệ; snapshot mới hơn vẫn có thể giữ Consumer paused và ACK cũ không được ghi đè trạng thái đó. Khi binding bị pause, tháo output ngay; khi resume hợp lệ, nối lại đúng một output với preference cũ. Quy tắc dùng chung cho MAIN và GROUP, không dựa vào việc server đang tạm ngừng RTP để thay gate playback phía client.

`audioPreferences({userId, workspaceId})` lưu localStorage phiên bản v1; mỗi speaker dùng public `participantId`, không dùng Producer ID. Vì projection chưa công bố ánh xạ user của người nói, không hứa giữ lựa chọn qua một LiveSession tạo participant khác. Không thêm internal auth/media object vào roster hoặc storage.

Chỉ nhận volume hữu hạn 0..1 và mute boolean; tối đa 128 speaker cùng bốn mức master/bus, dữ liệu đọc tối đa 32KiB. Lỗi/quota/storage bị chặn trở về mặc định hoặc giữ lựa chọn trong RAM, không khóa UI. Không lưu token, cookie, credential hay nội dung âm thanh.

Panel Âm thanh có master, bus, từng người nói và mute local với label/aria-pressed. DISCUSSION có riêng Tiếng giảng và Trao đổi nhóm. Nút Bật tiếng hiện hành của RoomShell gọi cùng owner/graph từ click người dùng khi autoplay bị chặn. Callback volume đời call cũ bị bỏ.

## Announcement và vòng đời

Chỉ projection MAIN/DISCUSSION với announcement của host hiện hành, không help, mới đặt factor. ID gồm session/epoch/announcement ID/generation host; deadline chuyển từ `serverTime` sang clock monotonic, không quá 30 giây. Cùng ID không được kéo dài deadline khi refresh; timer cũ không tác động announcement mới. Stop/timeout/disconnect/host đổi/scope không hợp lệ chỉ bỏ factor, không ghi đè volume/mute. Factor discussion hiện dùng 0.2; priority, screen và chính host được ưu tiên không bị duck.

Start/stop không tự bật mic, không đưa tiếng help về MAIN. Nút host chỉ ở MAIN, start không khả dụng khi đang help; stop gửi chính announcement ID đang hiển thị. Unknown/pending giữ nguyên envelope/requestId để đối soát; completed với cleanupPending giải phóng thao tác, không giả byte cleanup đã xong. ACK không cấp scope. Lệnh luôn đối soát projection theo đường hiện hành; resync metadata giữ binding media đã được chấp nhận, còn audience đổi/terminal vẫn fence ngay.

## Kiểm và bàn giao

Help tiếp tục dùng capture continuation của SCRUM-118. Adapter đăng ký hold/token **trước** khi DeviceMedia công bố trạng thái đồng bộ; nếu subscriber media re-enter `updateContext`, nó thấy đúng token. Capture vẫn disabled trong lúc chuyển; chỉ ACK preserve và projection đúng binding mới cho publish lại, deadline/revoke vẫn dừng capture. Không mở đường giữ mic bằng quyền cũ.

Unit kiểm gain/mute, thay Producer, timer/replay, storage, call cũ và projection/announcement; component test kiểm mount/control/error/ACTIVITY. Browser test riêng dùng hai Chromium, ba tài khoản test, backend/Mongo/native mediasoup thật và tone tổng hợp; đo PCM sau giải mã, không chỉ giá trị gain.

```powershell
$env:COLEARNIA_DB_TEST_PORT = '<cổng Mongo replica set test riêng>'
pnpm test:browser:audio
```

Chromium phải được cài sẵn; có thể đặt `COLEARNIA_BROWSER_EXECUTABLE` trỏ executable local. Fixture mở Vite 5299 và native UDP 40188; không chạy đồng thời với integration dùng cùng port. Test tạo DB riêng qua harness và cleanup DB đó; không seed/reset dữ liệu người dùng. Cookie test chỉ cấp nội bộ CDP, không ghi evidence.

Kiểm tone qua browser không thay nghe mic/loa người thật, TURN, hai mạng hoặc gate năm người. Kết quả/giới hạn thực chạy ghi ở evidence SCRUM-119; không suy Done từ unit/native xanh.
