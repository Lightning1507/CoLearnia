# SCRUM-141 — Bố cục camera, ghim và chia sẻ

[SCRUM-141](https://faker1652005.atlassian.net/browse/SCRUM-141) · DEMO-LAYOUT-01 · `source-demo-layout-01`

## Kiểm tra trên Chrome

Ngày 02/12/2026, khoảng 21:50–22:05 ICT (UTC+7). Chrome 158.0.8127.38 trên Windows, zoom 100%, DPR 1, Vite qua loopback. Baseline `d30dd1b`; bản sau là source trong PR. Mỗi cặp ảnh dùng cùng viewport, theme sáng, trạng thái panel, roster năm người và cấu hình media. Fixture dùng `RoomShell`, `MeetingTiles` và `CallControllerOwner` thật với snapshot thử nghiệm, video canvas đang phát và một camera tạm dừng.

| Ca kiểm                                                                      | Quan sát                                                                                                                                                                                                                                                                                                                         | Kết quả      |
| ---------------------------------------------------------------------------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ------------ |
| Ghim một trong năm, 1280×800                                                 | Nhãn dài từ 843 px xuống 304 px, chữ có dấu và tiếng Nhật được giữ trong accessible name. Đáy ô ghim thẳng hàng với đáy bốn ô phụ. [Trước](images/scrum-141/before-pin-1280.png) · [Sau](images/scrum-141/after-pin-1280.png)                                                                                                    | PASS         |
| Ghim một trong năm, 1440×900                                                 | Ô ghim bên trái, bốn ô phụ trong hai cột bên phải. [Trước](images/scrum-141/before-pin-1440.png) · [Sau](images/scrum-141/after-pin-1440.png)                                                                                                                                                                                    | PASS         |
| Grid 1/2/3/5 người, 900×700, 390×844, 320×640                                | Đủ số ô, toolbar trong viewport, trang không cuộn ngang. [Ghim ở 320×640](images/scrum-141/after-pin-320.png)                                                                                                                                                                                                                    | PASS         |
| Share 16:9, chat mở, 1280×800 và 1440×900                                    | Rail cạnh sân khấu, chat là cột riêng, nhãn share có hàng riêng. [Trước ở 1280×800](images/scrum-141/before-share-chat-1280.png) · [Sau ở 1280×800](images/scrum-141/after-share-chat-1280.png) · [Trước ở 1440×900](images/scrum-141/before-share-chat-1440.png) · [Sau ở 1440×900](images/scrum-141/after-share-chat-1440.png) | PASS         |
| Share dọc ở 1440×900 và 390×844                                              | Video giữ tỉ lệ, content rect nằm trong khung video và có offset ngang. [390×844](images/scrum-141/after-share-portrait-390.png)                                                                                                                                                                                                 | PASS         |
| Share hẹp, roster mở, theme tối ở 1440×900                                   | Roster và rail tách khỏi sân khấu. Đóng roster làm rộng sân khấu và cập nhật offset letterbox. [Ảnh](images/scrum-141/after-share-roster-dark-1440.png)                                                                                                                                                                          | PASS         |
| Resize qua 1279/1280, ghim bằng phím Space, dừng share                       | Panel thay sân khấu ở 1279 px và đứng cạnh sân khấu từ 1280 px. Ghim và DOM video camera được giữ khi dừng share.                                                                                                                                                                                                                | PASS         |
| Participant ghim rời, camera tắt và đổi track                                | Test `RoomShell.test.ts` kiểm xóa ghim sau khi thành viên rời, giữ tile khi camera tắt, tháo `srcObject` cũ và gắn nguồn thay thế.                                                                                                                                                                                               | PASS (JSDOM) |
| Cuộc gọi năm client, camera/mic thật, bộ chọn màn hình, audio liên tục       | Đã chạy bổ sung ngày 05/12 với Mongo và SFU thật; bị chặn bởi lỗi đóng signaling khi packet media cũ chờ gửi. Chi tiết bên dưới. Các ảnh trước/sau ở trên vẫn chỉ là fixture.                                                                                                                                                    | BLOCKED      |
| Điều hướng Workspace trong cuộc họp thật, DISCUSSION và thiết bị mobile thật | Cần môi trường tích hợp cùng SCRUM-120.                                                                                                                                                                                                                                                                                          | NOT TESTED   |

## Kiểm bổ sung luồng thật ngày 05/12/2026

Source `f323bb6be64f1851b948a17b9fbcbba4d524e179`, Windows/Chrome, Vite local. Dùng harness `main-auth-media-harness.ts` với `productionRuntime: true`, `text: true`, `localDirectMedia: true`; Mongo replica set trong container riêng, database thử nghiệm riêng. Năm tài khoản độc lập trên `client1.localhost` đến `client5.localhost`, auth và MAIN runtime thật, native mediasoup worker, không dùng video canvas hoặc fake media device. Năm client dùng cùng một máy và camera tích hợp; đây không phải kiểm năm thiết bị, hai mạng hoặc TURN.

- Đã có thời điểm roster đủ năm người. Camera vật lý phát và được nhận qua SFU: mẫu phía client 2 lúc `2026-12-05T01:03:02.851Z` có SEND/RECV `connected`, camera 640×480, video nhận giải mã 1.362 frame và 9.783.092 byte. Số này chỉ chứng minh luồng camera đã chạy trong lượt thử, không chứng minh năm camera ổn định hoặc audio liên tục.
- Tái hiện mất signaling khi thêm client, cả khi chưa bật camera/mic và chưa ghim/đổi panel. Client hiện “Chưa hoàn tất cuộc gọi” / “Trạng thái phòng đã thay đổi. Hãy đồng bộ và thử lại.” [Ảnh client 4, viewport 768×763](images/scrum-141/real-sfu-join-conflict-2026-12-05.jpg).
- Quan sát server lúc `2026-12-05T01:09:42.706Z`: callback dispatch của `createMainSocketPort` trả `false` cho `media.sources.snapshot`. Stack đóng kết nối đi qua `main-socket-port.ts:80` → `stop()` → `socket.disconnect(true)`. Packet có `policyRevision` và `audienceEpoch`; nhánh kiểm cursor trong `main-runtime.ts` chỉ discard projection cũ của `session.changed`, `host.changed`, `session.snapshot`, còn loại media này đi tới `false`. Đây là hướng điều tra; chưa sửa hoặc xác nhận bằng regression test.
- Sau khi socket đóng, một số client nối lại với mic/camera tắt, số khác nhận `CONFLICT` khi resume. Vì vậy chưa thu được cặp ảnh trước/sau cùng viewport với năm camera thật, chưa kiểm share thật hoặc đo audio khi ghim/đổi panel. **Không đạt nghiệm thu luồng thật; chưa đề nghị approve dựa trên lượt này.**

Harness bổ sung là công cụ chẩn đoán local tạm thời. Kết quả Vitest của harness chỉ phản ánh khởi tạo và cleanup fixture, không có assertion cho các AC manual ở trên và không được tính là các AC đã pass. Không đưa cookie, token, nội dung websocket hoặc dữ liệu DB vào evidence. Phần server giữ nguyên trong lượt này theo giới hạn không sửa code của người khác; cần xử lý lỗi signaling rồi chạy lại toàn bộ ca thật theo yêu cầu reviewer.

Kiểm lại trên worktree này sau khi cất công cụ chẩn đoán tạm: `pnpm check` exit 0 (harness, format, lint, typecheck, 1.443 test, build); `pnpm media:smoke` exit 0 (worker/Router Opus/VP8); `pnpm audit --audit-level=high` exit 0, còn một cảnh báo low. Các lệnh này không xác nhận AC manual bị chặn ở trên. Dịch vụ Vite, harness SFU và container Mongo riêng đã được dừng sau lượt thử.

## Ảnh luồng thật bổ sung chiều 05/12/2026

Source `ffc1db4` (phần runtime/layout không đổi so với `f323bb6`). Các ảnh dưới đây chụp trực tiếp Chrome trong phiên MAIN thật, với **hai client đang kết nối**, hai lần capture độc lập từ cùng camera vật lý 640×480 trên một máy. Không dùng canvas hoặc fake media device. Đã thử thêm đủ năm client nhưng lượt đó lại rớt signaling; các ảnh dưới đây **không phải bằng chứng năm client/năm camera ổn định**.

Hai cặp 1280×800 giữ cùng roster, thiết bị và bản code. “Trước/sau” ở đây là trước/sau thao tác UI; chưa có cặp chạy luồng thật trên baseline code cũ. Panel chat chỉ kiểm bố cục, nội dung chat trong harness vẫn báo chưa khả dụng.

| Trước ghim, hai camera thật                                                                    | Sau ghim client 4, hai camera thật                                                          |
| ---------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------- |
| ![Hai camera thật trước ghim, 1280×800](images/scrum-141/real-two-cameras-before-pin-1280.jpg) | ![Hai camera thật sau ghim, 1280×800](images/scrum-141/real-two-cameras-after-pin-1280.jpg) |

| Panel đóng, giữ ghim                                                                            | Panel chat mở, giữ ghim                                                                          |
| ----------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------ |
| ![Camera thật với panel đóng, 1280×800](images/scrum-141/real-two-cameras-chat-closed-1280.jpg) | ![Camera thật với panel chat mở, 1280×800](images/scrum-141/real-two-cameras-chat-open-1280.jpg) |

Share được chọn qua **bộ chọn Chrome Tab thật**, nguồn là tab client 2 chứa Workspace thử nghiệm, tắt âm thanh tab. Phía client 4 nhận được video share 1044×960 qua SFU và hai camera 640×480; ảnh nhận thực tế có kích thước 768×706. Hai ảnh phía gửi bị crop ngoài ý muốn khi capture nên không dùng làm cặp đối chiếu 1280×800.

![Client nhận share thật qua SFU và hai camera, 768×706](images/scrum-141/real-sfu-share-receiver-768.jpg)

Đã đo 20 mẫu phía nhận từ `2026-12-05T11:25:30.257Z` đến `11:25:49.378Z` (18:25 ICT), trong lúc ghim host và mở panel chat. Hai PeerConnection hiện hành giữ `connected`, số PeerConnection đã tạo và số lần `track.stop()` không tăng; ba DOM video giữ binding 1/2/3 và thời gian phát tiếp tục tăng. RTP audio giữ cùng SSRC, packet tăng từ 872 lên 1.828, `totalSamplesReceived` từ 836.640 lên 1.754.400, `concealedSamples = 0`. Tuy nhiên `totalAudioEnergy = 0` suốt lượt đo: chỉ xác nhận RTP liên tục trong lượt hai client, **chưa xác nhận giọng nói nghe được hoặc audio không gián đoạn theo AC năm client**. [Số liệu đã lọc](data/scrum-141-real-audio-2026-12-05.json) không chứa cookie/token/payload signaling.

Kết quả bổ sung: có ảnh camera và share thật để review bố cục; nghiệm thu đầy đủ năm client và audio giọng nói vẫn **BLOCKED**, không thay kết luận của lượt trước. Không sửa code server để tạo các ảnh này.

Thay đổi của lượt bổ sung chỉ gồm Markdown, JPEG và JSON. `pnpm check:harness`, Prettier trên hai tệp văn bản và `git diff --check` đạt; đã mở kiểm tra năm ảnh và đối chiếu kích thước file. `pnpm check` với 1.443 test ở phần trên chạy trên cùng source runtime/layout, chưa chạy lặp lại cho phần bổ sung ảnh này.

## Kiểm trực tiếp nền camera trên localhost:5199 ngày 05/12

Cổng `5199` chạy Vite từ checkout chính `ce99752`, proxy vào server local `3099`. Khi bắt đầu kiểm, checkout này vẫn dùng `object-fit: contain`; bản `cover` ở PR/worktree trước đó chưa được áp vào source đang phục vụ cổng này. Đã áp đúng quy tắc camera `cover` + căn giữa của commit `9cdc21e` vào checkout chính và xác nhận qua CSS HMR trên tab cuộc họp thật, không đổi server/config hoặc dùng preview.

Bộ ảnh camera-fill preview của lượt trước đã rút khỏi evidence theo yêu cầu người dùng. Hai ảnh dưới lấy trực tiếp từ cuộc họp **Local Meeting trên `http://localhost:5199`**, roster thật có Local owner, Local member4 và Local member5. Chỉ Local member4 bật camera vật lý 640×480 trong cặp ảnh này; hai ô còn lại tắt camera. Không clone stream vào các ô, không canvas camera, không snapshot demo.

Cùng viewport 1536×712 CSS px, rail tại `(1296, 76)`, kích thước 220×544. Chụp riêng rail bằng screenshot clip để không đưa nội dung tab đang được share vào evidence. Trước và sau đều xác nhận camera bật, metadata 640×480 và video tiếp tục phát:

- Trước: computed `object-fit: contain`, `video.currentTime` khoảng 9,48 giây trước chụp và 10,31 giây sau chụp.
- Sau CSS HMR: computed `object-fit: cover`, căn giữa; `video.currentTime` khoảng 39,81 giây trước chụp và 40,53 giây sau chụp. Rail giữ nguyên tọa độ/kích thước.
- Camera lấp đầy ô thay vì để dải nền do chênh tỉ lệ. Video share thật vẫn có computed `contain`, trang không tràn ngang. Sau đo đã trả camera về trạng thái tắt; không kết thúc cuộc họp hoặc dừng nguồn share của người dùng.

| Rail thật trên 5199 trước (`contain`)                                                           | Rail thật trên 5199 sau (`cover`)                                                            |
| ----------------------------------------------------------------------------------------------- | -------------------------------------------------------------------------------------------- |
| ![Rail cuộc họp thật localhost 5199 trước sửa](images/scrum-141/localhost-5199-before-rail.jpg) | ![Rail cuộc họp thật localhost 5199 sau sửa](images/scrum-141/localhost-5199-after-rail.jpg) |

Checkout chính còn thiếu phép tính `pinRows`, được typecheck báo TS2304; kiểm tập trung ban đầu cũng báo lỗi giữ ghim qua share và assertion nhãn Host cũ. Đã đồng bộ phần SCRUM-141 vốn có trong PR: tính số hàng ghim, giữ ghim qua share/xóa ghim khi người rời và assertion tên Host có thuộc tính `title`. Không sửa code server hoặc các công cụ sandbox có sẵn của người dùng.

Kiểm lại ngay tại checkout đang phục vụ `5199`: `pnpm --filter @colearnia/web typecheck` exit 0; ba file `CameraTiles.test.ts`, `RoomShell.test.ts`, `stageVideoContentRect.test.ts` đạt 10/10 test; ESLint hai file TSX/test đã đồng bộ và Prettier ba file source/test đã thay đổi đạt. Không chạy cổng `pnpm check` trên toàn bộ checkout local đang có các thay đổi khác của người dùng. Worktree cập nhật evidence đạt `pnpm check:harness` (55 pass, một ca symlink skip), Prettier và `git diff --check`.

Cặp ảnh này chỉ xác nhận camera fill trên app thật ở cổng 5199 với roster ba người/ một camera bật. Không suy ra nghiệm thu năm camera hoặc audio liên tục. Kết quả kiểm đủ PR trước đó là `pnpm check` 1.457 test và native media smoke; kết quả đó không thay việc kiểm đúng checkout local.

## Bàn giao SCRUM-133

`RoomShell.onStageVideoContentRect` nhận `StageVideoContentRect | null` từ [trình đo vùng video](../../apps/web/src/features/live/room/stageVideoContentRect.ts). Gốc `(0, 0)` đặt tại góc trên trái của `.live-stage-video-frame`, cùng gốc với video. `x` và `y` chứa offset letterbox. `width` và `height` là kích thước ảnh thật. Các giá trị là CSS px có thể lẻ. Phần vẽ có thể nhân với DPR khi cấp backing store cho canvas.

Ví dụ phía consumer truyền `onStageVideoContentRect={setContentRect}` và đặt overlay tuyệt đối trong frame. Với tọa độ chuẩn hóa `(u, v)`, vị trí CSS tương ứng là `(rect.x + u * rect.width, rect.y + v * rect.height)`. Khởi tạo consumer bằng `null`. Sau khi có metadata, callback cập nhật khi video đổi kích thước nội tại hoặc khung đổi kích thước. Khi panel che sân khấu, nguồn mất hoặc stream bị thay, giá trị hợp lệ trước đó được thu hồi bằng `null`. Observer và listener được tháo khi hủy binding.

Ở ca chat 1440×900, stage rộng 810 px và cao 694 px. Ảnh chia sẻ 16:9 có kích thước 810 × 455,625 CSS px trong frame, với `x = 0` và `y ≈ 100,19` tính từ khung bên dưới nhãn share. [Test](../../apps/web/src/features/live/room/stageVideoContentRect.test.ts) kiểm offset lẻ, đổi nội dung sang tỉ lệ dọc, resize, mất nguồn và cleanup. Callback dành cho `stageMedia` video, với `object-fit: contain` và vị trí giữa khung. Stage tùy biến và frame đóng băng cần renderer của consumer.

## Phối hợp SCRUM-120

Các màn dùng `RoomShell` với `meetingLayout` nhận bố cục grid/rail này. DISCUSSION cần kiểm luồng panel hẹp và nguồn MAIN kế thừa cùng SCRUM-120. Review tích hợp của SCRUM-120 và review điểm neo overlay của SCRUM-133 vẫn đang chờ.
