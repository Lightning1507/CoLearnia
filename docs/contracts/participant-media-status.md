# Trạng thái mic/camera và chỉ báo nói — SCRUM-142

Nguồn task DEMO-STATUS-01 do người dùng cung cấp; nghiệp vụ theo [live session](../product/live-session.md), [group modes](../product/group-modes.md). Đây là model frontend tiêu thụ nguồn đã có, không bổ sung endpoint/schema server, không phát mức âm thanh lên mạng.

## Nguồn và ownership

- Session projection quyết định roster hiện hành. Media snapshot/source descriptor quyết định source có được công bố, PAUSED hoặc SWITCHING. Không suy trạng thái server chỉ từ track có/không.
- `participantMediaState` kiểm sessionId, epoch, viewer participantId, callGeneration, audienceEpoch, policyRevision, scope và membership trong projection. Khi snapshot đang thiếu/gap/resync, UI hiển thị đang đồng bộ; không nhận camera/mic tắt từ snapshot cũ.
- `MediaSnapshotRuntime` giữ model gồm nhãn camera, trạng thái microphone và speaking theo participant. UI chỉ nhận giá trị render; không đưa auth/access/Producer/Consumer/audio node vào roster hoặc store bền.
- `cameraStatus` tiếp tục sở hữu các nhãn camera. Tile báo playback bằng đúng source generation/revision và track đang mượn; callback DOM cũ không đổi nhãn camera mới. Roster và tile tiêu thụ cùng model. Không nhận được hình là đang chờ hình, không phải camera tắt.

## Mic và speaking

Mic chưa có source chỉ là tắt sau khi media snapshot đã đồng bộ đúng context. Source PUBLISHING nhưng chưa có track/Consumer ready, track muted/ended hoặc chưa phát được hiển thị chờ âm thanh; PAUSED và SWITCHING có nhãn riêng. Mic bật chưa chứng minh người đang nói.

Meter chỉ lấy nguồn MIC PUBLISHING đã được snapshot xác nhận. Remote MIC cần Consumer ready, không paused và track hiện hành; local MIC mượn track đã capture/publish từ DeviceMedia, không gọi getUserMedia lần nữa. SCREEN_AUDIO không làm sáng chỉ báo nói. Hiện consumer audio tích hợp là MAIN: không tạo meter xuyên scope hoặc lấy participant eligibility toàn LIVE làm quyền nghe; ca nhóm tiếp tục kiểm khi consumer nhóm mở.

AudioGraph sở hữu analyser và scheduler cùng AudioContext/track source đang dùng. Remote audio vẫn có đúng một đường phát; meter local không nối vào loa và không giữ capture khi mic tắt. Chỉ trạng thái speaking/silent/unavailable được đưa vào UI, không lưu/phát sample hoặc telemetry nội dung. Signal mức âm là chỉ báo năng lượng cục bộ, không phải dịch vụ nhận diện giọng nói.

UI có icon kèm nhãn tiếng Việt/tooltip, chữ Đang nói và viền, không chỉ dựa màu. Camera tắt vẫn có tile và chỉ báo nói. Mở panel, resize hoặc pin không sở hữu analyser hay audio output.

## Teardown và kiểm tra

Hủy meter khi source/Consumer cũ đóng hoặc pause, mất đồng bộ/signaling, đổi context/audience, reconnect, leave/logout và revoke. Callback cũ so đúng binding, không giữ viền ở source/generation mới. Call controller sở hữu graph ngoài vòng đời panel; graph dispose dọn timer/listener/node và không stop track mượn.

Test gần thay đổi: audioGraph, mediaSnapshotRuntime, participantMedia, cameraProjection và ParticipantRoster. Browser fixture tại `/test/browser/participant-status/` dùng production components/runtime với snapshot/roster giả lập 5 người và nguồn âm tổng hợp; không xin mic/camera, không chứng minh cuộc gọi server hoặc gate 5 tài khoản thật. Runbook/evidence ghi riêng ca đã chạy và chưa chạy; không coi unit/native/fixture là nghiệm thu browser/backend thật.

### Lấy mẫu mức nói

Một scheduler của graph chạy mỗi 100 ms cho mọi MIC được chấp nhận; không lấy thêm mẫu từ render, pin hoặc sự kiện panel. RMS vào speaking sau hai mẫu liên tiếp ≥0.025, ra speaking sau ba mẫu <0.015 (hysteresis/hold). Đây là ngưỡng UX ban đầu cần đối chiếu thiết bị/tiếng ồn thật, không bảo đảm phân loại giọng người so với mọi loại âm nền. Khi AudioContext suspended hoặc tab hidden, track disabled/muted/ended thì meter không lấy mẫu và trả unavailable. Nút bật âm thanh hiện hành có thể resume cùng context, kể cả khi chỉ có mic local cần đo.

## Điều chỉnh hiển thị theo người dùng ngày 30/11/2026

Người dùng yêu cầu chỉ hiển thị viền khi đang nói. Đã bỏ icon/nhãn mic-camera và chữ Đang nói mới thêm; giữ bố cục tên/host và cameraStatus có sẵn. Tile/roster chỉ thêm outline cho speaking, aria-label cung cấp tên người đang nói cho công cụ trợ năng. State/meter và cleanup không đổi. Kết quả browser fixture mô tả ở trên thuộc bản có badge trước điều chỉnh; không coi là bằng chứng browser cho giao diện chỉ viền mới.
