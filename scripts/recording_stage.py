"""Server-rendered MAIN stage; visual reference: meeting-v3.css / live-v11.css.

Only authorized roster names and source state are rendered, never app DOM or URLs.
The recording has one canonical light stage, independent of personal UI theme/pin.
"""
import math
import cairo
import gi

gi.require_version('Pango', '1.0')
gi.require_version('PangoCairo', '1.0')
gi.require_foreign('cairo')
from gi.repository import Pango, PangoCairo

CANVAS = '#f6f8fc'
INK = '#33415b'
BORDER = '#d6e0ed'
TILES = ('#e4ecf9', '#e5f1ee', '#ede7f4', '#f4ecdf', '#f2e5ee')
AVATARS = ('#c3d6f5', '#c1dfd9', '#d5c8eb', '#e9d4ba', '#e5c9dd')
AVATAR_INK = ('#315995', '#33796e', '#7053a4', '#916331', '#98527b')


def tone(index):
    selected = 0
    for divisor in (2, 3, 4, 5):
        if (index + 1) % divisor == 0:
            selected = divisor - 1
    return selected


def color(context, value, alpha=1):
    context.set_source_rgba(*(int(value[i:i + 2], 16) / 255 for i in (1, 3, 5)), alpha)


def rounded(context, x, y, width, height, radius):
    radius = min(radius, width / 2, height / 2)
    context.new_sub_path()
    for cx, cy, start in ((x + width - radius, y + radius, -90),
                          (x + width - radius, y + height - radius, 0),
                          (x + radius, y + height - radius, 90),
                          (x + radius, y + radius, 180)):
        context.arc(cx, cy, radius, math.radians(start), math.radians(start + 90))
    context.close_path()


def text(context, value, size, width, bold=False):
    layout = PangoCairo.create_layout(context)
    font = Pango.FontDescription('DejaVu Sans')
    font.set_absolute_size(size * Pango.SCALE)
    font.set_weight(Pango.Weight.BOLD if bold else Pango.Weight.NORMAL)
    layout.set_font_description(font)
    layout.set_text(value, -1)  # Plain Unicode, including Vietnamese; never Pango markup.
    layout.set_single_paragraph_mode(True)
    layout.set_width(max(1, int(width)) * Pango.SCALE)
    layout.set_ellipsize(Pango.EllipsizeMode.END)
    return layout


def boxes(count, sharing=False):
    """Fixed 720p stage, same two-column / 2+3 arrangement as the web stage."""
    if not count:
        return []
    if sharing:
        gap = min(12, 336 / count)
        height = (672 - gap * (count - 1)) / count
        return [(1044, 24 + i * (height + gap), 220, height) for i in range(count)]
    if count == 5:
        return [(15 + i * 631, 25, 619, 329) for i in range(2)] + [
            (15 + i * (1262 / 3), 366, 1226 / 3, 329) for i in range(3)]
    columns = 1 if count == 1 else 2 if count <= 6 else math.ceil(math.sqrt(count))
    rows = math.ceil(count / columns)
    width, height = (1250 - 12 * (columns - 1)) / columns, (670 - 12 * (rows - 1)) / rows
    result = []
    for index in range(count):
        row, column = divmod(index, columns)
        used = min(columns, count - row * columns)
        offset = (columns - used) * (width + 12) / 2
        result.append((15 + offset + column * (width + 12), 25 + row * (height + 12), width, height))
    return result


def draw_stage(context, tiles):
    for index, box, name, source in tiles:
        x, y, width, height = box
        if width < 4 or height < 4:
            continue
        radius = min(14, height / 5)
        context.save()
        # Mask the square video corners, preserving the live decoded pixels.
        context.rectangle(x, y, width, height)
        rounded(context, x, y, width, height, radius)
        context.set_fill_rule(cairo.FILL_RULE_EVEN_ODD)
        color(context, CANVAS)
        context.fill()
        context.set_fill_rule(cairo.FILL_RULE_WINDING)
        rounded(context, x + .5, y + .5, width - 1, height - 1, radius)
        color(context, BORDER)
        context.set_line_width(1)
        context.stroke()
        live = source is not None and source['buffers'] > 0
        palette = tone(index)
        if not live and height >= 45:
            avatar = min(92, max(36, min(width, height) * .28))
            cx, cy = x + width / 2, y + height / 2 - min(12, height / 10)
            context.arc(cx, cy, avatar / 2 + 4, 0, 2 * math.pi)
            color(context, '#ffffff', .23)
            context.fill()
            context.arc(cx, cy, avatar / 2, 0, 2 * math.pi)
            color(context, AVATARS[palette])
            context.fill()
            initials = ''.join(word[0] for word in name.split()[-2:]).upper() or '?'
            label = text(context, initials, min(34, avatar * .37), avatar, True)
            tw, th = label.get_pixel_size()
            color(context, AVATAR_INK[palette])
            context.move_to(cx - tw / 2, cy - th / 2)
            PangoCairo.show_layout(context, label)
        if height >= 30:
            label = text(context, name or 'Người tham gia', 12, min(286, width - 38), True)
            tw, th = label.get_pixel_size()
            lx, ly = x + 10, y + height - th - 20
            rounded(context, lx, ly, tw + 18, th + 10, 7)
            color(context, '#ffffff', .7 if live else .5)
            context.fill()
            color(context, INK)
            context.move_to(lx + 9, ly + 5)
            PangoCairo.show_layout(context, label)
            if not live and width > 270:
                status = text(context, 'Đang tải camera…' if source is not None else 'Camera tắt', 10, 100)
                sw, sh = status.get_pixel_size()
                context.move_to(x + width - sw - 12, y + height - sh - 12)
                PangoCairo.show_layout(context, status)
        context.restore()
