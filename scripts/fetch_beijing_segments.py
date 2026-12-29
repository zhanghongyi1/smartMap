"""Fetch the Beijing window of a pinned Overture Transportation release via STAC."""

import argparse
import json
import re
import struct
import subprocess
import tempfile
from concurrent.futures import ThreadPoolExecutor
from pathlib import Path

import pyarrow.compute as pc
import pyarrow.parquet as pq

# Slightly larger than the full Geofabrik Beijing extract, including border roads.
BBOX = (115.30, 39.30, 117.60, 41.10)
RELEASE = "2026-12-16.0"


def get(url, *args):
    return subprocess.check_output(
        ["curl", "-fsSL", "--proto", "=https", "--retry", "3", "--max-time", "180", *args, url]
    )


def intersects(bounds):
    w, s, e, n = BBOX
    return bounds[0] <= e and bounds[1] <= n and bounds[2] >= w and bounds[3] >= s


def fetch_rows(asset, path, pool):
    """Read only selected Parquet row groups. Check every byte range before use."""
    size, url = asset["file:size"], asset["href"]

    def part(start, end):
        data = get(url, "--range", f"{start}-{end}", "-D", "-")
        headers = b""
        while len(data) > end - start + 1 and data.startswith(b"HTTP/"):
            headers, data = data.split(b"\r\n\r\n", 1)
        expected = f"content-range: bytes {start}-{end}/{size}".encode()
        if expected not in headers.lower().splitlines() or len(data) != end - start + 1:
            raise ValueError(f"Incomplete range {start}-{end} in {url}")
        return data

    tail = part(size - 8, size - 1)
    metadata_size, magic = struct.unpack("<I4s", tail)
    if magic != b"PAR1" or metadata_size + 8 >= size:
        raise ValueError(f"Invalid Parquet footer in {url}")
    with path.open("wb") as out:
        out.write(b"PAR1")
        out.seek(size - 8 - metadata_size)
        out.write(part(out.tell(), size - 9))
        out.write(tail)
    meta = pq.read_metadata(path)
    columns = {meta.schema.column(i).path: i for i in range(meta.num_columns)}
    ranges = []
    for i in range(meta.num_row_groups):
        group = meta.row_group(i)
        stats = [group.column(columns["bbox." + k]).statistics for k in ("xmin", "ymin", "xmax", "ymax")]
        if all(s and s.has_min_max for s in stats) and not intersects(
            [stats[0].min, stats[1].min, stats[2].max, stats[3].max]
        ):
            continue
        chunks = [group.column(j) for j in range(group.num_columns)]
        starts = [min(c.data_page_offset, c.dictionary_page_offset or c.data_page_offset) for c in chunks]
        stop = max(a + c.total_compressed_size for a, c in zip(starts, chunks))
        ranges.append((i, min(starts), stop - 1))
    with path.open("r+b") as out:
        for (_, start, _), data in zip(ranges, pool.map(lambda r: part(*r[1:]), ranges)):
            out.seek(start)
            out.write(data)
    w, s, e, n = BBOX
    with pq.ParquetFile(path) as source:
        for index, _, _ in ranges:
            t = source.read_row_group(index)

            def field(k, bbox=t["bbox"]):
                return pc.struct_field(bbox, k)

            keep = pc.and_(pc.less_equal(field("xmin"), e), pc.greater_equal(field("xmax"), w))
            keep = pc.and_(
                keep, pc.and_(pc.less_equal(field("ymin"), n), pc.greater_equal(field("ymax"), s))
            )
            yield t.filter(pc.and_(keep, pc.equal(t["subtype"], "road")))


def download(output, release):
    if output.exists() or not re.fullmatch(r"\d{4}-\d\d-\d\d\.\d+", release):
        raise ValueError("Use a fresh output path and a dated Overture release")
    url = f"https://stac.overturemaps.org/{release}/transportation/segment/collection.json"
    catalog = json.loads(get(url))
    links = [entry["href"] for entry in catalog["links"] if entry["rel"] == "item"]
    boxes = catalog["extent"]["spatial"]["bbox"][1:]
    if (
        len(links) != len(boxes)
        or len(links) != catalog["partition:file_count"]
        or catalog["license"] != "ODbL-1.0"
    ):
        raise ValueError("Review changed STAC schema or license")
    with tempfile.TemporaryDirectory(dir=output.parent) as tmp, ThreadPoolExecutor(5) as pool:
        writer, total = None, 0
        try:
            for link, bounds in zip(links, boxes):
                if not intersects(bounds):
                    continue
                item = json.loads(get(link))
                if bounds != item["bbox"]:
                    raise ValueError("STAC item and collection bounds disagree")
                for table in fetch_rows(item["assets"]["aws"], Path(tmp) / "segment", pool):
                    if not len(table):
                        continue
                    if writer is None:
                        writer = pq.ParquetWriter(Path(tmp) / "result", table.schema, compression="zstd")
                        writer.add_key_value_metadata(
                            {"release": release, "catalog": url, "bbox": json.dumps(BBOX)}
                        )
                    writer.write_table(table)
                    total += len(table)
                print(link, total, flush=True)
        finally:
            if writer:
                writer.close()
        if total == 0:
            raise ValueError("Empty regional dataset")
        (Path(tmp) / "result").rename(output)


if __name__ == "__main__":
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("output", type=Path)
    parser.add_argument("--release", default=RELEASE)
    args = parser.parse_args()
    download(args.output, args.release)
