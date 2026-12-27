// 铺满只算可见窗口。与 Pillow 同样先横后纵，每遍各自用 22 位定点舍入。
@group(0) @binding(0) var first: texture_2d<f32>;
@group(0) @binding(1) var second: texture_2d<f32>;
@group(0) @binding(2) var outputImage: texture_storage_2d<rgba8unorm, write>;
@group(0) @binding(3) var<storage, read> taps: array<i32>;

fn rgb(t: texture_2d<f32>, p: vec2i) -> vec3i {
    return vec3i(textureLoad(t, p, 0).rgb * 255.0 + 0.5);
}

fn store(p: vec2i, c: vec3i) {
    textureStore(outputImage, p, vec4f(vec3f(c) / 255.0, 1.0));
}

@compute @workgroup_size(8, 8)
fn resize(@builtin(global_invocation_id) gid: vec3u) {
    if (any(gid.xy >= textureDimensions(outputImage))) { return; }
    let axis = taps[0];
    let header = 1 + 3 * i32(gid[axis]);
    let start = taps[header];
    let count = taps[header+1];
    let offset = taps[header+2];
    var pos = vec2i(gid.xy);
    var sum = vec3i(1 << 21);
    for (var i = 0; i < count; i++) {
        pos[axis] = start + i;
        sum += rgb(first, pos) * taps[offset+i];
    }
    store(vec2i(gid.xy), sum >> vec3u(22));
}

struct Spec {
    mode: i32, startA: i32, startB: i32, middle: i32,
    length: i32, padding0: i32, padding1: i32, padding2: i32,
}
@group(0) @binding(4) var<uniform> spec: Spec;

fn luma(c: vec3i) -> i32 {
    return (dot(c, vec3i(299,587,114)) + 500) / 1000;
}

fn pair(t: texture_2d<f32>, pos: vec2i, c: vec3i, w: i32) -> vec4i {
    let other = rgb(t, vec2i(min(pos.x ^ 1, w-1), pos.y));
    let sum = other + c;
    let cb = (257000000 + dot(sum, vec3i(-168736,-331264,500000))) / 2000000;
    let cr = (257000000 + dot(sum, vec3i(500000,-418688,-81312))) / 2000000;
    return vec4i(luma(c), luma(other), min(255,cb), min(255,cr));
}

fn screen(pos: vec2i, a: vec3i, b: vec3i, w: i32) -> vec3i {
    let l = pair(first,pos,a,w);
    let r = pair(second,pos,b,w);
    let prod = (255-l.x)*(255-r.x);
    let y = 255 - ((prod + (prod >> 8u) + 128) >> 8u);
    let u = (255-((r.x+r.y)>>1u)) * (l.zw-vec2i(128));
    let v = (255-((l.x+l.y)>>1u)) * (r.zw-vec2i(128));
    let cc = clamp(((u+v+vec2i(128)) >> vec2u(8)) + vec2i(128),vec2i(0),vec2i(255));
    if (y == l.x && all(cc == l.zw)) { return a; }
    if (y == r.x && all(cc == r.zw)) { return b; }
    let d = cc - vec2i(128);
    return vec3i(y) + ((vec3i(359*d.y,-88*d.x-183*d.y,454*d.x)+vec3i(128)) >> vec3u(8));
}

fn composite(p: vec2i, w: i32, h: i32) -> vec3i {
    if (spec.mode == 4) {
        let margin = (w*402+2144)/4288;
        let span = clamp((w*3484+2144)/4288,1,w-margin);
        if (p.x < margin || p.x >= margin+span) { return vec3i(0); }
        let rows = max(1,(h*1287+1424)/2848);
        let bottom = p.y - min(h-rows,(h*1433+1424)/2848);
        let top = p.y - min(h-rows,(h*128+1424)/2848);
        if (bottom >= 0 && bottom < rows) { return rgb(second,vec2i(p.x,spec.startB+bottom)); }
        if (top >= 0 && top < rows) { return rgb(first,vec2i(p.x,spec.startA+top)); }
        return vec3i(0);
    }
    let a = rgb(first,p);
    let b = rgb(second,p);
    switch spec.mode {
        case 0: { return (a+b+vec3i(1))/2; }
        case 1: { return select(b,a,luma(a)>=luma(b)); }
        case 2: { return select(b,a,luma(a)<=luma(b)); }
        case 3: { return screen(p,a,b,w); }
        default: {
            let stride = select(1,2,w == 4288 && h == 2848);
            let len = spec.length;
            let x = p.x/stride - clamp(spec.middle-len/2,0,w/stride-len);
            if (x < 0) { return a; }
            if (x >= len) { return b; }
            return (a*(len-x-1)+b*(x+1)+vec3i(len/2))/len;
        }
    }
}

@compute @workgroup_size(8, 8)
fn compose(@builtin(global_invocation_id) gid: vec3u) {
    let size = textureDimensions(outputImage);
    if (any(gid.xy >= size)) { return; }
    let p = vec2i(gid.xy);
    store(p, composite(p,i32(size.x),i32(size.y)));
}
