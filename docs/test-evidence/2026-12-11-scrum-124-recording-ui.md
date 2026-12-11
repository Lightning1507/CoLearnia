# SCRUM-124 — UI recording và playback

## Bổ sung review PR #221 — phục hồi START chưa rõ

Working tree trên `8e7b58d`, chưa commit/push/deploy bản sửa. Test mới trước sửa đã fail đúng ca START không tới server → transfer/restore policy 1→2→3 → STATUS null/retry CONFLICT, UI kẹt unknown. Sau sửa, dùng RESOLVE_START theo quyền hiện hành để tìm đúng operation hoặc fence delivery muộn trước mở lại control; không suy từ latest row hoặc sửa envelope START cũ.

- Unit/regression mới kiểm absent/fenced, admission và allocation đang chờ phải PENDING, committed FOUND đúng key, recheck host giữa read/gate, DB lỗi không fence và budget không evict marker cũ. Client kiểm transfer/restore, exact outcome, PENDING/sai key và response muộn sau dispose/generation mới.
- Native Linux `main-recording.integration.ts` đạt **6/6**: ca mới qua socket/auth/host transfer→restore/Mongo thật kiểm old-host bị deny, absent operation FENCED, delivery cùng key kể cả rebased envelope bị chặn, START mới chủ động được nhận, committed operation tìm lại đúng attempt và chỉ có một recording. Capture/helper/writer thật; finalizer admission vẫn giả, chưa R2. Native case dùng ACK làm oracle để biết expected identity; đường mất ACK phía client được inject ở runtime unit, không tuyên bố đã cắt mạng browser thật.
- Bộ gần thay đổi đạt **59/59** qua 6 file contracts/server/web/control/player/entry. Cổng `pnpm check` Linux đạt harness **56/56**, format/lint/typecheck, unit **1.763 pass / 2 skip / 155 files** và build contracts/server/web; web vẫn cảnh báo chunk >500 kB như nền; lượt trước bị Prettier bắt format test integration, đã sửa rồi chạy lại. Hai ca skip giữ nguyên điều kiện suite, không tính pass.
- Chromium UI fixture chạy lại **1/1**, `pnpm media:smoke` đạt. Giới hạn nghiệm thu browser/R2/isolation/fault/soak và lượt native 4/5 trước đó ở báo cáo gốc vẫn giữ; rerun không xác định nguyên nhân lượt lỗi cũ.
- [Manifest nguồn sau review](2026-12-11-scrum-124-review-source-manifest.json) phân biệt bản sửa và ảnh fixture chạy lại; manifest gốc bên dưới giữ lịch sử trước review, không đại diện nguồn/ảnh hiện tại.

Phần dưới là báo cáo trước review.

Ngày 11/12/2026, Asia/Bangkok (+07), working tree `feat/SCRUM-124-recording-ui-playback` trên `9ab5951`. Chưa commit/push/deploy, chưa nghiệm thu hoặc Done. [Runbook](../runbooks/recording-ui.md), marker `source-s2-m3-08`.

## Kết quả và ranh giới kiểm chứng

- Windows/PowerShell, Node 26.13.1, pnpm 11.5.2. Check gần thay đổi: 90/90 qua 9 file (web runtime/entry/RoomShell/control/player, server recorder, contracts). Typecheck toàn project đạt. Test server thêm clock/deadline dùng port giả, không phải writer/R2/soak thật.
- Browser UI: Chrome 159.0.8154.58 headless được cài trên Windows, profile test riêng, Vite loopback port 5297. Đạt 1/1 ca STARTING → RECORDING, warning host, panel, đổi role và responsive light 1280×900/dark 390×844; không overflow ngang. Lượt sandbox đầu báo Browser closed; chạy lại cùng runner với quyền spawn browser đã đạt. Lượt cuối sau sửa entry/focus tiếp tục 1/1 đạt; entry kiểm đóng panel trả focus về nút bản ghi và không thay stream/owner.
- Player jsdom dùng HTTP list giả và media methods giả để kiểm URL credentials/session filter, đóng src/load khi collapse/đổi channel/lỗi list 403. Không chứng minh nghe/tua hoặc revoke R2 thật.
- `pnpm media:smoke`: đạt mediasoup worker/Router Opus/VP8 thật, không chứng minh browser media/TURN/recording.
- `pnpm check` Windows lượt đầu fail fixture entry chưa cung cấp RecordingRuntime; đã cập nhật fixture và kiểm lại entry/RoomShell 3/3, bộ gần thay đổi 90/90. Còn lỗi nền không sửa `media-installer.test.ts`: node-fetch không resolve trong thư mục temp. Không skip/giảm/sửa bài để làm xanh. Cùng bài đã đạt trong cổng Linux.
- Docker test sử dụng source overlay read-only vào image integration có GStreamer/FFprobe, không build/push image production. Lượt đầu pnpm báo EBUSY khi rename package.json bind-mounted; đã đổi copy manifest vào filesystem container rồi giữ frozen install, không bỏ cổng.
- `pnpm check` Linux đạt toàn bộ harness 56/56, format/lint/typecheck, **1.752 pass / 2 skip / 155 files**, build contracts/server/web. Hai test skip giữ nguyên theo điều kiện của suite; không tính là pass. Web vẫn cảnh báo chunk >500 kB như nền. Container giới hạn 2 CPU / 4 GiB / pids 256; image `sha256:5a6b4fc6e1585e3356177d20cad663711cb18b690d04a539f393af0c00ff056b`, frozen lockfile hiện tại, source mới mount read-only.
- Native recording Linux opt-in `COLEARNIA_RECORDING_NATIVE_TEST=1`, test `main-recording.integration.ts`: lần đầu 4/5, ca đầu nhận FAILED trước RECORDING khi chạy đồng thời với cổng Linux; chưa xác định nguyên nhân nên không kết luận do tải. Chạy lại riêng, giữ nguyên assertion/timeout/code, **5/5 đạt**. Kiểm auth/Socket.IO/Mongo/mediasoup/helper GStreamer/writer thật và `serverTime` trên ACK; finalizer admission vẫn là port giả, không R2. Mongo 8.0.16 rs0 test container riêng, DB UUID của harness tự dọn; đã dừng container sau kiểm, không đụng dữ liệu người dùng.

Nguồn cuối được phân biệt bằng [manifest SHA-256 working tree](2026-12-11-scrum-124-source-manifest.json); ảnh là fixture, image integration không phải build production của manifest này. Các lượt kiểm trong khoảng 22:01–22:25 (+07).

## Ảnh UI fixture

Ảnh chỉ kiểm component/RoomShell với protocol port giả; không auth, tài khoản thật, nguồn MAIN thực hoặc storage.

![Host light, warning và control recording](2026-12-11-scrum-124-ui-host.png)

![Member dark mobile, status và panel](2026-12-11-scrum-124-ui-member-mobile.png)

## Chưa kiểm / điều kiện bàn giao

Chưa chạy luồng browser record → R2 READY → nghe/xem/tua qua kho thật, MAIN/nhóm isolation với media thật, private revoke giữa stream, fault disk/helper/R2 xuyên UI, triển khai staging hoặc soak ghi thật 3 giờ. Fake clock/port/native worker không thay các ca đó. Provider/operator/M2/M4 cần xác nhận admission/index/config/volume/quota trên build tích hợp, M1/M4 review control/ACL; UI không tự bật feature hoặc áp migration. MS3 M3-T15.4 giữ phần soak riêng.
