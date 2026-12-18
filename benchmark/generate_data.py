#!/usr/bin/env python3
"""
Deterministic dataset generator for PostgreSQL vs MySQL empirical benchmark.
Generates identical CSV datasets (users, products, orders, bench_mvcc) so both
database engines ingest the exact same data.
"""

import csv
import datetime
import json
import os
import random
import sys
import time
import uuid

SEED = 20261218
NUM_USERS = 50_000
NUM_PRODUCTS = 5_000
NUM_ORDERS = 500_000
NUM_MVCC_ROWS = 50_000

REGIONS = [
    "tokyo", "osaka", "nagoya", "fukuoka",
    "sapporo", "sendai", "hiroshima", "yokohama",
]
REGION_WEIGHTS = [0.34, 0.18, 0.12, 0.09, 0.07, 0.06, 0.05, 0.09]

TIERS = ["free", "standard", "pro", "enterprise"]
TIER_WEIGHTS = [0.45, 0.32, 0.17, 0.06]

CATEGORIES = [
    "electronics", "books", "home_kitchen", "apparel",
    "sports", "beauty", "toys", "grocery",
    "office", "automotive", "music", "outdoor",
]

BRANDS = [
    "ApexTech", "KurodaWorks", "NimbusLab", "Solaria", "Veloce",
    "HarborCraft", "AetherGear", "KansaiOptics", "NordPeak", "VertexIO",
    "Lumina", "CobaltLine",
]

TITLE_ADJECTIVES = [
    "Ultra", "Compact", "Wireless", "Ergonomic", "Precision",
    "Quantum", "Carbon", "Silent", "Modular", "Titanium",
    "Smart", "Eco", "Studio", "Pro", "Classic", "Aero",
]
TITLE_NOUNS = [
    "Keyboard", "Monitor", "Headphones", "Backpack", "Coffee Grinder",
    "Sensor Hub", "Desk Lamp", "Microphone", "Router", "SSD Enclosure",
    "Water Bottle", "Smartwatch", "Tripod", "Speaker", "Charger", "Notebook",
]

STATUSES = ["pending", "paid", "shipped", "delivered", "cancelled"]
STATUS_WEIGHTS = [0.06, 0.14, 0.18, 0.56, 0.06]

CHANNELS = ["web", "ios", "android", "api"]
CHANNEL_WEIGHTS = [0.44, 0.28, 0.21, 0.07]

COUPONS = [None, None, None, None, None, "WELCOME10", "SPRING15", "VIP20", "FLASH25"]
FLAGS = ["gift", "express", "insured", "fragile", "b2b", "eco_pack"]
PRODUCT_TAGS = ["new", "sale", "featured", "eco", "limited", "bestseller"]
CURRENCIES = ["JPY", "USD", "EUR"]
THEMES = ["light", "dark", "system"]


