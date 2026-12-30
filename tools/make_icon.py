import os
import struct
import zlib

S = 128
buf = [[0, 0, 0, 0] for _ in range(S * S)]

BLUE = (37, 99, 235, 255)
WHITE = (255, 255, 255, 255)
GREEN = (34, 197, 94, 255)


def setpx(x, y, c):
    if 0 <= x < S and 0 <= y < S:
        buf[y * S + x] = c


def rounded_rect(x0, y0, x1, y1, r, c):
    for y in range(y0, y1):
        for x in range(x0, x1):
            cx = min(max(x, x0 + r), x1 - r - 1)
            cy = min(max(y, y0 + r), y1 - r - 1)
            if (x - cx) ** 2 + (y - cy) ** 2 <= r * r:
                setpx(x, y, c)


def rect(x0, y0, x1, y1, c):
    for y in range(y0, y1):
        for x in range(x0, x1):
            setpx(x, y, c)


def circle(cx, cy, r, c):
    for y in range(cy - r, cy + r + 1):
        for x in range(cx - r, cx + r + 1):
            if (x - cx) ** 2 + (y - cy) ** 2 <= r * r:
                setpx(x, y, c)


def tri(a, b, c, col):
    pts = [a, b, c]
    ys = [p[1] for p in pts]
    for y in range(int(min(ys)), int(max(ys)) + 1):
        row = []
        for i in range(3):
            p1, p2 = pts[i], pts[(i + 1) % 3]
            if p1[1] == p2[1]:
                continue
            if p1[1] <= y < p2[1] or p2[1] <= y < p1[1]:
                t = (y - p1[1]) / (p2[1] - p1[1])
                row.append(p1[0] + t * (p2[0] - p1[0]))
        if len(row) >= 2:
            for x in range(int(round(min(row))), int(round(max(row))) + 1):
                setpx(x, y, col)


# 背景圆角方块
rounded_rect(6, 6, 122, 122, 26, BLUE)

# 白色图片框（空心）
rect(32, 26, 96, 32, WHITE)   # 上
rect(32, 62, 96, 68, WHITE)   # 下
rect(32, 32, 38, 62, WHITE)   # 左
rect(90, 32, 96, 62, WHITE)   # 右

# 框内：绿太阳 + 绿山
circle(52, 43, 7, GREEN)
tri((62, 62), (78, 38), (92, 62), GREEN)

# 白色向下箭头
rect(60, 76, 69, 95, WHITE)
tri((52, 94), (76, 94), (64, 110), WHITE)

raw = bytearray()
for y in range(S):
    raw.append(0)
    for x in range(S):
        raw.extend(struct.pack("4B", *buf[y * S + x]))


def chunk(tag, data):
    return struct.pack(">I", len(data)) + tag + data + struct.pack(">I", zlib.crc32(tag + data) & 0xFFFFFFFF)


png = (
    b"\x89PNG\r\n\x1a\n"
    + chunk(b"IHDR", struct.pack(">IIBBBBB", S, S, 8, 6, 0, 0, 0))
    + chunk(b"IDAT", zlib.compress(bytes(raw), 9))
    + chunk(b"IEND", b"")
)

out = r"C:\Users\l\WorkBuddy AI\2026-10-06-17-31-03\twimg-png-batch\icons\icon128.png"
os.makedirs(os.path.dirname(out), exist_ok=True)
with open(out, "wb") as f:
    f.write(png)
print("wrote", out, len(png), "bytes")
