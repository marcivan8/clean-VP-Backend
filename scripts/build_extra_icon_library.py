"""Curated filled / line icon sets for the Design Studio Icons folder.
Tabler (filled), Bootstrap Icons (fill), Eva Icons (fill), Iconoir (regular line):
all MIT. Every SVG primitive is converted to one editable vector path, scaled to
a 24 x 24 box, coloured #111827 so users recolour it.

Usage: unpack the npm tarballs (npm pack @tabler/icons bootstrap-icons eva-icons
iconoir) into ./x/<name>/, then run this script; it writes extraIconLibrary.js
next to it. Needs: pip install svgpathtools."""
import glob, json, os, re, xml.etree.ElementTree as ET
from svgpathtools import parse_path
from svgpathtools.parser import parse_transform
from svgpathtools.path import transform as apply_tf
import numpy as np

HERE = os.path.dirname(os.path.abspath(__file__))
X = os.path.join(HERE, "x")
INK = "#111827"
CAP = 180

KEYWORDS = [  # (keyword, max picks per keyword)
    ("play", 6), ("pause", 2), ("player", 6), ("video", 6), ("camera", 6), ("movie", 3), ("film", 3), ("microphone", 4), ("mic", 3),
    ("music", 4), ("headphone", 2), ("headset", 2), ("volume", 4), ("speaker", 2), ("photo", 4), ("image", 3), ("youtube", 2),
    ("instagram", 2), ("tiktok", 2), ("facebook", 2), ("twitter", 2), ("linkedin", 2), ("whatsapp", 2), ("heart", 4), ("star", 4),
    ("thumb", 4), ("message", 5), ("chat", 5), ("bell", 4), ("share", 3), ("send", 3), ("link", 3), ("bookmark", 3), ("user", 6),
    ("people", 3), ("calendar", 4), ("clock", 4), ("alarm", 2), ("map", 4), ("pin", 3), ("location", 3), ("home", 3), ("house", 2),
    ("shopping", 4), ("cart", 3), ("bag", 3), ("basket", 2), ("gift", 2), ("credit-card", 2), ("cash", 2), ("coin", 3), ("wallet", 2),
    ("tag", 3), ("discount", 2), ("percent", 1), ("chart", 5), ("graph", 3), ("trend", 3), ("rocket", 2), ("bulb", 2), ("sparkle", 3),
    ("magic", 2), ("crown", 2), ("trophy", 2), ("award", 2), ("medal", 2), ("badge", 3), ("flag", 2), ("flame", 2), ("fire", 2),
    ("bolt", 2), ("lightning", 2), ("sun", 2), ("moon", 2), ("cloud", 3), ("download", 3), ("upload", 3), ("lock", 3), ("shield", 3),
    ("check", 4), ("x", 0), ("plus", 3), ("minus", 2), ("arrow", 8), ("chevron", 4), ("caret", 4), ("info", 2), ("alert", 3),
    ("exclamation", 2), ("question", 2), ("help", 2), ("search", 2), ("filter", 2), ("setting", 3), ("gear", 2), ("adjust", 2),
    ("edit", 3), ("pencil", 3), ("trash", 2), ("copy", 2), ("folder", 3), ("file", 4), ("mail", 3), ("envelope", 3), ("phone", 4),
    ("device", 3), ("laptop", 2), ("brush", 2), ("palette", 2), ("scissors", 1), ("crop", 1), ("layer", 2), ("grid", 2),
    ("layout", 3), ("eye", 2), ("globe", 2), ("world", 2), ("wifi", 1), ("battery", 2), ("cup", 2), ("coffee", 2), ("pizza", 1),
    ("car", 2), ("plane", 2), ("airplane", 2), ("bike", 1), ("smile", 2), ("mood", 3), ("emoji", 2), ("circle", 3), ("square", 3),
    ("triangle", 2), ("hexagon", 1), ("diamond", 2), ("ticket", 2), ("briefcase", 2), ("building", 2), ("shop", 2), ("store", 2),
]

