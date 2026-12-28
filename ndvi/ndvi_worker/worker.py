"""Checking each mapped farm for new Sentinel-2 images and processing them."""
import logging
import time
from datetime import datetime, timedelta, timezone

from . import config, raster, render, stac, store, weather

log = logging.getLogger("ndvi")


def zones_lonlat(points_by_valve):
    """{valve: points} -> {valve: lon/lat polygon}, skipping valves with no area (pin / line)."""
    out = {}
    for valve, pts in points_by_valve.items():
        poly = raster.zone_polygon(pts)
        if poly is not None:
            out[valve] = poly
    return out


def classify(per_zone, farm):
    """An image's outcome for the farm: ok / cloudy / no_data."""
    if not farm["in_swath"]:
        return "no_data"
    if any(z["usable"] for z in per_zone.values()):
        return "ok"
    return "cloudy"


def process_scene(conn, farm_id, scene, zones, read=raster.read_farm, min_clear_pct=None):
    min_clear = config.MIN_CLEAR_PCT if min_clear_pct is None else min_clear_pct
    try:
        fr = read(scene, zones)
        per_zone, farm = raster.analyse(fr, min_clear)
        status = classify(per_zone, farm)
        png = bounds = png_water = None
        if status == "ok":
            png, bounds = render.render(fr)
            try:
                png_water, _ = render.render_water(fr)
            except Exception as e:  # noqa: BLE001 - the vigour picture still counts
                log.warning("farm %s %s: water picture failed: %s", farm_id, scene.id, e)
        store.save_scene_result(conn, farm_id, scene, status, farm["clear_pct"],
                                per_zone if status != "no_data" else None, png, bounds, png_water=png_water)
        log.info("farm %s %s %s: %s, clear %.0f%%", farm_id, scene.id, scene.acquired_at.date(), status,
                 farm["clear_pct"])
        return status
    except Exception as e:  # noqa: BLE001 - one bad image mustn't stop the rest
        conn.rollback()
        log.warning("farm %s %s: %s", farm_id, scene.id, e)
        store.save_scene_result(conn, farm_id, scene, "error", None, error=str(e)[:500])
        return "error"


def check_farm(conn, farm_id, search=stac.search, read=raster.read_farm, now=None, backfill_days=None):
    """Search for images the farm hasn't seen yet and process them, oldest first."""
    now = now or datetime.now(timezone.utc)
    started = now
    points = store.farm_zones(conn, farm_id)
    zones = zones_lonlat(points)
    if not zones:
        store.mark_checked(conn, farm_id, started, error="no valve zone with 3 or more points")
        return {}
    try:
        start = store.search_start(conn, farm_id, backfill_days or config.BACKFILL_DAYS, now)
        scenes = search(raster.bbox_lonlat(zones), start, now)
    except Exception as e:  # noqa: BLE001 - catalogue down: try again next round
        conn.rollback()
        log.warning("farm %s: search failed: %s", farm_id, e)
        store.mark_checked(conn, farm_id, started, error=f"search failed: {e}"[:500])
        return {}
    done = store.processed_scene_ids(conn, farm_id)
    results = {}
    for scene in scenes:
        if scene.id in done:
            continue
        results[scene.id] = process_scene(conn, farm_id, scene, zones, read=read)
        if store.zones_changed(conn, farm_id, points):
            # Valves are mapped one after the other, and the first read takes a minute: the images
            # read so far don't have the new land, so all of them are read again in the next round.
            log.info("farm %s: land changed while reading - starting again with the new land", farm_id)
            store.forget_farm_images(conn, farm_id)
            break
    store.mark_checked(conn, farm_id, started)
    return results


def backfill(conn):
    """Recent images read before leaf moisture existed, or without one of the farm's valves
    (land mapped while an older worker was reading): read again, once per worker start."""
    days = config.BACKFILL_DAYS - 10
    for farm_id in sorted(set(store.farms_missing_water(conn, days)) | set(store.farms_missing_valves(conn, days))):
        log.info("farm %s: reading recent images again (leaf moisture or a valve is missing)", farm_id)
        store.forget_farm_images(conn, farm_id)


def update_weather(conn, farm_id, fetch=None, now=None):
    """Daily rain and evaporation for the farm (NASA POWER), at most every WEATHER_HOURS."""
    now = now or datetime.now(timezone.utc)
    if not store.weather_due(conn, farm_id, config.WEATHER_HOURS, now):
        return 0
    zones = zones_lonlat(store.farm_zones(conn, farm_id))
    if not zones:
        return 0
    c = raster.unary_union(list(zones.values())).centroid
    try:
        days = weather.fetch_daily(c.y, c.x, now.date() - timedelta(days=config.WEATHER_DAYS), now.date(),
                                   **({"get": fetch} if fetch else {}))
    except Exception as e:  # noqa: BLE001 - weather site down: next round
        conn.rollback()
        log.warning("farm %s: weather fetch failed: %s", farm_id, e)
        store.mark_weather(conn, farm_id, now, error=str(e)[:300])
        return 0
    store.save_weather(conn, farm_id, days, now)
    return len(days)


def run_forever():
    conn = store.connect()
    while not store.tables_ready(conn):
        log.info("waiting for the bridge to create or update the NDVI tables")
        time.sleep(30)
    log.info("NDVI worker started: check every %.1f h, backfill %d days", config.CHECK_HOURS, config.BACKFILL_DAYS)
    backfilled = False
    while True:
        if not backfilled:
            # Once per start; tried again next round if it failed.
            try:
                backfill(conn)
                backfilled = True
            except Exception as e:  # noqa: BLE001
                conn.rollback()
                log.warning("backfill check failed: %s", e)
        try:
            for farm_id in store.farms_due(conn, config.CHECK_HOURS):
                check_farm(conn, farm_id)
            for farm_id in store.farms_with_zones(conn):
                update_weather(conn, farm_id)
        except Exception as e:  # noqa: BLE001 - e.g. the database restarted
            log.warning("round failed: %s", e)
            try:
                conn.close()
            except Exception:  # noqa: BLE001
                pass
            time.sleep(30)
            conn = store.connect()
        time.sleep(config.POLL_SECONDS)
