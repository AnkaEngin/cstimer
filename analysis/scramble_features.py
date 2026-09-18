#!/usr/bin/env python3
"""Add two scramble-difficulty columns to a csTimer CSV export.

csTimer draws a scramble's flattened map by starting from a solved cube and applying
the scramble's moves one at a time (src/js/tools/image.js). This script replays each
scramble the same way, but only tracks what it needs -- the 12 edge pieces -- and
measures two things about the scrambled cube:

  cross_moves        Fewest moves needed to solve the cross of one color (default white).
                     Any face turn (R, R2, R') counts as one move. Ranges 0-8, averages ~5.8.
  misoriented_edges  Edges that are "flipped" relative to the front/back axis, i.e. that
                     can't be put back using only R, L, U and D turns. Always even, 0-12.

Usage:
  python3 scramble_features.py csTimerExport.csv
  python3 scramble_features.py csTimerExport.csv -o solves.csv --cross-color yellow

The output is a normal comma-separated CSV with every original column plus the two new
ones, ready for pandas: pd.read_csv("solves.csv"). Rows whose scramble isn't a plain 3x3
scramble (empty, wide moves, other puzzles) get blank values for the new columns.
Only the Python standard library is used.
"""
import argparse
import csv
import os
import re
import sys
from collections import Counter

# Edge positions, in the standard (Kociemba) order csTimer also uses.
EDGES = ['UR', 'UF', 'UL', 'UB', 'DR', 'DF', 'DL', 'DB', 'FR', 'FL', 'BL', 'BR']

# One clockwise quarter turn of each face. After the turn, position i holds the piece
# that was at position PERM[i]; FLIP[i] is 1 when that piece gets flipped on the way
# (only F and B quarter turns flip edges). Same tables as mathlib.CubieCube.moveCube.
QUARTER_TURNS = {
    'U': ([3, 0, 1, 2, 4, 5, 6, 7, 8, 9, 10, 11], [0] * 12),
    'R': ([8, 1, 2, 3, 11, 5, 6, 7, 4, 9, 10, 0], [0] * 12),
    'F': ([0, 9, 2, 3, 4, 8, 6, 7, 1, 5, 10, 11], [0, 1, 0, 0, 0, 1, 0, 0, 1, 1, 0, 0]),
    'D': ([0, 1, 2, 3, 5, 6, 7, 4, 8, 9, 10, 11], [0] * 12),
    'L': ([0, 1, 10, 3, 4, 5, 9, 7, 8, 2, 6, 11], [0] * 12),
    'B': ([0, 1, 2, 11, 4, 5, 6, 10, 8, 9, 3, 7], [0, 0, 0, 1, 0, 0, 0, 1, 0, 0, 1, 1]),
}

SUFFIX = {1: '', 2: '2', 3: "'"}

# csTimer scrambles in WCA orientation: white on top (U), green in front (F).
CROSS_COLOR_FACE = {'white': 'U', 'yellow': 'D', 'green': 'F', 'blue': 'B', 'red': 'R', 'orange': 'L'}

# To measure the cross on another face, turn the whole cube so that face is on the
# bottom (D). Turning the cube doesn't change how many moves anything takes; every
# scramble move keeps its direction but lands on a different face letter.
TO_BOTTOM = {
    'D': {},
    'U': {'U': 'D', 'D': 'U', 'F': 'B', 'B': 'F'},  # x2
    'F': {'F': 'D', 'D': 'B', 'B': 'U', 'U': 'F'},  # x'
    'B': {'B': 'D', 'D': 'F', 'F': 'U', 'U': 'B'},  # x
    'R': {'R': 'D', 'D': 'L', 'L': 'U', 'U': 'R'},  # z
    'L': {'L': 'D', 'D': 'R', 'R': 'U', 'U': 'L'},  # z'
}

MOVE_RE = re.compile(r"^([URFDLB])(2'?|')?$")


def build_piece_moves():
    """For each of the 18 face moves, where a single edge ends up.

    An edge is encoded as position * 2 + orientation (0..23); table[code] is its new code.
    """
    table = {}
    for face, (perm, flip) in QUARTER_TURNS.items():
        quarter = [0] * 24
        for i, src in enumerate(perm):
            for ori in (0, 1):
                quarter[src * 2 + ori] = i * 2 + (ori ^ flip[i])
        for power, suffix in SUFFIX.items():
            t = list(range(24))
            for _ in range(power):
                t = [quarter[code] for code in t]
            table[face + suffix] = t
    return table


