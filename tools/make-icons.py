#!/usr/bin/env python3
"""Turn the design's stroked icon paths into filled symbolic SVGs.

GNOME recolours symbolic icons by overriding `fill`, so stroked artwork has to
be outlined first. Needs shapely and svgpathtools; only run when icons change.
"""
import pathlib
from shapely.geometry import LineString, Polygon
from shapely.ops import unary_union
from svgpathtools import parse_path, Line

STROKED = {  # name: (path, stroke width)
    'container': ('M12 3l8 4.5v9L12 21l-8-4.5v-9zM4 7.5l8 4.5 8-4.5M12 12v9', 2),
    'search': ('M10.5 4a6.5 6.5 0 1 0 0 13 6.5 6.5 0 0 0 0-13M15.5 15.5L20 20', 2),
    'preferences': ('M4 7h9M19 7h1M4 17h1M11 17h9M16 4.5a2.5 2.5 0 1 0 0 5 2.5 2.5 0 0 0 0-5'
                    'M8 14.5a2.5 2.5 0 1 0 0 5 2.5 2.5 0 0 0 0-5', 1.8),
    'start': ('M7 4.5l13 7.5-13 7.5z', 1.9),
    'stop': ('M6 6h12v12H6z', 1.9),
    'pause': ('M8 5v14M16 5v14', 1.9),
    'restart': ('M20 12a8 8 0 1 1-2.5-5.8M20 4v4.5h-4.5', 1.9),
    'logs': ('M5 4h14v16H5zM8.5 9h7M8.5 12.5h7M8.5 16h4', 1.9),
    'shell': ('M3 5h18v14H3zM7 9.5l3 2.5-3 2.5M12.5 15h4', 1.9),
    'copy': ('M9 9h11v11H9zM15 9V4H4v11h5', 1.9),
    'check': ('M5 13l4.5 4.5L19 7', 1.9),
    'right': ('M9 5l7 7-7 7', 2.5),
    'down': ('M5 9l7 7 7-7', 2.5),
}
FILLED = {'start-solid': 'M7 4.5l13 7.5-13 7.5z', 'stop-solid': 'M6 6h12v12H6z'}


def outline(d, width):
    shapes = []
    for sub in parse_path(d).continuous_subpaths():
        pts = [sub[0].start]
        for seg in sub:
            n = 1 if isinstance(seg, Line) else 40
            pts += [seg.point(i / n) for i in range(1, n + 1)]
        xy = [(p.real, p.imag) for p in pts]
        if abs(pts[0] - pts[-1]) < 1e-6:
            ring = Polygon(xy).exterior
            shapes.append(ring.buffer(width / 2, join_style='round'))
        else:
            shapes.append(LineString(xy).buffer(width / 2, cap_style='round', join_style='round'))
    return unary_union(shapes)


def to_path(geom):
    out = []
    for poly in getattr(geom, 'geoms', [geom]):
        for ring in [poly.exterior, *poly.interiors]:
            pts = list(ring.simplify(0.01).coords)[:-1]
            out.append('M' + 'L'.join(f'{x:.2f} {y:.2f}' for x, y in pts) + 'Z')
    return ''.join(out)


dest = pathlib.Path(__file__).parent.parent / 'extension' / 'icons'
icons = {n: to_path(outline(*v)) for n, v in STROKED.items()} | FILLED
for name, d in icons.items():
    (dest / f'dp-{name}-symbolic.svg').write_text(
        '<svg xmlns="http://www.w3.org/2000/svg" width="16" height="16" viewBox="0 0 24 24">'
        f'<path fill-rule="evenodd" fill="#222" d="{d}"/></svg>\n')
