# Student Attention

Hệ thống nhận diện sự chú ý học sinh theo thời gian thực qua **Raspberry Pi 4** hoặc **webcam máy tính**. Hỗ trợ cài đặt và chạy trực tiếp trong thư mục có **tên tiếng Việt có dấu và khoảng trắng** (ví dụ: `D:\Đề tài KHKT\Hệ thống chú ý học sinh\StudentAttention`).

## 1. Cài đặt trên máy Windows mới hoàn toàn

Yêu cầu duy nhất trước khi cài: **Node.js 22.19+ (64-bit / x64)** ([tải tại nodejs.org](https://nodejs.org/en/download)), **Git** (nếu clone mã nguồn) và kết nối Internet cho lần cài đầu tiên (Python 64-bit, thư viện AI và model sẽ được tải tự động, xác minh SHA-256 trong thư mục dự án, không ảnh hưởng môi trường máy).

Mở **PowerShell** hoặc **Command Prompt** và chạy:

```powershell
git clone https://github.com/BestComeFromMars/Student-attention-with-Rashberry-Pi-4.git "D:\Đề tài KHKT\StudentAttention"
Set-Location -LiteralPath "D:\Đề tài KHKT\StudentAttention"
.\requirement.cmd
```

*(Hoặc chạy `npm run requirement` tại thư mục gốc dự án; kiểm tra nhanh trạng thái cài đặt bằng `.\requirement.cmd --check`).*

## 2. Khởi chạy hệ thống

Từ thư mục gốc dự án (dùng `-LiteralPath` hoặc dấu ngoặc kép `"..."` nếu đường dẫn có dấu/khoảng trắng):

```powershell
Set-Location -LiteralPath "D:\Đề tài KHKT\StudentAttention"
npm start
```

Mở **http://localhost:3000**, bật camera rồi bắt đầu nhận diện (cũng có thể mở 2 terminal riêng chạy `cd backend` -> `npm start` và `cd frontend` -> `npm start`).

## 3. Kiểm thử bằng video qua đúng luồng Raspberry Pi 4 thời gian thực

Chạy từ thư mục gốc (nếu `npm start` đang bật sẵn, lệnh sẽ nối trực tiếp vào backend đang chạy qua luồng camera Pi 1.0x realtime):

```powershell
.\model.cmd run class101.mp4 --loop
.\model.cmd run "D:\Thư mục Tiếng Việt\video lớp học.mp4" 8GB --loop
.\model.cmd run "https://example.org/classroom.mp4" 16GB --loop
```

- Có thể truyền tên video trong `backend/tests/videos/`, đường dẫn file cục bộ (đặt trong `"..."` nếu có khoảng trắng/tiếng Việt) hoặc URL HTTP(S).
- Đối số RAM (`4GB`, `8GB`, `16GB`) chọn cấu hình AI để thử; bỏ qua để tự chọn theo RAM máy. Thêm `--objects` để bật nhận dạng đồ vật hoặc `--desktop` để mở cửa sổ Python trực tiếp.
- Webcam máy tính dùng ngay; Raspberry Pi 4 cấu hình trong `backend/.env` ([hướng dẫn Pi](Raspberry_pi_4/README.md)).
- Ảnh mặt và JSON lịch sử lưu tại `uploads/detection-history/`, không cần cơ sở dữ liệu.
- Tự giới hạn theo RAM: trần khởi điểm khoảng 20 người với 8 GB, 40 người với 16 GB; tự giảm theo RAM khả dụng và tăng lại khi đủ.
- Nhấn `Ctrl+C` để dừng và giải phóng toàn bộ tiến trình con.

[Hệ thống hiện tại](docs/HE_THONG_HIEN_TAI.md) · [Kiểm tra](docs/EXAMINER.md) · [Bảo vệ RAM và kiểm tra Pi](docs/PI_VA_RAM.md)
