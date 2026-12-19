# Điều khiển recording và kênh bản ghi — 19/12/2026

## Nguồn và môi trường

- Nhánh `codex/recording-controls-library`, nền `main` tại `60919db877de9446fb131e2c28d06a697d8bbb15` (PR #238). Thay đổi chưa commit; đối chiếu [manifest nguồn](2026-12-19-recording-library-source.json) thay vì coi SHA nền là build đã chứa thay đổi.
- Windows, Node 26.15.1, pnpm 11.5.2; Chromium headless có sẵn, profile/cookie riêng. Cài frozen lockfile thành công sau khi tăng timeout tải runtime, không sửa dependency/config của repo.
- Tái sử dụng recording runtime, list READY và content/Range M2. Không thay contract API/quyền/DB/index/quota/helper/encoder. Contract UI WorkspaceShell thêm panel `recordings` và callback `onSelectRecordings`. Không deploy staging trong lượt này.

## Hành vi và điểm nối

- Chỉ báo trong header/dock thật có nút Dừng ghi cho host hiện hành; STARTING có Hủy ghi. Chưa đồng bộ/sending/unknown khóa mutation mới; unknown đối soát cùng intent. STOPPING/PROCESSING không có Stop/Start thay thế.
- Component indicator vốn đã mount trong `MainCallProvider`; không sửa bố cục provider hoặc `RoomShell`, không đụng các slot board/freeze của Quân. Dialog dùng cùng runtime; unmount không gửi Stop.
- Sidebar có nhóm Bản ghi và một kênh **Bản ghi · [tên phòng]** cho mỗi phòng LIVE còn quyền đọc. Không cần owner/admin tạo tay; mục này dùng cùng định danh/quyền của phòng gốc, không thêm loại channel DB hoặc bản sao metadata/video. Có trạng thái rỗng trước video đầu tiên; video tự xuất hiện sau khi server commit READY, đọc lại mỗi 10 giây khi tab đang hiển thị.
- `/workspaces/:workspaceId/channels/:channelId/recordings` mở trong WorkspaceShell, giữ sidebar; không còn trang danh sách tách khỏi app. Chuyển từ phòng LIVE sang kênh bản ghi không join/leave hoặc thay call owner, chỉ thu gọn cuộc gọi đang mở khi cần.
- Mở xem dùng tab hiện tại tại `/recordings/:recordingId`, player lớn và vẫn giữ Workspace/sidebar, không autoplay. AuthBoundary giữ đích bản ghi qua đăng nhập, sau đó đi qua WorkspaceOpen/ChannelWorkspace và danh sách phòng được cấp quyền. Content vẫn là endpoint có credentials/Range/ACL; không có URL R2 công khai hoặc tải xuống mới.
- Đổi route/kênh, mất phiên, lỗi video hoặc list xác nhận 401/403/404 thu nguồn player bằng pause/remove src/load. Lỗi đồng bộ tạm thời giữ player và dữ liệu gần nhất, kèm thông báo thử lại. Các mục READY cũ không bị hiểu là recording mới đã sẵn sàng. Không hiển thị video giả từ trạng thái PROCESSING.
- Cache danh sách tách theo tài khoản/phiên đăng nhập; đổi tài khoản không dùng lại metadata/player của tài khoản trước.
- “Đã lưu bản ghi” tự ẩn sau 3 giây cho đúng attempt; poll không làm hiện lại, recording mới/lỗi/unknown không bị callback cũ ẩn mất.
- Tinh chỉnh gallery sau góp ý: lưới thẻ responsive với vùng bìa minh họa 16:9, ngày và giờ lưu, bấm toàn thẻ để mở xem. Bìa là đồ họa Film/Play, không giả ảnh lấy từ clip và không preload hàng loạt video/private content. Toolbar chỉ giữ tiêu đề và số mục đã tải, đã bỏ Về phòng họp/Làm mới theo yêu cầu; khi còn phân trang, số mục có dấu `+`.

## Các bước UI đã chạy

1. Mở fixture có nhãn tại `/test/browser/recording-library/` trên Vite port 5299, viewport 1440 × 960; kiểm danh sách nằm trong WorkspaceShell, sidebar có kênh bản ghi được chọn. Chuyển sang phòng LIVE rồi quay lại kênh bản ghi; kiểm Mở xem ở tab hiện tại và quay lại danh sách qua Tất cả bản ghi.
2. Mở dialog, Tab còn trong dialog, Escape đóng dialog; kiểm bố cục và chụp ảnh.
3. Đổi viewport 390 × 844; mở drawer, chọn kênh bản ghi, drawer đóng và trả focus về nội dung. Kiểm không tràn ngang, vẫn truy cập được nút dừng. Đổi host qua fixture làm nút dừng biến mất; hoàn host rồi dừng chuyển sang PROCESSING và bỏ nút dừng. Chuyển READY giả, thấy thông báo đã lưu và tự ẩn sau 3 giây.
4. Xem lại trực tiếp các ảnh sau khi chạy. Fixture không có auth/recorder/R2 thật; ảnh không chứng minh video có hình/tiếng, seek hoặc thu quyền byte trên staging.

Ảnh sau thay đổi:

- [Danh sách desktop](2026-12-19-recording-library-desktop.png).
- [Dialog desktop](2026-12-19-recording-dialog-desktop.png).
- [Danh sách và nút dừng trên màn hình hẹp](2026-12-19-recording-library-mobile.png).

## Lệnh và kết quả

```powershell
pnpm install --frozen-lockfile
pnpm exec node --version
pnpm check
pnpm media:smoke
pnpm exec vitest run --config vitest.browser-audio.config.ts tests/browser/recording-library.browser.ts
```

- Frozen install: đạt; Node 26.15.1.
- Typecheck web và browser tests: đạt.
- Chromium fixture: 1/1 đạt; đã kiểm desktop/mobile, dialog và bàn phím, đổi host, dừng qua cùng runtime port giả.
- Native media smoke: đạt worker/Router Opus/VP8; không chứng minh browser/TURN/recording.
- `pnpm check`: bản kênh sidebar đạt toàn cổng, gồm harness 55 đạt/1 skip theo nền tảng, format, lint, typecheck và build contracts/server/web. Vitest: 171 file đạt, 1.865 test đạt, 2 skip hiện có. Chromium fixture sau cùng: 1/1 đạt.
- Build web: `index-CpXQT-PF.css`, `index-PFXqpQhi.js`. Vite vẫn cảnh báo bundle JS lớn hơn 500 kB; không thay ngưỡng cảnh báo.
- `git diff --check`: đạt; manifest SHA-256 cập nhật theo nguồn/test/runbook hiện tại.
- Sau tinh chỉnh gallery: 9/9 test playback/page/auth, ESLint và typecheck web đạt; browser fixture 1/1 đạt. Fixture có hai bản ghi, kiểm hai thẻ cùng hàng ở desktop, xếp dọc ở mobile, không tràn ngang. Các ảnh gallery đã chụp lại. Cổng đầy đủ 1.865 test ở trên là lượt trước tinh chỉnh layout này.
- Build web sau gallery đạt: `index-UJJz392W.css`, `index-CauPOdNO.js`; giữ cảnh báo kích thước bundle hiện có.
- Theo yêu cầu dùng cùng tab: Mở xem dùng router nội bộ, giữ Workspace/call owner và có Tất cả bản ghi để quay lại. Test gần thay đổi 10/10, ESLint/typecheck web đạt; Chromium fixture 1/1 kiểm mở xem và quay lại ngay trong tab hiện tại. Không có `target=_blank` trên link video.
- Đồng bộ viewer: cùng khung 1.600 px với gallery, header gộp vào thẻ video với mũi tên quay lại nhỏ cạnh ngày/giờ lưu, không còn tiêu đề Xem bản ghi hay nút lớn tách hai phía; player nằm trong thẻ, giới hạn 64dvh, loading bên trong vùng video. Đã bỏ Về phòng họp và Làm mới, giữ tự đồng bộ và Thử lại khi có lỗi. Test playback/page/auth 9/9, ESLint/typecheck web và browser fixture 1/1 đạt sau thay đổi này.

## Sửa lỗi chờ tải vô hạn và kiểm clip thật

- Tái hiện trên app thật ở local: video giữ `readyState=0`, `networkState=0` sau 15 giây. Cleanup của effect xóa `src`; StrictMode chạy lại effect trên cùng DOM nhưng setup cũ không khôi phục nguồn. Đã thêm regression dưới StrictMode, xác nhận fail trước sửa và pass sau sửa.
- Setup mới khôi phục đúng content URL khi StrictMode replay, vẫn pause/remove src/load khi thực sự unmount/đổi clip/mất quyền. Không thay cache/ACL/R2/pipeline hoặc tự autoplay. Browser fixture nay cũng mount StrictMode giống app.
- Dùng tài khoản test local đã có trong profile Chromium riêng, đăng nhập nội bộ không in credential/cookie, phát muted và đóng/đăng xuất session test sau kiểm. Không đăng ký/seed/reset hoặc sửa video người dùng.
- Hai file R2 thật trả Range 206, 64 KiB đầu trong khoảng 233–338 ms, `Content-Type: video/mp4`, `moov` tại offset 32. Không có thao tác ghép lại khi mở xem.
- Clip thử 50,6 giây/1280 × 720: sau sửa, giây 6 có `readyState=4`, loading tắt; phát chạy tới khoảng 2,96 giây, tua đến 20,96 giây. Quay lại gallery rồi mở lại đúng clip trong cùng tab: giữ `src`, `readyState=4`, duration 50,6, loading tắt. Đây là kiểm phát/tua video đã lưu thật; vì muted nên không xác nhận nghe tiếng hoặc đối soát đồng bộ âm thanh.
- Unit playback/auth: 9/9 đạt; ESLint/typecheck web đạt. Chromium fixture StrictMode: 1/1 đạt. Cổng toàn repo ở trên thuộc lượt trước bản sửa StrictMode này.

## Phân biệt lỗi tải danh sách và lỗi phát video

- Hai ảnh lỗi người dùng gửi không có HTTP status hoặc mã MediaError, nên không đủ kết luận nguyên nhân lịch sử là mất quyền hay file hỏng. Kiểm hiện tại hai clip trả Range 206; list và content vẫn truy cập được.
- Tìm thấy nhánh UI trước đây gỡ player khi bất kỳ lần đồng bộ danh sách nào thất bại. Đã sửa: giữ nguyên DOM/source/vị trí phát khi lỗi mạng/503 và còn dữ liệu đã tải; chỉ thu player khi xác nhận 401/403/404. Content vẫn kiểm quyền tại endpoint hiện hành.
- Thông báo phân biệt hết phiên, mất quyền/kênh không khả dụng, máy chủ bận, dịch vụ chưa sẵn sàng; player dùng MediaError để phân biệt gián đoạn mạng và lỗi giải mã. Không suy mất quyền từ sự kiện media error đơn thuần. Nút thử lại vừa nội dung, không giãn hết chiều ngang.
- Regression mô phỏng 503 rồi 403 xác nhận cùng video DOM được giữ khi 503 và source bị dọn khi 403; test media network error kiểm thông báo và retry. Suite playback/auth/provider 13/13, ESLint/typecheck web đạt. Chromium fixture chạy ngoài sandbox 1/1 đạt; lượt trong sandbox thất bại khi Chromium đóng trước khi kiểm UI.
- Kiểm lại clip mới thật 11,47 giây/1280 × 720: giây 3 đạt readyState 4, phát tới 2,96 giây, tua tới 6,69 giây; quay lại gallery/mở lại đạt readyState 4, loading tắt. Phát muted nên chưa xác nhận nghe tiếng.
- Cổng `pnpm check` sau sửa xử lý lỗi đạt cả harness, format, lint, typecheck, test và build; bundle web `index-3YY8TIY0.css` / `index-DuoEi8ht.js`. Vẫn có cảnh báo bundle lớn hiện hành, không thay ngưỡng hoặc bỏ check.

## Giới hạn và ca còn thiếu

### Cập nhật sau mã SERVER_BUSY người dùng cung cấp

Blocker DIRECT được sửa sau khi người dùng giao tiếp task; xem [kiểm tra index DM và bằng chứng giữ dữ liệu](2026-12-19-dm-index-preflight.md). Các mục bên dưới mô tả thời điểm trước bản sửa DM.

- Người dùng còn lỗi sau bản sửa stream: xác nhận checksum module container trùng bản build. Tái hiện thật hai lượt, mỗi lượt 4 GET list đồng thời: mỗi lượt 2 response 200 và 2 response 503 SERVER_BUSY sau 15–18 ms. Bản sửa trả admission trước stream chưa giải quyết việc từ chối burst ngay khi hai lượt metadata đang bận.
- Bổ sung hàng chờ FIFO hữu hạn: giữ số thực thi cũ, chờ tối đa `2 × processLimit` và `min(1000 ms, queryMs)`; disconnect/timeout gỡ waiter, slot handoff không nhân capacity. Khi được lượt vẫn kiểm deadline/readiness và quyền hiện hành. Regression burst có blocked metadata xác nhận fail trước sửa `[200,503,503]`, pass sau sửa; test riêng overflow, timeout/error và abort/replacement không rò slot.
- Sau cập nhật hàng chờ, 43/43 test gần thay đổi đạt; server typecheck/build, ESLint, media smoke đạt. Rebuild/recreate lại image local cùng override. Hai lượt 4 GET thật nay cả 8 response đều 200 (24–79 ms). Auth/Workspace/channels/members/recordings trong đợt request kết hợp tiếp tục 200; DIRECT vẫn có blocker preflight nêu dưới. Chưa chạy lại cổng pnpm check toàn repo sau bản sửa này.

- Envelope `SERVER_BUSY` / `Vui lòng thử lại.` khớp nhánh `pending >= processLimit` của recording playback. Tái hiện bằng stream fixture giữ slot: list trả 503 dù không cần tải byte. Regression thất bại trước sửa, đạt sau sửa.
- Metadata admission hiện trả sau coordinator/ACL/DB, trước byte stream; stream vẫn giữ download registry slot, quota process/Workspace, deadline và revocation như cũ. Không tăng giới hạn tải hoặc sửa DB/index/schema. Regression giữ quota stream và từ chối quyền, bounded metadata và release khi lỗi.
- Sau bản sửa backend: 41/41 test gần thay đổi (playback server/web, download registry, coordinator) đạt; server typecheck/build, ESLint và media smoke đạt. Cổng `pnpm check` toàn repo nêu phía trên thuộc lượt trước bản sửa admission này.
- Local dùng image dẫn xuất `colearnia-recording-local-server:playback-admission-local` từ image recorder `41127f3`, chỉ thay JS playback đã build; override Compose trong `test-results/recording-local/compose.playback-fix.json`. Chỉ recreate server local, giữ Mongo/volume; không deploy staging. Hai Range thật 206, đầu 64 KiB khoảng 205–207 ms. Clip 11,47 giây phát/tua/mở lại đạt readyState 4 (muted).
- Hai lượt kiểm đồng thời `/auth/me`, Workspace, channels, members và recordings qua Vite proxy đều 200. Sau restart, DIRECT trả 503 DEPENDENCY_UNAVAILABLE: preflight đọc thật báo `ix_conv_direct_member` UNSUPPORTED_INDEX. Index có participant array trong khi preflight scalar hiện hành từ chối multikey; chưa sửa miền chat hoặc dữ liệu từ task recording. Không coi DIRECT đã đạt sau restart. Mã/status của các request khác trong ảnh lịch sử chưa được cung cấp, không suy tất cả cùng nguyên nhân.

- Chưa chạy trọn hành trình tạo recording mới → stop/end → R2 READY trong lượt này; đã kiểm phát/tua/mở lại clip thật đã có như mục trên. Chưa kiểm nghe tiếng, nhiều tài khoản trong cùng phiên, host transfer/reconnect và revoke PRIVATE giữa stream trên backend thật. Unit/fixture dùng provider giả chỉ chứng minh phần đã mô phỏng.
- Sau yêu cầu chạy app của người dùng, đã khởi động lại Mongo/server của stack recording-local hiện có và giữ nguyên volume. Client Vite 5173 dùng source nhánh hiện hành; backend Linux dùng image local sẵn có `colearnia-recording-local-server:41127f3` (miền recording/main-runtime/contracts không có delta so với main nền). `/api/v1/system/status` trực tiếp 3001 và qua proxy 5173 đều 200, database/media/recording connected. Đây là kiểm readiness, chưa là kiểm clip có hình/tiếng/seek.
- Chưa có ảnh/video trước–sau của cùng build tích hợp, chỉ có ảnh sau thay đổi của fixture. Cần bổ sung trước khi nghiệm thu đầy đủ theo brief.
- Không chạy DB migration/seed/reset. Soak 3 giờ và tải kết hợp vẫn là gate riêng hiện hành, không suy từ smoke/clip ngắn.
