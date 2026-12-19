# Sân khấu recording theo màu và ô camera của app

## Thay đổi

- Giữ recorder server GStreamer, nguồn MAIN và audio graph hiện hành. Không capture DOM/màn hình cá nhân, không ghi toolbar/chat hoặc nhóm riêng. Không thay DB/index/quyền, không sửa component sân khấu đang do nhóm khác phụ trách.
- `recording_stage.py` vẽ Cairo/Pango sau compositor: palette sáng từ meeting-v3.css, nền sân khấu, avatar tròn, chữ cái hai từ cuối giống CameraPlaceholder, tên nhỏ ở góc, border và góc bo. Test đối chiếu màu trong CSS app để bắt drift.
- Bố cục chung 720p: lưới hai cột, hàng cuối lẻ ở giữa; 5 người dùng 2+3. Share vùng lớn giữ aspect ratio với rail camera. Camera center-crop trước scale và phủ ô; không chèn chữ khổng lồ hoặc tách thanh tên tối phía dưới.
- Avatar chỉ hiện khi chưa có decoded camera frame; đang đợi source thì báo đang tải camera. Tên là plain Unicode, ellipsis hữu hạn, không Pango markup/URL ảnh. MAIN roster/generation, từ chối nguồn riêng, input cut/EOS/drain và download ACL giữ nguyên.
- Server dùng giao diện sáng chung, thứ tự participant ổn định; không theo theme/pin/local-self của từng người. Không tự vẽ host/mic badge khi chưa có metadata có thẩm quyền. Không tái render clip cũ.
- Docker runtime/test/PoC thêm Python Cairo/GI Cairo/Pango introspection; preflight kiểm Cairo imports và plugin cairooverlay/aspectratiocrop. Build image cần dependency mới.

## Kiểm đã chạy

- Linux isolated image `colearnia-recording-stage-style-tests:local`, 2 CPU/3 GiB, network none; mounts chỉ scripts/source CSS/build server và output synthetic. Không mount env/credential/data người dùng.
- Lượt native đầu kế thừa image grid test có sẵn, Node 26.13.1; đã tạo image `colearnia-recording-stage-style-tests:pinned` lấy Node 26.15.1 từ app image và chạy lại toàn bộ native RTP/MP4 assertions đạt. Mã helper/writer dùng dist build hiện tại qua bind read-only; ảnh bàn giao là lượt pinned cuối.
- 31/31 Python tests đạt (27 capture/lifecycle cũ, 4 visual): geometry 1–64 roster không overlap/out-of-bounds, palette CSS, bo góc, avatar/camera và tiếng Việt/ellipsis/plain text.
- Native RTP → GStreamer → writer → MP4 encode/decode/pixel đạt: 5 camera off, camera on phủ cạnh ô, camera off lại, generation cũ bị loại, share cùng rail, stop share về grid, một người, MAIN rỗng và cut/drain. Full MP4 decode bằng FFmpeg không lỗi. Nguồn màu/video tổng hợp, không phải webcam hoặc R2 thật.
- Server recorder/playback 40/40 test đạt. `pnpm media:smoke` đạt worker/Router; không suy TURN/thiết bị thật từ smoke.
- Lượt đầu cần bổ sung Pango namespace; native phát hiện test image có helper JS cũ và binding Gst.Fraction không nhận constructor. Đã dùng current server build và util_set_object_arg đúng API; không bỏ assertion. Xem frame sau native, thấy letterbox do scale trước crop; đã chuyển crop trước scale, thêm assertion camera phủ cạnh ô và chạy native lại đạt.
- Lượt pnpm check đầu bị lint ở diagnostic local do import performance không dùng; đã xóa import, không thêm ignore hoặc hạ gate. Kết quả lượt chạy lại được ghi sau khi hoàn tất.
- Lượt chạy lại `pnpm check` đạt toàn bộ harness/format/lint/typecheck/test/build: 172 file, 1.872 test đạt và 2 skip hiện hành. Giữ cảnh báo bundle web lớn và jsdom canvas hiện có, không thêm ignore.

## App local

- Image `colearnia-recording-local-server:stage-style-local` kế thừa image đã sửa playback/DM; chỉ thêm renderer và dependency. Compose override local `test-results/recording-local/compose.stage-style.json`; chỉ recreate server, giữ Mongo và volume. Không staging deploy.
- Helper preflight image thật `{ready:true}`. Sau khởi động, system status qua Vite 200 database/media/recording connected; auth/Workspace/channels/members/DM/recordings hai đợt đều 200.
- Chưa ghi một cuộc họp mới bằng webcam/mic thật qua UI trong lượt này, chưa xác nhận nghe tiếng/sync/TURN/3 giờ hoặc tải kết hợp. Phần đã kiểm thực là native RTP/MP4 synthetic và readiness/API local.

## Frame giải mã MP4 synthetic

[Manifest SHA-256 nguồn/ảnh](2026-12-19-recording-stage-source.json).

![Camera tắt](2026-12-19-recording-stage-off.png)

![Camera bật](2026-12-19-recording-stage-on.png)

![Chia sẻ và camera](2026-12-19-recording-stage-share.png)

MP4 kiểm thử giữ tại `test-results/recording-local/stage-evidence-pinned/recording-camera-grid.mp4` trên máy local; không phải dữ liệu thật, không upload ngoài workspace.
