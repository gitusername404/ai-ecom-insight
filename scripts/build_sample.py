# -*- coding: utf-8 -*-
"""
从淘宝用户行为全量数据 UserBehavior.csv 裁出课程演示用样本。

用法：
    python scripts/build_sample.py <UserBehavior.csv 路径> [用户数，默认 5000]

全量文件约 3.6GB、1 亿行，无表头，五列：
    user_id, item_id, category_id, behavior_type, timestamp

处理流程：
    1. 第一遍扫描：统计有效行、去重用户、时间范围、行为分布
    2. 随机抽取 N 个用户（固定随机种子，结果可复现）
    3. 第二遍扫描：只写这些用户的全部行为，保证「每个用户的行为链是完整的」
    4. 输出带表头的样本 CSV 和一份画像 JSON

输出：
    data/UserBehavior_sample.csv
    data/profile.json
"""

import csv
import json
import os
import random
import sys
import time
from datetime import datetime, timedelta, timezone

BASE_DIR = os.path.dirname(os.path.dirname(os.path.abspath(__file__)))
DATA_DIR = os.path.join(BASE_DIR, "data")

# 数据集标注的时间窗口：2017-11-25 ~ 2017-12-03（北京时间）
CST = timezone(timedelta(hours=8))
WINDOW_START = int(datetime(2017, 11, 25, 0, 0, 0, tzinfo=CST).timestamp())
WINDOW_END = int(datetime(2017, 12, 4, 0, 0, 0, tzinfo=CST).timestamp())

VALID_BEHAVIORS = {"pv", "buy", "cart", "fav"}
SEED = 42


def scan(path):
    """第一遍：摸清家底，同时收集用户集合。"""
    total = 0
    valid = 0
    outside = 0
    bad = 0
    users = set()
    behaviors = {}
    ts_min = None
    ts_max = None

    t0 = time.time()
    with open(path, "r", encoding="utf-8", newline="") as f:
        for line in f:
            total += 1
            if total % 10000000 == 0:
                print(f"  已扫描 {total/1e8:.0%}（{total:,} 行）", flush=True)
            p = line.rstrip("\r\n").split(",")
            if len(p) != 5:
                bad += 1
                continue
            b = p[3]
            if b not in VALID_BEHAVIORS:
                bad += 1
                continue
            try:
                ts = int(p[4])
            except ValueError:
                bad += 1
                continue
            if ts < WINDOW_START or ts >= WINDOW_END:
                outside += 1
                continue
            valid += 1
            users.add(p[0])
            behaviors[b] = behaviors.get(b, 0) + 1
            if ts_min is None or ts < ts_min:
                ts_min = ts
            if ts_max is None or ts > ts_max:
                ts_max = ts

    print(f"  扫描完成，用时 {time.time()-t0:.1f}s")
    return {
        "total_lines": total,
        "valid_lines": valid,
        "outside_window": outside,
        "bad_lines": bad,
        "users": users,
        "behaviors": behaviors,
        "ts_min": ts_min,
        "ts_max": ts_max,
    }


def pick_users(users, n):
    pool = sorted(users, key=int)
    if n >= len(pool):
        return set(pool)
    rng = random.Random(SEED)
    return set(rng.sample(pool, n))