SETS = [
    # key, group label, glob, name cleanup, kind
    ("tabler", "Tabler filled", "tabler-icons-*/package/icons/filled/*.svg", lambda n: n, "fill"),
    ("bootstrap", "Bootstrap fill", "bootstrap-icons-*/package/icons/*-fill.svg", lambda n: n[:-5], "fill"),
    ("eva", "Eva fill", "eva-icons-*/package/fill/svg/*.svg", lambda n: n, "fill"),
    ("iconoir", "Iconoir", "iconoir-*/package/icons/regular/*.svg", lambda n: n, "line"),
]

def tag(el):
    return el.tag.split('}')[-1]

def num(v, default=0.0):
    try:
        return float(str(v).replace('px', ''))
    except (TypeError, ValueError):
        return default

def prim_to_d(el):
    t = tag(el)
    a = el.attrib
    if t == "path":
        return a.get("d")
    if t == "circle":
        cx, cy, r = num(a.get("cx")), num(a.get("cy")), num(a.get("r"))
        return f"M{cx-r} {cy}A{r} {r} 0 1 0 {cx+r} {cy}A{r} {r} 0 1 0 {cx-r} {cy}Z" if r > 0 else None
    if t == "ellipse":
        cx, cy, rx, ry = num(a.get("cx")), num(a.get("cy")), num(a.get("rx")), num(a.get("ry"))
        return f"M{cx-rx} {cy}A{rx} {ry} 0 1 0 {cx+rx} {cy}A{rx} {ry} 0 1 0 {cx-rx} {cy}Z" if rx > 0 and ry > 0 else None
    if t == "rect":
        x, y, w, h = num(a.get("x")), num(a.get("y")), num(a.get("width")), num(a.get("height"))
        rx = num(a.get("rx"), num(a.get("ry")))
        if w <= 0 or h <= 0:
            return None
        rx = min(rx, w / 2, h / 2)
        if rx <= 0:
            return f"M{x} {y}H{x+w}V{y+h}H{x}Z"
        return (f"M{x+rx} {y}H{x+w-rx}A{rx} {rx} 0 0 1 {x+w} {y+rx}V{y+h-rx}A{rx} {rx} 0 0 1 {x+w-rx} {y+h}"
                f"H{x+rx}A{rx} {rx} 0 0 1 {x} {y+h-rx}V{y+rx}A{rx} {rx} 0 0 1 {x+rx} {y}Z")
    if t == "line":
        return f"M{num(a.get('x1'))} {num(a.get('y1'))}L{num(a.get('x2'))} {num(a.get('y2'))}"
    if t in ("polyline", "polygon"):
        pts = [float(v) for v in re.split(r"[\s,]+", a.get("points", "").strip()) if v]
        if len(pts) < 4:
            return None
        d = "M" + " L".join(f"{pts[i]} {pts[i+1]}" for i in range(0, len(pts) - 1, 2))
        return d + ("Z" if t == "polygon" else "")
    return None

def fmt(d):
    return re.sub(r"(\d+\.\d{2})\d+", r"\1", d)

