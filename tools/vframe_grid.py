# -*- coding: utf-8 -*-
# 把 4 张帧拼成 2x2 contact sheet（用 PyAV 编码，无 PIL 依赖）
import sys, os, io, json
import av, numpy as np

def decode_jpeg(path):
    with av.open(path) as c:
        for f in c.decode(video=0):
            return f.to_ndarray(format='rgb24')
    return None

def encode_jpeg(rgb, quality=85):
    h, w = rgb.shape[:2]
    enc = av.CodecContext.create('mjpeg', 'w')
    enc.width, enc.height = w, h
    enc.pix_fmt = 'yuvj420p'
    enc.options = {'quality': str(quality)}
    frame = av.VideoFrame.from_ndarray(np.ascontiguousarray(rgb), format='rgb24').reformat(format='yuvj420p')
    out = b''.join(bytes(p) for p in enc.encode(frame))
    return out

def build_grid(paths, cols, out_path, scale=1.0):
    imgs = [decode_jpeg(p) for p in paths]
    imgs = [i for i in imgs if i is not None]
    if not imgs: raise SystemExit('no frames')
    h, w = imgs[0].shape[:2]
    if scale != 1.0:
        nw, nh = int(w*scale)//2*2, int(h*scale)//2*2
        imgs = [av.VideoFrame.from_ndarray(np.ascontiguousarray(i), format='rgb24').reformat(width=nw, height=nh, format='rgb24').to_ndarray(format='rgb24') for i in imgs]
        h, w = imgs[0].shape[:2]
    rows = (len(imgs) + cols - 1) // cols
    canvas = np.full((rows*h, cols*w, 3), 24, dtype=np.uint8)
    for idx, im in enumerate(imgs):
        r, c = divmod(idx, cols)
        canvas[r*h:(r+1)*h, c*w:(c+1)*w] = im[:h, :w]
    buf = encode_jpeg(canvas)
    open(out_path, 'wb').write(buf)
    return {'w': cols*w, 'h': rows*h, 'bytes': len(buf), 'n': len(imgs)}

if __name__ == '__main__':
    d = sys.argv[1]; out = sys.argv[2]; cols = int(sys.argv[3]) if len(sys.argv)>3 else 2
    scale = float(sys.argv[4]) if len(sys.argv)>4 else 1.0
    files = sorted([os.path.join(d,f) for f in os.listdir(d) if f.endswith('.jpg')])[:cols*2]
    print(json.dumps(build_grid(files, cols, out, scale)))