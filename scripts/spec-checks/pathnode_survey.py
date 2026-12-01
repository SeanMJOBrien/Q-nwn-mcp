"""Check stock tiles against nwn-tileset-spec path-node rules (SET-FILE-010/012, SET-NODE-011/012/031).

Usage: python3 -I pathnode_survey.py <gamedata dir> <pathnodes.json> [out.json]
Walkmesh loading follows SET-TILE-010..021 (node orientation, offset +5, snap, exact weld, surfacemat Walk).
"""
import json
import math
import os
import re
import sys
from collections import Counter, defaultdict

gd, pn_path = sys.argv[1], sys.argv[2]
out_path = sys.argv[3] if len(sys.argv) > 3 else None
PN = json.load(open(pn_path))["layouts"]

walk = {}
for line in open(os.path.join(gd, "surfacemat.2da"), encoding="latin-1").read().splitlines()[3:]:
    p = line.split()
    if len(p) >= 3 and p[0].isdigit():
        walk[int(p[0])] = p[2] not in ("0", "****")


def parse_set(path):
    secs, cur = {}, None
    for raw in open(path, encoding="latin-1"):
        line = raw.strip()
        m = re.match(r"^\[(.+)\]$", line)
        if m:
            cur = m.group(1).upper()
            secs[cur] = {}
        elif cur and "=" in line:
            k, v = line.split("=", 1)
            secs[cur][k.strip().lower()] = v.strip()
    return secs


def snap(c):
    i = math.trunc(512.0 * c + 0.5)
    return float(i >> 9) if (i & 0x1FF) == 0 else c


def rotation_matrix(o):
    # SET-TILE-011: axis-angle applied before the offset; a zero axis or zero angle is the identity.
    ax, ay, az, ang = o
    n = math.sqrt(ax * ax + ay * ay + az * az)
    if n == 0 or abs(math.sin(ang / 2)) < 1e-6:
        return None
    ax, ay, az = ax / n, ay / n, az / n
    c, s, k = math.cos(ang), math.sin(ang), 1 - math.cos(ang)
    return [[c + ax * ax * k, ax * ay * k - az * s, ax * az * k + ay * s],
            [ay * ax * k + az * s, c + ay * ay * k, ay * az * k - ax * s],
            [az * ax * k - ay * s, az * ay * k + ax * s, c + az * az * k]]


def load_wok(path):
    lines = open(path, encoding="latin-1").read().splitlines()
    pos = [0.0, 0.0, 0.0]
    verts, faces, i = [], [], 0
    rotated = False
    rot = None
    while i < len(lines):
        t = lines[i].split()
        if not t:
            i += 1
            continue
        k = t[0].lower()
        if k == "node":
            pos, rot = [0.0, 0.0, 0.0], None
        elif k == "position" and len(t) >= 4:
            pos = [float(x) for x in t[1:4]]
        elif k == "orientation" and len(t) >= 5:
            rot = rotation_matrix([float(x) for x in t[1:5]])
        elif k == "verts":
            n = int(t[1])
            for v in lines[i + 1:i + 1 + n]:
                a = [float(x) for x in v.split()[:3]]
                if rot:
                    rotated = True
                    a = [sum(rot[r][c] * a[c] for c in range(3)) for r in range(3)]
                verts.append(tuple(snap(a[j] + pos[j] + (5.0 if j < 2 else 0.0)) for j in range(3)))
            i += n
        elif k == "faces":
            n = int(t[1])
            for f in lines[i + 1:i + 1 + n]:
                a = f.split()
                if len(a) >= 8:
                    faces.append((int(a[0]), int(a[1]), int(a[2]), int(a[7])))
            i += n
            break
        i += 1
    # weld exact duplicates (SET-TILE-013)
    first, remap = {}, []
    for v in verts:
        remap.append(first.setdefault(v, len(first)))
    wv = [None] * len(first)
    for v, r in zip(verts, remap):
        wv[r] = v
    wf = [f for f in faces if walk.get(f[3], False)]
    tris = [(remap[a], remap[b], remap[c]) for a, b, c, _ in wf]
    return wv, tris, rotated


def components(tris):
    edge = defaultdict(list)
    for i, (a, b, c) in enumerate(tris):
        for e in ((a, b), (b, c), (c, a)):
            edge[frozenset(e)].append(i)
    parent = list(range(len(tris)))

    def find(x):
        while parent[x] != x:
            parent[x] = parent[parent[x]]
            x = parent[x]
        return x

    for fs in edge.values():
        for j in fs[1:]:
            parent[find(j)] = find(fs[0])
    return [find(i) for i in range(len(tris))], edge