def convert(path, kind):
    """Returns (layers, skip_reason)."""
    root = ET.parse(path).getroot()
    vb = [float(v) for v in root.attrib.get("viewBox", "0 0 24 24").split()]
    if vb[0] or vb[1]:
        return None, "offset viewBox"
    scale = 24 / max(vb[2], vb[3])
    layers = []
    def walk(node, tf):
        nonlocal layers
        t = tag(node)
        if t in ("mask", "clipPath", "linearGradient", "radialGradient", "use", "image", "text"):
            raise ValueError(f"unsupported <{t}>")
        if t == "defs":
            return
        if "transform" in node.attrib:
            tf = tf @ parse_transform(node.attrib["transform"])
        if t in ("path", "circle", "ellipse", "rect", "line", "polyline", "polygon"):
            a = node.attrib
            if a.get("opacity") == "0" or (a.get("fill") == "none" and a.get("stroke") in (None, "none")):
                return  # invisible bounding boxes (Tabler, Eva)
            d = prim_to_d(node)
            if not d:
                return
            p = parse_path(d)
            if not np.allclose(tf, np.identity(3)):
                p = apply_tf(p, tf)
            if scale != 1:
                p = p.scaled(scale)
            layer = {"id": f"part_{len(layers)+1}", "name": f"Path {len(layers)+1}", "type": "vector", "x": 0, "y": 0, "w": 24, "h": 24,
                     "pathD": fmt(p.d())}
            if kind == "fill":
                layer.update(fill=INK, stroke="transparent", strokeWidth=0)
                rule = a.get("fill-rule") or a.get("clip-rule") or root.attrib.get("fill-rule")
                if rule == "evenodd":
                    layer["fillRule"] = "evenodd"
            else:
                layer.update(fill="none", stroke=INK, strokeWidth=1.5, strokeCap="round", strokeJoin="round")
            layers.append(layer)
        for child in node:
            walk(child, tf)
    try:
        walk(root, np.identity(3))
    except Exception as e:
        return None, str(e)[:60]
    if not layers:
        return None, "no drawable paths"
    return layers, None

EXCLUDE = re.compile(r"(^|-)(\d+|number|\d+k|3d|ar|ev|fx|ps|hdd|sd|nvme|ssd|usb|sim|pci|hdmi|vga|nfc|braces|keyboard|brand-deno|play-card|playing-card)(-|$)")

def pick(names):
    names = [n for n in names if not EXCLUDE.search(n)]
    chosen, seen = [], set()
    for kw, limit in KEYWORDS:
        if limit == 0:
            continue
        hits = [n for n in sorted(names) if n not in seen and re.search(rf"(^|-){re.escape(kw)}", n)]
        hits.sort(key=lambda n: (len(n), n))  # simplest names first
        for n in hits[:limit]:
            chosen.append(n); seen.add(n)
            if len(chosen) >= CAP:
                return chosen
    return chosen

def title(name):
    return name.replace("-", " ").strip().capitalize()

def main():
    comps, report = [], {}
    for key, group, pattern, clean, kind in SETS:
        files = {clean(os.path.basename(f)[:-4]): f for f in glob.glob(os.path.join(X, pattern))}
        chosen, skipped, made = pick(files.keys()), [], 0
        for name in chosen:
            layers, why = convert(files[name], kind)
            if not layers:
                skipped.append((name, why)); continue
            made += 1
            comps.append({"id": f"icon_{key}_{name.replace('-', '_')}", "name": title(name), "category": f"Icons · {group}",
                          "description": f"{group} icon (MIT) · {len(layers)} editable vector path{'s' if len(layers) > 1 else ''}",
                          "w": 24, "h": 24, "tags": ["icon", key, group.lower(), kind, *name.split("-")], "layers": layers})
        report[group] = {"available": len(files), "picked": len(chosen), "made": made, "skipped": skipped}
    js = ("/**\n * Curated icons vendored from Tabler Icons (filled), Bootstrap Icons (fill), Eva Icons (fill)\n"
          " * and Iconoir (regular). All MIT licensed: see THIRD_PARTY_LICENSES.md. Each SVG primitive\n"
          " * is an editable native vector path in a 24 x 24 box, coloured #111827. Generated by build_icons.py.\n */\n"
          "export const EXTRA_ICON_COMPONENTS = " + json.dumps(comps, ensure_ascii=False, separators=(",", ":")) + ";\n")
    open(os.path.join(HERE, "extraIconLibrary.js"), "w").write(js)
    json.dump(comps, open(os.path.join(HERE, "icons.json"), "w"))
    for g, r in report.items():
        print(g, {k: v for k, v in r.items() if k != "skipped"}, r["skipped"][:6])
    print(len(comps), "icons", os.path.getsize(os.path.join(HERE, "extraIconLibrary.js")), "bytes")

if __name__ == "__main__":
    main()