def generate_all(out_dir: str) -> dict:
    os.makedirs(out_dir, exist_ok=True)
    rng = random.Random(SEED)
    t0 = time.perf_counter()

    base_user_ts = datetime.datetime(2022, 1, 1, 0, 0, 0)
    base_order_ts = datetime.datetime(2024, 1, 1, 0, 0, 0)

    # 1. Users (50,000)
    users_path = os.path.join(out_dir, "users.csv")
    user_regions = []
    with open(users_path, "w", newline="", encoding="utf-8") as f:
        w = csv.writer(f)
        for uid in range(1, NUM_USERS + 1):
            region = rng.choices(REGIONS, weights=REGION_WEIGHTS, k=1)[0]
            user_regions.append(region)
            tier = rng.choices(TIERS, weights=TIER_WEIGHTS, k=1)[0]
            created = base_user_ts + datetime.timedelta(seconds=rng.randint(0, 900 * 86400))
            profile = {
                "age": rng.randint(18, 72),
                "newsletter": rng.random() < 0.42,
                "tags": rng.sample(["early_adopter", "mobile", "frequent", "reviewer", "prime"], k=rng.randint(1, 3)),
                "preferences": {
                    "currency": rng.choices(CURRENCIES, weights=[0.78, 0.17, 0.05], k=1)[0],
                    "theme": rng.choice(THEMES),
                },
            }
            w.writerow([
                uid,
                f"user{uid:06d}@bench.example.jp",
                f"User {uid:06d} ({region})",
                region,
                tier,
                created.strftime("%Y-%m-%d %H:%M:%S"),
                json.dumps(profile, separators=(",", ":")),
            ])

    # 2. Products (5,000)
    products_path = os.path.join(out_dir, "products.csv")
    product_prices = []
    with open(products_path, "w", newline="", encoding="utf-8") as f:
        w = csv.writer(f)
        for pid in range(1, NUM_PRODUCTS + 1):
            cat = CATEGORIES[(pid - 1) % len(CATEGORIES)]
            brand = rng.choice(BRANDS)
            adj = rng.choice(TITLE_ADJECTIVES)
            noun = rng.choice(TITLE_NOUNS)
            title = f"{brand} {adj} {noun} Gen-{rng.randint(1, 9)} #{pid:04d}"
            price = rng.randint(500, 120_000)
            product_prices.append(price)
            stock = rng.randint(0, 2000)
            attrs = {
                "brand": brand,
                "rating": round(rng.uniform(2.8, 5.0), 2),
                "tags": rng.sample(PRODUCT_TAGS, k=rng.randint(1, 3)),
                "weight_g": rng.randint(50, 8500),
            }
            w.writerow([
                pid,
                f"SKU-{cat[:3].upper()}-{pid:06d}",
                cat,
                title,
                price,
                stock,
                json.dumps(attrs, separators=(",", ":")),
            ])

    # 3. Orders (500,000) — skewed user distribution (power-law-ish hot users)
    orders_path = os.path.join(out_dir, "orders.csv")
    span_seconds = int((datetime.datetime(2026, 12, 1) - base_order_ts).total_seconds())
    with open(orders_path, "w", newline="", encoding="utf-8") as f:
        w = csv.writer(f)
        for oid in range(1, NUM_ORDERS + 1):
            # 30% of orders come from top 5% power users, 70% uniform across all users
            if rng.random() < 0.30:
                uid = rng.randint(1, NUM_USERS // 20)
            else:
                uid = rng.randint(1, NUM_USERS)
            pid = rng.randint(1, NUM_PRODUCTS)
            status = rng.choices(STATUSES, weights=STATUS_WEIGHTS, k=1)[0]
            qty = rng.choices([1, 2, 3, 4, 5], weights=[0.60, 0.22, 0.10, 0.05, 0.03], k=1)[0]
            total = product_prices[pid - 1] * qty
            region = user_regions[uid - 1]
            created = base_order_ts + datetime.timedelta(seconds=rng.randint(0, span_seconds))
            updated = created + datetime.timedelta(seconds=rng.randint(60, 7 * 86400))
            channel = rng.choices(CHANNELS, weights=CHANNEL_WEIGHTS, k=1)[0]
            coupon = rng.choice(COUPONS)
            priority = rng.randint(1, 5)
            n_flags = rng.choices([0, 1, 2], weights=[0.55, 0.33, 0.12], k=1)[0]
            meta = {
                "channel": channel,
                "priority": priority,
                "flags": rng.sample(FLAGS, k=n_flags) if n_flags else [],
            }
            if coupon is not None:
                meta["coupon"] = coupon
            note = f"Order #{oid} via {channel} region={region} p={priority}"
            w.writerow([
                oid,
                uid,
                pid,
                status,
                qty,
                total,
                region,
                created.strftime("%Y-%m-%d %H:%M:%S"),
                updated.strftime("%Y-%m-%d %H:%M:%S"),
                note,
                json.dumps(meta, separators=(",", ":")),
            ])

    # 4. MVCC stress table (50,000 rows, ~240B payload)
    mvcc_path = os.path.join(out_dir, "bench_mvcc.csv")
    pad_template = "X" * 200
    with open(mvcc_path, "w", newline="", encoding="utf-8") as f:
        w = csv.writer(f)
        for rid in range(1, NUM_MVCC_ROWS + 1):
            cat_id = rng.randint(1, 100)
            w.writerow([rid, cat_id, 0, f"payload-{rid:06d}-{pad_template}"])

    # 5. Pre-generated deterministic UUIDs for PK insert comparison (50,000 rows)
    uuids_path = os.path.join(out_dir, "bench_uuids.csv")
    with open(uuids_path, "w", newline="", encoding="utf-8") as f:
        w = csv.writer(f)
        for rid in range(1, 50_001):
            # Deterministic pseudo-UUIDv4 from seeded rng
            u = uuid.UUID(int=rng.getrandbits(128), version=4)
            w.writerow([rid, str(u), rng.randint(1, 1000), f"val-{rid:06d}-{'A' * 64}"])

    elapsed = round(time.perf_counter() - t0, 2)
    sizes = {
        name: round(os.path.getsize(os.path.join(out_dir, name)) / (1024 * 1024), 2)
        for name in ["users.csv", "products.csv", "orders.csv", "bench_mvcc.csv", "bench_uuids.csv"]
    }
    summary = {
        "seed": SEED,
        "rows": {
            "users": NUM_USERS,
            "products": NUM_PRODUCTS,
            "orders": NUM_ORDERS,
            "bench_mvcc": NUM_MVCC_ROWS,
            "bench_uuids": 50_000,
        },
        "csv_size_mb": sizes,
        "generation_sec": elapsed,
    }
    print(json.dumps(summary, indent=2))
    return summary


if __name__ == "__main__":
    out = sys.argv[1] if len(sys.argv) > 1 else "/home/antigravity/db_bench_data/csv"
    generate_all(out)