def tri_at(verts, tris, x, y):
    # SET-TILE-041: first triangle in index order with all three edge tests >= 0 (inclusive)
    for i, (a, b, c) in enumerate(tris):
        A, B, C = verts[a], verts[b], verts[c]
        e1 = (A[1] - B[1]) * (x - A[0]) + (y - A[1]) * (B[0] - A[0])
        e2 = (B[1] - C[1]) * (x - B[0]) + (C[0] - B[0]) * (y - B[1])
        e3 = (A[0] - C[0]) * (y - C[1]) + (C[1] - A[1]) * (x - C[0])
        if e1 >= 0 and e2 >= 0 and e3 >= 0:
            return i
        if e1 <= 0 and e2 <= 0 and e3 <= 0:  # opposite winding
            return i
    return -1


def on_border(v):
    return v[0] <= 1e-4 or v[0] >= 9.9999 or v[1] <= 1e-4 or v[1] >= 9.9999


ORI = {0: 0, 360: 0, -360: 0, 90: 1, -270: 1, 180: 2, -180: 2, 270: 3, -90: 3}
stats = Counter()
per_set = {}
examples = defaultdict(list)
for fn in sorted(os.listdir(gd)):
    if not fn.endswith(".set"):
        continue
    ts = fn[:-4]
    s = parse_set(os.path.join(gd, fn))
    count = int(s.get("TILES", {}).get("count", 0))
    c = Counter()
    for t in range(count):
        sec = s.get(f"TILE{t}", {})
        model = sec.get("model", "").lower()
        letter = sec.get("pathnode", "")
        try:
            po = ORI.get(int(float(sec.get("orientation", "0"))), 4)
        except ValueError:
            po = 4
        c["tiles"] += 1
        if po == 4:
            c["bad_orientation"] += 1
            examples["bad_orientation"].append(f"{ts}:{t}:{model}")
            continue
        if letter not in PN:
            c["bad_letter"] += 1
            examples["bad_letter"].append(f"{ts}:{t}:{model}:{letter!r}")
            continue
        wp = os.path.join(gd, model + ".wok")
        if not os.path.exists(wp):
            c["no_wok"] += 1
            continue
        verts, tris, rotated = load_wok(wp)
        if rotated:
            c["wok_node_rotated"] += 1
        if not tris:
            c["no_walkable"] += 1
            continue
        c["checked"] += 1
        comp, edge = components(tris)
        lay = PN[letter][str(po)]
        node_tri = [tri_at(verts, tris, x, y) for x, y in lay["nodes"]]
        node_comp = [comp[i] if i >= 0 else None for i in node_tri]
        bad = []
        if any(nc is None for nc in node_comp):
            c["node_off_mesh"] += 1
            bad.append("node_off_mesh")
        real = [nc for nc in node_comp if nc is not None]
        if len(real) != len(set(real)):
            c["nodes_share_component"] += 1
            bad.append("nodes_share_component")
        # exits: walkable at the exit point, and in the owner's component?
        mism = 0
        for (ex, ey), owner in zip(lay["exits"], lay["exit_node"]):
            ti = tri_at(verts, tris, ex, ey)
            if ti >= 0 and node_comp[owner] is not None and comp[ti] != node_comp[owner]:
                mism += 1
        if mism:
            c["exit_not_joined_to_owner"] += 1
            bad.append("exit_not_joined_to_owner")
        # walkable components reaching the border that no node owns (invisible to the route)
        border_comps = set()
        for e, fs in edge.items():
            if len(fs) == 1 and len(e) == 2:
                a, b = tuple(e)
                va, vb = verts[a], verts[b]
                same = (va[0] <= 1e-4 and vb[0] <= 1e-4) or (va[0] >= 9.9999 and vb[0] >= 9.9999) or \
                       (va[1] <= 1e-4 and vb[1] <= 1e-4) or (va[1] >= 9.9999 and vb[1] >= 9.9999)
                if same:
                    border_comps.add(comp[fs[0]])
        if border_comps - set(real):
            c["border_ground_no_node"] += 1
            bad.append("border_ground_no_node")
        if len(lay["nodes"]) > 6:
            c["layout_over_6_regions"] += 1
        if not bad:
            c["consistent"] += 1
        else:
            for b in bad:
                if len(examples[b]) < 8:
                    examples[b].append(f"{ts}:{t}:{model}:{letter}{po}")
    per_set[ts] = dict(c)
    stats.update(c)

print("TOTAL", dict(stats))
for ts, c in per_set.items():
    ch = c.get("checked", 0)
    print(f"{ts:6} tiles={c['tiles']:4} checked={ch:4} consistent={c.get('consistent', 0) / ch * 100 if ch else 0:5.1f}% "
          + " ".join(f"{k}={v}" for k, v in c.items() if k not in ("tiles", "checked", "consistent")))
for k, v in examples.items():
    print(k, v[:8])
if out_path:
    json.dump({"total": stats, "per_set": per_set, "examples": examples}, open(out_path, "w"), indent=1)