def extract(path, keep, out_csv):
    """第二遍：只保留选中用户的全部行为。"""
    seen = set()
    written = 0
    per_user = {}
    per_behavior = {}
    per_day = {}
    items = set()
    categories = set()

    with open(path, "r", encoding="utf-8", newline="") as fin, \
            open(out_csv, "w", encoding="utf-8", newline="") as fout:
        w = csv.writer(fout)
        w.writerow(["user_id", "item_id", "category_id", "behavior_type", "timestamp"])
        for line in fin:
            p = line.rstrip("\r\n").split(",")
            if len(p) != 5:
                continue
            uid = p[0]
            if uid not in keep:
                continue
            b = p[3]
            if b not in VALID_BEHAVIORS:
                continue
            try:
                ts = int(p[4])
            except ValueError:
                continue
            if ts < WINDOW_START or ts >= WINDOW_END:
                continue
            key = (uid, p[1], b, ts)
            if key in seen:
                continue
            seen.add(key)
            w.writerow([uid, p[1], p[2], b, ts])
            written += 1
            items.add(p[1])
            categories.add(p[2])
            per_user[uid] = per_user.get(uid, 0) + 1
            per_behavior[b] = per_behavior.get(b, 0) + 1
            day = datetime.fromtimestamp(ts, CST).strftime("%Y-%m-%d")
            per_day[day] = per_day.get(day, 0) + 1

    return written, per_user, per_behavior, per_day, items, categories


def main():
    if len(sys.argv) < 2:
        print(__doc__)
        sys.exit(1)

    src = sys.argv[1]
    n_users = int(sys.argv[2]) if len(sys.argv) > 2 else 5000

    if not os.path.exists(src):
        print(f"找不到文件：{src}")
        sys.exit(1)

    os.makedirs(DATA_DIR, exist_ok=True)
    out_csv = os.path.join(DATA_DIR, "UserBehavior_sample.csv")
    out_json = os.path.join(DATA_DIR, "profile.json")

    size_gb = os.path.getsize(src) / 1024 ** 3
    print(f"源文件：{src}（{size_gb:.2f} GB）")

    print("\n[1/2] 扫描全量数据…")
    info = scan(src)
    print(f"  总行数 {info['total_lines']:,}｜有效 {info['valid_lines']:,}｜"
          f"越界 {info['outside_window']:,}｜异常 {info['bad_lines']:,}")
    print(f"  用户数 {len(info['users']):,}")
    print(f"  行为分布 {info['behaviors']}")
    if info["ts_min"]:
        print(f"  时间范围 {datetime.fromtimestamp(info['ts_min'], CST)} → "
              f"{datetime.fromtimestamp(info['ts_max'], CST)}")

    keep = pick_users(info["users"], n_users)
    print(f"\n[2/2] 抽取 {len(keep):,} 个用户，导出完整行为链…")
    written, per_user, per_behavior, per_day, items, categories = extract(src, keep, out_csv)
    print(f"  写出 {written:,} 行 → {out_csv}")
    print(f"  商品 {len(items):,}｜类目 {len(categories):,}")

    counts = sorted(per_user.values())
    profile = {
        "source": os.path.basename(src),
        "source_size_gb": round(size_gb, 2),
        "window": {
            "start": datetime.fromtimestamp(WINDOW_START, CST).strftime("%Y-%m-%d"),
            "end": datetime.fromtimestamp(WINDOW_END - 1, CST).strftime("%Y-%m-%d"),
            "timezone": "Asia/Shanghai",
        },
        "sample": {
            "users": len(per_user),
            "rows": written,
            "items": len(items),
            "categories": len(categories),
            "behaviors": per_behavior,
            "rows_per_user_median": counts[len(counts) // 2] if counts else 0,
            "rows_per_user_mean": round(written / len(per_user), 2) if per_user else 0,
            "days": dict(sorted(per_day.items())),
        },
        "full": {
            "total_lines": info["total_lines"],
            "valid_lines": info["valid_lines"],
            "outside_window": info["outside_window"],
            "bad_lines": info["bad_lines"],
            "users": len(info["users"]),
            "behaviors": info["behaviors"],
        },
        "generated_at": datetime.now(CST).strftime("%Y-%m-%d %H:%M:%S"),
        "seed": SEED,
    }
    with open(out_json, "w", encoding="utf-8") as f:
        json.dump(profile, f, ensure_ascii=False, indent=2)
    print(f"  画像 → {out_json}")

    print("\n完成。各天行数：")
    for d, c in sorted(per_day.items()):
        print(f"  {d}  {c:,}")


if __name__ == "__main__":
    main()
