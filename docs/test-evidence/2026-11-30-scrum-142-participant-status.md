# SCRUM-142 — trạng thái mic/camera và người đang nói

Ngày kiểm: 30/11/2026, Asia/Bangkok. Nhánh `feat/scrum-142-media-status-speaking`, base `5b4bfc1` (#165 +#166); patch chưa commit/push/deploy. Task nguồn DEMO-STATUS-01 được người dùng cung cấp đầy đủ trong chat. Không đổi Jira, ACL, schema server hoặc mở consumer nhóm.

## Đã triển khai

- Selector trạng thái theo đúng session/epoch/viewer participant/generation/audience/policy/scope và roster hiện hành. Source descriptor công khai đã lọc quyền quyết định publication; thiếu track/playback không bị ghi là người kia tắt thiết bị.
- Roster và tile (kể cả camera off) cùng state; icon +nhãn/tooltip mic/camera, chữ Đang nói và viền. Dùng lại cameraStatus, reporter playback được fence bởi source/track hiện hành.
- Meter MIC trong AudioGraph cuộc gọi, dùng source node/AudioContext cũ, một scheduler 10Hz; có attack/release và ngưỡng hysteresis. SCREEN_AUDIO không làm sáng người nói. Local MIC mượn capture đang có, không thêm getUserMedia hoặc đường phát ra loa.
- Source pause/replacement, resync, mất signaling, scope/generation/leave/logout/revoke và ended tháo meter. Callback cũ không hồi viền; borrowed track vẫn do owner media đóng.

Contract và giới hạn: [participant-media-status](../contracts/participant-media-status.md).

## Kiểm đã chạy

- Build contracts và web typecheck đạt trong lượt tích hợp.
- Test gần thay đổi cho graph, snapshot, selector, camera và roster/tile đã đạt. Ca năm người ở đây là fixture, không phải năm tài khoản/backend thật.
- `pnpm media:smoke` exit 0: native mediasoup worker/Router Opus/VP8; không chứng minh mic/camera/TURN.
- Browser local bằng ChatGPT in-app browser, Windows, URL `/test/browser/participant-status/` trên Vite loopback 5173: production components/runtime +Web Audio thật, snapshot/roster giả lập và âm oscillator tổng hợp, output tới stream sink để không phát loa. Không dùng mic/camera hoặc credential người dùng.
- Browser: ban đầu chưa đồng bộ; sau snapshot hai mic bật, ba mic tắt, năm camera tắt. An nói chỉ An có chữ/viền, Cùng nói có An+Bình, Im lặng bỏ indicator; server PAUSED An bỏ indicator/giữ Bình; đóng/mở roster không tăng 2 output; mất đồng bộ có nhãn đồng bộ và meter/listener/timer về 0; rời/thu quyền đưa cả output/meter/listener/timer về 0. Đây không phải kiểm layout production với backend thật.
- `git diff --check` đạt.

`pnpm check` tại workspace chính dừng ở prettier vì hai file có sẵn ngoài task trong `.scrum75-worktree/docs/` (archive/TECHNICAL-PLAN-v1.md và technical-plan.md). Giữ nguyên chúng. Chạy lại đúng patch trong worktree sạch tách biệt; dùng dependencies đã cài và chỉ tắt pnpm tự install dependency trước scripts vì modules dùng junction. Các cổng format/lint/typecheck/test/build giữ nguyên. `pnpm check` trong checkout sạch exit 0: harness 54 đạt/1 skip, format/lint/typecheck đạt, 92 test files với 1.207 test đạt, contracts/server/web build đạt. Build web còn cảnh báo kích thước chunk trên 500 kB; không thay giới hạn để bỏ cảnh báo.

## Còn nghiệm thu trước Done

- Hai tài khoản browser +backend thật: mic thật nói lần lượt/chồng, local mic tắt không giữ capture, autoplay/suspended, server pause và camera PAUSED/SWITCHING/chờ hình, reconnect/logout/revoke. Ở lượt fixture ban đầu Docker/backend chưa chạy. Sau đó đã chạy app thật local 5193/backend 3193/Mongo test 27193, tạo hai tài khoản cùng Workspace/kênh LIVE và kiểm API login/access thành công. Người dùng xác nhận “tôi test thấy ổn” sau bản chỉ viền; chưa cung cấp kết quả từng ca AC, thiết bị/mạng và năm người nên không suy toàn bộ danh sách này đã đạt.
- Năm tài khoản thật theo gate và đo background/listener/analyser baseline trên thiết bị/mạng thật. Năm tile fixture/unit không thay ca này.
- Nhóm/private tiếp tục kiểm khi consumer đó mở; hiện meter MAIN chỉ theo track/source được phép, không dựa eligibility toàn LIVE hoặc gain=0 để cách ly.
- M5 review viền và mobile/dark/layout thật; M4 review nguồn metadata nếu consumer sau này cần mở rộng. Cần review/checks/merge và bàn giao/AC thật trước Done.

## Chạy fixture lại

Từ root chạy `pnpm --filter @colearnia/web dev`, mở `http://127.0.0.1:5173/test/browser/participant-status/`, bấm Bắt đầu fixture. Nút An nói/Bình nói/Cùng nói/Im lặng, Pause/resume, Mất đồng bộ/Đồng bộ lại và Rời/thu quyền đối soát nhãn và diagnostics. Pin hoặc đóng/mở roster không tạo meter mới. Không coi fixture là ứng dụng cuộc gọi đã xác thực.

## Điều chỉnh hiển thị theo người dùng ngày 30/11/2026

Người dùng yêu cầu chỉ hiển thị viền khi đang nói. Đã bỏ icon/nhãn mic-camera và chữ Đang nói mới thêm; giữ bố cục tên/host và cameraStatus có sẵn. Tile/roster chỉ thêm outline cho speaking, aria-label cung cấp tên người đang nói cho công cụ trợ năng. State/meter và cleanup không đổi. Kết quả browser fixture mô tả ở trên thuộc bản có badge trước điều chỉnh; không coi là bằng chứng browser cho giao diện chỉ viền mới.

Sau điều chỉnh chỉ viền: eslint gần thay đổi, web typecheck và 51 test gần thay đổi đạt. Chạy lại pnpm check toàn bộ cùng patch trong checkout sạch đạt exit 0: harness 54 pass/1 skip, 92 test files/1.207 test pass, format/lint/typecheck/build đạt. Media runtime không đổi sau lượt media:smoke đã đạt ở trên.

## Review: camera bị rebind bởi delta người khác

Đã tái hiện bằng DOM regression với runtime thật: camera A đang phát, các delta PUBLISHING/PAUSED của mic B dựng lại CameraView của A; callback đổi identity làm effect video thay srcObject. Test trước sửa fail ở so sánh identity của srcObject. Sửa MeetingTile giữ callback ổn định và đọc camera/reporter hiện hành qua ref cập nhật bằng layout effect. Sau sửa 52 test gần thay đổi đạt; srcObject, video element, play/frame subscription của A giữ nguyên qua delta B, reporter dùng đúng CameraView mới. Đây là kiểm jsdom, chưa chứng minh camera vật lý không chớp. Kết quả pnpm check 1.207 test phía trên thuộc bản trước sửa này.

## Review: phân biệt ghim với speaking

Viền pinned đổi sang --meeting-line và bỏ inset shadow màu accent; giữ layout/nút ghim hiện hành, outline accent chỉ dành cho speaking. Thêm nút đổi theme ở browser fixture để đối soát. Browser local in-app đã kiểm theme light/dark: ghim An im lặng + Bình nói, An ghim nói rồi im lặng; pinned giữ border trung tính (light rgb(217,224,232), dark rgb(67,83,105)), không shadow/outline khi silent. Speaking có outline accent, hết speaking mất outline mà không mất pin. Đây là kiểm components/CSS thật với audio tổng hợp, không phải camera/mic vật lý. Hai DOM regression và eslint gần thay đổi đạt; git diff --check đạt.