PIECE_MOVES = build_piece_moves()

# The four bottom-layer edges DR, DF, DL, DB, each in its home spot, unflipped.
SOLVED_CROSS = (8, 10, 12, 14)


def cross_key(codes):
    a, b, c, d = codes
    return ((a * 24 + b) * 24 + c) * 24 + d


def build_cross_distances():
    """Breadth-first search outward from a solved bottom cross.

    Visits all 190,080 ways the four cross edges can be placed and flipped, recording
    how many moves each one is from solved. Takes a few seconds.
    """
    dist = bytearray(b'\xff') * (24 ** 4)
    dist[cross_key(SOLVED_CROSS)] = 0
    frontier = [SOLVED_CROSS]
    tables = list(PIECE_MOVES.values())
    depth = 0
    while frontier:
        depth += 1
        nxt = []
        for a, b, c, d in frontier:
            for t in tables:
                state = (t[a], t[b], t[c], t[d])
                k = cross_key(state)
                if dist[k] == 255:
                    dist[k] = depth
                    nxt.append(state)
        frontier = nxt
    return dist


def parse_scramble(text):
    """'R U2 F\\' ...' -> [('R', 1), ('U', 2), ('F', 3), ...], or None if it isn't a 3x3 scramble."""
    moves = []
    for token in (text or '').split():
        m = MOVE_RE.match(token)
        if not m:
            return None
        suffix = m.group(2) or ''
        moves.append((m.group(1), 3 if suffix == "'" else 2 if suffix.startswith('2') else 1))
    return moves or None


def scramble_features(moves, cross_face, cross_dist):
    """(cross_moves, misoriented_edges) for a parsed scramble."""
    relabel = TO_BOTTOM[cross_face]
    edges = [2 * i for i in range(12)]  # every edge home and unflipped
    cross = SOLVED_CROSS
    for face, power in moves:
        suffix = SUFFIX[power]
        t = PIECE_MOVES[face + suffix]
        edges = [t[code] for code in edges]
        t = PIECE_MOVES[relabel.get(face, face) + suffix]
        cross = tuple(t[code] for code in cross)
    return cross_dist[cross_key(cross)], sum(code & 1 for code in edges)


def main():
    parser = argparse.ArgumentParser(description='Add scramble-difficulty columns to a csTimer CSV export.')
    parser.add_argument('input', help='CSV exported from csTimer (semicolon-separated)')
    parser.add_argument('-o', '--output', help='output CSV (default: <input>_features.csv)')
    parser.add_argument('--cross-color', default='white', choices=sorted(CROSS_COLOR_FACE),
                        help='the color you solve the cross on (default: white)')
    args = parser.parse_args()

    output = args.output or os.path.splitext(args.input)[0] + '_features.csv'
    cross_face = CROSS_COLOR_FACE[args.cross_color]

    print('Building cross distance table...', file=sys.stderr)
    cross_dist = build_cross_distances()

    with open(args.input, newline='', encoding='utf-8-sig') as f:
        rows = list(csv.reader(f, delimiter=';'))
    if not rows:
        sys.exit('input file is empty')
    header = rows[0]
    try:
        scr_col = [h.strip().lower() for h in header].index('scramble')
    except ValueError:
        sys.exit('no "Scramble" column found in the header: %s' % header)

    cross_counts = Counter()
    skipped = 0
    with open(output, 'w', newline='', encoding='utf-8') as f:
        writer = csv.writer(f)
        writer.writerow(header + ['cross_moves', 'misoriented_edges'])
        for row in rows[1:]:
            if not any(cell.strip() for cell in row):
                continue
            moves = parse_scramble(row[scr_col] if scr_col < len(row) else '')
            if moves is None:
                skipped += 1
                writer.writerow(row + ['', ''])
                continue
            cross_moves, bad_edges = scramble_features(moves, cross_face, cross_dist)
            cross_counts[cross_moves] += 1
            writer.writerow(row + [cross_moves, bad_edges])

    done = sum(cross_counts.values())
    print('Wrote %s: %d solves with features, %d skipped (not a 3x3 scramble).' % (output, done, skipped))
    if done:
        mean = sum(k * n for k, n in cross_counts.items()) / done
        print('%s cross moves: mean %.2f, counts %s' % (
            args.cross_color, mean, ', '.join('%d:%d' % kv for kv in sorted(cross_counts.items()))))


if __name__ == '__main__':
    main()
